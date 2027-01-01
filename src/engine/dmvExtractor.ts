/**
 * Turns raw SQL Server DMV results into a structured database model: parses and validates the
 * `sys.*` result sets, rebuilds FK/UQ/CK constraints from rows, maps engine editions to platform
 * names, and builds the lightweight schema previews of Phase 1 exploration.
 */

import {
  DatabaseModel,
  SchemaInfo,
  SchemaPreview,
  DMV_TYPE_MAP,
  ExtractedObject,
  ExtractedDependency,
  ColumnDef,
  ForeignKeyInfo,
  ConstraintMaps,
  buildColumnDef,
  enrichColumnsWithConstraints,
  addUniqueKey,
  createEmptySchemaInfo,
  UNKNOWN_DB_PLATFORM,
  keyEnforcement,
} from './types';
import { buildModel, normalizeName } from './modelBuilder';
import type { CompiledParseRules } from './sqlBodyParser';
import type { SimpleExecuteResult, DbCellValue } from '../types/database';
import type { Logger } from '../utils/log';
import { quoteIdentifier, schemaKey } from '../utils/sql';
import type { DmvQuery } from './connectionManager';

/** Aggregates raw query results from various system catalog views. */
export interface DmvResults {
  /** Core object definitions (tables, views, procedures) and their body scripts. */
  nodes: SimpleExecuteResult;
  columns: SimpleExecuteResult;
  dependencies: SimpleExecuteResult;
  /** Full cross-schema catalog for dependency resolution. */
  allObjects?: SimpleExecuteResult;
  constraints?: SimpleExecuteResult;
  dataSources?: SimpleExecuteResult;
  /** Enforced unique keys of tables; when present it replaces the UQ rows of `constraints`. */
  uniqueIndexes?: SimpleExecuteResult;
  platformInfo?: SimpleExecuteResult;
}

/** Shown when the catalog has no objects: an empty database or a login lacking VIEW DEFINITION. */
const NO_USER_OBJECTS_WARNING = 'No user objects found in database. If the database has objects, the login needs VIEW DEFINITION on it.';

/**
 * Processes schema-preview query results to build a lightweight summary of the database.
 *
 * @param result - Raw query result containing schema object aggregates.
 * @returns A structured summary of schemas and object counts.
 */
export function buildSchemaPreview(result: SimpleExecuteResult, platformInfo?: SimpleExecuteResult): SchemaPreview {
  const identifierCaseSensitive = checkedIdentifierCaseSensitivity(platformInfo);
  const colIdx = buildColumnIndex(result);
  const schemaMap = new Map<string, SchemaInfo>();
  let totalObjects = 0;

  for (const row of result.rows) {
    const schemaName = cellValue(row, colIdx, 'schema_name');
    const typeCode = cellValue(row, colIdx, 'type_code').trim();
    const count = parseInt(cellValue(row, colIdx, 'object_count'), 10) || 0;
    const objType = DMV_TYPE_MAP[typeCode];
    if (!objType) continue;

    const key = schemaKey(schemaName, identifierCaseSensitive);
    let info = schemaMap.get(key);
    if (!info) {
      info = createEmptySchemaInfo(schemaName);
      schemaMap.set(key, info);
    }
    info.nodeCount += count;
    info.types[objType] += count;
    totalObjects += count;
  }

  const schemas = Array.from(schemaMap.values()).sort((a, b) => b.nodeCount - a.nodeCount);
  const warnings: string[] = [];
  if (totalObjects === 0) {
    warnings.push(NO_USER_OBJECTS_WARNING);
  }
  return { schemas, totalObjects, ...(identifierCaseSensitive && { identifierCaseSensitive }), warnings: warnings.length > 0 ? warnings : undefined };
}

/**
 * Constructs a fully resolved DatabaseModel from DMV query results.
 *
 * @param parseRules - Compiled rules that extract references from module bodies.
 * @param results - Raw DMV query results to assemble.
 * @param currentDatabase - Current database name for local-object resolution.
 * @param externalRefsEnabled - Whether external reference nodes should be emitted.
 * @param logger - Receives the extraction diagnostics.
 *
 * @returns A resolved DatabaseModel including the graph and metadata.
 */
