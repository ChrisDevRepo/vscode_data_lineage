/**
 * The host-neutral answer to the detail panel's `table-stats-request`: which settings refuse it,
 * the limits it runs under, and the reply for each outcome. Any host calls it with its settings,
 * a profiler and a logger; the connection, its errors and its cleanup stay with the host.
 */

import { readDeclaredNumericSetting, type SettingReader } from '../configCore';
import { DEFAULT_CONFIG, type DatabaseModel, type LineageNode } from '../engine/types';
import { sqlErrorNumber } from '../engine/db/dbSession';
import type { profileTable } from '../engine/profilingEngine';
import { projectObject, type NodeSnapshotStore } from '../engine/shared/objectDetail';
import type {
  DetailPanelToExtensionMsg, ExtensionToDetailMsg, TableStats,
} from '../engine/shared/bridgeContract';
import type { Logger } from '../utils/log';
import { redactSecrets } from '../utils/redact';
import { schemaKey } from '../utils/sql';

export type TableStatsRequest = Extract<DetailPanelToExtensionMsg, { type: 'table-stats-request' }>;
export type TableStatsReply = Extract<
  ExtensionToDetailMsg, { type: 'table-stats-result' | 'table-stats-error' }
>;
/** The object to profile, and the limits, as `profileTable` takes them. */
type TableStatsTarget = Parameters<typeof profileTable>[1];
type TableStatsLimits = Parameters<typeof profileTable>[2];
/** Profiles on the host's session; resolves `undefined` when no column can be profiled. */
export type TableStatsProfiler = (
  target: TableStatsTarget, limits: TableStatsLimits,
) => Promise<TableStats | undefined>;

/** Loaded model slice {@link answerTableStats} validates targets against. */
interface TableStatsModel {
  identifierCaseSensitive?: DatabaseModel['identifierCaseSensitive'];
  nodes: ReadonlyArray<
    Pick<LineageNode, 'id' | 'schema' | 'name' | 'type' | 'columns' | 'bodyScript' | 'fks'>
  >;
}

/** Loaded project snapshot {@link answerTableStats} resolves targets and columns from. */
export interface TableStatsSource {
  model: TableStatsModel | null | undefined;
  columnStore?: NodeSnapshotStore;
}

/** What a host supplies to answer table-statistics requests. */
export interface TableStatsResponderDeps {
  /** Reads the `tableStatistics.*` settings as this host stores them. */
  settings: () => SettingReader;
  /** Names a setting for the user with the host's prefix; the bare key by default. */
  settingName?: (key: string) => string;
  /**
   * Text for a failure the host owns and already reported, such as a cancelled connection;
   * `undefined` leaves the failure to the SQL-number and generic mapping.
   */
  failure?: (err: unknown, objectRef: { schema: string; objectName: string }) => string | undefined;
  logger: Logger;
}

/**
 * Answers one `table-stats-request`: validates the target against the loaded model, enforces
 * setting refusals, then runs `profile` with canonical object metadata under the declared limits.
 * `profile` runs only for an admitted request, so a refused one opens nothing.
 *
 * @returns The statistics, or an error naming the missing object, the refusing setting, the missing
 *   columns or the failure.
 */
export async function answerTableStats(
  request: TableStatsRequest,
  source: TableStatsSource,
  profile: TableStatsProfiler,
  deps: TableStatsResponderDeps,
): Promise<TableStatsReply> {
  const { mode } = request;
  const { logger } = deps;
  const { model, columnStore } = source;
  const cs = model?.identifierCaseSensitive ?? false;
  const node = model?.nodes.find(
    n => schemaKey(n.schema, cs) === schemaKey(request.schema, cs)
      && schemaKey(n.name, cs) === schemaKey(request.objectName, cs),
  );
  if (!model || !node) {
    logger.warn('Table statistics refused — object not in loaded model');
    logger.debug(`Table statistics target not in model: ${request.schema}.${request.objectName}`);
    return {
      type: 'table-stats-error',
      objectRef: { schema: request.schema, objectName: request.objectName },
      message: 'Object is not in the loaded model.',
    };
  }
  const schema = node.schema;
  const objectName = node.name;
  const objectType = node.type;
  const columns = projectObject(node, columnStore).columns ?? [];
  const cfg = deps.settings();
  const setting = (key: string) => deps.settingName?.(key) ?? key;
  const defaults = DEFAULT_CONFIG.tableStatistics;
  const objectRef = { schema, objectName };
  const refusedBy = !cfg.get('tableStatistics.enabled', defaults.enabled) ? 'enabled'
    : mode === 'standard' && !cfg.get('tableStatistics.standardModeEnabled', defaults.standardModeEnabled) ? 'standardModeEnabled'
    : objectType === 'external' && cfg.get('tableStatistics.excludeExternalTables', defaults.excludeExternalTables) ? 'excludeExternalTables'
    : undefined;
  if (refusedBy) {
    logger.info(`Profiling refused by tableStatistics.${refusedBy} — request rejected`);
    logger.debug(`Rejected profiling target: ${schema}.${objectName}`);
    return { type: 'table-stats-error', objectRef, message: `Table profiling is disabled by ${setting(`tableStatistics.${refusedBy}`)}.` };
  }
  const limit = (key: 'sampleThreshold' | 'sampleSize' | 'maxColumns' | 'queryTimeout') =>
    readDeclaredNumericSetting(cfg, `tableStatistics.${key}`, defaults[key]);
  const limits = {
    sampleThreshold: limit('sampleThreshold'),
    sampleSize: limit('sampleSize'),
    useApproxDistinct: cfg.get('tableStatistics.useApproxDistinct', defaults.useApproxDistinct),
    maxColumns: limit('maxColumns'),
    queryTimeout: limit('queryTimeout'),
  };
  const t0 = Date.now();
  logger.debug(`Profiling started (mode=${mode}, columns=${columns.length})`);
  logger.debug(`Profiling target: ${schema}.${objectName}`);
  try {
    const stats = await profile({ schema, objectName, objectType, columns, mode }, limits);
    if (!stats) {
      logger.info('No profileable columns — nothing to query');
      return {
        type: 'table-stats-error', objectRef,
        message: `No profileable columns in ${schema}.${objectName} — the column types are not supported by statistics, or ${setting('tableStatistics.maxColumns')} excludes them all.`,
      };
    }
    const sampling = !stats.sampled ? '' : stats.sampleLimit !== undefined
      ? ` (sample limit ${stats.sampleLimit})` : ` (sampled ${stats.samplePercent}%)`;
    logger.info(`Table statistics ready — rows=${stats.rowCount}${sampling} (${((Date.now() - t0) / 1000).toFixed(2)}s)`);
    return { type: 'table-stats-result', objectRef, stats, mode };
  } catch (err) {
    const owned = deps.failure?.(err, objectRef);
    if (owned !== undefined) return { type: 'table-stats-error', objectRef, message: owned };
    const number = sqlErrorNumber(err);
    if (number !== undefined) {
      logger.error('Table profiling failed', { code: 'SQL', number });
      return { type: 'table-stats-error', objectRef, message: `Table profiling failed (SQL error ${number}).` };
    }
    logger.error('Profiling failed', { code: err instanceof Error ? err.name : typeof err });
    logger.debug(`Profiling failed — ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    return { type: 'table-stats-error', objectRef, message: redactSecrets(err instanceof Error ? err.message : String(err)) };
  }
}
