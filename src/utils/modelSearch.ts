import type { ObjectType, ColumnDef } from '../engine/types';
import { SQL_CODE, sqlCommentMask } from '../engine/shared/sqlSpans';

/** Node fields required by catalog, DDL, and column search. */
export interface SearchableNode {
  /** `schema.object`. */
  id: string;
  name: string;
  schema: string;
  type: ObjectType;
  /** Secondary type for external references. */
  externalType?: string;
  /** Raw SQL definition or body script. */
  bodyScript?: string;
  columns?: ColumnDef[];
}

/** A match inside a DDL body script or column list. */
interface DdlMatch {
  node: SearchableNode;
  snippet: string;
}

/**
 * One match in a body script, shaped like a grep result. A body with several matches yields one
 * entry per match; `snippet` adds the context lines around `line`/`text`.
 */
interface BodyMatch extends DdlMatch {
  /** 1-based line number of the match within the body script. */
  line: number;
  /** The matching line, right-trimmed. */
  text: string;
  /**
   * Always `true` when present: the match sits inside a SQL comment. Omitted for executable
   * matches, and never a filter, since a comment can carry the answer.
   */
  commented?: true;
  /**
   * Innermost `IF`/`WHILE` condition whose `BEGIN…END` block (or single ungrouped statement)
   * contains the matched line; omitted outside such a block.
   *
   * Restores the controlling condition that the short context window usually cuts off. `CASE`,
   * `WHERE` guards and `GOTO` flow are not expressed.
   */
  enclosingPredicate?: string;
}

/** Default context lines around a match in {@link scanBodyMatches}. */
const DEFAULT_SNIPPET_CONTEXT_LINES = 2;

/**
 * Prefix of a snippet line whose non-whitespace characters all sit inside a comment. `commented`
 * covers only the matched line, so context lines get their own marker.
 */
const DEAD_LINE_PREFIX = '--';

/**
 * Outcome of compiling a regex's syntax without executing it; execution belongs in the isolated AI
 * search worker.
 */
type SearchRegexResult =
  /** The pattern compiled; execution must be isolated for untrusted input. */
  | { ok: true; regex: RegExp }
  /** The pattern is not valid JavaScript regex syntax; `error` is what V8 raised. */
  | { ok: false; reason: 'syntax'; error: SyntaxError };

/** Syntax refusal accepted by repair hints; execution deadlines belong to the search worker. */
type SearchRegexRejection = Extract<SearchRegexResult, { ok: false }>;

/**
 * Longest body line served as result text. Without `shape.lineCap` (grep's contract), a longer
 * matching line yields an {@link OversizedLineHit} locator instead of a row, never a cut excerpt.
 */
export const SEARCH_LINE_MAX_CHARS = 1000;

/** Locator for a matching body line longer than {@link SEARCH_LINE_MAX_CHARS}. */
interface OversizedLineHit {
  /** 1-based line number in the body. */
  readonly line: number;
  /** Length of the line in characters. */
  readonly length: number;
  /** 0-based offset of the first match within the line. */
  readonly match_offset: number;
}

/** Flags every search regex compiles with: grep's contract — case-insensitive, `^`/`$` per line. */
const SEARCH_REGEX_FLAGS = 'im';

/**
 * Strips a leading `(?i)`, `(?m)` or `(?im)`, which are no-ops since {@link SEARCH_REGEX_FLAGS} is
 * always in force. Other flags and scoped `(?i:...)` pass through. A group that is the whole
 * pattern stays, so the syntax rejection reports it.
 */
function stripRedundantInlineFlags(pattern: string): string | null {
  const match = /^\(\?([im]+)\)/.exec(pattern);
  if (!match) return null;
  const rest = pattern.slice(match[0].length);
  return rest.length > 0 ? rest : null;
}