export function buildModelFromDmv(
  parseRules: CompiledParseRules,
  results: DmvResults,
  currentDatabase?: string,
  externalRefsEnabled = true,
  logger?: Logger,
): DatabaseModel {
  const identifierCaseSensitive = checkedIdentifierCaseSensitivity(results.platformInfo);
  const hidden = new Map<string, string>();
  const objects = extractObjects(results, identifierCaseSensitive, hidden);
  const deps = extractDependencies(results);
  const allObjects = results.allObjects ? extractAllObjects(results.allObjects, identifierCaseSensitive, hidden) : undefined;
  if (logger) {
    const c = { table: 0, view: 0, procedure: 0, function: 0 } as Record<string, number>;
    for (const o of objects) if (o.type in c) c[o.type]++;
    const colCount = results.columns.rowCount;
    const constraintCols = results.constraints ? buildColumnIndex(results.constraints) : undefined;
    const fkCount = results.constraints?.rows.filter(r => cellValue(r, constraintCols!, 'constraint_type') === 'FK').length ?? 0;
    logger.debug(`DMV extract — ${objects.length} objects, ${deps.length} deps (table=${c.table}, view=${c.view}, procedure=${c.procedure}, function=${c.function}, columns=${colCount}, fks=${fkCount})`);
  }
  const dataSources = new Map<string, string>();
  if (results.dataSources) {
    const columns = buildColumnIndex(results.dataSources);
    for (const row of results.dataSources.rows) {
      const name = cellValue(row, columns, 'name');
      const location = cellValue(row, columns, 'location');
      if (name && location) dataSources.set(schemaKey(name, identifierCaseSensitive), location);
    }
  }
  const model = buildModel(parseRules, objects, deps, allObjects, currentDatabase, externalRefsEnabled, logger,
    identifierCaseSensitive, undefined, dataSources);
  const dbPlatform = results.platformInfo ? mapEnginePlatform(results.platformInfo) : UNKNOWN_DB_PLATFORM;

  const warnings: string[] = [];
  if (objects.length === 0) {
    warnings.push(NO_USER_OBJECTS_WARNING);
  }

  return { ...model, warnings: warnings.length > 0 ? warnings : undefined, dbPlatform, source: 'database' };
}

/** Prefer the catalog comparison flag, then check legacy custom query metadata. */
function checkedIdentifierCaseSensitivity(result?: SimpleExecuteResult): boolean {
  if (result?.rows.length !== 1) return false;
  const cols = buildColumnIndex(result);
  const flag = cellValue(result.rows[0], cols, 'identifier_case_sensitive');
  if (flag === '0' || flag === '1') return flag === '1';
  const collation = cellValue(result.rows[0], cols, 'identifier_collation');
  const style = cellValue(result.rows[0], cols, 'identifier_comparison_style');
  const comparisonStyle = Number(style);
  return !!collation.trim() && /^\d+$/.test(style) && Number.isSafeInteger(comparisonStyle)
    && comparisonStyle <= 0x7fffffff && (comparisonStyle & 1) === 0;
}

/** Maps SQL Server engine metadata to human-readable platform strings. */
function mapEnginePlatform(result: SimpleExecuteResult): string {
  if (!result.rows.length) return UNKNOWN_DB_PLATFORM;
  const colIdx = buildColumnIndex(result);
  const row = result.rows[0];
  const engineEdition = cellValue(row, colIdx, 'engine_edition');
  const majorVersion  = parseInt(cellValue(row, colIdx, 'major_version'), 10);
  const edition       = cellValue(row, colIdx, 'edition');
  if (!/^\d+$/.test(engineEdition)) return UNKNOWN_DB_PLATFORM;
  return mapEngineMetadata(Number(engineEdition), majorVersion, edition);
}

/**
 * Whether the probe names a platform that enforces no key (see {@link keyEnforcement}): its catalog
 * is not proven for the `unique-indexes` query, so it is not sent.
 */
export function isWarehouseEngine(platformInfo: SimpleExecuteResult | undefined): boolean {
  return !!platformInfo && keyEnforcement(mapEnginePlatform(platformInfo)) === 'not_enforced';
}

/**
 * `queries` as this platform receives them: only a known platform that is no warehouse gets the
 * lines marked for warehouses, as a warehouse rejects `sys.computed_columns`.
 */
