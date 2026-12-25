/**
 * SQL generation and result parsing for table-level data profiling: type-aware, single-pass
 * aggregation queries (distinct counts, null percentages, min/max, mean, standard deviation,
 * zero/empty counts) for SQL Server 2022+, Azure SQL, Synapse and Fabric DWH, with automatic
 * sampling and platform-specific optimizations such as `APPROX_COUNT_DISTINCT`.
 */

import {
  ENGINE_EDITION_FABRIC, ENGINE_EDITION_SYNAPSE_DEDICATED, type ColumnDef, type ObjectType,
  type TableStatsConfig,
} from './types';
import type { SimpleExecuteResult } from '../types/database';
import type { LogChannel } from '../utils/log';
import { extractBaseType, quoteIdentifier } from '../utils/sql';
import { executeSimpleQuery } from './connectionManager';
import type { DbProfilingSession } from './db/dbSession';
import type { ColumnStats, TableStats } from './shared/bridgeContract';

export type StatsMode = 'quick' | 'standard';

/** Internal classification for determining applicable aggregations. */
type ColCategory = 'integer' | 'decimal' | 'string' | 'datetime' | 'boolean' | 'uuid' | 'skip';

/** Mapping of SQL Server base types to profiling categories. */
const TYPE_CATEGORIES: Record<string, ColCategory> = {
  int: 'integer', bigint: 'integer', smallint: 'integer', tinyint: 'integer',
  decimal: 'decimal', numeric: 'decimal', float: 'decimal', real: 'decimal',
  money: 'decimal', smallmoney: 'decimal',
  varchar: 'string', nvarchar: 'string', char: 'string', nchar: 'string',
  date: 'datetime', datetime: 'datetime', datetime2: 'datetime',
  smalldatetime: 'datetime', datetimeoffset: 'datetime', time: 'datetime',
  bit: 'boolean',
  uniqueidentifier: 'uuid',
  binary: 'skip', varbinary: 'skip', image: 'skip',
  text: 'skip', ntext: 'skip', xml: 'skip',
  geography: 'skip', geometry: 'skip', hierarchyid: 'skip',
  sql_variant: 'skip', timestamp: 'skip', rowversion: 'skip', sysname: 'skip',
};

/** String types whose `= ''` also matches whitespace-only values, so emptiness uses byte length. */
const VARIABLE_LENGTH_STRINGS: ReadonlySet<string> = new Set(['varchar', 'nvarchar']);

/** Classifies a column definition into a category; `skip` for computed/unprofilable. @internal */
export function classifyColumn(col: ColumnDef): ColCategory {
  if (col.extra === 'COMPUTED') return 'skip';
  const base = extractBaseType(col.type);
  return TYPE_CATEGORIES[base] ?? 'skip';
}

const qi = quoteIdentifier;

/**
 * Result-column alias of one aggregate of the column at `index`. Positional, so the alias length is
 * independent of the column name (an identifier is at most 128 characters) and two columns never
 * share an alias.
 */
function aggregateAlias(index: number, suffix: string): string {
  return `c${index}_${suffix}`;
}

/** Largest magnitude a float column may hold for AVG/STDEV to stay in range (variance squares). */
const FLOAT_MOMENT_LIMIT = '1E+150';

/**
 * Builds a mean or standard-deviation aggregate over a float column that cannot raise an arithmetic
 * overflow: values beyond {@link FLOAT_MOMENT_LIMIT} are left out and their presence turns the
 * statistic into NULL, which the reader reports as absent.
 */
function floatMomentFragment(aggregate: 'AVG' | 'STDEV', qn: string, alias: string): string {
  const inRange = `CASE WHEN ABS(${qn}) <= ${FLOAT_MOMENT_LIMIT} THEN ${qn} END`;
  return `CASE WHEN MAX(ABS(${qn})) > ${FLOAT_MOMENT_LIMIT} THEN NULL ELSE ${aggregate}(${inRange}) END AS ${alias}`;
}

/** Pair of column name and its generated SQL aggregation fragments. */
interface ColumnAggregation {
  colName: string;
  fragments: string[];
  category: ColCategory;
}

/**
 * Generates SQL aggregation fragments for a set of columns for the requested mode.
 *
 * @param useApprox - Whether to use faster `APPROX_COUNT_DISTINCT`.
 * @param maxColumns - Budget for total columns profiled in a single pass.
 * @internal
 */