/**
 * Compiles a pattern with grep's flags. Never executes the pattern (untrusted input runs in the
 * isolated search worker). A redundant leading inline-flag group is stripped and reported to
 * `onNormalize`.
 */
export function compileSearchRegex(pattern: string, onNormalize?: (msg: string) => void): SearchRegexResult {
  const stripped = stripRedundantInlineFlags(pattern);
  const effectivePattern = stripped ?? pattern;
  if (stripped !== null) {
    onNormalize?.(`compileSearchRegex: stripped redundant inline flag group (flags "${SEARCH_REGEX_FLAGS}" are already in force) — pattern="${pattern}" -> "${stripped}"`);
  }
  let regex: RegExp;
  try {
    regex = new RegExp(effectivePattern, SEARCH_REGEX_FLAGS);
  } catch (err) {
    return { ok: false, reason: 'syntax', error: err instanceof SyntaxError ? err : new SyntaxError(String(err)) };
  }
  return { ok: true, regex };
}

/** Advice for a pattern {@link compileSearchRegex} refused, keyed on V8's message text. */
export function regexRejectHint(pattern: string, rejection: SearchRegexRejection): string {
  const message = rejection.error.message;
  if (/\(\?P</.test(pattern) && message.includes('Invalid group')) {
    return 'Rename the named group from "(?P<name>...)" to "(?<name>...)" — that is the JavaScript syntax.';
  }
  if (/\(\?#/.test(pattern) && message.includes('Invalid group')) {
    return 'Remove the "(?#...)" comment group — JavaScript regular expressions do not support inline comments.';
  }
  if (/\(\?[a-zA-Z-]+[):]/.test(pattern) && message.includes('Invalid group')) {
    return 'Remove the inline flag group (e.g. "(?s)") — matching is already case-insensitive with ^ and $ per line, and JavaScript regular expressions do not support inline flags.';
  }
  if (message.includes('Invalid group')) {
    return 'Remove or correct the unsupported "(?...)" group syntax — JavaScript does not recognize it.';
  }
  if (message.includes('Unterminated group')) {
    return 'Add the missing closing ")" — a "(" (or "(?<name>") was opened but never closed.';
  }
  if (message.includes("Unmatched ')'")) {
    return 'Remove the extra ")" or add the "(" it is meant to close.';
  }
  if (message.includes('Unterminated character class')) {
    return 'Add the missing closing "]" to the character class.';
  }
  if (message.includes('Range out of order in character class')) {
    return 'Reorder the character class range so the lower bound comes first (e.g. "[a-z]", not "[z-a]").';
  }
  if (message.includes('Duplicate capture group name')) {
    return 'Rename one of the duplicate "(?<name>...)" groups — each group name must be unique.';
  }
  if (message.includes('numbers out of order in {} quantifier')) {
    return 'Reorder the quantifier bounds so the minimum comes first (e.g. "{1,2}", not "{2,1}").';
  }
  if (message.includes('Nothing to repeat')) {
    return 'Remove or reposition the quantifier (*, +, ?, or {}) — it has nothing before it to repeat.';
  }
  if (message.includes('at end of pattern')) {
    return 'Remove the trailing "\\" or complete the escape sequence it starts.';
  }
  return `Fix the pattern: ${message.replace(/^Invalid regular expression: .*?: /, '')}.`;
}

/**
 * Searches the flat node catalog by object name, ranked; `limit` defaults to 20.
 * Names that START with the query rank before names that merely contain it.
 */
export function searchCatalog(
  nodes: SearchableNode[],
  query: string,
  limit = 20,
): SearchableNode[] {
  if (query.length < 1) return [];

  const lower = query.toLowerCase();
  const matches = nodes
    .map(n => ({ node: n, nameLower: n.name.toLowerCase(), idLower: n.id.toLowerCase() }))
    .filter(m => m.nameLower.includes(lower) || m.idLower.includes(lower));

  matches.sort((a, b) => {
    const aStarts = a.nameLower.startsWith(lower) || a.idLower.startsWith(lower);
    const bStarts = b.nameLower.startsWith(lower) || b.idLower.startsWith(lower);
    if (aStarts && !bStarts) return -1;
    if (!aStarts && bStarts) return 1;
    return a.node.name.localeCompare(b.node.name);
  });

  return matches.slice(0, limit).map(m => m.node);
}

/** DDL search result, including whole-line locators and counts. */
export interface BodyScanResult {
  matches: BodyMatch[];
  total: number;
  objects: number;
  oversized: { node: SearchableNode; lines: OversizedLineHit[] }[];
}

/** Row shape for a body scan. Omitted, the contract is grep's: every match, no truncation. */
export interface BodyScanShape {
  /** Context lines around a match; defaults to {@link DEFAULT_SNIPPET_CONTEXT_LINES}. */
  contextLines?: number;
  /** One row per object, its first match; counts then count objects, not lines. */
  firstPerObject?: boolean;
  /**
   * Window width for an excerpt. With it set, a long line is windowed rather than located; without
   * it, a line over {@link SEARCH_LINE_MAX_CHARS} is located instead.
   */
  lineCap?: number;
  /** Stops the sweep once this many rows are built; counts then end at the same point. */
  limit?: number;
}

/**
 * The in-memory body search behind Detail Search and `lineage_search_ddl`; they differ only in
 * `shape` and in how they use the rows. An empty or omitted `types` admits every node with a body.
 * Where the host holds a body apart from the node (the column store), the caller fills
 * `bodyScript` first.
 *
 * Returns the rows, the total match count, the number of objects with a match, and (without
 * `shape.lineCap`) each matching line over {@link SEARCH_LINE_MAX_CHARS} as an `oversized`
 * locator, with no row and no count.
 */
export function scanBodyMatches(
  nodes: SearchableNode[],
  regex: RegExp,
  types: ReadonlySet<ObjectType> | undefined,
  shape: BodyScanShape = {},
): BodyScanResult {
  const {
    contextLines = DEFAULT_SNIPPET_CONTEXT_LINES,
    firstPerObject = false,
    lineCap = Number.POSITIVE_INFINITY,
    limit = Number.POSITIVE_INFINITY,
  } = shape;
  const maxLineChars = lineCap === Number.POSITIVE_INFINITY ? SEARCH_LINE_MAX_CHARS : Number.POSITIVE_INFINITY;
  const scanner = globalScanner(regex);
  const matches: BodyMatch[] = [];
  const oversized: { node: SearchableNode; lines: OversizedLineHit[] }[] = [];
  let total = 0;
  let objects = 0;
  for (const node of nodes) {
    if (matches.length >= limit) break;
    const body = node.bodyScript;
    if (!body || (types && types.size > 0 && !types.has(node.type))) continue;
    const matchAt = bodyMatcher(node, body, contextLines, lineCap);
    const before = total;
    const longLines: OversizedLineHit[] = [];
    forEachLineMatch(scanner, body, (index, text) => {
      total++;
      matches.push(matchAt(index, text));
      return !firstPerObject && matches.length < limit;
    }, maxLineChars, hit => longLines.push(hit));
    if (total > before) objects++;
    if (longLines.length > 0) oversized.push({ node, lines: longLines });
  }
  return { matches, total, objects, oversized };
}

/**
 * Binds one body's line split, offsets and comment, dead-line and predicate masks to a match
 * builder. Each piece is built on the first match, so a body nobody hits is never split or scanned.
 */
function bodyMatcher(
  node: SearchableNode,
  body: string,
  contextLines: number,
  lineCap: number,
): (index: number, matchText: string) => BodyMatch {
  let lines: string[] | null = null;
  let lineStarts: number[] = [];
  let commentMask: Uint8Array = new Uint8Array(0);
  let deadMask: Uint8Array = new Uint8Array(0);
  let predicateMask: (string | undefined)[] = [];
  return (index, matchText) => {
    if (lines === null) {
      lines = body.split('\n');
      lineStarts = buildLineStarts(lines);
      commentMask = sqlCommentMask(body);
      deadMask = markDeadLines(lines, lineStarts, commentMask);
      predicateMask = deriveEnclosingPredicates(lines, lineStarts, commentMask, sqlCommentMask(body, { markLiterals: true }));
    }
    return makeMatch(node, lines, lineStarts, index, matchText, contextLines, lineCap, commentMask, deadMask, predicateMask);
  };
}

/** A `g`-flagged form of `regex`: walking every match in a body needs the `lastIndex` cursor. */
function globalScanner(regex: RegExp): RegExp {
  return regex.global ? regex : new RegExp(regex.source, `${regex.flags}g`);
}

/**
 * Visits non-empty matches of a `g`-flagged `scanner` line by line until `visit` returns `false`.
 * No match spans a line break (grep's contract).
 *
 * A zero-length match skips its position, not the line, or it would hide later real matches.
 *
 * @param maxLineChars - Longer matching lines go to `onOversized` and are not visited.
 */
function forEachLineMatch(
  scanner: RegExp,
  body: string,
  visit: (index: number, text: string) => boolean | void,
  maxLineChars: number,
  onOversized?: (hit: OversizedLineHit) => void,
): void {
  let lineStart = 0;
  for (let line = 1; ; line++) {
    const newline = body.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? body.length : newline;
    const contentEnd = lineEnd > lineStart && body.charCodeAt(lineEnd - 1) === 13
      ? lineEnd - 1
      : lineEnd;
    const length = contentEnd - lineStart;
    const oversized = length > maxLineChars;
    const segment = body.slice(lineStart, contentEnd);
    scanner.lastIndex = 0;
    let hit: RegExpExecArray | null;
    while ((hit = scanner.exec(segment)) !== null) {
      if (hit[0].length === 0) { scanner.lastIndex++; continue; }
      if (oversized) {
        onOversized?.({ line, length, match_offset: hit.index });
        break;
      }
      if (visit(lineStart + hit.index, hit[0]) === false) return;
    }
    if (newline < 0) return;
    lineStart = newline + 1;
  }
}

/** Start offset of every line, so a match index resolves to its line without rescanning. */
function buildLineStarts(lines: string[]): number[] {
  const starts = new Array<number>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i].length + 1;
  }
  return starts;
}

