/**
 * Slim fail-closed guard for catalog (DMV) query YAML drafts.
 * Reuses `sqlCommentMask` and `stripBrackets` to enforce: single read-only `SELECT`/`WITH`,
 * no dangerous commands, and only `sys.*` catalog objects (plus declared CTEs) in `FROM`/`JOIN`.
 */

import { z } from 'zod';
import { stripBrackets } from '../utils/sql';
import { SQL_BLOCK_COMMENT, SQL_CODE, SQL_LINE_COMMENT, sqlCommentMask } from './shared/sqlSpans';
import { parseDmvQueriesYaml, type DmvQueriesConfig, type DmvQuery } from './connectionManager';

const MAX_SQL_LEN = 64 * 1024;
const MAX_YAML_LEN = 256 * 1024;
const words = (s: string) => new Set(s.trim().split(/\s+/));

/** Known built-in catalog queries and their required execution phase. */
export const CATALOG_QUERY_PHASES = {
  'schema-preview': 1, 'all-objects': 1, 'platform-info': 1, 'data-sources': 1,
  nodes: 2, columns: 2, constraints: 2, dependencies: 2, 'unique-indexes': 1,
} as const satisfies Record<string, 1 | 2>;

const BUILTIN_PHASES = new Map<string, 1 | 2>(Object.entries(CATALOG_QUERY_PHASES));
const ALLOWED_SYS_VIEWS = words(
  'objects all_objects schemas tables views procedures external_tables external_data_sources ' +
  'external_file_formats synonyms triggers sql_modules all_sql_modules extended_properties ' +
  'columns all_columns computed_columns identity_columns types parameters all_parameters ' +
  'indexes index_columns key_constraints foreign_keys foreign_key_columns check_constraints ' +
  'default_constraints sql_expression_dependencies partitions databases',
);
const DANGEROUS_KW = words(
  'INSERT UPDATE DELETE MERGE DROP ALTER CREATE TRUNCATE GRANT REVOKE DENY BULK COPY LOAD ' +
  'EXEC EXECUTE DECLARE SET USE GO BEGIN COMMIT ROLLBACK SAVE TRAN TRANSACTION PRINT ' +
  'RAISERROR THROW GOTO WHILE IF TRY CATCH RETURN BREAK CONTINUE WAITFOR SHUTDOWN KILL ' +
  'CHECKPOINT RECONFIGURE DBCC BACKUP RESTORE REVERT SETUSER ENABLE DISABLE CURSOR FETCH ' +
  'OPEN CLOSE DEALLOCATE INTO OUTPUT OPENROWSET OPENDATASOURCE OPENQUERY OPENXML OPENJSON ' +
  'APPLY PIVOT UNPIVOT FOR OPTION WRITETEXT UPDATETEXT READTEXT HOLDLOCK UPDLOCK XLOCK TABLOCKX ' +
  'RENAME ADD SIGNATURE CONVERSATION MOVE SEND RECEIVE LINENO',
);
const FROM_ENDS = words('WHERE GROUP HAVING ORDER UNION INTERSECT EXCEPT');
const CALL_ALLOWED_KEYWORDS = words(
  'AS IN EXISTS AND OR NOT ON FROM JOIN WHERE WHEN THEN ELSE CASE SELECT VALUES ' +
  'UNION INTERSECT EXCEPT GROUP HAVING ORDER BY OVER DISTINCT ALL ANY SOME ' +
  'NVARCHAR VARCHAR NCHAR CHAR VARBINARY BINARY DECIMAL NUMERIC',
);
const ALLOWED_UNQUALIFIED_FUNCTIONS = words(
  'COALESCE RTRIM COUNT TYPE_NAME MAX CAST SERVERPROPERTY ' +
  'OBJECT_SCHEMA_NAME OBJECT_NAME COL_NAME OBJECTPROPERTY',
);
const SINGLE_ARG_ONLY_FUNCTIONS = words('OBJECT_NAME OBJECT_SCHEMA_NAME');

