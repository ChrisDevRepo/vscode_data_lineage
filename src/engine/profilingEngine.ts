/**
 * SQL generation and result parsing for table-level data profiling: type-aware, single-pass
 * aggregation queries (distinct counts, null percentages, min/max, mean, standard deviation,
 * zero/empty counts) for SQL Server 2022+, Azure SQL, Synapse and Fabric DWH, with automatic
 * sampling and platform-specific optimizations such as `APPROX_COUNT_DISTINCT`.
 */

import { ENGINE_EDITION_FABRIC, ENGINE_EDITION_SYNAPSE_DEDICATED, type ColumnDef, type ObjectType } from './types';
import type { SimpleExecuteResult } from '../types/database';
import type { LogChannel } from '../utils/log';
import { quoteIdentifier } from '../utils/sql';
import { executeSimpleQuery } from './connectionManager';
import type { DbSession } from './db/dbSession';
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

/** Lowercase base type name without length/precision ('varchar(max)' -\> 'varchar'). @internal */
export function extractBaseType(typeStr: string): string {
  return typeStr.replace(/\(.*$/, '').trim().toLowerCase();
}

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

/** Result column that carries the number of rows a sampled query actually read. @internal */
export const SAMPLE_ROWS_ALIAS = '__rows';

/**
 * How a profiling query reads the object, decided once from known facts so the SQL and the stats
 * label come from the same value. `percent` is the share of the row count the sample targets.
 */
type ProfilingSample =
  | { kind: 'none' }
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
 * every other case takes the first
 * `sampleSize` rows (`TOP`), which is valid everywhere.
 *
 * @param engineEdition - SQL Server engine edition for platform-specific sampling.
 * @param target - Facts about the profiled object.
 * @param rowCount - Known total row count.
 * @param sampleThreshold - Row count above which sampling applies; negative disables sampling.
 * @param sampleSize - Target row count for the sample.
 * @internal
 */
export function planProfilingSample(
  engineEdition: number,
  target: ProfilingTarget,
  rowCount: number,
  sampleThreshold: number,
  sampleSize: number,
): ProfilingSample {
  if (!(rowCount > sampleThreshold && sampleThreshold >= 0)) return { kind: 'none' };
  const percent = computeSamplePercent(sampleSize, rowCount);
  const tablesampleValid = target.type === 'table' && !target.memoryOptimized
    && engineEdition !== ENGINE_EDITION_FABRIC
    && engineEdition !== ENGINE_EDITION_SYNAPSE_DEDICATED;
  return tablesampleValid ? { kind: 'tablesample', percent } : { kind: 'top', rows: sampleSize, percent };
}

/**
 * Assembles the full profiling SELECT. A `TOP` sample aggregates over a derived table of the first
 * rows, because `TOP` on the aggregate query would only limit the single result row. A sampled
 * query also returns the number of rows it read.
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

  const columnsAgg = allFragments.join(',\n  ');
  const fullTable = `${qi(schema)}.${qi(tableName)}`;
  const sampleRowsAgg = sample.kind === 'none' ? '' : `COUNT_BIG(*) AS ${qi(SAMPLE_ROWS_ALIAS)},\n  `;
  const source = sample.kind === 'top'
    ? `(SELECT TOP ${sample.rows} * FROM ${fullTable}) AS ${qi('sample')}`
    : `${fullTable}${sample.kind === 'tablesample' ? ` TABLESAMPLE(${sample.percent} PERCENT)` : ''}`;

  return `SELECT ${sampleRowsAgg}${columnsAgg}\nFROM ${source}`;
}

/** Bracket-quotes and escapes a string for use in dynamic SQL literals. */
function qiStr(name: string): string {
  return qi(name).replace(/'/g, "''");
}

/**
 * Row-count query summing `sys.partitions` rows for the heap/clustered index; the second column is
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

/** Short UI labels for base SQL types. */
const TYPE_BADGE_LABELS: Record<string, string> = {
  int: 'INT', bigint: 'INT', smallint: 'INT', tinyint: 'INT',
  decimal: 'DEC', numeric: 'DEC', float: 'DEC', real: 'DEC',
  money: 'DEC', smallmoney: 'DEC',
  varchar: 'STR', nvarchar: 'STR', char: 'STR', nchar: 'STR',
  date: 'DATE', datetime: 'DATE', datetime2: 'DATE',
  smalldatetime: 'DATE', datetimeoffset: 'DATE', time: 'TIME',
  bit: 'BIT',
  uniqueidentifier: 'UUID',
  binary: 'BIN', varbinary: 'BIN', image: 'BIN',
  text: 'TXT', ntext: 'TXT',
  xml: 'XML',
  geography: 'GEO', geometry: 'GEO', hierarchyid: 'HIER',
  sql_variant: 'VAR', timestamp: 'TS', rowversion: 'TS', sysname: 'STR',
};

/** 3-4 letter badge label for a SQL type: its base type's known label, else its first 4 letters. */
export function typeBadgeLabel(typeStr: string): string {
  const base = extractBaseType(typeStr);
  return TYPE_BADGE_LABELS[base] ?? base.toUpperCase().slice(0, 4);
}

/**
 * Parses the single-row result of a profiling query into structured TableStats. A column without
 * an aggregate in the row (skipped type or over the `maxColumns` budget) is marked `skipped`.
 *
 * @param row - The raw relational result row.
 * @param sampled - Whether sampling was used.
 * @param samplePercent - Percentage of rows sampled.
 * @internal
 */
export function parseProfilingResult(
  row: Record<string, string>,
  cols: ColumnDef[],
  rowCount: number,
  sampled: boolean,
  samplePercent?: number,
): TableStats {
  const columns: ColumnStats[] = [];
  const warnings: string[] = [];

  function safeInt(raw: string | undefined, label: string): number {
    if (raw === undefined) return 0;
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) {
      warnings.push(`${label}: expected number, got '${raw}'`);
      return 0;
    }
    return n;
  }

  const sampleRows = sampled && row[SAMPLE_ROWS_ALIAS] !== undefined ? safeInt(row[SAMPLE_ROWS_ALIAS], 'sample rows') : 0;
  const denominator = sampleRows > 0 ? sampleRows : rowCount;

  for (const [index, col] of cols.entries()) {
    const cat = classifyColumn(col);
    const isNullable = col.nullable === 'NULL';

    if (cat === 'skip' || row[aggregateAlias(index, 'd')] === undefined) {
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

    const distinctCount = safeInt(row[aggregateAlias(index, 'd')], `${col.name} distinct`);
    const nullCount = isNullable ? safeInt(row[aggregateAlias(index, 'n')], `${col.name} nulls`) : null;
    const nullPercent = nullCount !== null && denominator > 0 ? (nullCount / denominator) * 100 : null;
    const completeness = nullCount !== null && denominator > 0 ? 1 - (nullCount / denominator) : 1;
    const uniqueness = denominator > 0 ? Math.min(distinctCount / denominator, 1) : 0;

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
    if (avgRaw !== undefined) entry.mean = parseFloat(avgRaw) || 0;
    if (sdRaw !== undefined) entry.stdDev = parseFloat(sdRaw) || 0;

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

  return { rowCount, columns, sampled, samplePercent, warnings: warnings.length > 0 ? warnings : undefined };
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
 * @throws When a query fails, times out after `timeoutMs`, or the profiling query returns no rows.
 */
export async function profileTable(
  session: DbSession,
  { schema, objectName, objectType, columns, mode }: {
    schema: string;
    objectName: string;
    objectType: ObjectType | undefined;
    columns: ColumnDef[];
    mode: StatsMode;
  },
  { sampleThreshold, sampleSize, useApprox, maxColumns, timeoutMs }: {
    sampleThreshold: number;
    sampleSize: number;
    useApprox: boolean;
    maxColumns: number;
    timeoutMs: number;
  },
  { channel }: { channel: LogChannel },
): Promise<TableStats | undefined> {
  const budget = (query: string) => ({
    ms: timeoutMs, message: `${query} query for ${schema}.${objectName} timed out after ${timeoutMs / 1000}s.`,
  });
  const engineEdition = (await session.getServerInfo()).engineEditionId;
  const rowCountResult = await executeSimpleQuery(session, buildRowCountQuery(schema, objectName), channel, budget('Row count'));
  const rowCount = rowCountResult.rowCount > 0 ? parseInt(rowCountResult.rows[0][0].displayValue, 10) || 0 : 0;
  const memoryOptimized = rowCountResult.rowCount > 0 && rowCountResult.rows[0][1]?.displayValue === '1';

  const aggregations = buildColumnAggregations(columns, useApprox, mode, maxColumns);
  const sample = planProfilingSample(engineEdition, { type: objectType, memoryOptimized }, rowCount, sampleThreshold, sampleSize);
  const profilingSql = buildProfilingQuery(schema, objectName, aggregations, sample);
  if (!profilingSql) return undefined;

  const profilingResult = await executeSimpleQuery(session, profilingSql, channel, budget('Profiling'));
  if (!profilingResult.rows.length) {
    throw new Error(`Profiling query returned no rows for ${schema}.${objectName}`);
  }
  const sampled = sample.kind !== 'none';
  return parseProfilingResult(profilingRowFromResult(profilingResult), columns, rowCount, sampled, sampled ? sample.percent : undefined);
}