/** Zero-based index of the line containing `index`. */
function lineIndexAt(lineStarts: number[], index: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= index) low = mid; else high = mid - 1;
  }
  return low;
}

/** Assembles one reported match from its position in the body. */
function makeMatch(
  node: SearchableNode,
  lines: string[],
  lineStarts: number[],
  index: number,
  matchText: string,
  contextLines: number,
  lineCap: number,
  commentMask: Uint8Array,
  deadLine: Uint8Array,
  predicateAt: (string | undefined)[],
): BodyMatch {
  const matchLine = lineIndexAt(lineStarts, index);
  const match: BodyMatch = {
    node,
    line:    matchLine + 1,
    text:    lines[matchLine].trimEnd(),
    snippet: buildSnippet(lines, matchLine, matchText, contextLines, lineCap, deadLine),
  };
  if (commentMask[index] !== SQL_CODE) match.commented = true;
  const predicate = predicateAt[matchLine];
  if (predicate !== undefined) match.enclosingPredicate = predicate;
  return match;
}

/** Matches an `IF`/`WHILE` keyword opening a line, capturing the rest as its condition. */
const IF_WHILE_LINE_RE = /^(IF|WHILE)\b(.*)$/i;

/**
 * Block-opening `BEGIN`, block-closing `END` or `CASE` on a live-code line, see
 * {@link deriveEnclosingPredicates}. `BEGIN TRAN[SACTION]`, `BEGIN DISTRIBUTED TRANSACTION`,
 * `BEGIN DIALOG`/`CONVERSATION` and `END CONVERSATION` open or close no block, so they are
 * excluded.
 */
