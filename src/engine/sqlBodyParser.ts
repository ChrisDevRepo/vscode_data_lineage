/**
 * Regex-based T-SQL dependency extraction. A multi-pass cleansing pipeline neutralizes comments,
 * strings, CTEs and comma-joins before rule-based extraction; rules load from YAML at runtime.
 *
 * @packageDocumentation
 */

import { normalizeColName, quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../utils/sql';
import { CLR_TYPE_METHODS } from './shared/sqlMetadata';
import { SQL_BLOCK_COMMENT, SQL_CODE, SQL_LINE_COMMENT, sqlCommentMask } from './shared/sqlSpans';
import {
  QUALIFIED_NAME, ANY_IDENT, KEYWORDS_RE,
  PASS1_CLEANSE_RE, NAME_PERIOD_SPACING_RE
} from './shared/sqlRegex';
import type { ExternalRef } from './types';

/** Dependencies extracted from one parsed SQL body. */
interface ParsedDependencies {
  /** Schema-qualified names of objects read from (e.g. `[dbo].[Table]`), from SELECT and JOIN. */
  sources: string[];
  /** Schema-qualified names of objects written to (e.g. `[dbo].[Table]`), from INSERT/UPDATE. */
  targets: string[];
  /** Physical mutations on decoded, qualified components; catalog binding decides identity. */
  mutations: Array<{ parts: string[]; kind: 'write' | 'delete' | 'truncate' }>;
  /** Schema-qualified names of procedures executed (e.g. `[dbo].[Proc]`), from EXEC/EXECUTE. */
  execCalls: string[];
  /** Database- or server-qualified sources, apart from local reads. */
  crossDbSources: string[];
  /** Database- or server-qualified targets. */
  crossDbTargets: string[];
  /** Database- or server-qualified procedure calls. */
  crossDbExecCalls: string[];
  /** Two-part `x.method(` captures of type method names; `x` can be a column or a schema. */
  methodCalls: string[];
  /** Labels of {@link PARTIAL_SUPPORT} constructs in the body. */
  unsupported: string[];
}

/**
 * Body constructs that can leave links incomplete (cursor) or missing (dynamic SQL is not read);
 * the references the rules capture around them still count.
 */
const PARTIAL_SUPPORT: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ['Cursor', /(?<![[@\w])CURSOR\b(?!\])/i],
  ['Dynamic SQL', /\bEXEC(?:UTE)?(?:\s*\(|\s+(?:@[\p{L}\p{Nd}_@$#]+\s*=\s*)?@[\p{L}\p{Nd}_@$#]+(?![\p{L}\p{Nd}_@$#]|\s*=))|\bsp_executesql\b/iu],
];

/** One regex-based extraction rule. */
interface ParseRule {
  name: string;
  enabled: boolean;
  /** Lower runs earlier; matters for rules that depend on preprocessing. */
  priority: number;
  category: 'preprocessing' | 'source' | 'target' | 'exec' | 'external_ref';
  /** Needs one capture group for the identifier. */
  pattern: string;
  /**
   * Regex flags (e.g., 'gi') applied to the pattern. Must include `g`: every consumer scans or
   * rewrites the whole body, and a non-global pattern either never terminates or matches once.
   */
  flags: string;
  /** Replacement string of 'preprocessing' rules, which transform SQL text before extraction. */
  replacement?: string;
  /** Defines the type of external reference. Required if category is 'external_ref'. */
  kind?: string;
  description: string;
}

/**
 * Raw, unvalidated configuration accepted by {@link compileParseRules}, the per-rule validator, so
 * its input is loose (YAML-shaped candidates; invalid entries are skipped with diagnostics).
 */
export interface RawParseRulesConfig {
  /** Candidate rules; each entry stays `unknown` until `validateRule` accepts it. */
  readonly rules?: readonly unknown[];
}

interface CompileRulesResult {
  /** The valid rules, sorted by priority; pass it to every parse. */
  rules: CompiledParseRules;
  loaded: number;
  skipped: string[];
  errors: string[];
  /** True when the configuration held no valid rule, so the fallback rules (if any) were loaded. */
  usedDefaults: boolean;
}

type CompiledParseRule = ParseRule & { readonly regex: RegExp };

/** Validated parse rules with pre-compiled regexes; the host passes one to each parse. */
export type CompiledParseRules = readonly CompiledParseRule[];

/** Rule categories accepted by the configuration boundary. */
const VALID_CATEGORIES = new Set(['preprocessing', 'source', 'target', 'exec', 'external_ref']);

/**
 * Validates one parse rule for structure and the two regex properties every scan depends on: the
 * pattern must not match the empty string and the flags must include `g`. Both are termination
 * conditions, not style.
 *
 * @param index - Index of the rule in the configuration array.
 * @returns Success, or failure with an error message.
 */
function validateRule(rule: unknown, index: number): { valid: true; name: string } | { valid: false; name: string; error: string } {
  const r = rule as Record<string, unknown>;
  const name = typeof r?.name === 'string' ? r.name : `rule[${index}]`;

  if (!r || typeof r !== 'object') return { valid: false, name, error: `${name}: not an object` };
  if (typeof r.name !== 'string' || !r.name) return { valid: false, name, error: `${name}: missing 'name'` };
  if (typeof r.pattern !== 'string' || !r.pattern) return { valid: false, name, error: `${name}: missing 'pattern'` };
  if (typeof r.category !== 'string' || !VALID_CATEGORIES.has(r.category)) {
    return { valid: false, name, error: `${name}: invalid category '${r.category}' (must be: preprocessing, source, target, exec, external_ref)` };
  }
  if (r.category === 'external_ref' && (typeof r.kind !== 'string' || !r.kind)) {
    return { valid: false, name, error: `${name}: external_ref rules require a non-empty 'kind' field` };
  }
  if (typeof r.priority !== 'number') return { valid: false, name, error: `${name}: missing or invalid 'priority'` };
  if (typeof r.flags !== 'string') return { valid: false, name, error: `${name}: missing 'flags'` };
  if (!r.flags.includes('g')) {
    return { valid: false, name, error: `${name}: flags '${r.flags}' must include 'g' — a non-global pattern hangs or silently under-matches` };
  }

  try {
    const testRegex = new RegExp(r.pattern, r.flags);
    if (testRegex.test('')) {
      return { valid: false, name, error: `${name}: regex matches empty string — this would cause infinite loops` };
    }
  } catch (e) {
    return { valid: false, name, error: `${name}: invalid regex — ${e instanceof Error ? e.message : String(e)}` };
  }

  return { valid: true, name };
}

/**
 * Validates and compiles rules from a parsed configuration (built-in or custom), sorted by priority
 * so execution order is independent of source-file order. A configuration with no valid rule
 * compiles `fallback` instead; with none, the rule set is empty.
 *
 * @returns The rules, success counts and any validation errors, the fallback's included.
 */
export function compileParseRules(config: RawParseRulesConfig, fallback?: RawParseRulesConfig): CompileRulesResult {
  const result: CompileRulesResult = { rules: Object.freeze([]), loaded: 0, skipped: [], errors: [], usedDefaults: false };
  const validRules: CompiledParseRule[] = [];

  if (!config?.rules || !Array.isArray(config.rules)) {
    result.errors.push('YAML missing "rules" array');
  } else {
    for (let i = 0; i < config.rules.length; i++) {
      const raw = config.rules[i];

      if (raw && typeof raw === 'object' && (raw as ParseRule).enabled === false) continue;

      const check = validateRule(raw, i);
      if (check.valid) {
        const rule = raw as ParseRule;
        validRules.push({ ...rule, regex: new RegExp(rule.pattern, rule.flags) });
      } else {
        result.skipped.push(check.name);
        result.errors.push(check.error);
      }
    }
    if (validRules.length === 0) result.errors.push('No valid rules found');
  }

  if (validRules.length === 0) {
    result.usedDefaults = true;
    if (!fallback) return result;
    const replacement = compileParseRules(fallback);
    return {
      ...replacement,
      skipped: [...result.skipped, ...replacement.skipped],
      errors: [...result.errors, ...replacement.errors],
      usedDefaults: true,
    };
  }

  result.rules = Object.freeze(validRules.sort((a, b) => a.priority - b.priority));
  result.loaded = validRules.length;
  return result;
}

/** Index of the `)` closing the `(` at `open`, skipping quoted spans; `-1` when unbalanced. */
function closingParen(sql: string, mask: Uint8Array, open: number): number {
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    if (mask[i] !== SQL_CODE) continue;
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Index just past `pattern` when it matches exactly at `at`; `-1` otherwise. */
function skip(sql: string, pattern: string, at: number): number {
  const re = new RegExp(pattern, 'iuy');
  re.lastIndex = at;
  return re.test(sql) ? re.lastIndex : -1;
}

/**
 * Same-length view of `sql[from, to)` for structural tests at its own nesting level: text inside
 * nested parentheses becomes spaces and every quoted span becomes `#`, so a keyword, comma or
 * parenthesis found in it belongs to that level and offsets still index into `sql`.
 */
function topLevelText(sql: string, mask: Uint8Array, from: number, to: number): string {
  let out = '';
  let depth = 0;
  for (let i = from; i < to; i++) {
    const ch = sql[i];
    if (mask[i] !== SQL_CODE) { out += depth > 0 ? ' ' : '#'; continue; }
    if (ch === ')' && depth > 0) depth--;
    out += depth > 0 ? ' ' : ch;
    if (ch === '(') depth++;
  }
  return out;
}

/** Replacement of `sql[from, to)` by `text`. */
interface TextEdit { from: number; to: number; text: string }

/** Applies non-overlapping edits to `sql`. */
function applyEdits(sql: string, edits: TextEdit[]): string {
  let result = '';
  let at = 0;
  for (const edit of edits.sort((a, b) => a.from - b.from)) {
    result += sql.slice(at, edit.from) + edit.text;
    at = edit.to;
  }
  return result + sql.slice(at);
}

/**
 * Rewrites the `FROM` of `IS [NOT] DISTINCT FROM` and `TRIM(... FROM ...)` to a comma, so no rule
 * reads the operand after it as a table source. `FROM` counts as TRIM's only when TRIM's own
 * parenthesis is the innermost open one.
 *
 * @param sql - Cleaned SQL text.
 */
function neutraliseOperandFrom(sql: string): string {
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const operandFrom = new Set<number>();
  const trimOpen = new Set<number>();
  for (const operator of sql.matchAll(/(?<![@#$])\b(?:IS\s+(?:NOT\s+)?DISTINCT\s+(?=FROM\b)|TRIM\s*(?=\())/giu)) {
    if (mask[operator.index!] !== SQL_CODE) continue;
    const next = operator.index! + operator[0].length;
    (sql[next] === '(' ? trimOpen : operandFrom).add(next);
  }
  const awaitsFrom: boolean[] = [];
  for (const token of sql.matchAll(/[()]|(?<![@#$])\bFROM\b/giu)) {
    const at = token.index!;
    if (mask[at] !== SQL_CODE) continue;
    if (token[0] === '(') awaitsFrom.push(trimOpen.has(at));
    else if (token[0] === ')') awaitsFrom.pop();
    else if (awaitsFrom.at(-1) && !operandFrom.has(at)) {
      operandFrom.add(at);
      awaitsFrom[awaitsFrom.length - 1] = false;
    }
  }
  return applyEdits(sql, [...operandFrom].map(from => ({ from, to: from + 'FROM'.length, text: ',' })));
}

/**
 * Lifts `TOP (expression) [PERCENT]` out of INSERT/UPDATE/MERGE. The expression is appended as its
 * own statement so its reads stay visible. An unbalanced parenthesis ends the pass.
 *
 * @param sql - Cleaned SQL text.
 */
function liftDmlTop(sql: string): string {
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const edits: TextEdit[] = [];
  let lifted = '';
  let resumeAt = 0;
  for (const top of sql.matchAll(/\b(?:INSERT|UPDATE|DELETE|MERGE)(\s+TOP\s*)(?=\()/giu)) {
    if (top.index! < resumeAt || mask[top.index!] !== SQL_CODE) continue;
    const open = top.index! + top[0].length;
    const close = closingParen(sql, mask, open);
    if (close < 0) break;
    const percent = /\s*PERCENT\b/iuy;
    percent.lastIndex = close + 1;
    resumeAt = percent.test(sql) ? percent.lastIndex : close + 1;
    edits.push({ from: open - top[1].length, to: resumeAt, text: ' ' });
    lifted += `;${sql.slice(open, close + 1)}`;
  }
  return applyEdits(sql, edits) + lifted;
}

/**
 * Removes the column list and WITH options between `CREATE [EXTERNAL] TABLE` and `AS SELECT` /
 * `AS WITH`, so a plain `CREATE TABLE` never pairs with a later statement's `AS`. An unbalanced
 * parenthesis ends the pass.
 *
 * @param sql - Cleaned SQL text.
 */
function dropCtasOptions(sql: string): string {
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const edits: TextEdit[] = [];
  const table = new RegExp(`\\bCREATE\\s+(?:EXTERNAL\\s+)?TABLE(?:\\s+|\\s*(?=\\[))(?:${ANY_IDENT.source}\\.)*${ANY_IDENT.source}`, 'giu');
  let resumeAt = 0;
  scan: for (const create of sql.matchAll(table)) {
    if (create.index! < resumeAt || mask[create.index!] !== SQL_CODE) continue;
    const from = create.index! + create[0].length;
    let at = from;
    for (const lead of ['\\s*(?=\\()', '\\s*WITH\\s*(?=\\()']) {
      const open = skip(sql, lead, at);
      if (open < 0) continue;
      const close = closingParen(sql, mask, open);
      if (close < 0) break scan;
      at = close + 1;
    }
    resumeAt = at;
    if (at > from && skip(sql, '\\s*AS\\s+(?:SELECT|WITH)\\b', at) >= 0) edits.push({ from, to: at, text: ' ' });
  }
  return applyEdits(sql, edits);
}

/** Clauses ending a FROM list. WINDOW is left out: it is also a legal alias. */
const FROM_CLAUSE_END_RE = /\b(?:WHERE|GROUP|HAVING|ORDER|OPTION|FOR)\b/iu;

/**
 * The one table a query expression reads in its own FROM clause, or `null` when none is named.
 * Pure syntax. A join list resolves only when exactly one member is a table and every other is a
 * read-only derived table ({@link isReadOnlyQuery}). Returned as written; an unqualified name may
 * be an earlier CTE the caller resolves.
 */
function singleQueryTable(sql: string, mask: Uint8Array, from: number, to: number): string | null {
  const flat = topLevelText(sql, mask, from, to);
  if (SET_OPERATOR_RE.test(flat)) return null;
  const froms = [...flat.matchAll(/\bFROM\b/giu)];
  if (froms.length !== 1) return null;
  const clauseStart = froms[0].index! + 'FROM'.length;
  const clauseLength = flat.slice(clauseStart).search(FROM_CLAUSE_END_RE);
  const clause = flat.slice(clauseStart, clauseLength < 0 ? flat.length : clauseStart + clauseLength);
  if (/,|\b(?:APPLY|PIVOT|UNPIVOT)\b/iu.test(clause)) return null;
  const members = [...clause.matchAll(/(?:^|\bJOIN\b)\s*(?=\S)/giu)].map(member => from + clauseStart + member.index + member[0].length);
  if (members.length === 0) return null;
  let reference: string | null = null;
  for (const at of members) {
    if (sql[at] === '(') {
      const close = closingParen(sql, mask, at);
      if (close < 0 || close >= to) return null;
      if (members.length === 1) return singleQueryTable(sql, mask, at + 1, close);
      if (!isReadOnlyQuery(sql, mask, at + 1, close)) return null;
      continue;
    }
    const name = new RegExp(`(?:${QUALIFIED_NAME.source}|${ANY_IDENT.source})`, 'iuy');
    name.lastIndex = at;
    const member = name.exec(sql)?.[0];
    if (reference !== null || !member || KEYWORDS_RE.test(member)) return null;
    // In a join list a function call is no table reference.
    if (members.length > 1 && /^\s*\(/u.test(sql.slice(name.lastIndex, to))) return null;
    reference = member;
  }
  return reference;
}

/** Set operators between query expressions. */
const SET_OPERATOR_RE = /\b(?:UNION|EXCEPT|INTERSECT)\b/iu;

/**
 * Whether the derived-table query `sql[from, to)` can never be written through: a SELECT with
 * DISTINCT, GROUP BY or a set operator at its own level (SQL Server errors 4403 and 4406). A TOP
 * query stays writable.
 */
function isReadOnlyQuery(sql: string, mask: Uint8Array, from: number, to: number): boolean {
  const flat = topLevelText(sql, mask, from, to);
  return /^\s*SELECT\b/iu.test(flat) && (SET_OPERATOR_RE.test(flat) || /\bSELECT\s+DISTINCT\b|\bGROUP\s+BY\b/iu.test(flat));
}

/** One `name [(columns)] AS (query)` entry of a WITH list; `from`/`to` bound the query text. */
interface CteDefinition { name: string; from: number; to: number }

/**
 * Reads the CTE list of the `WITH` at `withAt`, returning its definitions and the index just past
 * the list, or `null` when the text there is not a CTE list.
 */
function readCteList(sql: string, mask: Uint8Array, withAt: number): { definitions: CteDefinition[]; end: number } | null {
  let at = skip(sql, 'WITH\\s*', withAt);
  const namespaces = skip(sql, 'XMLNAMESPACES\\s*(?=\\()', at);
  if (namespaces >= 0) {
    const close = closingParen(sql, mask, namespaces);
    if (close < 0) return null;
    at = skip(sql, '\\s*,\\s*', close + 1);
    if (at < 0) return null;
  }
  const definitions: CteDefinition[] = [];
  for (;;) {
    const nameRe = new RegExp(`(${ANY_IDENT.source})\\s*`, 'iuy');
    nameRe.lastIndex = at;
    const name = nameRe.exec(sql)?.[1];
    if (!name || KEYWORDS_RE.test(name)) return null;
    at = nameRe.lastIndex;
    if (sql[at] === '(') {
      const close = closingParen(sql, mask, at);
      if (close < 0) return null;
      at = skip(sql, '\\s*', close + 1);
    }
    at = skip(sql, 'AS\\s*(?=\\()', at);
    if (at < 0) return null;
    const close = closingParen(sql, mask, at);
    if (close < 0) return null;
    definitions.push({ name, from: at + 1, to: close });
    const next = skip(sql, '\\s*,\\s*', close + 1);
    if (next < 0) return { definitions, end: close + 1 };
    at = next;
  }
}

/**
 * Scans one statement to the first top-level `;` or next statement keyword.
 *
 * @returns The end index, the spans outside any parentheses, and whether every parenthesis closed.
 */
function scanStatement(sql: string, codeMask: Uint8Array, start: number, keywordLength: number): { end: number; depth0Spans: Array<[number, number]>; closed: boolean } {
  let end = start + keywordLength;
  let depth = 0;
  const nextStatement = /(?<![\p{L}\p{Nd}_@$#.])(?:UPDATE|INSERT|DELETE|MERGE|SELECT|EXEC(?:UTE)?|TRUNCATE|CREATE|ALTER|DROP|DECLARE)(?![\p{L}\p{Nd}_@$#])/iyu;
  const depth0Spans: Array<[number, number]> = [];
  let spanStart = start;
  while (end < sql.length) {
    if (codeMask[end] !== SQL_CODE) { end++; continue; }
    const character = sql[end];
    if (character === '(') {
      if (depth === 0) depth0Spans.push([spanStart, end]);
      depth++;
    } else if (character === ')') {
      if (depth > 0) {
        depth--;
        if (depth === 0) spanStart = end + 1;
      }
    } else if (depth === 0) {
      if (character === ';') break;
      nextStatement.lastIndex = end;
      if (nextStatement.test(sql)) break;
    }
    end++;
  }
  if (depth === 0) depth0Spans.push([spanStart, end]);
  return { end, depth0Spans, closed: depth === 0 };
}

/**
 * Rewrites a CTE used as the target of the INSERT, UPDATE, DELETE or MERGE its WITH list
 * introduces to that CTE's single base table. Scoped to that one statement, since a CTE is visible
 * only there. Shapes with no single base table stay unresolved.
 *
 * @param sql - Cleaned SQL text.
 */
function substituteCteDmlTargets(sql: string, identifierCaseSensitive: boolean): string {
  const aliasKey = (alias: string): string => normalizeColName(alias, identifierCaseSensitive);
  const isQualified = (reference: string): boolean => splitSqlName(reference).length > 1;
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const edits: TextEdit[] = [];

  for (const withMatch of sql.matchAll(/\bWITH\b/giu)) {
    if (mask[withMatch.index!] !== SQL_CODE) continue;
    const list = readCteList(sql, mask, withMatch.index!);
    if (!list) continue;
    const statement = /\s*(INSERT|UPDATE|DELETE|MERGE)\b/iuy;
    statement.lastIndex = list.end;
    const dml = statement.exec(sql);
    if (!dml) continue;
    const dmlAt = statement.lastIndex - dml[1].length;

    const bases = new Map<string, string | null>();
    for (const definition of list.definitions) {
      bases.set(aliasKey(definition.name), singleQueryTable(sql, mask, definition.from, definition.to));
    }
    const resolve = (name: string): string | null => {
      const seen = new Set<string>();
      let reference: string | null | undefined = name;
      while (reference && !isQualified(reference)) {
        const key = aliasKey(reference);
        if (seen.has(key)) return null;
        seen.add(key);
        reference = bases.get(key);
      }
      return reference ?? null;
    };

    const { end } = scanStatement(sql, mask, dmlAt, dml[1].length);
    const span = sql.slice(dmlAt, end);
    for (const use of span.matchAll(new RegExp(`\\b(?:INSERT(?:\\s+INTO)?|UPDATE|DELETE(?:\\s+FROM)?|MERGE(?:\\s+INTO)?|FROM|JOIN)(?:\\s+|\\s*(?=\\[))(${ANY_IDENT.source})(?![\\w.]|\\s*\\.)`, 'giu'))) {
      const baseTable = mask[dmlAt + use.index!] === SQL_CODE ? resolve(use[1]) : null;
      if (!baseTable) continue;
      // An explicit FROM alias of the same name is the UPDATE or DELETE target, not the CTE.
      if (use.index === 0 && /^(?:UPDATE|DELETE)$/i.test(dml[1]) && aliasKey(resolveAliasTarget(sql, { mask, unclosedFrom: Infinity },
        dmlAt, dml[1].length, use[1], identifierCaseSensitive, true, dmlAt + use[0].length, true) ?? '') !== aliasKey(use[1])) continue;
      const at = dmlAt + use.index! + use[0].length - use[1].length;
      edits.push({ from: at, to: at + use[1].length, text: baseTable });
    }
  }

  return applyEdits(sql, edits);
}

/**
 * Rewrites the target of `UPDATE x SET column` where `x` is a joining CTE or APPLY subquery that
 * selects `alias.column`: SQL Server writes that one table through it (error 4405).
 */
function substituteJoinUpdateTargets(sql: string, identifierCaseSensitive: boolean): string {
  const key = (name = ''): string => normalizeColName(name, identifierCaseSensitive);
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const scan: AliasScan = { mask, unclosedFrom: Infinity };
  const lists = [...sql.matchAll(/\bWITH\b/giu)].flatMap(found => readCteList(sql, mask, found.index) ?? []);
  const update = new RegExp(`\\bUPDATE\\s+(${ANY_IDENT.source})\\s+SET\\s+(?:(?:${ANY_IDENT.source})\\.)?(${ANY_IDENT.source})\\s*[-+*/%&|^]?=`, 'giu');
  const edits: TextEdit[] = [];
  for (const { 0: head, 1: name, 2: column, index: at } of sql.matchAll(update)) {
    const bound = resolveAliasTarget(sql, scan, at, 'UPDATE'.length, name, identifierCaseSensitive, true);
    let query: { from: number; to: number } | undefined = lists.find(list => skip(sql, '\\s*', list.end) === at)
      ?.definitions.find(cte => key(cte.name) === key(bound ?? '') && !/\)\s*AS\s*\($/iu.test(sql.slice(0, cte.from)));
    for (const apply of topLevelText(sql, mask, at, scanStatement(sql, mask, at, 'UPDATE'.length).end).matchAll(/\bAPPLY\s*\(/giu)) {
      const close = closingParen(sql, mask, at + apply.index + apply[0].length - 1);
      const alias = new RegExp(`^\\s*(?:AS\\s+)?(${ANY_IDENT.source})(?![\\p{L}\\p{Nd}_@$#]|\\s*\\()`, 'iu').exec(sql.slice(close + 1))?.[1];
      if (!bound && close >= 0 && key(alias) === key(name)) query = { from: at + apply.index + apply[0].length, to: close };
    }
    if (!query || isReadOnlyQuery(sql, mask, query.from, query.to)) continue;
    const text = sql.slice(query.from, query.to).trim();
    const own = sqlCommentMask(text, { markLiterals: true });
    const list = topLevelText(text, own, 0, text.length).replace(/#/g, (_, i) => text[i]).split(/\bFROM\b/iu)[0];
    const item = new RegExp(`^\\s*(?:SELECT\\s+(?:TOP\\s*(?:\\d+|\\( *\\))\\s*)?)?(${ANY_IDENT.source})\\.(${ANY_IDENT.source})\\s*$`, 'iu');
    const qualifier = list.split(',').map(part => item.exec(part)).find(found => key(found?.[2]) === key(column))?.[1];
    const table = qualifier && resolveAliasTarget(text, { mask: own, unclosedFrom: Infinity }, 0, 'SELECT'.length, qualifier, identifierCaseSensitive);
    const from = at + head.indexOf(name, 'UPDATE'.length);
    // A name followed by `(` is a table function, not the written table.
    if (table && !text.split(table).slice(1).some(rest => rest.trimStart().startsWith('('))) edits.push({ from, to: from + name.length, text: table });
  }
  return applyEdits(sql, edits);
}

/** A dotted table name, each part regular or delimited; sticky, so a caller sets `lastIndex`. */
const TABLE_NAME_RE = /(?:\[(?:[^\]]|\]\])*\]|[\p{L}\p{Nd}_@$#]+)(?:\.(?:\[(?:[^\]]|\]\])*\]|[\p{L}\p{Nd}_@$#]*))*/uy;
/**
 * One token of the comma-list scan: a word, a delimited identifier or any other character; global,
 * skips blanks.
 */
const LIST_TOKEN_RE = /[\p{L}\p{Nd}_@$#]+|\[(?:[^\]]|\]\])*\]|\S/gu;
/** A token that can be an alias: a word or delimited identifier, never a number or an operator. */
const ALIAS_START_RE = /^[\p{L}_@#[]/u;

/**
 * Where the table list of one `FROM` stands: a member is due (`source`), its name is read
 * (`name`), `AS` awaits its alias (`as`), its alias is read (`alias`), or its `ON` is read (`on`,
 * inside a `CASE` of it `case`).
 */
type ListState = 'source' | 'name' | 'as' | 'alias' | 'on' | 'case';
/** A token after `ON` that starts another clause or statement, so the table list is over. */
const JOIN_CONDITION_END_RE = /^(?:;|where|group|having|order|option|for|window|union|except|intersect|select|insert|update|delete|merge|set|values|output|when|then|if|else|begin|end|while|return|declare|exec|execute|print|fetch|raiserror|throw|with|create|alter|drop|grant|revoke|deny|enable|disable)$/i;

/**
 * Rewrites ANSI comma-joins to JOIN (`FROM t1, t2` to `FROM t1 JOIN t2`). One left-to-right pass
 * keeps a list state per parenthesis depth. The list ends at the first token that continues no
 * member, so `output.T` and `window` stay tables; `JOIN`, `APPLY` and a join condition continue
 * it.
 *
 * @param sql - Cleaned SQL text.
 */
function normalizeAnsiCommaJoins(sql: string): string {
  const lists: Array<ListState | undefined> = [];
  const commas: TextEdit[] = [];
  let depth = 0;
  let previous = '';
  for (let at = 0; at < sql.length;) {
    LIST_TOKEN_RE.lastIndex = at;
    const token = LIST_TOKEN_RE.exec(sql);
    if (!token) break;
    const text = token[0];
    at = token.index + text.length;
    const state = lists[depth];
    // `Apply` is also a legal column name.
    const apply = /^apply$/i.test(text) && /^(?:cross|outer)$/i.test(previous);
    previous = text;
    if ((apply || /^(?:from|join)$/i.test(text)) && sql[token.index - 1] !== '.') {
      lists[depth] = 'source';
    } else if (text === '(') {
      if (state === 'source') lists[depth] = 'name';
      lists[++depth] = undefined;
    } else if (text === ')') {
      lists[depth] = undefined;
      depth = Math.max(0, depth - 1);
    } else if (state === 'source') {
      if (text === ',') continue;
      TABLE_NAME_RE.lastIndex = token.index;
      const name = TABLE_NAME_RE.exec(sql);
      if (name) at = name.index + name[0].length;
      lists[depth] = 'name';
    } else if (state === undefined) {
      continue;
    } else if (text === ',') {
      commas.push({ from: token.index, to: at, text: ' JOIN ' });
      lists[depth] = 'source';
    } else if (state === 'case') {
      if (/^end$/i.test(text)) lists[depth] = 'on';
    } else if (state === 'on' || /^on$/i.test(text)) {
      lists[depth] = /^case$/i.test(text) ? 'case' : JOIN_CONDITION_END_RE.test(text) ? undefined : 'on';
    } else if (/^with$/i.test(text) && /^\s*\(/.test(sql.slice(at, at + 16))) {
      continue;
    } else if ((state === 'name' || state === 'alias') && /^(?:un)?pivot$/i.test(text) && /^\s*\(/.test(sql.slice(at, at + 16))) {
      lists[depth] = 'name';
    } else if (state === 'name' && /^as$/i.test(text)) {
      lists[depth] = 'as';
    } else if (ALIAS_START_RE.test(text) && (state === 'as' || (state === 'name' && !KEYWORDS_RE.test(text)))) {
      lists[depth] = 'alias';
    } else {
      lists[depth] = undefined;
    }
  }
  return applyEdits(sql, commas);
}

/**
 * Masks comments in `sql` with spaces (preserving `\r` and `\n` and UTF-16 code-unit length).
 *
 * @param includeLineComments - True to blank `--` line comments as well as `/* … *\/` blocks.
 */
function blankComments(sql: string, includeLineComments: boolean, mask = sqlCommentMask(sql)): string {
  const parts: string[] = [];
  let start = 0;
  const isBlanked = (i: number) =>
    mask[i] === SQL_BLOCK_COMMENT || (includeLineComments && mask[i] === SQL_LINE_COMMENT);
  for (let i = 0; i < mask.length; i++) {
    if (!isBlanked(i) || sql[i] === '\n' || sql[i] === '\r') continue;
    if (i > start) parts.push(sql.slice(start, i));
    let end = i + 1;
    while (end < mask.length && isBlanked(end) && sql[end] !== '\n' && sql[end] !== '\r') end++;
    parts.push(' '.repeat(end - i));
    start = end;
    i = end - 1;
  }
  return start === 0 ? sql : parts.join('') + sql.slice(start);
}

/**
 * Blanks every block comment, nested ones included, keeping line breaks so a comment still
 * separates the tokens around it.
 */
function maskBlockComments(sql: string): string {
  return blankComments(sql, false);
}

/** Offset of a masked character into Supplementary Private Use Area-A. */
const MASK_OFFSET = 0xF0000;
/** Characters inside a delimited identifier that no rule may read as SQL; `]` is the escape. */
const MASKABLE_RE = /[^\p{L}\p{Nd}_@$#\]\u{10000}-\u{10FFFF}]/gu;
const MASKED_RE = /[\u{F0000}-\u{FFFFF}]/gu;

/**
 * Hides a delimited identifier's content from the rules: each structural character moves one-to-one
 * into a private-use range, so `[x FROM dbo.X ok]` holds no keyword or name. {@link
 * unmaskIdentifier} restores them on read.
 */
function maskDelimitedContent(delimited: string): string {
  return `[${maskText(delimited.slice(1, -1))}]`;
}

/**
 * Hides every structural character of `text`; an unterminated `[` names nothing, so the rest is not
 * code.
 */
function maskText(text: string): string {
  return text.replace(MASKABLE_RE, c => String.fromCodePoint(c.codePointAt(0)! + MASK_OFFSET));
}

/** Restores the characters {@link maskDelimitedContent} hid. */
function unmaskIdentifier(text: string): string {
  return text.replace(MASKED_RE, c => String.fromCodePoint(c.codePointAt(0)! - MASK_OFFSET));
}

/**
 * Extracts dependencies from a raw T-SQL body. Cleansing passes run in order (block and line
 * comments, literals, multipart-name spacing, operand `FROM`, `TOP`, CTAS options, comma-joins,
 * CTE DML targets), then `rules` run on the cleaned text.
 *
 * @param onRuleFire - Called per rule that added a new ref (sample-mode diagnostics).
 * @param identifierCaseSensitive - Checked catalog policy; absent keeps CI normalization.
 */
export function parseSqlBody(
  rules: CompiledParseRules,
  sql: string,
  onRuleFire?: (ruleName: string, category: string, added: number) => void,
  identifierCaseSensitive = false,
): ParsedDependencies {
  let clean = maskBlockComments(sql);

  clean = clean.replace(PASS1_CLEANSE_RE, (match) => {
    if (match.startsWith('[')) return match.endsWith(']') ? maskDelimitedContent(match) : maskText(match);   // preserve [bracket identifiers]
    if (match.startsWith('"')) return maskDelimitedContent(quoteIdentifier(stripBrackets(match)));
    if (match.startsWith("'")) return "''";                         // neutralize 'string literals'
    return ' ';                                                       // remove -- line comments
  });

  clean = clean.replace(NAME_PERIOD_SPACING_RE, (_match, bracketed: string | undefined) => bracketed ?? '.');
  const unsupported = PARTIAL_SUPPORT.filter(([, pattern]) => pattern.test(clean)).map(([label]) => label);

  clean = neutraliseOperandFrom(clean);

  clean = liftDmlTop(clean);

  clean = dropCtasOptions(clean);

  clean = normalizeAnsiCommaJoins(clean);

  clean = substituteCteDmlTargets(clean, identifierCaseSensitive);
  clean = substituteJoinUpdateTargets(clean, identifierCaseSensitive);
  const mutations = collectMutations(clean, identifierCaseSensitive);

  for (const rule of rules) {
    if (rule.category === 'preprocessing' && rule.name !== 'clean_sql' && rule.replacement !== undefined) {
      clean = clean.replace(rule.regex, rule.replacement);
    }
  }

  const sources = new Set<string>();
  const targets = new Set<string>();
  const execCalls = new Set<string>();
  const crossDbSources = new Set<string>();
  const crossDbTargets = new Set<string>();
  const crossDbExecCalls = new Set<string>();

  const udfSources = new Set<string>();
  const crossDbUdfSources = new Set<string>();
  let aliasScan: AliasScan | undefined;

  for (const rule of rules) {
    if (rule.category === 'preprocessing') continue;

    const dest =
      rule.name === 'extract_udf_calls' ? udfSources :
      rule.category === 'source' ? sources :
      rule.category === 'target' ? targets :
      execCalls;

    const before = dest.size;
    const capture = (raw: string, match: RegExpExecArray): string | null => {
      // `FROM x.nodes(...)` shreds an XML value and names no table.
      if (rule.category === 'source' && rule.name !== 'extract_udf_calls' && objectKey(raw) === 'nodes'
        && /^\s*\(/.test(clean.slice(match.index + match[0].length))) return null;
      return rule.name === 'extract_update_alias_target'
        ? resolveUpdateAliasTarget(clean, aliasScan ??= { mask: sqlCommentMask(clean, { markLiterals: true }), unclosedFrom: Infinity }, match, identifierCaseSensitive) : raw;
    };
    collectMatchesWith(clean, rule.regex, dest, (raw, match) => {
      const reference = capture(raw, match);
      return reference === null ? null : normalizeCaptured(reference, identifierCaseSensitive);
    });
    const added = dest.size - before;

    const crossDbDest = rule.name === 'extract_udf_calls' ? crossDbUdfSources
      : rule.category === 'source' ? crossDbSources
      : rule.category === 'target' ? crossDbTargets
      : rule.category === 'exec' ? crossDbExecCalls
      : null;
    if (crossDbDest) collectMatchesWith(clean, rule.regex, crossDbDest, (raw, match) => {
      const reference = capture(raw, match);
      const method = rule.name === 'extract_udf_calls' && CLR_TYPE_METHODS.has(objectKey(raw));
      return reference === null || method ? null : normalizeCrossDb(reference, identifierCaseSensitive);
    });

    if (onRuleFire && added > 0) onRuleFire(rule.name, rule.category, added);
  }

  const methodCalls = [...udfSources].filter(u => !sources.has(u) && !targets.has(u) && CLR_TYPE_METHODS.has(objectKey(u)));
  for (const u of udfSources) {
    if (!targets.has(u)) sources.add(u);
  }
  for (const u of crossDbUdfSources) {
    if (!crossDbTargets.has(u)) crossDbSources.add(u);
  }

  return {
    sources: Array.from(sources),
    targets: Array.from(targets),
    mutations,
    execCalls: Array.from(execCalls),
    crossDbSources: Array.from(crossDbSources),
    crossDbTargets: Array.from(crossDbTargets),
    crossDbExecCalls: Array.from(crossDbExecCalls),
    methodCalls,
    unsupported,
  };
}

/** Collects all matches of a regex into `out`, each passed through `normalize`. */
function collectMatchesWith(
  sql: string,
  regex: RegExp,
  out: Set<string>,
  normalize: (raw: string, match: RegExpExecArray) => string | null,
): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  const unicode = regex.unicode || regex.flags.includes('v');

  while ((match = regex.exec(sql)) !== null) {
    if (match[0].length === 0) {
      const next = sql.codePointAt(regex.lastIndex);
      regex.lastIndex += unicode && next !== undefined ? String.fromCodePoint(next).length : 1;
      continue;
    }
    const raw = match[1];
    if (!raw) continue;
    const normalized = normalize(raw, match);
    if (normalized !== null) out.add(normalized);
  }
}

/**
 * Code mask of the cleaned text; `unclosedFrom` is the first UPDATE that leaves a parenthesis open.
 */
interface AliasScan { mask: Uint8Array; unclosedFrom: number }

/** Marks an UPDATE alias bound to a derived table that names no single table. */
const UNRESOLVED_BINDING = '\0';

/**
 * Resolves an UPDATE alias against the FROM/JOIN bindings of its own statement. Any count other
 * than one leaves it unresolved.
 */
function resolveUpdateAliasTarget(sql: string, scan: AliasScan, match: RegExpExecArray, identifierCaseSensitive: boolean): string | null {
  // Read from the matched text, not a capture group: a custom rule file may capture something else.
  const alias = match[0].match(new RegExp(`^UPDATE(?:\\s+|\\s*(?=\\[))(${ANY_IDENT.source})(?:\\s+|(?<=\\])\\s*)SET\\b`, 'iu'))?.[1];
  return alias ? resolveAliasTarget(sql, scan, match.index, 'UPDATE'.length, alias, identifierCaseSensitive) : null;
}

/**
 * Resolves a statement-local UPDATE/DELETE target. `allowDirect` keeps a bare name raw for
 * metadata binding; `explicitOnly` ignores a qualified name without alias.
 */
function resolveAliasTarget(
  sql: string, scan: AliasScan, start: number, keywordLength: number, alias: string,
  identifierCaseSensitive: boolean, allowDirect = false, targetEnd = start + keywordLength, explicitOnly = false,
): string | null {
  if (start > scan.unclosedFrom) return null;
  const codeMask = scan.mask;
  const aliasKey = normalizeColName(alias, identifierCaseSensitive);
  const { depth0Spans, closed } = scanStatement(sql, codeMask, start, keywordLength);
  if (!closed) scan.unclosedFrom = start;
  const bindingName = allowDirect ? `(?:${QUALIFIED_NAME.source}|${ANY_IDENT.source})` : QUALIFIED_NAME.source;
  const bindings = new RegExp(`\\b(?:FROM|JOIN)(?:\\s+|\\s*(?=\\[))(${bindingName})(?:(?:\\s+(?:AS\\s+)?|(?<=\\])\\s*(?=\\[))(${ANY_IDENT.source}))?`, 'giu');
  const targets = new Set<string>();
  for (const [spanStart, to] of depth0Spans) {
    // The optional FROM before a DELETE target is not a source binding.
    const from = Math.max(spanStart, targetEnd);
    if (from >= to) continue;
    collectMatchesWith(sql.slice(from, to), bindings, targets, (reference, binding) => {
      const hasAlias = binding[2] && !KEYWORDS_RE.test(binding[2]);
      if (binding[2] && !hasAlias) bindings.lastIndex -= binding[2].length;
      const tableAlias = hasAlias
        ? binding[2] : explicitOnly && splitSqlName(binding[1]).length > 1 ? '' : splitSqlName(binding[1]).at(-1)!;
      return normalizeColName(tableAlias, identifierCaseSensitive) === aliasKey ? reference : null;
    });
    if (sql[to] !== '(' || !/\b(?:FROM|JOIN|APPLY)\s*$/iu.test(sql.slice(from, to))) continue;
    const close = closingParen(sql, codeMask, to);
    const derivedAlias = new RegExp(`\\s*(?:AS\\s+)?(${ANY_IDENT.source})`, 'iuy');
    derivedAlias.lastIndex = close + 1;
    const name = close < 0 ? undefined : derivedAlias.exec(sql)?.[1];
    if (!name || KEYWORDS_RE.test(name)) continue;
    if (normalizeColName(name, identifierCaseSensitive) !== aliasKey) continue;
    targets.add(singleQueryTable(sql, codeMask, to + 1, close) ?? UNRESOLVED_BINDING);
  }
  const [target, ...others] = targets;
  if (target === undefined) return allowDirect ? alias : null;
  return others.length === 0 && target !== UNRESOLVED_BINDING ? target : null;
}

/** Captures physical mutation facts on the existing cleansed surface, before custom rewrites. */
function collectMutations(sql: string, identifierCaseSensitive: boolean): ParsedDependencies['mutations'] {
  const scan: AliasScan = { mask: sqlCommentMask(sql, { markLiterals: true }), unclosedFrom: Infinity };
  const mutations = new Map<string, ParsedDependencies['mutations'][number]>();
  const completeName = new RegExp(`^(?:${QUALIFIED_NAME.source}|${ANY_IDENT.source})$`, 'u');
  const cteScopes: Array<{ from: number; to: number; names: Set<string> }> = [];
  for (const withMatch of sql.matchAll(/\bWITH\b/giu)) {
    if (scan.mask[withMatch.index!] !== SQL_CODE) continue;
    const list = readCteList(sql, scan.mask, withMatch.index!);
    if (!list) continue;
    const from = skip(sql, '\\s*', list.end);
    const statement = /^(?:UPDATE|DELETE|INSERT|MERGE)\b/iu.exec(sql.slice(from));
    if (!statement) continue;
    cteScopes.push({
      from,
      to: scanStatement(sql, scan.mask, from, statement[0].length).end,
      names: new Set(list.definitions.map(item => normalizeColName(item.name, identifierCaseSensitive))),
    });
  }
  const clause = /(?<![\p{L}\p{Nd}_@$#.])(?:THEN\s+DELETE|UPDATE|INSERT|MERGE|DELETE|TRUNCATE\s+TABLE|INTO)\b/giu;
  for (const match of sql.matchAll(clause)) {
    if (scan.mask[match.index!] !== SQL_CODE || /^THEN\b/iu.test(match[0])) continue;
    let at = skip(sql, '(?:\\s+|\\s*(?=\\[))', match.index! + match[0].length);
    if (at < 0) continue;
    const top = skip(sql, 'TOP\\s*(?=\\()', at);
    if (top >= 0) {
      const close = closingParen(sql, scan.mask, top);
      if (close < 0) continue;
      at = skip(sql, '\\s*(?:PERCENT\\s*)?', close + 1);
    }
    const qualifier = skip(sql, '(?:INTO|FROM)(?:\\s+|\\s*(?=\\[))', at);
    if (qualifier >= 0) at = qualifier;
    TABLE_NAME_RE.lastIndex = at;
    const name = TABLE_NAME_RE.exec(sql)?.[0];
    if (!name || !completeName.test(name) || KEYWORDS_RE.test(name)) continue;
    if (sql[skip(sql, '\\s*', at + name.length)] === '.') continue;
    let reference = name;
    if (/^(?:UPDATE|DELETE)$/iu.test(match[0]) && splitSqlName(name).length === 1) {
      const resolved = resolveAliasTarget(sql, scan, match.index!, match[0].length, name, identifierCaseSensitive, true, at + name.length);
      if (resolved === null) continue;
      reference = resolved;
    }
    const parts = splitSqlName(reference).map(part => unmaskIdentifier(stripBrackets(part)));
    if (!parts.at(-1) || (parts.length === 1 && parts[0].startsWith('@')) || isTempObject(parts)) continue;
    if (parts.length === 1 && cteScopes.some(scope => match.index! >= scope.from && match.index! < scope.to
      && scope.names.has(normalizeColName(reference, identifierCaseSensitive)))) continue;
    const kind = /^DELETE/iu.test(match[0]) ? 'delete' : /^TRUNCATE/iu.test(match[0]) ? 'truncate' : 'write';
    mutations.set(JSON.stringify([parts, kind]), { parts, kind });
  }
  return [...mutations.values()];
}

/** Temp tables (`dbo.#t`, `##g`) are never lineage nodes. */
function isTempObject(parts: string[]): boolean {
  return parts.at(-1)?.startsWith('#') ?? false;
}

/**
 * Normalizes a capture to `[schema].[object]` for catalog lookup; `null` for variables, temp
 * tables or invalid names.
 */
function normalizeCaptured(raw: string, identifierCaseSensitive: boolean): string | null {
  const parts = splitSqlName(raw).map(p => unmaskIdentifier(stripBrackets(p)));
  const first = parts[0] ?? '';
  if (first.startsWith('@') || first.startsWith('#') || isTempObject(parts)) return null;
  if (parts.length < 2) return null;
  if (parts.length >= 3) return null;
  const schema = parts[0];
  const obj = parts[1];
  if (!schema || !obj) return null;
  return schemaKey(`${quoteIdentifier(schema)}.${quoteIdentifier(obj)}`, identifierCaseSensitive);
}

/** The last part of a captured name, lower-cased for the type-method lookup. */
function objectKey(raw: string): string {
  return unmaskIdentifier(stripBrackets(splitSqlName(raw).at(-1) ?? '')).toLowerCase();
}

/** Normalizes database- or server-qualified references. */
function normalizeCrossDb(raw: string, identifierCaseSensitive: boolean): string | null {
  const parts = splitSqlName(raw).map(p => unmaskIdentifier(stripBrackets(p)));
  const first = parts[0] ?? '';
  if (first.startsWith('@') || first.startsWith('#') || isTempObject(parts)) return null;
  if (parts.length < 3 || parts.length > 4) return null;
  return parts.map(p => {
    const name = schemaKey(p, identifierCaseSensitive);
    return /[.\[\]"]/.test(name) ? quoteIdentifier(name) : name;
  }).join('.');
}

/** Legacy external rules capture paths inside the delimiters, including the separators in lists. */
const LITERAL_SEPARATOR = /['"]\s*,\s*N?['"]/;

/** Decode complete SQL literals before treating punctuation as a list separator. */
function externalPaths(match: RegExpMatchArray): string[] {
  const literals = match.groups?.sqlLiterals;
  if (literals === undefined) return match[1].split(LITERAL_SEPARATOR);
  return Array.from(literals.matchAll(/'((?:''|[^'])+)'|"((?:""|[^"])+)"/g), ([, single, double]) =>
    single === undefined ? double.replaceAll('""', '"') : single.replaceAll("''", "'"));
}

/**
 * Extracts external file or URL references before cleansing neutralizes literal content.
 *
 * @param rawSql - Raw SQL before any preprocessing.
 */
export function extractExternalRefs(rules: CompiledParseRules, rawSql: string): ExternalRef[] {
  const seen = new Set<string>();
  const results: ExternalRef[] = [];
  const extRules = rules.filter(r => r.category === 'external_ref');
  if (extRules.length === 0) return results;

  // Blank line/block comments while keeping single-quoted strings intact so commented-out
  // BULK/OPENROWSET statements never emit phantom external file nodes.
  const mask = sqlCommentMask(rawSql, { markLiterals: true });
  const uncommentedSql = blankComments(rawSql, true, mask);

  for (const rule of extRules) {
    for (const match of uncommentedSql.matchAll(rule.regex)) {
      if (!match[0] || !match[1] || mask[match.index] !== SQL_CODE) continue;
      for (const url of externalPaths(match)) {
        if (seen.has(url)) continue;
        seen.add(url);
        results.push({ url, kind: rule.kind! });
      }
    }
  }

  return results;
}