export function buildColumnAggregations(
  cols: ColumnDef[],
  useApprox: boolean,
  mode: StatsMode,
  maxColumns?: number,
): ColumnAggregation[] {
  const result: ColumnAggregation[] = [];
  let profiled = 0;

  for (const [index, col] of cols.entries()) {
    const cat = classifyColumn(col);
    if (cat === 'skip') continue;

    if (maxColumns !== undefined && profiled >= maxColumns) continue;
    profiled++;

    const qn = qi(col.name);
    const fragments: string[] = [];
    const alias = (suffix: string) => qi(aggregateAlias(index, suffix));

    if (useApprox) {
      fragments.push(`APPROX_COUNT_DISTINCT(${qn}) AS ${alias('d')}`);
    } else {
      fragments.push(`COUNT(DISTINCT ${qn}) AS ${alias('d')}`);
    }

    const isNullable = col.nullable === 'NULL';
    if (isNullable) {
      fragments.push(`SUM(CASE WHEN ${qn} IS NULL THEN 1 ELSE 0 END) AS ${alias('n')}`);
    }

    if (mode === 'standard') {
      if (cat === 'integer' || cat === 'decimal') {
        fragments.push(`MIN(${qn}) AS ${alias('min')}`);
        fragments.push(`MAX(${qn}) AS ${alias('max')}`);
        if (extractBaseType(col.type) === 'float') {
          fragments.push(floatMomentFragment('AVG', qn, alias('avg')));
          fragments.push(floatMomentFragment('STDEV', qn, alias('sd')));
        } else {
          fragments.push(`AVG(CAST(${qn} AS float)) AS ${alias('avg')}`);
          fragments.push(`STDEV(CAST(${qn} AS float)) AS ${alias('sd')}`);
        }
        if (isNullable) {
          fragments.push(`SUM(CASE WHEN ${qn} = 0 THEN 1 ELSE 0 END) AS ${alias('z')}`);
        }
      } else if (cat === 'datetime') {
        fragments.push(`MIN(${qn}) AS ${alias('min')}`);
        fragments.push(`MAX(${qn}) AS ${alias('max')}`);
      } else if (cat === 'string') {
        fragments.push(`MIN(LEN(${qn})) AS ${alias('minl')}`);
        fragments.push(`MAX(LEN(${qn})) AS ${alias('maxl')}`);
        const isEmpty = VARIABLE_LENGTH_STRINGS.has(extractBaseType(col.type)) ? `DATALENGTH(${qn}) = 0` : `${qn} = ''`;
        fragments.push(`SUM(CASE WHEN ${isEmpty} THEN 1 ELSE 0 END) AS ${alias('e')}`);
      }
    }

    result.push({ colName: col.name, fragments, category: cat });
  }

  return result;
}

/** Result column that carries the number of rows the query actually read. @internal */
export const PROFILE_ROWS_ALIAS = '__rows';

/**
 * How a profiling query reads the object, decided once from known facts so the SQL and the stats
 * label come from the same value. `percent` is the share of the row count the sample targets.
 */
type ProfilingSample =
  | { kind: 'none' }
  | { kind: 'bounded'; rows: number; sampled: boolean }
  | { kind: 'top'; rows: number; percent: number }
  | { kind: 'tablesample'; percent: number };

/** Facts about the profiled object that decide whether `TABLESAMPLE` is valid on it. */
interface ProfilingTarget {
  /** Type in the loaded model; `undefined` when the model does not know the object. */
  type: ObjectType | undefined;
  /** `TableIsMemoryOptimized` read with the row count; `false` when unknown. */
  memoryOptimized: boolean;
}

/**
 * Picks the sampling clause. `TABLESAMPLE` is valid only on a known local disk-based table of an
 * edition that supports it (not Fabric, Synapse, a view, an external or memory-optimized table);
 * every other case takes the first `sampleSize` rows (`TOP`), which is valid everywhere.
 *
 * @param engineEdition - SQL Server engine edition for platform-specific sampling.
 * @param target - Facts about the profiled object.
 * @param rowCount - Catalog estimate or the number of rows returned by the bounded probe.
 * @param sampleThreshold - Row count above which sampling applies.
 * @param sampleSize - Target row count for the sample.
 * @param boundedCount - The count was capped by the probe.
 * @internal
 */