const BLOCK_KEYWORD_RE = /\b(BEGIN(?!\s+(?:TRAN|TRANSACTION|DISTRIBUTED|DIALOG|CONVERSATION)\b)|END(?!\s+CONVERSATION\b)|CASE)\b/gi;

/**
 * Derives, per line, the innermost `IF`/`WHILE` condition governing it, or `undefined` outside one.
 *
 * A single pass keeps a stack of open blocks. Only a `BEGIN` right after an `IF`/`WHILE` carries
 * the condition. `CASE` frames exist so their `END` is not taken for a `BEGIN`'s, and are never
 * reported. An `IF`/`WHILE` without `BEGIN…END` governs only the next live line. Comments and
 * literals are never scanned for keywords.
 *
 * @param lineStarts - Start offset of each line, as {@link buildLineStarts} computes it.
 * @param commentMask - The per-character mask {@link sqlCommentMask} produced for this body.
 * @param literalMask - Also marks string and bracketed-identifier spans: no keyword is scanned
 *   there, but the reported predicate keeps that text.
 */
function deriveEnclosingPredicates(
  lines: string[],
  lineStarts: number[],
  commentMask: Uint8Array,
  literalMask: Uint8Array,
): (string | undefined)[] {
  const result = new Array<string | undefined>(lines.length);
  /** One entry per open `BEGIN`/`CASE` frame; the predicate it carries, or `undefined`. */
  const stack: (string | undefined)[] = [];
  /** An `IF`/`WHILE` condition captured but not yet attached to a `BEGIN`, or spent on one line. */
  let pending: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const base = lineStarts[i];
    let live = '';
    let code = '';
    for (let c = 0; c < line.length; c++) {
      live += literalMask[base + c] !== SQL_CODE ? ' ' : line[c];
      code += commentMask[base + c] !== SQL_CODE ? ' ' : line[c];
    }
    const trimmed = live.trim();
    const isLive = trimmed.length > 0;

    const ifWhile = IF_WHILE_LINE_RE.exec(trimmed);
    const ownPredicate = ifWhile ? code.trim().replace(/\bBEGIN\b\s*$/i, '').trim() : undefined;
    let ownConsumed = false;
    let pendingConsumed = false;

    BLOCK_KEYWORD_RE.lastIndex = 0;
    let token: RegExpExecArray | null;
    while ((token = BLOCK_KEYWORD_RE.exec(live)) !== null) {
      const keyword = token[1].toUpperCase();
      if (keyword === 'CASE') {
        stack.push(undefined);
      } else if (keyword === 'BEGIN') {
        if (ownPredicate !== undefined && !ownConsumed) { stack.push(ownPredicate); ownConsumed = true; }
        else if (pending !== undefined && !pendingConsumed) { stack.push(pending); pendingConsumed = true; }
        else stack.push(undefined);
      } else if (stack.length > 0) {
        stack.pop();
      }
    }

    let applicable = stack.length > 0 ? stack[stack.length - 1] : undefined;
    if (applicable === undefined && !ownPredicate && pending !== undefined && !pendingConsumed && isLive) {
      applicable = pending;
    }
    result[i] = applicable;

    if (ownPredicate !== undefined && !ownConsumed) {
      pending = ownPredicate; // awaits a BEGIN on a later line, or governs the next live line alone
    } else if (pendingConsumed) {
      pending = undefined;
    } else if (pending !== undefined && isLive) {
      pending = undefined; // spent on this line's single statement (or this line just opened its own IF)
    }
  }
  return result;
}

