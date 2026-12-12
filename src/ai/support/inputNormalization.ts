/**
 * Input normalization helpers for AI-controlled fields: deterministic boundary normalization
 * reusable across tool handlers, state-machine init and prompt rendering.
 */
import { marked } from 'marked';
import { SQL_CODE, sqlCommentMask } from '../../engine/shared/sqlSpans';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { normalizeColName, quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../utils/sql';
import { isRecord } from '../../utils/isRecord';
import { sanitizeForLog } from '../../utils/log';
import { schemaBranches, type JsonSchemaShape } from '../tools/jsonSchema';
import type { SubmitFindingsHopColumns } from '../tools/toolSchemas';

/**
 * Re-exported so AI callers keep importing node-id resolution from here; the implementation lives
 * in `src/engine/shared/` because the webview needs it too and must not reach into `src/ai/**`.
 */
export { resolveModelNodeId };

/** One field-level ID or column canonicalization applied to a cloned tool payload. */
interface IdNormalization {
  /** Dot-path of the normalized field in the cloned input. */
  readonly field: string;
  /** Original model-supplied spelling. */
  readonly from: string;
  /** Canonical model ID or served value used for validation and dispatch. */
  readonly to: string;
}

/** Result of pre-parse `submit_findings` boundary normalization. */
export interface SubmitFindingsNormalizationResult {
  /** Cloned payload passed to strict mode-specific Zod validation (unchanged if non-object). */
  readonly input: unknown;
  /** Canonicalization events emitted for debug logging. */
  readonly normalizations: IdNormalization[];
}

/** Context for pre-parse `submit_findings` ID and column canonicalization. */
export interface SubmitFindingsNormalizationOptions {
  /** Hop-served column and node sets for `column_flow` canonicalization. */
  readonly hop?: SubmitFindingsHopColumns;
  /** Loaded model node map for `prune_neighbors` and `questions` resolution. */
  readonly nodeMap?: Map<string, unknown>;
  /** Proven source identifier policy; true never rewrites letter case. */
  readonly identifierCaseSensitive?: boolean;
}

/**
 * The one canonicalization of model-spelled node ids to the model's ids, before validation: each
 * entry of `idPaths` is a dot-path into `input` whose `*` segment walks every entry of an array
 * (`sections.*.node_ids.*`). It changes only the spelling of an id the model holds: an id it does
 * not resolve stays as sent so the validation names it, a path the call lacks stays absent, and
 * `input` is never mutated. Repeated ids stay where the model sent them.
 *
 * @param identifierCaseSensitive - Proven source policy; missing/false retains legacy
 *   case-insensitive lookup.
 */
export function normalizeNodeIds<T>(
  input: T,
  idPaths: readonly string[],
  nodeMap: Map<string, unknown>,
  identifierCaseSensitive = false,
): { readonly input: T; readonly normalizations: IdNormalization[] } {
  const normalizations: IdNormalization[] = [];
  const visit = (value: unknown, segments: readonly string[], field: string): unknown => {
    const [head, ...rest] = segments;
    if (head === undefined) {
      if (typeof value !== 'string') return value;
      const to = resolveModelNodeId(value, nodeMap, identifierCaseSensitive) ?? value;
      if (to !== value) normalizations.push({ field, from: value, to });
      return to;
    }
    if (head === '*') return Array.isArray(value) ? value.map((item, at) => visit(item, rest, `${field}.${at}`)) : value;
    if (!isRecord(value) || !(head in value)) return value;
    return { ...value, [head]: visit(value[head], rest, field ? `${field}.${head}` : head) };
  };
  const normalized = idPaths.reduce<unknown>((value, path) => visit(value, path.split('.'), ''), input);
  return { input: normalized as T, normalizations };
}

/** The node id fields of a `present_result` call, which the model may spell in any form. */
const PRESENT_RESULT_ID_PATHS = ['sections.*.node_ids.*', 'notes.*.node_id', 'highlight_groups.*.node_ids.*', 'add_node_ids.*', 'prune_node_ids.*'];

/** {@link normalizeNodeIds} over the node id fields of a `present_result` call. */
export function normalizePresentResultNodeIds<T>(
  input: T,
  nodeMap: Map<string, unknown>,
  identifierCaseSensitive = false,
): { readonly input: T; readonly normalizations: IdNormalization[] } {
  return normalizeNodeIds(input, PRESENT_RESULT_ID_PATHS, nodeMap, identifierCaseSensitive);
}

/** Logs each normalization of one tool call on one line, ids at debug only. */
export function logNormalizations(logger: { debug(message: string): void }, tool: string, normalizations: readonly IdNormalization[]): void {
  for (const { field, from, to } of normalizations) {
    logger.debug(`[Normalize] tool=${tool} field=${field} from=${sanitizeForLog(from)} to=${sanitizeForLog(to)}`);
  }
}

/**
 * The \`\`\`sql fence opening at `openIndex`, tolerant of a one-line fence and of a closing
 * marker sharing a line with the last line of code. `undefined` when no marker opens there or it
 * never closes.
 */
export function sqlFenceAt(text: string, openIndex: number): string | undefined {
  const rest = text.slice(openIndex);
  if (!/^```sql/i.test(rest)) return undefined;
  let close = rest.indexOf('```', '```sql'.length);
  // An inline marker in a quoted SQL value or comment belongs to the code.
  let mask: Uint8Array | undefined;
  while (close >= 0 && rest[close - 1] !== '\n') {
    mask ??= sqlCommentMask(rest, { markLiterals: true });
    if (mask[close] === SQL_CODE) break;
    close = rest.indexOf('```', close + 3);
  }
  // A following language opener cannot close this SQL block or turn intervening prose into SQL.
  if (close === -1) return undefined;
  // A marker on the opening line closes it: a language opener starts a line of its own.
  if (!rest.slice(0, close).includes('\n')) return rest.slice(0, close + 3);
  const suffix = rest.slice(close + 3);
  const spacedOpener = /^[ \t]+[a-z][\w.+-]*(?:[ \t]+S\d+)?[ \t]*(?:\r?\n|$)/i.test(suffix);
  if (/^[a-z]/i.test(suffix) || spacedOpener) return undefined;
  return rest.slice(0, close + 3);
}

/** The report also permits SQL fences that start or end mid-line, including in lists and quotes. */
function closedFence(text: string): string {
  const sql = [...text.matchAll(/(?<!`)```sql/gi)].at(-1);
  // Start at the SQL marker even inside prose. Let Markdown consume the whole block first,
  // since backticks in a SQL literal can also look like the report's inline closing marker.
  const block = marked.lexer(sql ? text.slice(sql.index) : text).at(-1);
  if (block?.type !== 'code' || sqlFenceAt(block.raw, 0)) return text;
  const opener = /^ {0,3}(`{3,})/.exec(block.raw)?.[1];
  const closer = /\n {0,3}(`{3,})[ \t]*\n?$/.exec(block.raw)?.[1];
  return opener && !closer?.startsWith(opener)
    ? `${text}${text.endsWith('\n') ? '' : '\n'}${opener}` : text;
}

/**
 * The one normalization of an unclosed final code fence in the authored texts of a `present_result`
 * call (`title`, `intro`, `closing`, `sections[].text`), before validation: the text gains one
 * closing marker line and is otherwise unchanged, so the model owes no repair and loses no
 * paragraph. A fence the closing marker does not make well formed (another language opener inside
 * an SQL block) stays for the evidence check to reject. `input` is never mutated.
 *
 * @returns The input (the same object when nothing was closed) and the dot-paths of the texts
 *   closed.
 */
export function closeUnclosedFences<T>(input: T): { readonly input: T; readonly closed: string[] } {
  if (!isRecord(input)) return { input, closed: [] };
  const closed: string[] = [];
  const close = (value: unknown, path: string): unknown => {
    if (typeof value !== 'string') return value;
    const text = closedFence(value);
    if (text !== value) closed.push(path);
    return text;
  };
  const fields = Object.fromEntries((['title', 'intro', 'closing'] as const).flatMap(key => (key in input ? [[key, close(input[key], key)]] : [])));
  const sections = Array.isArray(input.sections)
    ? input.sections.map((section: unknown, at) => (isRecord(section) && 'text' in section ? { ...section, text: close(section.text, `sections.${at}.text`) } : section))
    : input.sections;
  return closed.length === 0 ? { input, closed } : { input: { ...input, ...fields, ...('sections' in input ? { sections } : {}) } as T, closed };
}

/**
 * One pre-parse boundary normalization for `submit_findings` payloads before strict BB/CT Zod
 * validation:
 * - Resolves `prune_neighbors[].id` and `questions[].nodeId` against `nodeMap`.
 * - Canonicalizes `column_flow` ids and column names (`out_col`, `writes_to.node`,
 *   `returns_to.node`, `returns_to.col`, `upstream_columns[].node`) to the single served spelling
 *   they denote in `hop`.
 *
 * Deliberately narrow: canonicalizes bracket/delimiter encodings (and letter case only under a
 * case-insensitive source), never mutates `rawInput`, never removes unknown fields, and never
 * coerces invalid types into acceptance. Anything ambiguous or non-matching stays as sent so the
 * strict parse names it.
 *
 * @returns The cloned input (or original value if non-object) and field-level normalization events.
 */
export function normalizeSubmitFindingsInput(
  rawInput: unknown,
  options: SubmitFindingsNormalizationOptions,
): SubmitFindingsNormalizationResult {
  const normalizations: IdNormalization[] = [];
  if (!isRecord(rawInput)) return { input: rawInput, normalizations };

  const cs = options.identifierCaseSensitive ?? false;
  const input: Record<string, unknown> = { ...rawInput };
  const note = (field: string, from: string, to: string): void => {
    if (from !== to) normalizations.push({ field, from, to });
  };

  if (options.nodeMap) {
    const resolved = normalizeNodeIds(rawInput, ['prune_neighbors.*.id', 'questions.*.nodeId'], options.nodeMap, cs);
    Object.assign(input, resolved.input);
    normalizations.push(...resolved.normalizations);
  }

  if (options.hop && Array.isArray(rawInput.column_flow)) {
    const hop = options.hop;
    const nodeDenotes = (raw: string, id: string): boolean => resolveModelNodeId(raw, new Map([[id, null]]), cs) === id;
    const columnDenotes = (raw: string, col: string): boolean => normalizeColName(raw, cs) === normalizeColName(col, cs);
    const served = (...lists: Array<readonly string[] | undefined>): string[] => [...new Set(lists.flatMap(list => list ?? []))];
    const withKey = (object: Record<string, unknown>, key: string, set: readonly string[], denotes: (raw: string, value: string) => boolean, path: string): Record<string, unknown> => {
      const value = object[key];
      if (typeof value !== 'string' || set.length === 0 || set.includes(value)) return object;
      const meant = set.filter(candidate => denotes(value, candidate));
      if (meant.length !== 1) return object;
      note(`${path}.${key}`, value, meant[0]!);
      return { ...object, [key]: meant[0] };
    };
    const eachEntry = (value: unknown, path: string, edit: (entry: Record<string, unknown>, at: string) => Record<string, unknown>): unknown =>
      Array.isArray(value) ? value.map((entry, index) => (isRecord(entry) ? edit(entry, `${path}.${index}`) : entry)) : value;

    const targets = hop.returnTargets ?? [];
    const outCols = targets.length ? served(targets.map(target => target.col)) : served(hop.outCols ?? undefined);
    input.column_flow = eachEntry(rawInput.column_flow, 'column_flow', (flow, at) => {
      const entry = withKey(flow, 'out_col', outCols, columnDenotes, at);
      const nested = (key: string, edit: (object: Record<string, unknown>, path: string) => Record<string, unknown>) =>
        isRecord(entry[key]) ? { [key]: edit(entry[key], `${at}.${key}`) } : {};
      return {
        ...entry,
        ...nested('writes_to', (object, path) => withKey(object, 'node', served(hop.writesToNodeIds), nodeDenotes, path)),
        ...nested('returns_to', (object, path) => withKey(withKey(object, 'node', served(targets.map(target => target.node)), nodeDenotes, path), 'col', outCols, columnDenotes, path)),
        ...(Array.isArray(entry.upstream_columns) ? { upstream_columns: eachEntry(entry.upstream_columns, `${at}.upstream_columns`, (ref, refAt) => withKey(ref, 'node', served(hop.columnSourceNodeIds), nodeDenotes, refAt)) } : {}),
      };
    });
  }

  return { input, normalizations };
}

/** Catalog facts {@link normalizeSearchQueryInput} uses to confirm a reading of a dotted name. */
export interface SearchQueryCatalog {
  /** Canonical node id to node. */
  readonly nodeMap: Map<string, { name: string; schema: string; columns?: readonly { name: string }[] }>;
  /** Schema names of the model. */
  readonly schemas: readonly string[];
  /** Proven source policy; missing/false compares names case-insensitively. */
  readonly identifierCaseSensitive?: boolean;
}

/**
 * Normalizes a free-form `lineage_search_objects.query` string. Accepts id-like forms the AI may
 * emit (`[dbo].[FactSales]`, `dbo.FactSales`, `[db].[dbo].[FactSales]`) and extracts `query` (the
 * object token, `FactSales`) and an optional `schemaHint` (`dbo`) usable as a schema filter. Parts
 * are split and undelimited by {@link splitSqlName} and {@link stripBrackets}, so a dot or escaped
 * `]]` inside a bracketed or quoted part stays in the name. With more than three parts it returns
 * the trimmed input and no schema hint.
 *
 * With `catalog`, a dotted name the catalog confirms as a column reference reads as one: three
 * parts `schema.object.column` when `schema.object` is an object, two parts `object.column` when
 * the first part is no schema and the object has that column. The column token is dropped like the
 * `db` token; the object is searched (an object that is also a schema name wins,
 * deterministically). Several schemas holding that object and column leave the schema out. Anything
 * the catalog does not confirm keeps the reading above.
 */
export function normalizeSearchQueryInput(raw: string, catalog?: SearchQueryCatalog): { query: string; schemaHint?: string } {
  const input = (raw ?? '').trim();
  if (!input) return { query: '' };

  const parts = splitSqlName(input).map(p => stripBrackets(p.trim()).trim()).filter(Boolean);
  const caseSensitive = catalog?.identifierCaseSensitive ?? false;
  const same = (a: string, b: string): boolean => schemaKey(a, caseSensitive) === schemaKey(b, caseSensitive);

  if (parts.length === 1) return { query: parts[0] };
  if (parts.length === 2) {
    const [first, second] = parts;
    if (catalog && !catalog.schemas.some(schema => same(schema, first))) {
      const owners = [...catalog.nodeMap.values()].filter(n => same(n.name, first) && n.columns?.some(c => same(c.name, second)));
      if (owners.length > 0) {
        const schemas = new Set(owners.map(n => n.schema));
        return schemas.size === 1 ? { query: owners[0].name, schemaHint: owners[0].schema } : { query: owners[0].name };
      }
    }
    return { query: second, schemaHint: first };
  }
  if (parts.length === 3) {
    const object = catalog && catalog.nodeMap.get(resolveModelNodeId(`${quoteIdentifier(parts[0])}.${quoteIdentifier(parts[1])}`, catalog.nodeMap, caseSensitive) ?? '');
    return object ? { query: object.name, schemaHint: object.schema } : { query: parts[2], schemaHint: parts[1] };
  }

  return { query: input };
}

/** Result of coercing one tool-argument payload. */
export interface StringifiedArgumentsResult {
  /** The payload with every stringified structure decoded; the input object if nothing changed. */
  readonly value: unknown;
  /** Dotted paths that were decoded. */
  readonly paths: string[];
}

function declaredTypes(schema: JsonSchemaShape | undefined): Set<string> {
  return new Set(schemaBranches(schema).flatMap((node) => (node.type === undefined ? [] : [node.type].flat())));
}

/** Parses a JSON text with the platform parser; `undefined` when the text is not valid JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Characters quoted before and after a located character. */
const WINDOW_BEFORE = 20;
export const WINDOW_AFTER = 14;

/**
 * The short window around one character of a text, in its canonical JSON escape (a TAB shows as
 * `\t`, a line break as `\n`, a backslash as `\\`): the offender is invisible or uncountable to a
 * model, so the rejection quotes it by its neighbours, never more than the window.
 *
 * @param chars - The text as code points.
 * @param index - Offset of the located character in `chars`.
 * @returns The quoted window, with an ellipsis where the text goes on.
 */
export function quotedWindow(chars: readonly string[], index: number): string {
  const from = Math.max(0, index - WINDOW_BEFORE);
  const to = Math.min(chars.length, index + 1 + WINDOW_AFTER);
  const context = JSON.stringify(chars.slice(from, to).join('')).slice(1, -1);
  return `"${from > 0 ? '…' : ''}${context}${to < chars.length ? '…' : ''}"`;
}

const JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);
/**
 * What may follow a closed string: a separator, a closer, or the next key or value when a comma is
 * missing.
 */
const AFTER_STRING = new Set([',', ':', '}', ']', '"', '{', '[']);

/**
 * Locates the first fault of a text that opens an object or array but is not valid JSON, for the
 * reason of a rejection (the text itself is never completed or repaired): the text ends before the
 * value closes, a closing bracket follows its end, a raw line break sits inside a string, a
 * backslash escape is invalid, or an unescaped `"` closes a string early (other text follows it).
 * Any other fault is not located.
 *
 * @returns The fault kind with its character position, window and the edit that removes it, or
 *   `undefined` for valid JSON or an unlocated fault.
 */
export function locateJsonTextFault(text: string): string | undefined {
  if (parseJson(text) !== undefined) return undefined;
  const chars = [...text];
  const closers: string[] = [];
  let inString = false;
  let ended = false;
  const noun = text.trimStart().startsWith('[') ? 'array' : 'object';
  const at = (kind: string, index: number, edit: string): string => `${kind} at character ${index + 1} of ${chars.length} (${quotedWindow(chars, index)}): ${edit}`;
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (inString) {
      if (char === '\\') {
        if (!JSON_ESCAPES.has(chars[index + 1] ?? '')) return at('an invalid backslash escape', index, 'write \\\\');
        index++;
      } else if (char === '"') {
        inString = false;
        let next = index + 1;
        while (JSON_WHITESPACE.has(chars[next] ?? '')) next++;
        if (next < chars.length && !AFTER_STRING.has(chars[next])) return at('an unescaped `"` inside a string', index, 'write \\"');
      } else if (char === '\n' || char === '\r') return at('a raw line break inside a string', index, 'write \\n');
      else if (char < ' ') return undefined;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      if (ended) return undefined;
      closers.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      if (ended) return at(`an extra "${char}" after the end of the ${noun}`, index, 'remove it');
      if (closers.pop() !== char) return undefined;
      ended = closers.length === 0;
    }
  }
  // Text cut inside a string asks for the rest of the sentence first: a bare closer would keep the
  // cut sentence.
  return closers.length > 0
    ? at(`the text ends before the ${noun} closes`, chars.length - 1, `${inString ? 'finish the cut string, then add `"' : 'add `'}${closers.reverse().join('')}\` at the end`)
    : undefined;
}

function coerce(value: unknown, schema: JsonSchemaShape | undefined, path: string, paths: string[]): unknown {
  const types = declaredTypes(schema);
  if (typeof value === 'string' && !types.has('string') && (types.has('array') || types.has('object'))) {
    const decoded: unknown = parseJson(value);
    if (
      (Array.isArray(decoded) && types.has('array')) ||
      (isRecord(decoded) && types.has('object')) ||
      (decoded === null && value.trim() === 'null' && types.has('null'))
    ) {
      paths.push(path);
      return coerce(decoded, schema, path, paths);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const items = schemaBranches(schema).find((node) => node.items)?.items;
    return items ? value.map((item, index) => coerce(item, items, `${path}.${index}`, paths)) : value;
  }
  if (isRecord(value)) {
    const properties = schemaBranches(schema).flatMap((node) => Object.entries(node.properties ?? {}));
    if (properties.length === 0) return value;
    const declared = new Map<string, JsonSchemaShape>();
    for (const [key, node] of properties) if (!declared.has(key)) declared.set(key, node);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      coerce(child, declared.get(key), path ? `${path}.${key}` : key, paths),
    ]));
  }
  return value;
}

/**
 * Decodes JSON-string values where the tool's JSON Schema declares an array or object (or `null`
 * beside one). Some model servers return such an argument as a JSON string
 * (`"targetColumns": "[\"A\"]"`); the product cannot know which server it talks to, so the decode
 * (`JSON.parse`) runs once at the model boundary for every tool and model, driven by the declared
 * schema alone. Text
 * that is not valid JSON (cut off, or with raw line breaks inside a string) is never completed or
 * repaired: it stays a string and fails schema validation at its field. The caller logs
 * {@link StringifiedArgumentsResult.paths}.
 *
 * @returns The coerced payload and the paths decoded.
 */
export function coerceStringifiedArguments(input: unknown, jsonSchema: unknown): StringifiedArgumentsResult {
  const paths: string[] = [];
  const value = coerce(input, jsonSchema as JsonSchemaShape, '', paths);
  return { value: paths.length > 0 ? value : input, paths };
}