export function planProfilingSample(
  engineEdition: number,
  target: ProfilingTarget,
  rowCount: number,
  sampleThreshold: number,
  sampleSize: number,
  boundedCount = engineEdition === ENGINE_EDITION_FABRIC,
): ProfilingSample {
  if (boundedCount) {
    // The probe stops one row beyond the threshold. It cannot provide a sample percentage.
    const sampled = rowCount > sampleThreshold;
    return { kind: 'bounded', rows: sampled ? sampleSize : sampleThreshold + 1, sampled };
  }
  if (rowCount <= sampleThreshold) return { kind: 'none' };
  const percent = computeSamplePercent(sampleSize, rowCount);
  const tablesampleValid = target.type === 'table' && !target.memoryOptimized
    && engineEdition !== ENGINE_EDITION_SYNAPSE_DEDICATED;
  return tablesampleValid ? { kind: 'tablesample', percent } : { kind: 'top', rows: sampleSize, percent };
}

/**
 * Assembles the full profiling SELECT. A `TOP` sample aggregates over a derived table of the first
 * rows, because `TOP` on the aggregate query would only limit the single result row. The count
 * measures the same rows as the column aggregates, including an empty sample.
 *
 * @param sample - Sampling decision from {@link planProfilingSample}.
 * @internal
 */
export function buildProfilingQuery(
  schema: string,
  tableName: string,
  aggregations: ColumnAggregation[],
  sample: ProfilingSample,
): string {
  const allFragments = aggregations.flatMap(a => a.fragments);
  if (allFragments.length === 0) return '';

  const columnsAgg = [`COUNT_BIG(*) AS ${qi(PROFILE_ROWS_ALIAS)}`, ...allFragments].join(',\n  ');
  const fullTable = `${qi(schema)}.${qi(tableName)}`;
  const source = sample.kind === 'top' || sample.kind === 'bounded'
    ? `(SELECT TOP ${sample.rows} * FROM ${fullTable}) AS ${qi('sample')}`
    : `${fullTable}${sample.kind === 'tablesample' ? ` TABLESAMPLE(${sample.percent} PERCENT)` : ''}`;

  return `SELECT ${columnsAgg}\nFROM ${source}`;
}

/** Bracket-quotes and escapes a string for use in dynamic SQL literals. */
function qiStr(name: string): string {
  return qi(name).replace(/'/g, "''");
}

/**
 * Estimates rows from `sys.partitions` for the heap or clustered index. The second column is
 * `TableIsMemoryOptimized` (1, 0, or NULL where the platform cannot tell).
 * @internal
 */
export function buildRowCountQuery(schema: string, tableName: string): string {
  const objectId = `OBJECT_ID(N'${qiStr(schema)}.${qiStr(tableName)}')`;
  return `SELECT SUM(p.rows) AS row_count, OBJECTPROPERTY(${objectId}, 'TableIsMemoryOptimized') AS is_memory_optimized
FROM sys.partitions p
WHERE p.object_id = ${objectId}
  AND p.index_id IN (0, 1)`;
}

/**
 * Sampling percentage for `TABLESAMPLE`, in `[1, 100]`; 100 when the row count is unknown or 0.
 * @internal
 */
export function computeSamplePercent(sampleSize: number, rowCount: number): number {
  if (rowCount <= 0) return 100;
  return Math.min(100, Math.ceil((sampleSize / rowCount) * 100));
}

/**
 * Formats a raw database datetime string compactly: date only when the time is midnight, otherwise
 * `date hh:mm`; non-datetime input is returned unchanged.
 * @internal
 */
export function compactDate(raw: string): string {
  if (!raw || raw === 'NULL') return raw;
  const trimmed = raw.trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?/);
  if (!match) return trimmed;

  const [, datePart, hh, mm, ss, ms] = match;
  if (hh === '00' && mm === '00' && (!ss || ss === '00') && (!ms || /^0+$/.test(ms))) {
    return datePart;
  }
  return `${datePart} ${hh}:${mm}`;
}

function requireCount(raw: string | undefined, source: string, maximum = Number.MAX_SAFE_INTEGER): number {
  const count = Number(raw);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count > maximum) {
    throw new Error(`${source} count is unavailable. Profiling stopped.`);
  }
  return count;
}