export type CatalogQueryValidationCode =
  | 'invalid-yaml' | 'invalid-version' | 'invalid-queries' | 'unknown-query' | 'duplicate-query'
  | 'invalid-phase' | 'disallowed-statement' | 'disallowed-keyword' | 'disallowed-syntax'
  | 'disallowed-source' | 'missing-source';

export interface CatalogQueryRejection {
  readonly ok: false; readonly code: CatalogQueryValidationCode; readonly reason: string; readonly queryName?: string;
}
export interface CatalogQueryResolution {
  readonly ok: true; readonly version: number; readonly queries: DmvQuery[]; readonly overridden: readonly string[];
}
export type CatalogQueryValidationResult = CatalogQueryResolution | CatalogQueryRejection;
export type CatalogSqlValidationResult = { readonly ok: true } | CatalogQueryRejection;

const fail = (code: CatalogQueryValidationCode, reason: string, queryName?: string): CatalogQueryRejection =>
  (queryName ? { ok: false, code, reason, queryName } : { ok: false, code, reason });

const LITERAL_RE = /^'(?:''|[^'])*'$|^\[(?:[^\]]|\]\])+\]$|^"(?:""|[^"])+"$/;
const CODE_TOKEN_RE = /(\s+)|(\{\{SCHEMAS\}\})|([A-Za-z_]\w*)|(\d+(?:\.\d+)?(?![\w.]))|(===?|!=|<>|<=|>=|[(),.;=<>+\-*/])/y;
type Tok = { kind: 'w' | 'd' | 's' | 'p'; val: string; up: string };
const kw = (t: Tok | undefined, k: string) => t?.kind === 'w' && t.up === k;
const pu = (t: Tok | undefined, p: string) => t?.kind === 'p' && t.val === p;
const id = (t: Tok | undefined) => t?.kind === 'w' || t?.kind === 'd';

/** Uses `sqlCommentMask` to strip comments/strings and return code + delimited tokens. */
function scanTokens(sql: string, maxLength: number): Tok[] | CatalogQueryRejection {
  if (!sql.length || sql.length > maxLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(sql)) {
    return fail('disallowed-syntax', 'Catalog query SQL is empty, oversized, or contains control characters.');
  }
  const mask = sqlCommentMask(sql, { markLiterals: true });
  const toks: Tok[] = [];
  for (let i = 0; i < sql.length; ) {
    const k = mask[i];
    if (k === SQL_LINE_COMMENT) { while (i < sql.length && mask[i] === SQL_LINE_COMMENT) i++; continue; }
    if (k === SQL_BLOCK_COMMENT) {
      const s = i;
      while (i < sql.length && mask[i] === SQL_BLOCK_COMMENT) i++;
      let commentDepth = 0;
      for (let p = s; p + 1 < i; ) {
        if (sql[p] === '/' && sql[p + 1] === '*') { commentDepth++; p += 2; continue; }
        if (sql[p] === '*' && sql[p + 1] === '/') { commentDepth--; if (commentDepth < 0) break; p += 2; continue; }
        p++;
      }
      if (i - s < 4 || commentDepth !== 0) return fail('disallowed-syntax', 'Catalog query contains an unterminated block comment.');
      continue;
    }
    if (k !== SQL_CODE) {
      const s = i;
      while (i < sql.length && mask[i] === k) i++;
      const span = sql.slice(s, i);
      if (!LITERAL_RE.test(span)) return fail('disallowed-syntax', 'Catalog query contains an unterminated literal or identifier.');
      if (span[0] === '\'') {
        if (toks.at(-1)?.up === 'N' && mask[s - 1] === SQL_CODE) toks.pop();
        toks.push({ kind: 's', val: '', up: '' });
      } else {
        const inner = stripBrackets(span);
        toks.push({ kind: 'd', val: inner, up: inner.toUpperCase() });
      }
      continue;
    }
    CODE_TOKEN_RE.lastIndex = i;
    const m = CODE_TOKEN_RE.exec(sql);
    if (!m || m[5] === '==' || m[5] === '===') return fail('disallowed-syntax', 'Catalog query contains disallowed SQL syntax.');
    i = CODE_TOKEN_RE.lastIndex;
    if (!m[1]) toks.push(m[3] ? { kind: 'w', val: m[3], up: m[3].toUpperCase() }
      : m[5] ? { kind: 'p', val: m[5], up: m[5] } : { kind: 's', val: m[0], up: m[0] });
  }
  return toks;
}

