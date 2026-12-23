/** Database import service: a session in, a schema preview or a lineage model out; no host. */

import type { SimpleExecuteResult } from '../types/database';
import { errorMessage } from '../utils/errorMessage';
import { Logger, type LogChannel } from '../utils/log';
import { executeDmvQueries, executeDmvQueriesFiltered, isPhase2Query, REQUIRED_DMV_QUERIES, type DmvQuery } from './connectionManager';
import { sqlErrorNumber, type DbImportSession, type DbQuerySession } from './db/dbSession';
import type { CompiledParseRules } from './sqlBodyParser';
import { buildModelFromDmv, buildSchemaPreview, isWarehouseEngine, platformQueries, validateQueryResult, type DmvResults } from './dmvExtractor';
import type { DatabaseModel, SchemaPreview } from './types';

/** The probe must not inherit the bulk-query budget; an unreachable server would stall it. */
const PLATFORM_PROBE_TIMEOUT_MS = 10_000;

function requireMetadata(name: string, result: SimpleExecuteResult): SimpleExecuteResult {
  const missing = validateQueryResult(name, result);
  if (missing.length) throw new Error(`Invalid '${name}' metadata: missing columns ${missing.join(', ')}`);
  return result;
}

function optionalMetadata(
  name: string, result: SimpleExecuteResult | undefined, logger: Logger,
): SimpleExecuteResult | undefined {
  if (!result) return undefined;
  const missing = validateQueryResult(name, result);
  if (missing.length) {
    logger.warn(`Ignoring '${name}' metadata: missing columns ${missing.join(', ')}`);
    return undefined;
  }
  return result;
}

/**
 * Probes the platform; a failed or unusable probe yields `undefined` (explicit unknown platform),
 * never a guessed default. `getServerInfo` is no fallback: it sends the same query.
 */
