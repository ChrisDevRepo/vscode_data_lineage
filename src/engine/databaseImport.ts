/** Database import service: a session in, a schema preview or a lineage model out; no host. */

import type { SimpleExecuteResult } from '../types/database';
import { errorMessage } from '../utils/errorMessage';
import { Logger, type LogChannel } from '../utils/log';
import { assertPermittedCatalogSql } from './catalogQueryGuard';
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
 * @throws When the guard refuses a query, before any runs, or `schema-preview` is missing, fails
 *   or returns invalid metadata.
 */
export async function previewDatabase(
  session: DbQuerySession,
  { queries, timeoutMs, signal }: { queries: DmvQuery[]; timeoutMs: number; signal?: AbortSignal },
  channel: LogChannel,
): Promise<SchemaPreview> {
  assertPermittedCatalogSql(queries);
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
 * @throws When the guard refuses a query, before any runs, or required metadata (`nodes`,
 *   `columns`, `dependencies`) is missing or invalid.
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
  assertPermittedCatalogSql(queries);
  const logger = Logger.create(channel, 'DB');
  logger.debug(`Running Phase 2 queries for schemas: ${schemas.join(', ')}`);
  const allObjectsQuery = queries.find(q => q.name === 'all-objects');
  const sourcesQuery = externalRefs && queries.find(q => q.name === 'data-sources');
  const leadSteps = 1 + Number(!!allObjectsQuery) + Number(!!sourcesQuery);
  const uniqueIndexesQuery = queries.find(q => q.name === 'unique-indexes');
  const estimatedSteps = queries.filter(isPhase2Query).length + leadSteps + Number(!!uniqueIndexesQuery);
  onProgress?.(1, estimatedSteps, 'Detecting database platform');
  const platformInfo = await loadDatabasePlatform(session, queries, channel, timeoutMs, signal);
  const applicable = platformQueries(queries, platformInfo);
  const loadUniqueKeys = uniqueIndexesQuery && !isWarehouseEngine(platformInfo);
  const totalSteps = applicable.filter(isPhase2Query).length + leadSteps + Number(!!loadUniqueKeys);
  const loadOptional = async (query: DmvQuery, label: string, consequence: string): Promise<SimpleExecuteResult | undefined> => {
    try {
      const results = await executeDmvQueries(session, [query], channel, undefined, timeoutMs, signal);
      return optionalMetadata(query.name, results.get(query.name), logger);
    } catch (err) {
      signal?.throwIfAborted();
      const number = sqlErrorNumber(err);
      const reason = number === undefined ? '' : ` (SQL error ${number})`;
      logger.warn(`${label} unavailable${reason} — ${consequence}`);
      if (number === undefined) logger.debug(`${label} failed — ${errorMessage(err)}`);
      return undefined;
    }
  };
  let allObjectsResult: SimpleExecuteResult | undefined;
  if (allObjectsQuery) {
    onProgress?.(2, totalSteps, 'Loading object catalog');
    allObjectsResult = await loadOptional(allObjectsQuery, 'Object catalog', 'cross-schema references stay unresolved');
  }
  let dataSources: SimpleExecuteResult | undefined;
  if (sourcesQuery) {
    onProgress?.(leadSteps, totalSteps, 'Loading external data sources');
    dataSources = await loadOptional(sourcesQuery, 'External data sources', 'relative paths keep their source names');
  }
  const resultMap = await executeDmvQueriesFiltered(
    session, applicable, schemas, channel,
    onProgress && ((step, _total, label) => onProgress(step + leadSteps, totalSteps, label)),
    timeoutMs,
    signal,
  );
  let uniqueIndexesResult: SimpleExecuteResult | undefined;
  if (loadUniqueKeys) {
    onProgress?.(totalSteps, totalSteps, 'Loading unique keys');
    uniqueIndexesResult = await loadOptional(uniqueIndexesQuery, 'Unique key query', 'unique keys come from the unique constraints');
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
    dataSources,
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