export function platformQueries(queries: DmvQuery[], platformInfo: SimpleExecuteResult | undefined): DmvQuery[] {
  const known = !!platformInfo && mapEnginePlatform(platformInfo) !== UNKNOWN_DB_PLATFORM;
  if (known && !isWarehouseEngine(platformInfo)) return queries;
  return queries.map(q => ({ ...q, sql: q.sql.replace(/^.*-- not sent to warehouses\n/gm, '') }));
}

function mapEngineMetadata(engineEdition: number, majorVersion: number, edition: string): string {
  switch (engineEdition) {
    case 5:  return 'Azure SQL Database';
    case 6:  return 'Synapse Dedicated Pool';
    case 8:  return 'Azure SQL Managed Instance';
    case 9:  return 'Azure SQL Edge';
    case 11: return 'Fabric Data Warehouse';
    case 12: return 'SQL Database in Fabric';
    default: {
      const versionYearMap: Record<number, string> = {
        8: '2000', 9: '2005', 10: '2008', 11: '2012',
        12: '2014', 13: '2016', 14: '2017', 15: '2019',
        16: '2022', 17: '2025',
      };
      const year = versionYearMap[majorVersion];
      return year ? `SQL Server ${year}` : (edition.trim() || UNKNOWN_DB_PLATFORM);
    }
  }
}

/** Column requirements for various DMV queries to ensure data integrity. */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  'schema-preview': ['schema_name', 'type_code', 'object_count'],
  'all-objects': ['schema_name', 'object_name', 'type_code'],
  nodes: ['schema_name', 'object_name', 'type_code', 'body_script'],
  columns: [
    'schema_name', 'table_name', 'ordinal', 'column_name',
    'type_name', 'max_length', 'precision', 'scale',
    'is_nullable', 'is_identity', 'is_computed'
  ],
  constraints: [
    'schema_name', 'table_name', 'constraint_type', 'constraint_name',
    'column_name', 'column_ordinal', 'ref_schema', 'ref_table', 'ref_column', 'on_delete'
  ],
  'data-sources': ['name', 'location'],
  'unique-indexes': ['schema_name', 'table_name', 'index_name', 'column_name', 'column_ordinal'],
  dependencies: ['referencing_schema', 'referencing_name', 'referenced_schema', 'referenced_name'],
  'platform-info': ['engine_edition', 'major_version', 'edition'],
};

/**
 * Validates a query result against its expected schema.
 *
 * @param name - Identifier of the query.
 * @param result - Raw result set to validate.
 * @returns List of missing columns.
 */
export function validateQueryResult(name: string, result: SimpleExecuteResult): string[] {
  const required = REQUIRED_COLUMNS[name];
  if (!required) return [];
  const actual = new Set(result.columnInfo.map(c => c.columnName.toLowerCase()));
  return required.filter(c => !actual.has(c));
}

/** Safely extracts a cell value from a database row. */
function cellValue(row: DbCellValue[], colIndex: Map<string, number>, name: string): string {
  const idx = colIndex.get(name);
  if (idx === undefined) return '';
  const cell = row[idx];
  return cell && !cell.isNull ? cell.displayValue : '';
}

function buildColumnIndex(result: SimpleExecuteResult): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < result.columnInfo.length; i++) {
    map.set(result.columnInfo[i].columnName.toLowerCase(), i);
  }
  return map;
}

/** Internal catalog lookup identity; dotted identifier segments remain separate. */
function metadataObjectKey(schema: string, object: string, identifierCaseSensitive: boolean): string {
  return JSON.stringify([schemaKey(schema, identifierCaseSensitive), schemaKey(object, identifierCaseSensitive)]);
}

/** Appends `column` to the key `name` of a table, in row order; its rows share name and filter. */
function collectKeyColumn(
  keys: Map<string, { tableKey: string; columns: string[]; filter?: string }>, tableKey: string, name: string, column: string,
  identifierCaseSensitive: boolean, filter?: string,
): void {
  const key = schemaKey(`${tableKey}.${name}`, identifierCaseSensitive);
  const entry = keys.get(key);
  if (entry) entry.columns.push(column);
  else keys.set(key, { tableKey, columns: [column], filter });
}