/**
 * Parses a profiling query result. Unsupported or unselected columns are marked `skipped`.
 *
 * @param row - The raw relational result row.
 * @param sample - Catalog estimate and target percentage, or a row limit when the total is unknown.
 * @param aggregations - Requested column aggregates; defaults to all supported columns.
 * @internal
 */
export function parseProfilingResult(
  row: Record<string, string>,
  cols: ColumnDef[],
  sample?: { estimatedRowCount: number; samplePercent: number } | { sampleLimit: number },
  aggregations?: ColumnAggregation[],
): TableStats {
  const rowCount = requireCount(row[PROFILE_ROWS_ALIAS], 'Aggregate row');
  const columns: ColumnStats[] = [];
  const warnings: string[] = [];
  const selected = aggregations && new Set(aggregations.map(a => a.colName));

  function safeInt(raw: string | undefined, label: string): number {
    if (raw === undefined) return 0;
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) {
      warnings.push(`${label}: expected number, got '${raw}'`);
      return 0;
    }
    return n;
  }

  function safeFloat(raw: string | undefined, label: string): number | undefined {
    if (raw === undefined) return undefined;
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) {
      warnings.push(`${label}: expected number, got '${raw}'`);
      return undefined;
    }
    return n;
  }

  for (const [index, col] of cols.entries()) {
    const cat = classifyColumn(col);
    const isNullable = col.nullable === 'NULL';

    if (cat === 'skip' || (selected && !selected.has(col.name))) {
      columns.push({
        name: col.name,
        type: col.type,
        distinctCount: 0,
        nullCount: null,
        nullPercent: null,
        completeness: 1,
        uniqueness: 0,
        skipped: true,
      });
      continue;
    }

    const distinctCount = requireCount(row[aggregateAlias(index, 'd')], `${col.name} distinct`);
    const nullCount = isNullable && rowCount > 0
      ? requireCount(row[aggregateAlias(index, 'n')], `${col.name} null`, rowCount) : null;
    const nullPercent = nullCount !== null ? (nullCount / rowCount) * 100 : null;
    const completeness = nullCount !== null ? 1 - (nullCount / rowCount) : 1;
    const uniqueness = rowCount > 0 ? Math.min(distinctCount / rowCount, 1) : 0;

    const entry: ColumnStats = {
      name: col.name,
      type: col.type,
      distinctCount,
      nullCount,
      nullPercent,
      completeness,
      uniqueness,
    };

    const minRaw = row[aggregateAlias(index, 'min')];
    const maxRaw = row[aggregateAlias(index, 'max')];
    const isDatetime = cat === 'datetime';
    if (minRaw !== undefined) entry.min = isDatetime ? compactDate(minRaw) : minRaw;
    if (maxRaw !== undefined) entry.max = isDatetime ? compactDate(maxRaw) : maxRaw;

    const avgRaw = row[aggregateAlias(index, 'avg')];
    const sdRaw = row[aggregateAlias(index, 'sd')];
    const mean = safeFloat(avgRaw, `${col.name} mean`);
    const stdDev = safeFloat(sdRaw, `${col.name} stdDev`);
    if (mean !== undefined) entry.mean = mean;
    if (stdDev !== undefined) entry.stdDev = stdDev;

    const minlRaw = row[aggregateAlias(index, 'minl')];
    const maxlRaw = row[aggregateAlias(index, 'maxl')];
    if (minlRaw !== undefined) entry.minLength = safeInt(minlRaw, `${col.name} minLen`);
    if (maxlRaw !== undefined) entry.maxLength = safeInt(maxlRaw, `${col.name} maxLen`);

    const zRaw = row[aggregateAlias(index, 'z')];
    if (zRaw !== undefined) entry.zeroCount = safeInt(zRaw, `${col.name} zeroCount`);

    const eRaw = row[aggregateAlias(index, 'e')];
    if (eRaw !== undefined) entry.emptyCount = safeInt(eRaw, `${col.name} emptyCount`);

    columns.push(entry);
  }

  const stats = { rowCount, columns, warnings: warnings.length > 0 ? warnings : undefined };
  // A TOP query returning fewer rows than its cap exhausted the table, even after a deletion.
  if (!sample || ('sampleLimit' in sample && rowCount < sample.sampleLimit)) return { ...stats, sampled: false };
  return { ...stats, sampled: true, ...sample };
}