async function loadDatabasePlatform(
  session: DbQuerySession,
  queries: DmvQuery[],
  channel: LogChannel,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SimpleExecuteResult | undefined> {
  const logger = Logger.create(channel, 'DB');
  const platformQuery = queries.find(q => q.name === 'platform-info');
  const probeTimeoutMs = Math.min(timeoutMs, PLATFORM_PROBE_TIMEOUT_MS);

  if (platformQuery) {
    try {
      const resultMap = await executeDmvQueries(session, [platformQuery], channel, undefined, probeTimeoutMs, signal);
      const platformInfo = resultMap.get('platform-info');
      const missingColumns = platformInfo ? validateQueryResult('platform-info', platformInfo) : [];
      if (platformInfo?.rows.length && missingColumns.length === 0) return platformInfo;
      const reason = missingColumns.length ? `missing columns: ${missingColumns.join(', ')}` : 'no rows';
      logger.debug(
        `Platform query returned unusable metadata (${reason}) — platform will be explicit unknown`,
      );
    } catch (err) {
      signal?.throwIfAborted();
      const number = sqlErrorNumber(err);
      const reason = number === undefined ? '' : ` (SQL error ${number})`;
      logger.warn(`Platform query failed${reason} — platform will be explicit unknown`);
      if (number === undefined) logger.debug(`Platform query failed — ${errorMessage(err)}`);
    }
  } else {
    logger.debug('Custom DMV configuration has no platform-info query — platform will be explicit unknown');
  }
  return undefined;
}

/**
 * Phase 1: lists the schemas of the connected database with their object counts, so the caller can
 * pick which to import.
 *
 * @throws When `schema-preview` is missing, fails, or returns invalid metadata.
 */
export async function previewDatabase(
  session: DbQuerySession,
  { queries, timeoutMs, signal }: { queries: DmvQuery[]; timeoutMs: number; signal?: AbortSignal },
  channel: LogChannel,
): Promise<SchemaPreview> {
  const logger = Logger.create(channel, 'DB');
  const name = REQUIRED_DMV_QUERIES.schemaPreview;
  const previewQuery = queries.find(q => q.name === name);
  if (!previewQuery) throw new Error(`Missing ${name} query`);
  logger.debug('Running schema preview query');
  const resultMap = await executeDmvQueries(session, [previewQuery], channel, undefined, timeoutMs, signal);
  const result = resultMap.get(name);
  if (!result) throw new Error('No schema preview result');
  const preview = buildSchemaPreview(
    requireMetadata(name, result),
    await loadDatabasePlatform(session, queries, channel, timeoutMs, signal),
  );
  logger.info(`Phase 1 Complete — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
  return preview;
}

/**
 * Phase 2: runs the schema-filtered queries for `schemas` and builds the lineage model.
 *
 * @param onProgress - Optional step callback. Total includes the platform probe and catalog.
 * @throws When required metadata (`nodes`, `columns`, `dependencies`) is missing or invalid.
 */
export async function importDatabase(
  session: DbImportSession,
  { parseRules, schemas, queries, timeoutMs, externalRefs, signal }: {
    parseRules: CompiledParseRules;
    schemas: string[];
    queries: DmvQuery[];
    timeoutMs: number;
    externalRefs: boolean;
    signal?: AbortSignal;
  },
  channel: LogChannel,
  onProgress?: (step: number, total: number, label: string) => void,
): Promise<DatabaseModel> {
  const logger = Logger.create(channel, 'DB');
  logger.debug(`Running Phase 2 queries for schemas: ${schemas.join(', ')}`);
  const allObjectsQuery = queries.find(q => q.name === 'all-objects');
  const leadSteps = allObjectsQuery ? 2 : 1;
  const uniqueIndexesQuery = queries.find(q => q.name === 'unique-indexes');
  const trailingSteps = uniqueIndexesQuery ? 1 : 0;
  const totalSteps = queries.filter(isPhase2Query).length + leadSteps + trailingSteps;
  onProgress?.(1, totalSteps, 'Detecting database platform');
  const platformInfo = await loadDatabasePlatform(session, queries, channel, timeoutMs, signal);
  let allObjectsResult: SimpleExecuteResult | undefined;
  if (allObjectsQuery) {
    onProgress?.(2, totalSteps, 'Loading object catalog');
    try {
      const catalogMap = await executeDmvQueries(session, [allObjectsQuery], channel, undefined, timeoutMs, signal);
      allObjectsResult = optionalMetadata('all-objects', catalogMap.get('all-objects'), logger);
    } catch (err) {
      signal?.throwIfAborted();
      const number = sqlErrorNumber(err);
      const reason = number === undefined ? '' : ` (SQL error ${number})`;
      logger.warn(`Object catalog unavailable${reason} — cross-schema references stay unresolved`);
      if (number === undefined) logger.debug(`Object catalog query failed — ${errorMessage(err)}`);
    }
  }
  const resultMap = await executeDmvQueriesFiltered(
    session, platformQueries(queries, platformInfo), schemas, channel,
    onProgress && ((step, total, label) => onProgress(step + leadSteps, total + leadSteps + trailingSteps, label)),
    timeoutMs,
    signal,
  );
  let uniqueIndexesResult: SimpleExecuteResult | undefined;
  if (uniqueIndexesQuery && !isWarehouseEngine(platformInfo)) {
    onProgress?.(totalSteps, totalSteps, 'Loading unique keys');
    try {
      const keyMap = await executeDmvQueries(session, [uniqueIndexesQuery], channel, undefined, timeoutMs, signal);
      uniqueIndexesResult = optionalMetadata('unique-indexes', keyMap.get('unique-indexes'), logger);
    } catch (err) {
      signal?.throwIfAborted();
      const number = sqlErrorNumber(err);
      const reason = number === undefined ? '' : ` (SQL error ${number})`;
      logger.warn(`Unique key query unavailable${reason} — unique keys come from the unique constraints`);
      if (number === undefined) logger.debug(`Unique key query failed — ${errorMessage(err)}`);
    }
  }
  const requireResult = (name: string): SimpleExecuteResult => {
    const result = resultMap.get(name);
    if (!result) throw new Error(`No '${name}' result from Phase 2 DMV queries`);
    return requireMetadata(name, result);
  };
  const dmvResults: DmvResults = {
    nodes: requireResult(REQUIRED_DMV_QUERIES.nodes),
    columns: requireResult(REQUIRED_DMV_QUERIES.columns),
    dependencies: requireResult(REQUIRED_DMV_QUERIES.dependencies),
    constraints: optionalMetadata('constraints', resultMap.get('constraints'), logger),
    uniqueIndexes: uniqueIndexesResult,
    allObjects: allObjectsResult,
    platformInfo,
  };
  const parseLogger = Logger.create(channel, 'Parse');
  parseLogger.debug(`Phase 2 Resolution: Starting object parsing for ${dmvResults.nodes.rowCount} nodes...`);
  const { server, database } = session.connectionInfo;
  const model = buildModelFromDmv(parseRules, dmvResults, database, externalRefs, parseLogger);
  return { ...model, sourceIdentity: { server, database } };
}