/**
 * Finds nodes by column name; returns each node with its matching columns (tables, views, functions
 * and external tables alike: any object with stored columns).
 */
export function searchColumns(
  nodes: SearchableNode[],
  query: string,
  limit = 100,
): DdlMatch[] {
  if (query.length < 2) return [];
  const lower = query.toLowerCase();
  const matches: DdlMatch[] = [];
  for (const node of nodes) {
    if (!node.columns?.length) continue;
    const matching = node.columns.filter(c => c.name.toLowerCase().includes(lower));
    if (matching.length === 0) continue;
    const snippet = matching.slice(0, 3).map(c => `${c.name} (${c.type})`).join(', ');
    matches.push({ node, snippet });
    if (matches.length >= limit) break;
  }
  return matches;
}

/**
 * One row per node, in body-then-column order. A node matching both keeps its body row and gets
 * the column snippet appended, so the id stays unique for the sidebar's row keys.
 */
export function mergeBodyAndColumnHits<T extends { node: { id: string }; snippet: string }>(
  bodyHits: readonly T[],
  columnHits: readonly T[],
): T[] {
  const merged = new Map<string, T>();
  for (const hit of [...bodyHits, ...columnHits]) {
    const earlier = merged.get(hit.node.id);
    merged.set(hit.node.id, earlier ? { ...earlier, snippet: `${earlier.snippet}\n${hit.snippet}` } : hit);
  }
  return [...merged.values()];
}