/** Unique keys per table from `unique-indexes` rows: a list per index, filter last, each once. */
function buildUniqueIndexMap(result: SimpleExecuteResult, identifierCaseSensitive: boolean): Map<string, string[][]> {
  const colIdx = buildColumnIndex(result);
  const keys = new Map<string, { tableKey: string; columns: string[]; filter?: string }>();
  for (const row of result.rows) {
    const tableKey = metadataObjectKey(cellValue(row, colIdx, 'schema_name'), cellValue(row, colIdx, 'table_name'), identifierCaseSensitive);
    collectKeyColumn(keys, tableKey, cellValue(row, colIdx, 'index_name'), cellValue(row, colIdx, 'column_name'), identifierCaseSensitive, cellValue(row, colIdx, 'filter_definition'));
  }
  const uniqueKeyMap = new Map<string, string[][]>();
  for (const { tableKey, columns, filter } of keys.values()) addUniqueKey(uniqueKeyMap, tableKey, filter ? [...columns, `WHERE ${filter}`] : columns, identifierCaseSensitive);
  return uniqueKeyMap;
}

/** Reconstructs UQ, CK, and FK constraints from a flattened result set. */
function buildConstraintMaps(result: SimpleExecuteResult, identifierCaseSensitive: boolean): ConstraintMaps {
  const colIdx = buildColumnIndex(result);
  const uqColMap = new Map<string, string>();
  const uqKeys = new Map<string, { tableKey: string; columns: string[] }>();
  const ckColMap = new Map<string, string>();

  const fkPartial = new Map<string, ForeignKeyInfo>();
  const fkMap = new Map<string, ForeignKeyInfo[]>();

  for (const row of result.rows) {
    const schemaName = cellValue(row, colIdx, 'schema_name');
    const tableName  = cellValue(row, colIdx, 'table_name');
    const ctype      = cellValue(row, colIdx, 'constraint_type');
    const cname      = cellValue(row, colIdx, 'constraint_name');
    const colName    = cellValue(row, colIdx, 'column_name');

    const tableKey = metadataObjectKey(schemaName, tableName, identifierCaseSensitive);
    const colKey   = schemaKey(`${tableKey}.${colName}`, identifierCaseSensitive);

    if (ctype === 'UQ') {
      if (!uqColMap.has(colKey)) uqColMap.set(colKey, cname);
      collectKeyColumn(uqKeys, tableKey, cname, colName, identifierCaseSensitive);
    } else if (ctype === 'CK') {
      if (!ckColMap.has(colKey)) ckColMap.set(colKey, cname);
    } else if (ctype === 'FK') {
      const refSchema = cellValue(row, colIdx, 'ref_schema');
      const refTable  = cellValue(row, colIdx, 'ref_table');
      const refCol    = cellValue(row, colIdx, 'ref_column');
      const onDelete  = cellValue(row, colIdx, 'on_delete').replace(/_/g, ' ');

      const fkKey = schemaKey(`${tableKey}.${cname}`, identifierCaseSensitive);
      let fk = fkPartial.get(fkKey);
      if (!fk) {
        fk = { name: cname, columns: [], refSchema, refTable, refColumns: [], onDelete };
        fkPartial.set(fkKey, fk);
        if (!fkMap.has(tableKey)) fkMap.set(tableKey, []);
        fkMap.get(tableKey)!.push(fk);
      }
      fk.columns.push(colName);
      fk.refColumns.push(refCol);
    }
  }

  const uniqueKeyMap = new Map<string, string[][]>();
  for (const { tableKey, columns } of uqKeys.values()) addUniqueKey(uniqueKeyMap, tableKey, columns, identifierCaseSensitive);

  return { uqColMap, uniqueKeyMap, ckColMap, fkMap, pkOrdinalMap: new Map() };
}

const isTruthy = (v: string) => v === '1' || v.toLowerCase() === 'true';

