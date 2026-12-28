/**
 * Deterministic boundary normalization for AI-controlled fields, shared by tool handlers,
 * state-machine init and prompt rendering.
 */
import { marked } from 'marked';
import type { z } from 'zod';
import { SQL_CODE, sqlCommentMask } from '../../engine/shared/sqlSpans';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { normalizeColName, quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../utils/sql';
import { isRecord } from '../../utils/isRecord';
import { sanitizeForLog } from '../../utils/log';
import { inputBranches, inputType, listBranch, schemaAt } from '../tools/zodInputShape';
import type { SubmitFindingsHopColumns } from '../tools/toolSchemas';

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
 * Canonicalizes model-spelled node ids at `idPaths` (a `*` segment walks array entries) before
 * validation. Only the spelling changes: an unresolved id stays as sent so validation names it,
 * and `input` is never mutated.
 *
 * @param identifierCaseSensitive - Proven source policy; false keeps case-insensitive lookup.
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
 * The SQL code fence opening at `openIndex`, tolerant of a one-line fence and of a closing marker
 * sharing a line with the last line of code. `undefined` when none opens there or it never closes.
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

/** Reports may open or close SQL fences mid-line (lists, quotes). */
function closedFence(text: string): string {
  const sql = [...text.matchAll(/(?<!`)```sql/gi)].at(-1);
  // Start at the SQL marker even inside prose. Let Markdown consume the whole block first,
  // since backticks in a SQL literal can also look like the report's inline closing marker.
  const block = marked.lexer(sql ? text.slice(sql.index) : text).at(-1);
  if (block?.type !== 'code' || sqlFenceAt(block.raw, 0)) return text;
  const opener = /^ {0,3}(`{3,})/.exec(block.raw)?.[1];
  const closer = /\n {0,3}(`{3,})[ \t]*\n?$/.exec(block.raw)?.[1];
  if (!opener || closer?.startsWith(opener)) return text;
  const headerEnd = block.raw.indexOf('\n');
  const info = (headerEnd === -1 ? block.raw : block.raw.slice(0, headerEnd)).replace(/^ {0,3}`+/, '');
  const body = headerEnd === -1 ? '' : block.raw.slice(headerEnd + 1);
  // Never auto-close an evidence-reference opener carrying body text or a block containing
  // blank-line-separated prose, so trailing prose is rejected rather than swallowed into SQL.
  if (/(?:^|\s)S\d+(?:\s|$)/.test(info) && body.trim().length > 0) return text;
  if (headerEnd !== -1 && /\r?\n[ \t]*\r?\n[ \t]*\S/.test(block.raw.slice(headerEnd))) return text;
  return `${text}${text.endsWith('\n') ? '' : '\n'}${opener}`;
}

/**
 * Closes an unclosed final code fence in the authored `present_result` texts before validation,
 * so the model owes no repair. A fence the closing marker does not make well formed stays for the
 * evidence check to reject. `input` is never mutated.
 *
 * @returns The input (the same object when nothing was closed) and the dot-paths closed.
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
 * Pre-parse boundary normalization of `submit_findings` before strict Zod validation: resolves
 * `prune_neighbors[].id` and `questions[].nodeId` against `nodeMap`, and canonicalizes
 * `column_flow` ids and column names to the served spelling in `hop`. Deliberately narrow: never
 * mutates `rawInput`, removes fields or coerces types. Anything ambiguous stays as sent so the
 * strict parse names it.
 *
 * @returns The cloned input (original if non-object) and field-level normalization events.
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
    const candidateMaps = new Map<string, Map<string, null>>();
    const singleMap = (id: string): Map<string, null> => {
      let map = candidateMaps.get(id);
      if (!map) { map = new Map([[id, null]]); candidateMaps.set(id, map); }
      return map;
    };
    const nodeDenotes = (raw: string, id: string): boolean => resolveModelNodeId(raw, singleMap(id), cs) === id;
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
    const writesToNodes = served(hop.writesToNodeIds);
    const returnTargetNodes = served(targets.map(target => target.node));
    const columnSourceNodes = served(hop.columnSourceNodeIds);
    input.column_flow = eachEntry(rawInput.column_flow, 'column_flow', (flow, at) => {
      const entry = withKey(flow, 'out_col', outCols, columnDenotes, at);
      const nested = (key: string, edit: (object: Record<string, unknown>, path: string) => Record<string, unknown>) =>
        isRecord(entry[key]) ? { [key]: edit(entry[key], `${at}.${key}`) } : {};
      return {
        ...entry,
        ...nested('writes_to', (object, path) => withKey(object, 'node', writesToNodes, nodeDenotes, path)),
        ...nested('returns_to', (object, path) => withKey(withKey(object, 'node', returnTargetNodes, nodeDenotes, path), 'col', outCols, columnDenotes, path)),
        ...(Array.isArray(entry.upstream_columns) ? { upstream_columns: eachEntry(entry.upstream_columns, `${at}.upstream_columns`, (ref, refAt) => withKey(ref, 'node', columnSourceNodes, nodeDenotes, refAt)) } : {}),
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
 * Normalizes a free-form `lineage_search_objects.query`: `[db].[dbo].[FactSales]` yields `query`
 * (`FactSales`) and an optional `schemaHint` (`dbo`). Parts are split by {@link splitSqlName} and
 * {@link stripBrackets}, so a dot inside a quoted part stays in the name. More than three parts
 * returns the trimmed input. With `catalog`, a dotted name the catalog confirms as
 * `object.column` or `schema.object.column` drops the column token; an unconfirmed name keeps
 * the reading above. Several schemas holding the object leave the schema out.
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

/** Parses a JSON text with the platform parser; `undefined` when the text is not valid JSON. */
export function parseJson(text: string, onFault?: (error: unknown) => void): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    onFault?.(error);
    return undefined;
  }
}

/** Characters quoted before and after a located character. */
const WINDOW_BEFORE = 20;
export const WINDOW_AFTER = 14;

/**
 * The short JSON-escaped window around one character, so an invisible offender is quoted by its
 * neighbours. @returns The quoted window; an ellipsis marks text beyond it.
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
 * Locates the first fault of a text that opens an object or array but is not valid JSON, for a
 * rejection reason. The text is never completed or repaired.
 * @returns The fault kind, position, window and fix; `undefined` for valid JSON.
 */
function locateJsonTextFault(text: string): string | undefined {
  let fault: string | undefined;
  parseJson(text, error => { fault = formatJsonTextFault(error, text); });
  return fault;
}

const JSON_LITERALS: Readonly<Record<string, string>> = { t: 'true', f: 'false', n: 'null' };

/**
 * Finds the first offset where a text that failed `JSON.parse` leaves the JSON grammar, without
 * reading the engine's error message, which differs per engine. `afterValue` marks a fault where a
 * `,` or a closer was due. @returns The UTF-16 offset; the text length where the text ends early;
 * -1 where a value was due and the character cannot continue one (not located).
 */
function firstJsonFault(text: string): { offset: number; afterValue: boolean } {
  const closers: string[] = [];
  let state: 'value' | 'key' | 'after' = 'value';
  let index = 0;
  const skip = (): void => { while (JSON_WHITESPACE.has(text[index] ?? '')) index++; };
  const digits = (): boolean => {
    const start = index;
    while (/\d/.test(text[index] ?? '')) index++;
    return index > start;
  };
  // Moves past a number or literal; `false` leaves `index` at the offending character.
  const scalar = (): boolean => {
    const word = JSON_LITERALS[text[index] ?? ''];
    if (word) {
      for (const letter of word) {
        if (text[index] !== letter) return false;
        index++;
      }
      return true;
    }
    if (text[index] === '-') index++;
    if (text[index] === '0') index++;
    else if (!digits()) return false;
    if (text[index] === '.') {
      index++;
      if (!digits()) return false;
    }
    if (text[index] === 'e' || text[index] === 'E') {
      index++;
      if (text[index] === '+' || text[index] === '-') index++;
      if (!digits()) return false;
    }
    return true;
  };
  // Moves past the string opened at `index`; @returns the fault offset, -1 for a closed string.
  const string = (): number => {
    for (index++; index < text.length; index++) {
      const char = text[index];
      if (char === '"') {
        index++;
        return -1;
      }
      if (char < ' ') return index;
      if (char !== '\\') continue;
      index++;
      if (text[index] === 'u') {
        for (let digit = 1; digit <= 4; digit++) if (!/[\da-f]/i.test(text[index + digit] ?? '')) return Math.min(index + digit, text.length);
        index += 4;
      } else if (!JSON_ESCAPES.has(text[index] ?? '')) return Math.min(index, text.length);
    }
    return text.length;
  };
  const fault = (afterValue = false): { offset: number; afterValue: boolean } => ({ offset: Math.min(index, text.length), afterValue });
  for (;;) {
    skip();
    const char = text[index];
    if (state === 'after') {
      const closer = closers[closers.length - 1];
      if (closer === undefined) return fault();
      if (char === ',') state = closer === '}' ? 'key' : 'value';
      else if (char === closer) closers.pop();
      else return fault(true);
      index++;
    } else if (state === 'key') {
      if (char !== '"') return fault();
      const bad = string();
      if (bad >= 0) return { offset: bad, afterValue: false };
      skip();
      if (text[index] !== ':') return fault();
      index++;
      state = 'value';
    } else if (char === '"') {
      const bad = string();
      if (bad >= 0) return { offset: bad, afterValue: false };
      state = 'after';
    } else if (char === '{' || char === '[') {
      const closer = char === '{' ? '}' : ']';
      index++;
      skip();
      if (text[index] === closer) {
        index++;
        state = 'after';
      } else {
        closers.push(closer);
        state = char === '{' ? 'key' : 'value';
      }
    } else {
      const numeric = /[\d-]/.test(char ?? '');
      if (!scalar()) return numeric || /[\d"-]/.test(text[index] ?? '') || index >= text.length ? fault() : { offset: -1, afterValue: false };
      state = 'after';
    }
  }
}

function formatJsonTextFault(error: unknown, text: string): string {
  // V8 gives an absolute UTF-16 position for grammar errors. Some token errors and Safari give
  // no absolute location, so retain the text-based fallback for those diagnostics.
  const message = error instanceof SyntaxError ? error.message : '';
  const position = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  const nativeOffset = position ? Number(position[1]) : -1;
  const { offset, afterValue } = nativeOffset >= 0 && nativeOffset <= text.length
    ? { offset: nativeOffset, afterValue: message.startsWith("Expected ','") }
    : firstJsonFault(text);
  if (offset < 0) return '';
  const fault = [...text.slice(0, offset)].length;
  const chars = [...text];
  const closers: string[] = [];
  let inString = false;
  let ended = false;
  const noun = text.trimStart().startsWith('[') ? 'array' : 'object';
  const at = (kind: string, index: number, edit: string): string => `${kind} at character ${index + 1} of ${chars.length} (${quotedWindow(chars, index)}): ${edit}`;
  const where = `at character ${Math.min(fault + 1, chars.length)} of ${chars.length} (${quotedWindow(chars, Math.min(fault, chars.length - 1))})`;
  for (let index = 0; index < chars.length && index <= fault; index++) {
    const char = chars[index];
    if (inString) {
      if (char === '\\') {
        if (index + 1 === fault && fault < chars.length && !JSON_ESCAPES.has(chars[index + 1] ?? '')) return at('an invalid backslash escape', index, 'write \\\\');
        index++;
      } else if (char === '"') {
        inString = false;
        let next = index + 1;
        while (JSON_WHITESPACE.has(chars[next] ?? '')) next++;
        if (afterValue && next === fault && /[a-z]/i.test(chars[next] ?? '') && !/^(?:true|false|null)(?=[\s,}\]]|$)/.test(chars.slice(next, next + 6).join(''))) return at('an unescaped `"` inside a string', index, 'write \\"');
      } else if (index === fault && (char === '\n' || char === '\r')) return at('a raw line break inside a string', index, 'write \\n');
      else if (char < ' ') return where;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      if (ended) return where;
      closers.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      if (ended && index === fault) return at(`an extra "${char}" after the end of the ${noun}`, index, 'remove it');
      if (closers.pop() !== char) return where;
      ended = closers.length === 0;
    }
  }
  // Text cut inside a string asks for the rest of the sentence first: a bare closer would keep the
  // cut sentence.
  return fault === chars.length && closers.length > 0
    ? at(`the text ends before the ${noun} closes`, chars.length - 1, `${inString ? 'finish the cut string, then add `"' : 'add `'}${closers.reverse().join('')}\` at the end`)
    : where;
}

interface ParsedText {
  readonly text: string;
  readonly fault: string | undefined;
}

// Diagnostics expire with their payload. Paths distinguish fields with identical text.
const parsedTextByPayload = new WeakMap<object, Map<string, ParsedText>>();

/** Reuses the boundary parser's result for an unchanged field, else parses once. */
export function structuredTextFault(input: unknown, path: string, text: string): string | undefined {
  const parsed = typeof input === 'object' && input !== null ? parsedTextByPayload.get(input)?.get(path) : undefined;
  return parsed?.text === text ? parsed.fault : locateJsonTextFault(text);
}

function coerce(value: unknown, schema: z.ZodType | undefined, path: string, paths: string[], parsedTexts: Map<string, ParsedText>): unknown {
  if (!schema) return value;
  if (typeof value === 'string') {
    const types = new Set([...inputBranches(schema)].map(inputType));
    if (types.has('string') || (!types.has('array') && !types.has('object'))) return value;
    let fault: string | undefined;
    const decoded = parseJson(value, error => { fault = formatJsonTextFault(error, value); });
    if (
      (Array.isArray(decoded) && types.has('array')) ||
      (isRecord(decoded) && types.has('object')) ||
      (decoded === null && value.trim() === 'null' && types.has('null'))
    ) {
      paths.push(path);
      return coerce(decoded, schema, path, paths, parsedTexts);
    }
    parsedTexts.set(path, { text: value, fault });
    return value;
  }
  if (Array.isArray(value)) {
    const items = listBranch(schema)?.element;
    return items ? value.map((item, index) => coerce(item, items, path ? `${path}.${index}` : String(index), paths, parsedTexts)) : value;
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      coerce(child, schemaAt(schema, [key]), path ? `${path}.${key}` : key, paths, parsedTexts),
    ]));
  }
  return value;
}

/**
 * Decodes JSON-string values where the declared schema expects an array or object (or `null`
 * beside one). Some model servers send such arguments as JSON text, and the product cannot tell
 * which server it talks to, so the decode runs for every tool and model. Invalid JSON is never
 * repaired: it stays a string and fails at its field. The caller logs
 * {@link StringifiedArgumentsResult.paths}.
 *
 * @returns The coerced payload and the paths decoded.
 */
export function coerceStringifiedArguments(input: unknown, schema: z.ZodType): StringifiedArgumentsResult {
  const paths: string[] = [];
  const parsedTexts = new Map<string, ParsedText>();
  const value = coerce(input, schema, '', paths, parsedTexts);
  const payload = paths.length > 0 ? value : input;
  if (typeof payload === 'object' && payload !== null && parsedTexts.size > 0) parsedTextByPayload.set(payload, parsedTexts);
  return { value: payload, paths };
}