/** Characters kept before a match in a windowed snippet. */
const SIDEBAR_WINDOW_LEAD = 10;

/**
 * Builds the formatted context snippet for a match. `lineCap` is the width at which a line is
 * windowed around `matchText`; `Infinity` never windows.
 */
function buildSnippet(
  lines: string[],
  matchLine: number,
  matchText: string,
  contextLines: number,
  lineCap: number,
  deadLine: Uint8Array,
): string {
  const start = contextLines <= 0 ? matchLine : Math.max(0, matchLine - (contextLines - 1));
  const end = contextLines <= 0 ? matchLine + 1 : Math.min(lines.length, matchLine + contextLines);
  const termLower = matchText.toLowerCase();
  const mark = (lineIndex: number, rendered: string): string =>
    deadLine[lineIndex] === 1 ? `${DEAD_LINE_PREFIX}${rendered}` : rendered;
  return lines.slice(start, end).map((l, offset) => {
    const lineIndex = start + offset;
    const trimmed = l.trimEnd();
    if (trimmed.length <= lineCap) return mark(lineIndex, trimmed);
    const matchPos = termLower.length > 0 ? trimmed.toLowerCase().indexOf(termLower) : -1;
    if (matchPos < 0) return mark(lineIndex, trimmed);
    const windowStart = Math.max(0, matchPos - SIDEBAR_WINDOW_LEAD);
    const windowEnd = Math.min(trimmed.length, windowStart + lineCap);
    return mark(lineIndex, (windowStart > 0 ? '\u2026' : '') +
      trimmed.slice(windowStart, windowEnd) +
      (windowEnd < trimmed.length ? '\u2026' : ''));
  }).join('\n');
}

/**
 * `1` when a line has content and all its non-whitespace characters lie in comments. A line with
 * live code before a trailing `--` is not dead, and neither is a blank line.
 *
 * @param lineStarts - Start offset of each line, as {@link buildLineStarts} computes it.
 * @param commentMask - The per-character mask {@link sqlCommentMask} produced for this body.
 */
function markDeadLines(lines: string[], lineStarts: number[], commentMask: Uint8Array): Uint8Array {
  const dead = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const base = lineStarts[i];
    let content = false;
    let allInComment = true;
    for (let c = 0; c < line.length; c++) {
      const ch = line.charCodeAt(c);
      if (ch === 32 || ch === 9 || ch === 13) continue;
      content = true;
      if (commentMask[base + c] === SQL_CODE) { allInComment = false; break; }
    }
    dead[i] = content && allInComment ? 1 : 0;
  }
  return dead;
}
