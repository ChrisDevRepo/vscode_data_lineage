/** DMV queries on a {@link DbQuerySession} and the persistable connection shape. */

import * as yaml from 'js-yaml';
import { z } from 'zod';
import type { SimpleExecuteResult } from '../types/database';
import { expandSchemaPlaceholder, validateSchemaPlaceholder } from '../utils/sql';
import { Logger, trunc, sanitizeForLog, type LogChannel } from '../utils/log';
import { LegacyConnectionInfoSchema, type StoredConnectionInfo } from './shared/bridgeContract';
import type { DbQuerySession } from './db/dbSession';
import { assertPermittedCatalogSql, parseTrustedCatalogConfig } from './catalogQueryGuard';

/** The query names each phase needs to complete a database import. */
export const REQUIRED_DMV_QUERIES = {
  schemaPreview: 'schema-preview',
  nodes: 'nodes',
  columns: 'columns',
  dependencies: 'dependencies',
} as const;

/** A Dynamic Management View (DMV) query used to extract metadata from SQL Server. */
export interface DmvQuery {
  /**
   * The unique name/key of the query.
   *
   * Required ('schema-preview', 'nodes', 'columns', 'dependencies') warn when a custom YAML omits
   * them: the import cannot complete without them. Optional ones degrade silently by design:
   * 'all-objects' leaves cross-schema references unclassified, 'platform-info' leaves the platform
   * unknown, 'constraints' drops constraint enrichment, 'unique-indexes' leaves the unique keys to
   * the UQ rows of 'constraints'.
   */
  name: string;
  /** A human-readable description of the query's purpose. Never consumed by the import path. */
  description?: string;
  sql: string;
  /**
   * Execution phase: `1` preliminary (unfiltered), `2` main extraction (typically schema-filtered).
   * @defaultValue 2
   */
  phase?: number;
}

/**
 * Reduces connection info to exactly the fields that may be persisted. An allow-list read from
 * {@link LegacyConnectionInfoSchema}, so the two cannot drift.
 *
 * Not a deny-list: the source can be wider than the stored shape (legacy records carry
 * `applicationName`, `connectTimeout`, ...), and the strict read side would reject such a project
 * and discard it on the next load. The read side stays `.strict()` so a future leaked credential
 * cannot enter the store. This is the only write path; it parses what it built and so fails at
 * save time, not on load.
 *
 * @returns A persistable clone with only schema-declared fields; secrets are never among them.
 * @throws When the narrowed record still violates {@link LegacyConnectionInfoSchema}, e.g. a
 *   server-scoped profile with no `database`.
 */
export function stripSensitiveFields(source: Record<string, unknown>): StoredConnectionInfo {
  const persistable: Record<string, unknown> = {};
  for (const key of Object.keys(LegacyConnectionInfoSchema.shape)) {
    if (source[key] !== undefined) persistable[key] = source[key];
  }
  return LegacyConnectionInfoSchema.parse(persistable);
}

const DmvQueriesConfigSchema = z.object({
  version: z.union([
    z.number().int().positive(),
    z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive()),
  ]).optional(),
  queries: z.array(z.unknown()).optional()
}).passthrough();

/** Root configuration structure for DMV query definition files. */
export interface DmvQueriesConfig {
  version: number;
  queries: DmvQuery[];
}

/** Parses the text of a DMV queries YAML file; `version` and `queries` may be absent. */
export function parseDmvQueriesYaml(text: string) {
  return DmvQueriesConfigSchema.parse(yaml.load(text));
}

/**
 * Validates the text of the built-in `assets/dmvQueries.yaml` against the catalog-only contract.
 *
 * @throws Safe error omitting draft/SQL text if the file has no valid `version` or `queries`
 *   array, declares an unsupported or duplicate query name, or contains non-catalog SQL.
 */
export function parseBuiltInDmvConfig(text: string): DmvQueriesConfig {
  return parseTrustedCatalogConfig(text);
}

/** Wraps an async operation with a timeout; rejects with `timeoutMessage` after `ms`. */
function withQueryTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let handle: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(handle)),
    new Promise<never>((_, reject) => {
      handle = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    }),
  ]);
}

/** Error text when a DMV query outlives its limit; `advice` is the host's words on raising it. */
function dmvTimeoutMessage(name: string, queryTimeoutMs: number, advice?: string): string {
  return `DMV query "${name}" timed out after ${queryTimeoutMs / 1000}s.${advice ? ` ${advice}` : ''}`;
}

/**
 * Runs one query on a session, bounded by an optional timeout. The session receives the same budget
 * and `signal` so a provider that owns the wire cancels the request instead of leaving it running
 * behind the timeout or an abort.
 */