/**
 * Turns the single row of a profiling query into the name → value map {@link parseProfilingResult}
 * reads. A NULL cell is left out, so an aggregate over no values (MIN of an all-NULL column) is
 * absent rather than the text `NULL`.
 * @internal
 */
export function profilingRowFromResult(result: SimpleExecuteResult): Record<string, string> {
  const row: Record<string, string> = {};
  const cells = result.rows[0] ?? [];
  result.columnInfo.forEach((column, i) => {
    const cell = cells[i];
    if (cell && !cell.isNull) row[column.columnName] = cell.displayValue;
  });
  return row;
}

/**
 * Profiles one table or view on `session`: the row count, the sampling plan, then one aggregation
 * query. Host-free; the caller owns the connection, the settings and the delivery of the result.
 *
 * @returns The statistics, or `undefined` when no column can be profiled (type unsupported or
 *   excluded by `maxColumns`).
 * @param signal - Cancels the running query.
 * @throws When a query fails, times out, is aborted or returns no usable count.
 */
export async function profileTable(
  session: DbProfilingSession,
  { schema, objectName, objectType, columns, mode }: {
    schema: string;
    objectName: string;
    objectType: ObjectType | undefined;
    columns: ColumnDef[];
    mode: StatsMode;
  },
  limits: Pick<
    TableStatsConfig,
    'sampleThreshold' | 'sampleSize' | 'useApproxDistinct' | 'maxColumns' | 'queryTimeout'
  >,
  channel: LogChannel,
  signal?: AbortSignal,
): Promise<TableStats | undefined> {
  const budget = (query: string) => ({
    ms: limits.queryTimeout * 1000,
    message: `${query} query for ${schema}.${objectName} timed out after ${limits.queryTimeout}s.`,
  });
  const engineEdition = (await session.getServerInfo({
    timeoutMs: limits.queryTimeout * 1000, signal,
    timeoutMessage: `Server info query timed out after ${limits.queryTimeout}s.`,
  })).engineEditionId;
  const { useApproxDistinct, maxColumns, sampleThreshold, sampleSize } = limits;
  const warehouse = engineEdition === ENGINE_EDITION_FABRIC;
  if (!Number.isSafeInteger(sampleThreshold + 1) || sampleThreshold < 0
    || !Number.isSafeInteger(sampleSize) || sampleSize < 1) {
    throw new Error('Invalid profiling limits.');
  }
  const aggregations = buildColumnAggregations(columns, useApproxDistinct, mode, maxColumns);
  if (!aggregations.length) return undefined;
  const readCount = async (sql: string) =>
    profilingRowFromResult(await executeSimpleQuery(session, sql, channel, budget('Row count'), signal));
  const catalog = warehouse ? undefined : await readCount(buildRowCountQuery(schema, objectName));
  // Ordinary views and external tables have no partitions; indexed views keep their estimate.
  const boundedCount = warehouse
    || ((objectType === 'view' || objectType === 'external') && catalog?.row_count === undefined);
  const metadata = boundedCount ? await readCount(
    `SELECT COUNT_BIG(*) AS row_count FROM (SELECT TOP (${sampleThreshold + 1}) 1 AS n FROM ${qi(schema)}.${qi(objectName)}) AS probe`,
  ) : catalog;
  const count = requireCount(metadata?.row_count, boundedCount ? 'Probe row' : 'Catalog row');
  const target = { type: objectType, memoryOptimized: catalog?.is_memory_optimized === '1' };
  const sample = planProfilingSample(engineEdition, target, count, sampleThreshold, sampleSize, boundedCount);
  const profilingSql = buildProfilingQuery(schema, objectName, aggregations, sample);

  const profilingResult = await executeSimpleQuery(session, profilingSql, channel, budget('Profiling'), signal);
  const row = profilingRowFromResult(profilingResult);
  if (sample.kind === 'bounded') {
    const stats = parseProfilingResult(row, columns, sample.sampled ? { sampleLimit: sample.rows } : undefined, aggregations);
    if (!sample.sampled && stats.rowCount >= sample.rows) {
      throw new Error('The table crossed the sampling threshold during profiling. Refresh statistics.');
    }
    return stats;
  }
  return parseProfilingResult(row, columns, sample.kind === 'none'
    ? undefined : { estimatedRowCount: count, samplePercent: sample.percent }, aggregations);
}