/** Validates that `sql` is a single read-only `SELECT`/`WITH` over allowlisted `sys.*` views. */
export function validateCatalogQuerySql(
  queryName: string,
  sql: string,
  maxLength = MAX_SQL_LEN,
): CatalogSqlValidationResult {
  const safeName = BUILTIN_PHASES.has(queryName) ? queryName : undefined;
  const scanned = scanTokens(sql, maxLength);
  if (!Array.isArray(scanned)) return fail(scanned.code, scanned.reason, safeName);

  const end = scanned.length - (pu(scanned.at(-1), ';') ? 1 : 0);
  let start = 0;
  if (kw(scanned[0], 'SET')) {
    const n = scanned[2]?.kind === 's' && /^\d+$/.test(scanned[2].val) ? Number(scanned[2].val) : 0;
    if (queryName !== 'nodes' || end < 5 || !kw(scanned[1], 'TEXTSIZE') || n < 1 || n > 2_147_483_647 || !pu(scanned[3], ';')) {
      return fail('disallowed-statement', 'Only a leading SET TEXTSIZE statement on the nodes query is permitted.', safeName);
    }
    start = 4;
  }
  const body = scanned.slice(start, end);
  if (!body.length || (!kw(body[0], 'SELECT') && !kw(body[0], 'WITH'))) {
    return fail('disallowed-statement', 'Catalog query must be a read-only SELECT statement.', safeName);
  }

  // Record CTE closing positions so CTEs are in scope only after their own body (blocks recursion).
  const cteCloseAt = new Map<number, string>();
  const cteNamePositions = new Set<number>();
  let cteSelectPos = -1;
  if (kw(body[0], 'WITH')) {
    for (let p = 1; ; p++) {
      if (!id(body[p])) return fail('disallowed-syntax', 'Catalog query contains a malformed CTE.', safeName);
      cteNamePositions.add(p);
      const cteName = body[p].val.toLowerCase();
      if (pu(body[p + 1], '(')) { for (p += 2; p < body.length && !pu(body[p], ')'); p++); }
      if (!kw(body[++p], 'AS') || !pu(body[++p], '(')) return fail('disallowed-syntax', 'Catalog query contains a malformed CTE.', safeName);
      let d = 1;
      for (p++; p < body.length && d > 0; p++) d += pu(body[p], '(') ? 1 : pu(body[p], ')') ? -1 : 0;
      if (d !== 0) return fail('disallowed-syntax', 'Catalog query has an unterminated CTE.', safeName);
      cteCloseAt.set(p - 1, cteName);
      if (!pu(body[p], ',')) {
        if (!kw(body[p], 'SELECT')) return fail('disallowed-statement', 'CTE must precede SELECT.', safeName);
        cteSelectPos = p;
        break;
      }
    }
  }

  const ctes = new Set<string>();
  const inFrom: boolean[] = [false];
  let depth = 0;
  let sawCatalog = false;

  const checkSource = (pos: number): number | CatalogQueryRejection => {
    let cur = pos;
    while (pu(body[cur], '(')) {
      const isSubquery = kw(body[cur + 1], 'SELECT');
      inFrom[++depth] = !isSubquery;
      if (isSubquery) return cur;
      cur++;
    }
    const t = body[cur];
    if (!t) return fail('disallowed-source', 'Catalog query FROM/JOIN is missing a sys catalog view.', safeName);
    if (!id(t)) return fail('disallowed-source', 'Catalog query references an unsupported table source.', safeName);
    const parts = [t.val.toLowerCase()];
    let j = cur;
    while (pu(body[j + 1], '.')) {
      if (!id(body[j + 2])) return fail('disallowed-source', 'Catalog query contains a malformed table source.', safeName);
      parts.push(body[j + 2].val.toLowerCase());
      j += 2;
    }
    if (pu(body[j + 1], '(')) return fail('disallowed-source', 'Catalog query cannot call table-valued functions.', safeName);
    if (parts.length === 1 && ctes.has(parts[0])) return j;
    if (parts.length === 2 && parts[0] === 'sys' && ALLOWED_SYS_VIEWS.has(parts[1])) { sawCatalog = true; return j; }
    return fail('disallowed-source', 'Catalog query may only read allowlisted sys catalog views or CTEs.', safeName);
  };

  for (let i = 0; i < body.length; i++) {
    const t = body[i];
    if (pu(t, ';')) return fail('disallowed-statement', 'Multiple SQL statements are not permitted in a catalog query.', safeName);
    if (t.kind === 'w' && DANGEROUS_KW.has(t.up)) return fail('disallowed-keyword', 'Catalog query contains a disallowed SQL command.', safeName);
    if (kw(t, 'SELECT')) {
      const prev = body[i - 1];
      const allowed = i === 0
        || i === cteSelectPos
        || pu(prev, '(')
        || kw(prev, 'UNION')
        || kw(prev, 'INTERSECT')
        || kw(prev, 'EXCEPT')
        || (kw(prev, 'ALL') && kw(body[i - 2], 'UNION'));
      if (!allowed) return fail('disallowed-statement', 'Multiple SQL statements are not permitted in a catalog query.', safeName);
    }
    if (i > 0 && kw(t, 'WITH')) return fail('disallowed-syntax', 'Catalog query contains a disallowed WITH clause.', safeName);
    if (pu(body[i + 1], '(') && pu(body[i - 1], '.')) return fail('disallowed-syntax', 'Schema-qualified function calls are not permitted.', safeName);
    if (
      pu(body[i + 1], '(')
      && (t.kind === 'w' || t.kind === 'd')
      && !cteNamePositions.has(i)
      && !(t.kind === 'w' && (CALL_ALLOWED_KEYWORDS.has(t.up) || ALLOWED_UNQUALIFIED_FUNCTIONS.has(t.up)))
    ) {
      return fail('disallowed-syntax', 'Catalog query contains a disallowed function call.', safeName);
    }
    if (pu(body[i + 1], '(') && t.kind === 'w' && SINGLE_ARG_ONLY_FUNCTIONS.has(t.up)) {
      let argDepth = 1;
      for (let p = i + 2; p < body.length && argDepth > 0; p++) {
        if (pu(body[p], '(')) argDepth++;
        else if (pu(body[p], ')')) argDepth--;
        else if (argDepth === 1 && pu(body[p], ',')) {
          return fail('disallowed-syntax', 'Cross-database metadata lookup is not permitted.', safeName);
        }
      }
    }
    if (pu(t, '(')) { inFrom[++depth] = false; continue; }
    if (pu(t, ')')) {
      if (!depth) return fail('disallowed-syntax', 'Catalog query has unbalanced parentheses.', safeName);
      inFrom[depth--] = false;
      const done = cteCloseAt.get(i);
      if (done) ctes.add(done);
      continue;
    }
    if (kw(t, 'FROM') || kw(t, 'JOIN') || (inFrom[depth] && pu(t, ','))) {
      if (kw(t, 'FROM')) inFrom[depth] = true;
      const next = checkSource(i + 1);
      if (typeof next !== 'number') return next;
      i = next;
    } else if (inFrom[depth] && t.kind === 'w' && FROM_ENDS.has(t.up)) inFrom[depth] = false;
  }
  if (depth !== 0) return fail('disallowed-syntax', 'Catalog query has unbalanced parentheses.', safeName);
  return sawCatalog ? { ok: true } : fail('missing-source', 'Catalog query must read from an allowlisted sys catalog view.', safeName);
}