async function runTimed(
  session: DbQuerySession,
  sql: string,
  timeoutMs: number | undefined,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<SimpleExecuteResult> {
  if (!timeoutMs) return session.executeSimpleQuery(sql, signal && { signal });
  return withQueryTimeout(session.executeSimpleQuery(sql, { timeoutMs, timeoutMessage, signal }), timeoutMs, timeoutMessage);
}

/**
 * Runs `queries` sequentially and reports `step/total/label` before each. An aborted `signal` stops
 * the sweep before the next query.
 */
async function runDmvQueries(
  session: DbQuerySession,
  queries: DmvQuery[],
  logger: Logger,
  onProgress: ((step: number, total: number, label: string) => void) | undefined,
  queryTimeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<Map<string, SimpleExecuteResult>> {
  const results = new Map<string, SimpleExecuteResult>();
  const total = queries.length;

  for (let i = 0; i < total; i++) {
    signal?.throwIfAborted();
    const query = queries[i];
    const step = i + 1;

    onProgress?.(step, total, query.name);
    logger.debug(`Executing ${query.name} (${step}/${total}) — SQL: ${trunc(sanitizeForLog(query.sql), 300)}`);

    const start = Date.now();
    const result = await runTimed(session, query.sql, queryTimeoutMs, dmvTimeoutMessage(query.name, queryTimeoutMs ?? 0, session.timeoutAdvice), signal);
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);

    logger.debug(`Query '${query.name}' — ${result.rowCount} rows (${elapsed}s)`);
    results.set(query.name, result);
  }

  return results;
}

/**
 * Executes a batch of DMV queries sequentially; returns a map of query name to result.
 *
 * @param queryTimeoutMs - Optional per-query timeout in milliseconds.
 * @param signal - Cancels the running query and skips the rest.
 */
export function executeDmvQueries(
  session: DbQuerySession,
  queries: DmvQuery[],
  outputChannel: LogChannel,
  onProgress?: (step: number, total: number, label: string) => void,
  queryTimeoutMs?: number,
  signal?: AbortSignal,
): Promise<Map<string, SimpleExecuteResult>> {
  assertPermittedCatalogSql(queries);
  return runDmvQueries(session, queries, Logger.create(outputChannel, 'DB'), onProgress, queryTimeoutMs, signal);
}

/**
 * Whether a query belongs to the schema-filtered Phase 2 sweep. Callers size progress with this
 * predicate: `phase: 1` means "not schema-filtered", not "runs during Phase 1" (the platform probe
 * carries that tag while running at Phase 2 time), so a copy would miscount the steps.
 */
export const isPhase2Query = (q: DmvQuery): boolean => (q.phase ?? 2) !== 1;

/**
 * Executes the Phase 2 queries among `queries` with `{{SCHEMAS}}` substitution from `schemas`.
 *
 * @param queryTimeoutMs - Optional per-query timeout in milliseconds.
 * @param signal - Cancels the running query and skips the rest.
 */
export function executeDmvQueriesFiltered(
  session: DbQuerySession,
  queries: DmvQuery[],
  schemas: string[],
  outputChannel: LogChannel,
  onProgress?: (step: number, total: number, label: string) => void,
  queryTimeoutMs?: number,
  signal?: AbortSignal,
): Promise<Map<string, SimpleExecuteResult>> {
  const logger = Logger.create(outputChannel, 'DB');
  const phase2Queries = queries.filter(isPhase2Query);
  assertPermittedCatalogSql(phase2Queries);

  for (const q of phase2Queries) {
    const warning = validateSchemaPlaceholder(q.name, q.sql, q.phase ?? 2);
    if (warning) logger.warn(warning);
  }

  // A schema name can close a comment or string around the placeholder, so the SQL as sent is
  // checked too. Its length follows the number of schemas, which no size limit may refuse.
  const sent = phase2Queries.map(q => ({ ...q, sql: expandSchemaPlaceholder(q.sql, schemas) }));
  assertPermittedCatalogSql(sent, Infinity);

  return runDmvQueries(session, sent, logger, onProgress, queryTimeoutMs, signal);
}

/**
 * Executes a single SQL command without batching or placeholders.
 *
 * @param timeout - Optional budget; the session cancels the request when it is spent.
 * @param signal - Cancels the request.
 */
export async function executeSimpleQuery(
  session: DbQuerySession,
  sql: string,
  outputChannel: LogChannel,
  timeout?: { ms: number; message: string },
  signal?: AbortSignal,
): Promise<SimpleExecuteResult> {
  const logger = Logger.create(outputChannel, 'DB');
  logger.debug(`Executing simple query — SQL: ${trunc(sanitizeForLog(sql), 300)}`);
  const start = Date.now();
  const result = await runTimed(session, sql, timeout?.ms, timeout?.message ?? '', signal);
  logger.debug(`Simple query — ${result.rowCount} rows (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  return result;
}