function extractObjects(results: DmvResults, identifierCaseSensitive: boolean, hidden: Map<string, string>): ExtractedObject[] {
  const nodeColIdx = buildColumnIndex(results.nodes);
  const colColIdx = buildColumnIndex(results.columns);

  const constraintMaps = results.constraints
    ? buildConstraintMaps(results.constraints, identifierCaseSensitive)
    : null;
  // The query's lists replace the UQ rows as a whole: a constraint it omits is not enforced.
  const uniqueKeyMap = results.uniqueIndexes
    ? buildUniqueIndexMap(results.uniqueIndexes, identifierCaseSensitive)
    : constraintMaps?.uniqueKeyMap;

  const objectColumns = new Map<string, ColumnDef[]>();
  const columnsByIdentity = new Map<string, ColumnDef>();
  const columnIdentity = (schema: string, object: string, column: string) =>
    JSON.stringify([schema, object, column]);

  for (const row of results.columns.rows) {
    const schema = cellValue(row, colColIdx, 'schema_name');
    const table = cellValue(row, colColIdx, 'table_name');
    const key = metadataObjectKey(schema, table, identifierCaseSensitive);

    if (!objectColumns.has(key)) objectColumns.set(key, []);

    const col = buildColumnDef(
      cellValue(row, colColIdx, 'column_name'),
      cellValue(row, colColIdx, 'type_name'),
      isTruthy(cellValue(row, colColIdx, 'is_nullable')),
      isTruthy(cellValue(row, colColIdx, 'is_identity')),
      isTruthy(cellValue(row, colColIdx, 'is_computed')),
      cellValue(row, colColIdx, 'max_length'),
      cellValue(row, colColIdx, 'precision'),
      cellValue(row, colColIdx, 'scale'),
    );

    const defaultExpression = cellValue(row, colColIdx, 'default_expression');
    if (defaultExpression || !colColIdx.has('default_expression')) col.defaultExpression = defaultExpression;
    const computedExpression = cellValue(row, colColIdx, 'computed_expression');
    if (computedExpression) col.computedExpression = computedExpression;
    if (isTruthy(cellValue(row, colColIdx, 'is_hidden'))) col.hidden = true;
    const pkOrdinalRaw = cellValue(row, colColIdx, 'pk_ordinal');
    if (pkOrdinalRaw) {
      const pk = parseInt(pkOrdinalRaw, 10);
      if (pk > 0) col.pkOrdinal = pk;
    }
    objectColumns.get(key)!.push(col);
    columnsByIdentity.set(columnIdentity(schema, table, col.name), col);
  }

  const depColIdx = buildColumnIndex(results.dependencies);
  for (const row of results.dependencies.rows) {
    const referencingColumn = cellValue(row, depColIdx, 'referencing_column');
    const referencedSchema = cellValue(row, depColIdx, 'referenced_schema');
    const referencedName = cellValue(row, depColIdx, 'referenced_name');
    if (!referencingColumn || !referencedSchema || !referencedName) continue;
    const column = columnsByIdentity.get(columnIdentity(
      cellValue(row, depColIdx, 'referencing_schema'),
      cellValue(row, depColIdx, 'referencing_name'), referencingColumn,
    ));
    if (!column) continue;
    const referencedColumn = cellValue(row, depColIdx, 'referenced_column');
    const externalParts = dependencyPrefix(row, depColIdx);
    const referenceParts = [...externalParts, ...[referencedSchema, referencedName, ...(referencedColumn ? [referencedColumn] : [])].map(quoteIdentifier)];
    const sourceElementType = externalParts.length === 0 ? cellValue(row, depColIdx, 'referenced_type') : '';
    (column.expressionDependencies ??= []).push({
      reference: referenceParts.join('.'),
      ...(sourceElementType && { sourceElementType }),
      ...(externalParts.length > 0 && { externalSource: externalParts.join('.') }),
    });
  }

  const objects: ExtractedObject[] = [];
  const seen = new Set<string>();

  for (const row of results.nodes.rows) {
    const schemaName = cellValue(row, nodeColIdx, 'schema_name');
    const objectName = cellValue(row, nodeColIdx, 'object_name');
    const typeCode = cellValue(row, nodeColIdx, 'type_code').trim();
    const bodyScript = cellValue(row, nodeColIdx, 'body_script');

    const objType = DMV_TYPE_MAP[typeCode];
    if (!objType) continue;

    const fullName = `${quoteIdentifier(schemaName)}.${quoteIdentifier(objectName)}`;
    const id = normalizeName(fullName, identifierCaseSensitive);
    if (isTruthy(cellValue(row, nodeColIdx, 'neighbor_only'))) {
      hidden.set(id, bodyScript);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);

    let columns: ColumnDef[] | undefined;
    let fks: ForeignKeyInfo[] | undefined;
    let uniqueKeys: string[][] | undefined;
    const objectKey = metadataObjectKey(schemaName, objectName, identifierCaseSensitive);
    const cols = objectColumns.get(objectKey);

    if (cols) {
      columns = cols;
      if (objType === 'table' || objType === 'external') {
        if (constraintMaps) fks = enrichColumnsWithConstraints(columns, objectKey, constraintMaps, identifierCaseSensitive);
        uniqueKeys = uniqueKeyMap?.get(objectKey);
      }
    }

    objects.push({
      fullName,
      type: objType,
      ...(objType === 'function' && { tableValued: typeCode !== 'FN' }),
      bodyScript: bodyScript || undefined,
      columns,
      fks,
      ...(uniqueKeys && { uniqueKeys }),
      ...(objType === 'external' && { externalType: 'et' as const }),
    });
  }

  return objects;
}