/** Throws a safe error omitting SQL text if any query violates the catalog-only SQL contract. */
export function assertPermittedCatalogSql(
  queries: readonly DmvQuery[],
  maxLength?: number,
): void {
  for (const q of queries) {
    const check = validateCatalogQuerySql(q.name, q.sql, maxLength);
    if (!check.ok) throw new Error(check.queryName ? `Catalog query '${check.queryName}' rejected: ${check.reason}` : check.reason);
  }
}

const EntrySchema = z.object({
  name: z.string().trim().min(1), sql: z.string().min(1),
  description: z.string().optional(), phase: z.union([z.literal(1), z.literal(2)]).optional(),
}).strict();

function parseEntries(
  text: string, expectedVersion: number | undefined, allowed: ReadonlyMap<string, DmvQuery | 1 | 2>,
): { ok: true; version: number; entries: Map<string, DmvQuery> } | CatalogQueryRejection {
  if (typeof text !== 'string' || !text.length || text.length > MAX_YAML_LEN) return fail('invalid-yaml', 'Catalog query document is empty or exceeds the size limit.');
  let parsed: ReturnType<typeof parseDmvQueriesYaml>;
  try { parsed = parseDmvQueriesYaml(text); } catch { return fail('invalid-yaml', 'Catalog query document is not valid YAML.'); }
  if (parsed.version === undefined || (expectedVersion !== undefined && parsed.version !== expectedVersion)) {
    return fail('invalid-version', 'Catalog query version is missing or does not match the trusted catalog.');
  }
  if (!Array.isArray(parsed.queries) || !parsed.queries.length) return fail('invalid-queries', 'Catalog query document must define a non-empty queries list.');
  const entries = new Map<string, DmvQuery>();
  for (const item of parsed.queries) {
    const e = EntrySchema.safeParse(item);
    if (!e.success) return fail('invalid-queries', 'Catalog query document contains a malformed query entry.');
    const { name, sql, description, phase } = e.data;
    const base = allowed.get(name);
    if (base === undefined) return fail('unknown-query', 'Catalog query document contains an unsupported query name.');
    if (entries.has(name)) return fail('duplicate-query', 'Catalog query document contains duplicate query names.', name);
    const expectedPhase = typeof base === 'number' ? base : (base.phase ?? 2);
    if (phase !== undefined && phase !== expectedPhase) return fail('invalid-phase', 'Catalog query document changes the execution phase of a catalog query.', name);
    const sqlCheck = validateCatalogQuerySql(name, sql);
    if (!sqlCheck.ok) return fail(sqlCheck.code, sqlCheck.reason, name);
    const desc = description ?? (typeof base === 'number' ? undefined : base.description);
    entries.set(name, { name, sql, phase: expectedPhase, ...(desc !== undefined ? { description: desc } : {}) });
  }
  return { ok: true, version: parsed.version, entries };
}