function dependencyPrefix(row: DbCellValue[], index: Map<string, number>): string[] {
  const server = cellValue(row, index, 'referenced_server');
  const database = cellValue(row, index, 'referenced_database');
  if (server) return [quoteIdentifier(server), database ? quoteIdentifier(database) : ''];
  return database ? [quoteIdentifier(database)] : [];
}

/** Extracts directional dependencies between objects based on sys.sql_expression_dependencies. */
function extractDependencies(results: DmvResults): ExtractedDependency[] {
  const depColIdx = buildColumnIndex(results.dependencies);
  const deps: ExtractedDependency[] = [];

  for (const row of results.dependencies.rows) {
    const refSchema = cellValue(row, depColIdx, 'referencing_schema');
    const refName = cellValue(row, depColIdx, 'referencing_name');
    const depSchema = cellValue(row, depColIdx, 'referenced_schema');
    const depName = cellValue(row, depColIdx, 'referenced_name');
    if (!depSchema) continue;
    const targetName = [...dependencyPrefix(row, depColIdx), quoteIdentifier(depSchema), quoteIdentifier(depName)].join('.');
    const call = DMV_TYPE_MAP[cellValue(row, depColIdx, 'referenced_type').trim()] === 'procedure'
      && /^(0|false)$/i.test(cellValue(row, depColIdx, 'is_ambiguous'));

    deps.push({
      sourceName: `${quoteIdentifier(refSchema)}.${quoteIdentifier(refName)}`,
      targetName,
      neighborRole: call ? 'call' : isTruthy(cellValue(row, depColIdx, 'referencing_is_computed')) ? 'computed' : undefined,
      ...(depColIdx.has('is_bare_tvf') && { bareTvf: isTruthy(cellValue(row, depColIdx, 'is_bare_tvf')) }),
    });
  }

  return deps;
}

/** Extracts a lightweight catalog of all objects from the full catalog query. */
function extractAllObjects(result: SimpleExecuteResult, identifierCaseSensitive: boolean, hidden: ReadonlyMap<string, string>): ExtractedObject[] {
  const colIdx = buildColumnIndex(result);
  const seen = new Set<string>();
  const objects: ExtractedObject[] = [];

  for (const row of result.rows) {
    const schemaName = cellValue(row, colIdx, 'schema_name');
    const objectName = cellValue(row, colIdx, 'object_name');
    const typeCode = cellValue(row, colIdx, 'type_code').trim();
    const objType = DMV_TYPE_MAP[typeCode];
    if (!objType) continue;

    const fullName = `${quoteIdentifier(schemaName)}.${quoteIdentifier(objectName)}`;
    const id = normalizeName(fullName, identifierCaseSensitive);
    if (seen.has(id)) continue;
    seen.add(id);

    objects.push({ fullName, type: objType, bodyScript: hidden.get(id), ...(objType === 'function' && { tableValued: typeCode !== 'FN' }),
      hasSystemTvfNamesake: isTruthy(cellValue(row, colIdx, 'has_system_tvf_namesake')) });
  }

  return objects;
}