/** Parses and validates the built-in `assets/dmvQueries.yaml` against the catalog-only contract. */
export function parseTrustedCatalogConfig(text: string): DmvQueriesConfig {
  const res = parseEntries(text, undefined, BUILTIN_PHASES);
  if (!res.ok) throw new Error(`Built-in dmvQueries.yaml is invalid${res.queryName ? ` (${res.queryName})` : ''}: ${res.reason}`);
  return { version: res.version, queries: [...res.entries.values()] };
}

/** Resolves a saved catalog query draft against the trusted catalog (`assets/dmvQueries.yaml`). */
export function resolveCatalogQueries(draftText: string, trusted: DmvQueriesConfig | string): CatalogQueryValidationResult {
  let trustedConfig: DmvQueriesConfig;
  try {
    trustedConfig = typeof trusted === 'string' ? parseTrustedCatalogConfig(trusted) : trusted;
    if (typeof trusted !== 'string') assertPermittedCatalogSql(trustedConfig.queries);
  } catch { return fail('invalid-queries', 'Trusted catalog configuration is invalid.'); }
  const res = parseEntries(draftText, trustedConfig.version, new Map(trustedConfig.queries.map((q) => [q.name, q])));
  if (!res.ok) return res;
  return { ok: true, version: trustedConfig.version, queries: trustedConfig.queries.map((q) => res.entries.get(q.name) ?? q), overridden: [...res.entries.keys()] };
}
