
import type { ColumnTraceViewNode } from './columnTraceView';
import type { ColumnTransformClass } from './shared/bridgeContract';
import { schemaKey } from '../utils/sql';

/** Supported lineage object kinds. The bridge contract's `ObjectTypeSchema` reuses this list. */
export const OBJECT_TYPES = ['table', 'view', 'procedure', 'function', 'external'] as const;

export type ObjectType = typeof OBJECT_TYPES[number];

/**
 * The kinds of an external object. A `virtual` one has no definition, no columns and no local
 * schema; `ref` marks those the switch for external references hides.
 */
export const EXTERNAL_KINDS = {
  et: { icon: '⬢', label: 'External Table', virtual: false, ref: false },
  file: { icon: '⬡', label: 'File Source', virtual: true, ref: true },
  db: { icon: '⬡', label: 'Cross-Database', virtual: true, ref: true },
  unverified: { icon: '⬡', label: 'Not verified: from rule, not in the loaded model', virtual: true, ref: false },
} as const;
export type ExternalKind = keyof typeof EXTERNAL_KINDS;
export const isVirtual = (kind: ExternalKind | undefined): boolean => kind !== undefined && EXTERNAL_KINDS[kind].virtual;

/** Subtitle shown beneath a node's name across canvas cards and exports. */
export const externalSubtitle = (
  d: { schema: string; externalType?: ExternalKind; externalDatabase?: string },
): string => (d.externalType === 'file' ? EXTERNAL_KINDS.file.label
  : d.externalType === 'db' ? `↗ ${d.externalDatabase || 'Cross-DB'}`
  : d.externalType === 'unverified' ? `${d.schema} · not verified`
  : d.schema);

/**
 * Object types whose body carries lineage. Tables and externals expose columns and foreign keys,
 * not bodies, so they are excluded.
 */
export const SCRIPT_TYPES: ReadonlySet<ObjectType> = new Set<ObjectType>(['view', 'procedure', 'function']);

/** A node in the lineage graph: a physical object or a virtual cross-database or file reference. */
export interface LineageNode {
  /**
   * Unique identifier: `[schema].[name]` (local), `[db].[schema].[name]` (cross-DB), or
   * `[__ext__].[hash]` (file; the hash is the SHA-256 hex of the sanitized URL).
   */
  id: string;
  /** SQL schema name (e.g., "dbo", "SalesLT"). Empty for virtual file nodes. */
  schema: string;
  name: string;
  fullName: string;
  type: ObjectType;
  /** True if the ColumnStore contains DDL source for this node. */
  hasDdl?: boolean;
  /** Raw SQL body script; held during extraction before moving to persistent storage. */
  bodyScript?: string;
  /** True if the ColumnStore contains column metadata for this node. */
  hasColumns?: boolean;
  /** Column definitions; held during extraction before moving to persistent storage. */
  columns?: ColumnDef[];
  /** Foreign key constraints (applicable to tables and external tables). */
  fks?: ForeignKeyInfo[];
  /** Columns of each unique constraint and index, each set once; a filter is last (`WHERE …`). */
  uniqueKeys?: string[][];
  /** Sub-classification for external objects. */
  externalType?: ExternalKind;
  /** URL or path of a file node as the SQL writes it, shown in UI tooltips. */
  externalUrl?: string;
  /** Database name for cross-database virtual nodes, shown in UI tooltips. */
  externalDatabase?: string;
  /**
   * True for a stored procedure whose definition is not readable (encrypted or no permission). The
   * node loads without edges, since the catalog cannot give their direction; a view or function
   * keeps its catalog edges, whose direction needs no body.
   */
  definitionUnreadable?: boolean;
  /** Constructs of the body that can leave links incomplete or missing: cursor, dynamic SQL. */
  unsupported?: string[];
  /** Names the module refers to that are not in the loaded model. */
  notLoaded?: string[];
}

/** Represents a directed dependency between two nodes in the graph. */
export interface LineageEdge {
  /** The identifier of the source node (the object being depended upon). */
  source: string;
  /** The identifier of the target node (the dependent object). */
  target: string;
  /**
   * `body`: referenced in a FROM, JOIN or DML statement; `exec`: referenced in an EXEC/EXECUTE
   * call.
   */
  type: 'body' | 'exec';
  /**
   * Set only on a procedure's write edge whose every mutation of the target is a `DELETE` or
   * `TRUNCATE`: rows are removed and no column data supplied. Additive metadata; the edge, its
   * direction and the graph shape are unchanged.
   */
  deleteOnly?: true;
  /** Set beside `deleteOnly` when every mutation is a `TRUNCATE`; a column trace skips it. */
  truncateOnly?: true;
}

/** Summary information for a single SQL schema. */
export interface SchemaInfo {
  name: string;
  /** Total number of nodes belonging to this schema in the current model. */
  nodeCount: number;
  /** Breakdown of object counts grouped by their type. */
  types: Record<ObjectType, number>;
}

/** Detailed parsing metrics for a single scripted object (procedure, view, function). */
export interface SpParseDetail {
  /** Full schema-qualified name of the object. */
  name: string;
  /** Count of successfully resolved source (read) references. */
  inCount: number;
  /** Count of successfully resolved target (write/exec) references. */
  outCount: number;
  /** List of resolved source reference names. */
  inRefs?: string[];
  /** List of resolved target/exec reference names. */
  outRefs?: string[];
  /** References that were schema-qualified but not found in the active catalog. */
  unrelated: string[];
  /** References that were explicitly removed by user-defined exclusion patterns. */
  excluded?: string[];
}

/** Aggregated statistics for the model construction and parsing phase. */
export interface ParseStats {
  parsedRefs: number;
  resolvedEdges: number;
  /** Dropped as non-objects, e.g. CTEs or internal aliases. */
  droppedRefs: string[];
  spDetails: SpParseDetail[];
  /** Full names of modules loaded without edges because their definition is not readable. */
  unreadableDefinitions?: string[];
  /** Full names of modules per construct that is not fully supported, such as a cursor. */
  unsupported?: Record<string, string[]>;
}

/** Lightweight entry for the global object catalog. */
export type CatalogEntry = {
  schema: string;
  name: string;
  type: ObjectType;
  externalType?: ExternalKind
};

/** O(1) adjacency by node ID: upstream (`in`) and downstream (`out`) neighbors, for tracing. */
export type NeighborIndex = Record<string, { in: string[]; out: string[] }>;

/** The unified database model representing all nodes, edges, and metadata. */
export interface DatabaseModel {
  /** Checked source catalog metadata enables exact identifier comparison; else legacy CI. */
  identifierCaseSensitive?: boolean;
  /** All objects (nodes) included in the model. */
  nodes: LineageNode[];
  /** All discovered dependencies (edges). */
  edges: LineageEdge[];
  /** Summary of schemas found in the model. */
  schemas: SchemaInfo[];
  /** Catalog of all known objects, also those outside the graph, keyed by normalized node ID. */
  catalog: Record<string, CatalogEntry>;
  /** High-performance neighbor lookup index. */
  neighborIndex: NeighborIndex;
  /** Metrics and details from the parsing phase. */
  parseStats?: ParseStats;
  /** Non-critical messages or issues encountered during model build. */
  warnings?: string[];
  /** Source database platform, e.g. "Azure SQL Database", "SQL Server 2022". */
  dbPlatform?: string;
  /**
   * Which ingestion lane produced this model. Stamped by each extractor, not derived: platform
   * presence cannot stand in for provenance, since a DACPAC also carries a platform label from its
   * DSP. Optional so `buildModel` stays lane-agnostic; both production extractors always set it.
   */
  source?: ModelSource;
  /** Live connection the model came from; absent for a DACPAC. Not in the webview schema. */
  sourceIdentity?: { server: string; database: string };
}

/** Ingestion lane that produced a {@link DatabaseModel}. */
type ModelSource = 'dacpac' | 'database';

/**
 * Label for a platform no source can identify; not a `SQL Server` default, because the AI context
 * and the `db_platform` tool field must not carry an invented platform.
 */
export const UNKNOWN_DB_PLATFORM = 'Unknown database platform';

/**
 * Whether a platform enforces declared keys, by its label as `mapEngineMetadata` (DMV) and
 * `parseDspPlatform` (DACPAC) emit it. Fabric Data Warehouse and Synapse Dedicated Pool accept a
 * key only as NOT ENFORCED, so duplicates can exist; an unrecognized or missing label proves
 * nothing.
 */
export function keyEnforcement(dbPlatform = ''): 'enforced' | 'not_enforced' | 'unknown' {
  if (/^(?:SQL Server \d{4}|Azure SQL (?:Database|Managed Instance|Edge|Hyperscale)|SQL Database in Fabric)$/.test(dbPlatform)) return 'enforced';
  return /^(?:Fabric Data Warehouse|Synapse Dedicated Pool)$/.test(dbPlatform) ? 'not_enforced' : 'unknown';
}

/** Metadata for a schema-level preview used in the project wizard. */
export interface SchemaPreview {
  /** Checked source catalog policy; absent preserves legacy case-insensitive identity. */
  identifierCaseSensitive?: boolean;
  /** Summary of all schemas available in the source. */
  schemas: SchemaInfo[];
  /** Total count of objects found across all schemas. */
  totalObjects: number;
  /** Warnings generated during the preview extraction. */
  warnings?: string[];
}


/** A generic XML element in a DACPAC model file, traversed in Phase 1 (preview) and Phase 2. */
export interface XmlElement {
  /** The internal SQL object type (e.g., 'SqlTable'). */
  '@_Type': string;
  '@_Name'?: string;
  /** Tells elements of the same name apart; references repeat it. */
  '@_Disambiguator'?: string;
  /** Reference to an external source for cross-database or external table objects. */
  '@_ExternalSource'?: string;
  /** Optional metadata properties associated with the element. */
  Property?: XmlProperty | XmlProperty[];
  /** Structural relationships (e.g., 'Columns', 'PrimaryKeys') to other elements. */
  Relationship?: XmlRelationship | XmlRelationship[];
  /** Nested child elements for composite objects. */
  Element?: XmlElement | XmlElement[];
  /** Metadata annotations (e.g., 'SqlColumn.Type') providing additional type or constraint info. */
  Annotation?: XmlAnnotation | XmlAnnotation[];
}

/** Metadata annotation on an XML element, often holding property values such as data types. */
interface XmlAnnotation {
  /** The type of annotation (e.g., 'SqlColumn.Type'). */
  '@_Type': string;
  /** Optional name for identifying specific annotations. */
  '@_Name'?: string;
  /** Properties contained within the annotation. */
  Property?: XmlProperty | XmlProperty[];
}

/** A key-value pair representing a property on an XML element or annotation. */
export interface XmlProperty {
  '@_Name': string;
  /** The value of the property, if provided as an attribute. */
  '@_Value'?: string;
  /** The value of the property, if provided as element text or CDATA (kept under `__cdata`). */
  Value?: string | { '#text'?: string; __cdata?: string | string[] };
}

/** Defines a structural relationship between elements in the DACPAC XML. */
interface XmlRelationship {
  /** The name of the relationship (e.g., 'Columns', 'QueryDependencies'). */
  '@_Name': string;
  /** The target entries participating in this relationship. */
  Entry?: XmlEntry | XmlEntry[];
}

/** A single entry within a {@link XmlRelationship}. */
interface XmlEntry {
  /** References to other top-level elements. */
  References?: XmlReference | XmlReference[];
  /** Inline child elements defined specifically for this entry. */
  Element?: XmlElement | XmlElement[];
}

/** A reference pointer to another element in the SQL model. */
export interface XmlReference {
  '@_Name': string;
  '@_Disambiguator'?: string;
  /** The external source of the reference, if applicable. */
  '@_ExternalSource'?: string;
}


/** Maps DACPAC element types to lineage object kinds. */
export const ELEMENT_TYPE_MAP: Record<string, ObjectType> = {
  SqlTable: 'table',
  SqlView: 'view',
  SqlProcedure: 'procedure',
  SqlScalarFunction: 'function',
  SqlInlineTableValuedFunction: 'function',
  SqlMultiStatementTableValuedFunction: 'function',
  SqlTableValuedFunction: 'function',
  SqlExternalTable: 'external',  // PolyBase / data virtualization ET in dacpac XML
};

/** DACPAC element types that should produce lineage nodes. */
export const TRACKED_ELEMENT_TYPES = new Set(Object.keys(ELEMENT_TYPE_MAP));


/** Database column definition, used by the "Column Mode" detail view and schema exploration. */
export interface ColumnDef {
  name: string;
  /** The formatted SQL data type (e.g., 'nvarchar(50)'). */
  type: string;
  /** 'NULL' or 'NOT NULL'; '' when the source declares none (computed and view columns). */
  nullable: string;
  /** Additional flags like 'IDENTITY' or 'COMPUTED'. */
  extra: string;
  /** Expression of the DEFAULT constraint; undefined: none, '': the source does not tell. */
  defaultExpression?: string;
  /** Formula of a computed column; undefined: not computed, or the source does not tell. */
  computedExpression?: string;
  /** Compiler-declared expression references; their presence does not establish contribution. */
  expressionDependencies?: ColumnExpressionDependency[];
  /** Name of the unique constraint if the column participates in one. */
  unique?: string;
  /** Name of the check constraint if the column has one. */
  check?: string;
  /** Primary key ordinal (1-based) if the column is part of the PK. */
  pkOrdinal?: number;
  /** A `*` leaves the column out, as it does the period of a temporal table made `HIDDEN`. */
  hidden?: boolean;
}

/** Exact source metadata for a column expression reference, without inferred SQL semantics. */
interface ColumnExpressionDependency {
  /** Source reference identity with column qualification; DACPAC References.Name stays verbatim. */
  reference: string;
  /** Exact local source type: DACPAC XML Type or DMV sys.objects.type, when resolved. */
  sourceElementType?: string;
  /** External source identity; such a reference is not resolved against local elements. */
  externalSource?: string;
}

/** Foreign key constraint metadata — attached to table ExtractedObject (dacpac + DMV paths). */
export interface ForeignKeyInfo {
  name: string;
  /** The list of column names in the child table. */
  columns: string[];
  /** The schema of the referenced (parent) table. */
  refSchema: string;
  refTable: string;
  /** The list of column names in the parent table. */
  refColumns: string[];
  /** The referential action (e.g., 'CASCADE', 'SET NULL') on deletion. */
  onDelete: string;
}


const BARE_SQL_TYPES = new Set([
  'int', 'bigint', 'smallint', 'tinyint', 'bit', 'float', 'real',
  'money', 'smallmoney', 'date', 'datetime', 'datetime2', 'smalldatetime',
  'datetimeoffset', 'time', 'timestamp', 'uniqueidentifier', 'xml',
  'text', 'ntext', 'image', 'sql_variant', 'geography', 'geometry',
  'hierarchyid', 'sysname',
]);
const SIZED_SQL_TYPES = new Set(['varchar', 'nvarchar', 'char', 'nchar', 'varbinary', 'binary']);
const DECIMAL_SQL_TYPES = new Set(['decimal', 'numeric']);

/**
 * Formats a SQL type with length/precision/scale modifiers.
 *
 * @param lengthInChars - True when `maxLength` is a character count (dacpac
 * `TypeSpecifier.Length`).
 *   False (default) for a byte count (DMV `max_length`), which nvarchar/nchar must halve.
 */
export function formatColumnType(
  typeName: string, maxLength: string, precision: string, scale: string, lengthInChars = false
): string {
  const t = typeName.toLowerCase();

  if (BARE_SQL_TYPES.has(t)) return typeName;

  if (SIZED_SQL_TYPES.has(t)) {
    if (maxLength === '-1') return `${typeName}(max)`;
    let len = maxLength;
    if (t.startsWith('n') && maxLength && !lengthInChars) {
      const parsed = parseInt(maxLength, 10);
      len = Number.isFinite(parsed) ? String(Math.floor(parsed / 2)) : '';
    }
    return len ? `${typeName}(${len})` : typeName;
  }

  if (DECIMAL_SQL_TYPES.has(t)) {
    if (precision && scale) return `${typeName}(${precision},${scale})`;
    if (precision) return `${typeName}(${precision})`;
    return typeName;
  }

  return typeName;
}

/**
 * Type shown for a computed column whose expression was not resolved. One constant so later passes
 * do not string-match a dash.
 */
export const UNRESOLVED_COLUMN_TYPE = '—';

/** Builds a ColumnDef from raw metadata; the single code path for dacpac and DMV. */
export function buildColumnDef(
  name: string,
  typeName: string,
  nullable: boolean | undefined,
  isIdentity: boolean,
  isComputed: boolean,
  maxLength?: string,
  precision?: string,
  scale?: string,
  lengthInChars = false,
): ColumnDef {
  return {
    name,
    type: isComputed
      ? (typeName !== '?' ? formatColumnType(typeName, maxLength ?? '', precision ?? '', scale ?? '', lengthInChars) : UNRESOLVED_COLUMN_TYPE)
      : formatColumnType(typeName, maxLength ?? '', precision ?? '', scale ?? '', lengthInChars),
    nullable: nullable === undefined ? '' : nullable ? 'NULL' : 'NOT NULL',
    extra: isIdentity ? 'IDENTITY' : isComputed ? 'COMPUTED' : '',
  };
}


/** Constraint lookups keyed by normalized table and column identifiers. */
export interface ConstraintMaps {
  /** Source-policy owner/column key → UQ constraint name. */
  uqColMap: Map<string, string>;
  /** Source-policy owner key → key columns of each UQ constraint and unique index. */
  uniqueKeyMap: Map<string, string[][]>;
  /** Source-policy owner/column key → CK constraint name. */
  ckColMap: Map<string, string>;
  /** Source-policy owner key → FK list. */
  fkMap: Map<string, ForeignKeyInfo[]>;
  /** Source-policy owner/column key → PK ordinal (1-based). */
  pkOrdinalMap: Map<string, number>;
}

/**
 * Enriches columns with UQ/CK/PK flags and returns the foreign-key list for a table.
 *
 * @param identifierCaseSensitive - Checked source catalog policy for owner and column names.
 */
export function enrichColumnsWithConstraints(
  columns: ColumnDef[], tableKey: string, maps: ConstraintMaps, identifierCaseSensitive = false
): ForeignKeyInfo[] {
  for (const col of columns) {
    const colKey = schemaKey(`${tableKey}.${col.name}`, identifierCaseSensitive);
    col.unique    = maps.uqColMap.get(colKey) ?? '';
    col.check     = maps.ckColMap.get(colKey) ?? '';
    const pk      = maps.pkOrdinalMap.get(colKey);
    if (pk !== undefined) col.pkOrdinal = pk;
  }
  return maps.fkMap.get(tableKey) ?? [];
}

/** Adds a unique key to its table's list unless that column set, in any order, is already there. */
export function addUniqueKey(
  map: Map<string, string[][]>, tableKey: string, columns: string[], identifierCaseSensitive: boolean
): void {
  const setKey = (cols: string[]) => JSON.stringify(cols.map(c => schemaKey(c, identifierCaseSensitive)).sort());
  const keys = map.get(tableKey) ?? [];
  if (!keys.some(k => setKey(k) === setKey(columns))) map.set(tableKey, [...keys, columns]);
}

/** Factory for an empty SchemaInfo: the single source of truth for the zero-count init. */
export function createEmptySchemaInfo(name: string): SchemaInfo {
  return { name, nodeCount: 0, types: { table: 0, view: 0, procedure: 0, function: 0, external: 0 } };
}

/** A database object extracted in Phase 2, with structure such as columns and foreign keys. */
export interface ExtractedObject {
  /** Full schema-qualified name (e.g., "[dbo].[Table]"). */
  fullName: string;
  type: ObjectType;
  /** Function return kind when supplied by the catalog. */
  tableValued?: boolean;
  hasSystemTvfNamesake?: boolean;
  /** The raw SQL DDL or body script of the object. */
  bodyScript?: string;
  /** List of column definitions belonging to the object. */
  columns?: ColumnDef[];
  /** Foreign key constraints for tables and external tables. */
  fks?: ForeignKeyInfo[];
  /** Columns of each unique constraint and unique index; a filtered one ends in `WHERE …`. */
  uniqueKeys?: string[][];
  /** Sub-classification for external references. */
  externalType?: ExternalKind;
}

/** Represents a raw dependency discovered during parsing. */
export interface ExtractedDependency {
  /** Normalized name of the referencing object. */
  sourceName: string;
  /** Normalized name of the referenced object. */
  targetName: string;
  /** Provider evidence for a neighbor whose SQL is unavailable. */
  neighborRole?: 'computed' | 'call';
  bareTvf?: boolean;
}

/** A file or URL that a SQL body reads. */
export interface ExternalRef {
  url: string;
  /** Named storage root of a relative BULK path, before catalog resolution. */
  dataSource?: string;
  /** The statement that reads it: `openrowset`, `copy_from` or `bulk_from`. */
  kind: string;
}

/** Maps SQL Server DMV object codes to lineage object kinds. */
export const DMV_TYPE_MAP: Record<string, ObjectType> = {
  'U':  'table',
  'V':  'view',
  'P':  'procedure',
  'RF': 'procedure',  // replication filter
  'FN': 'function',
  'IF': 'function',
  'TF': 'function',
  'ET': 'external',  // External Table (PolyBase / data virtualization)
};

/** Configuration for graph layout algorithms (dagre). */
interface LayoutConfig {
  /** The flow direction of the graph: Top-to-Bottom (TB) or Left-to-Right (LR). */
  direction: 'TB' | 'LR';
  /** Spacing between hierarchical ranks. */
  rankSeparation: number;
  /** Spacing between nodes within the same rank. */
  nodeSeparation: number;
  edgeAnimation: boolean;
  highlightAnimation: boolean;
  minimapEnabled: boolean;
  edgeStyle: EdgeStyle;
}

type EdgeStyle = 'default' | 'smoothstep' | 'step' | 'straight';

/** Configuration for interactive lineage tracing. */
interface TraceConfig {
  defaultUpstreamLevels: number;
  defaultDownstreamLevels: number;
}

/** Configuration for graph analysis tools (hubs, islands, cycles). */
export interface AnalysisConfig {
  /** Minimum degree (in+out) for a node to be classified as a hub. */
  hubMinDegree: number;
  /** Maximum node count for a connected component to be classified as an island. */
  islandMaxSize: number;
  /** Minimum node count for a path to be classified as a "long path". */
  longestPathMinNodes: number;
}

/** Configuration for the table profiling/statistics engine. */
export interface TableStatsConfig {
  enabled: boolean;
  /** Whether standard profiling (MIN/MAX, string length range, AVG, STDEV, empty counts) is on. */
  standardModeEnabled: boolean;
  excludeExternalTables: boolean;
  maxColumns: number;
  /** Threshold above which sampling is used instead of a full scan. */
  sampleThreshold: number;
  /** Target row count used to derive the platform-specific sampling clause. */
  sampleSize: number;
  /** Whether to use APPROX_COUNT_DISTINCT for performance on compatible platforms. */
  useApproxDistinct: boolean;
  /** Maximum duration (in seconds) allowed for a single profiling query. */
  queryTimeout: number;
}

/** Configuration for external reference detection and display. */
interface ExternalRefsConfig {
  /** Whether to detect and display cross-database and file-based references. */
  enabled: boolean;
}

/** Configuration for Schema View. */
interface OverviewConfig {
  /** When false, Schema View is off and new loads open in Object View until the hard limit. */
  enabled: boolean;
  /** Loaded-model object count above which the initial graph opens in Schema View. */
  threshold: number;
  schemaDoubleClickBehavior: 'expand' | 'expandOnly';
}

/**
 * Runtime configuration shared by model assembly, graph projection and the webview; host-only file
 * paths and AI settings stay at their owning boundaries.
 */
export interface ExtensionConfig {
  /** Regex patterns, with `%` wildcard compatibility, excluded from the webview model. */
  excludePatterns: string[];
  /** Hard cap on objects admitted to the working graph; a selection over it is refused, not cut. */
  maxNodes: number;
  /** Maximum duration (in seconds) for DMV metadata queries. */
  dmvQueryTimeout: number;
  layout: LayoutConfig;
  trace: TraceConfig;
  analysis: AnalysisConfig;
  tableStatistics: TableStatsConfig;
  externalRefs: ExternalRefsConfig;
  /** Schema View settings stored under the legacy `overview` configuration key. */
  overview: OverviewConfig;
  /** Max rendered nodes before showing a limit-reached warning instead of the graph. */
  renderLimit: number;
}

/** Fabric Data Warehouse engineEditionId — used for platform-specific query branching. */
export const ENGINE_EDITION_FABRIC = 11;

/** Azure Synapse dedicated SQL pool engineEditionId; like Fabric it has no `TABLESAMPLE`. */
export const ENGINE_EDITION_SYNAPSE_DEDICATED = 6;

export const DEFAULT_CONFIG = {
  excludePatterns: [],
  maxNodes: 2000,
  layout: { direction: 'LR' as const, rankSeparation: 120, nodeSeparation: 30, edgeAnimation: true, highlightAnimation: false, minimapEnabled: true, edgeStyle: 'default' as const },
  trace: { defaultUpstreamLevels: 3, defaultDownstreamLevels: 3 },
  analysis: { hubMinDegree: 8, islandMaxSize: 500, longestPathMinNodes: 5 },
  tableStatistics: { enabled: true, standardModeEnabled: true, excludeExternalTables: true, maxColumns: 50, sampleThreshold: 100000, sampleSize: 10000, useApproxDistinct: true, queryTimeout: 60 },
  dmvQueryTimeout: 120,
  externalRefs: { enabled: true },
  overview: { enabled: true, threshold: 150, schemaDoubleClickBehavior: 'expandOnly' },
  renderLimit: 750,
} satisfies ExtensionConfig;

/** Fills a partial host config with `DEFAULT_CONFIG`, including its nested sections. */
export function mergeConfig(raw: Partial<ExtensionConfig>): ExtensionConfig {
  const defined = Object.fromEntries(
    Object.entries(raw).filter(([, value]) => value !== undefined),
  ) as Partial<ExtensionConfig>;
  return {
    ...DEFAULT_CONFIG,
    ...defined,
    layout: { ...DEFAULT_CONFIG.layout, ...raw.layout },
    overview: { ...DEFAULT_CONFIG.overview, ...raw.overview },
    trace: { ...DEFAULT_CONFIG.trace, ...raw.trace },
    analysis: { ...DEFAULT_CONFIG.analysis, ...raw.analysis },
    tableStatistics: { ...DEFAULT_CONFIG.tableStatistics, ...raw.tableStatistics },
    externalRefs: { ...DEFAULT_CONFIG.externalRefs, ...raw.externalRefs },
  };
}


/** Supported top-level graph display modes for Object View and Schema View. */
export type GraphMode = 'full' | 'overview';

/** Data for a schema-level super-node rendered in Schema View. */
export interface SchemaNodeData extends Record<string, unknown> {
  schemaName: string;
  objectCount: number;
  /** Object counts keyed by lineage object type. */
  typeBreakdown: Partial<Record<ObjectType, number>>;
  color: string;
  /** True for a node of only external objects; those clusters use the fixed external color. */
  isExternalOnly?: boolean;
  /** Marks a collapsed schema cluster shown alongside object nodes in Expanded Schema View. */
  isExpandedSchemaViewCluster?: boolean;
  /** Right-click-only selection flag controlling the attached schema toolbar. */
  toolbarActive?: boolean;
}

/** One selectable node for interactive trace add/prune controls. */
export type TraceNeighborOption = {
  /** Stable node ID passed back to trace edit handlers. */
  id: string;
  label: string;
  schema: string;
  /** Object kind used for compact type badges in the picker. */
  objectType: ObjectType;
  /** For a prune candidate, the number of other visible trace nodes removed along with it. */
  cutCount?: number;
  /** Whether the candidate is the selected node itself. */
  selfPrune?: boolean;
  /** Reason an add candidate is unavailable under the active filters. */
  disabledReason?: string;
};

/** Add/prune candidates and disabled-copy for one lineage side of a node. */
export type TraceSideControls = {
  /** Out-of-scope direct neighbors, with filtered neighbors disabled. */
  add: TraceNeighborOption[];
  /** Visible trace nodes that can be pruned on this side. */
  prune: TraceNeighborOption[];
  /** Reason add controls are disabled, or an empty string when enabled. */
  addDisabledReason: string;
  /** Reason prune controls are disabled, or an empty string when enabled. */
  pruneDisabledReason: string;
  /** Total direct neighbors on this side (drives hide-vs-disable for add). */
  neighborCount: number;
  /** Direct neighbors on this side already in the trace (drives hide-vs-disable for prune). */
  visibleNeighborCount: number;
};

/** Per-node callbacks and candidate lists for interactive trace editing. */
export type TraceNodeControls = {
  /** Controls for upstream direct-neighbor trace edits. */
  in: TraceSideControls;
  /** Controls for downstream direct-neighbor trace edits. */
  out: TraceSideControls;
  onAdd: (nodeId: string) => void;
  /** Removes the selected node from the current trace scope when safe. */
  onPrune: (nodeId: string) => void;
};

/** The business data associated with a single node in the React Flow canvas. */
export type CustomNodeData = {
  label: string;
  /** Schema name used for grouping, color selection, and tooltips. */
  schema: string;
  /** Fully qualified object name used by detail and debug surfaces. */
  fullName: string;
  /** Object kind that drives icon, color, and tooltip behavior. */
  objectType: ObjectType;
  /** Count of upstream dependencies shown in node metadata. */
  inDegree: number;
  /** Count of downstream dependents shown in node metadata. */
  outDegree: number;
  /** Highlight state applied by search, trace, or AI presentation. */
  highlighted?: boolean | 'yellow';
  externalType?: ExternalKind;
  externalUrl?: string;
  externalDatabase?: string;
  /** Definition not readable: the node has no edges and shows a warning marker. */
  definitionUnreadable?: boolean;
  /** Resolved schema color supplied by the parent graph projection. */
  schemaColor?: string;
  /** AI-authored badge rendered above the node. */
  aiBadge?: AiBadge;
  /** AI-authored note rendered below the node. */
  aiNote?: { text: string };
  /**
   * AI highlight group: colour for the node border and glow, label for the title hover text and
   * accessible name.
   */
  aiHighlight?: AiHighlight;
  traceControls?: TraceNodeControls;
} & Pick<LineageNode, 'unsupported' | 'notLoaded'>;

/**
 * A node's AI highlight: its group's label, with the theme colour, glow and shadow of the group's
 * role.
 */
export type AiHighlight = {
  label: string;
  color: string;
  glow: string;
  shadow: string;
};

/**
 * AI section label above a node. `emphasis` is the report's section focus, deliberately separate
 * from node dimming so a section focus does not overwrite the selection the user is looking at.
 */
export type AiBadge = {
  text: string;
  /** `lit` for the focused section's own labels, `dim` for every other label. */
  emphasis?: 'lit' | 'dim';
};

/** Recorded uses of one column, for the hover text of its row. */
export interface ColumnUse {
  /** Classes of the direct relations the column feeds, in class order. */
  direct: ColumnTransformClass[];
  /** One line per step and use: the step's name, then the recorded note or else the classes. */
  steps: string[];
}

/** The business data associated with a single column-trace node in the React Flow canvas. */
export type ColumnTraceNodeData = {
  /** Checked source catalog comparison policy for row/object identity. */
  identifierCaseSensitive?: boolean;
  /** Positioned view node computed by `buildColumnTraceView` (`src/engine/columnTraceView.ts`). */
  view: ColumnTraceViewNode;
  traceControls?: TraceNodeControls;
  /** What each row's column does in the steps that read it, by row name; absent when none does. */
  rowUses?: Partial<Record<string, ColumnUse>>;
  /** Highlight state applied by node selection, matching {@link CustomNodeData.highlighted}. */
  highlighted?: boolean | 'yellow';
  /** Whether the node is de-emphasized because a different node is selected. */
  dimmed?: boolean;
  /**
   * AI highlight group: colour for the node border and glow, label for the title hover text and
   * accessible name.
   */
  aiHighlight?: AiHighlight;
  /** AI-authored badge rendered above the node. */
  aiBadge?: AiBadge;
  /** AI-authored note rendered below the node. */
  aiNote?: { text: string };
  /**
   * Resolved colour of the node's schema, matching {@link CustomNodeData.schemaColor} of the object
   * node it replaces (the external colour for an external object).
   */
  schemaColor?: string;
};

/** Durable graph filter state applied to the current model. */
export interface FilterState {
  schemas: Set<string>;
  types: Set<ObjectType>;
  searchTerm: string;
  hideIsolated: boolean;
  focusSchemas: Set<string>;
  showExternalRefs: boolean;
  externalRefTypes: Set<'file' | 'db'>;
  exclusionPatterns: string[];
  /**
   * When defined, only these node IDs are shown (applied after all other filters); an empty set
   * keeps no node, and `undefined` means no restriction. Set by advanced bookmarks (trace-save,
   * analysis-save, AI view).
   */
  allowlistNodeIds?: Set<string>;
}

/** Interactive trace state for the current graph session. */
export interface TraceState {
  mode: 'none' | 'configuring' | 'applied' | 'filtered' | 'pathfinding' | 'path-applied' | 'analysis';
  /** Analysis type when the trace is in analysis mode. */
  analysisType?: AnalysisType;
  /** Origin node ID for the trace. */
  selectedNodeId: string | null;
  targetNodeId: string | null;
  upstreamLevels: number;
  downstreamLevels: number;
  /** Original BFS node scope before interactive trace add/prune edits. */
  baseNodeIds: Set<string>;
  /** Original BFS edge scope before interactive trace add/prune edits. */
  baseEdgeIds: Set<string>;
  /** Direct-neighbor nodes manually added to the active trace. */
  manualAddedNodeIds: Set<string>;
  /** Nodes manually removed from the active trace. */
  manualPrunedNodeIds: Set<string>;
  tracedNodeIds: Set<string>;
  tracedEdgeIds: Set<string>;
  /** BFS auto-promoted to fullGraph because the target node was filtered out. */
  autoPromoted?: boolean;
}

/**
 * One side of the highlighted node's add/prune affordances. Function-free so it survives
 * postMessage.
 */
export interface TraceAffordanceSideSnapshot {
  /** Direct-neighbor node IDs that can be added on this lineage side. */
  add: string[];
  /** Visible trace node IDs that can be pruned on this lineage side. */
  prune: string[];
  /** Explanation shown when add controls are disabled. */
  addDisabledReason: string;
  /** Explanation shown when prune controls are disabled. */
  pruneDisabledReason: string;
  /** Total direct-neighbor count on this lineage side. */
  neighborCount: number;
  /** Direct-neighbor count already visible in the trace on this lineage side. */
  visibleNeighborCount: number;
}

/**
 * Serializable add/prune affordances of the highlighted node, mirrored host-side via
 * `render-state`.
 */
export interface TraceAffordanceSnapshot {
  /** Highlighted node ID these affordances were computed for. */
  nodeId: string;
  /** Inbound-side add/prune affordances. */
  in: TraceAffordanceSideSnapshot;
  /** Outbound-side add/prune affordances. */
  out: TraceAffordanceSideSnapshot;
}


export type AnalysisType = 'islands' | 'hubs' | 'orphans' | 'longest-path' | 'cycles' | 'external-refs';

/** Grouped analysis result for a related set of nodes. */
export interface AnalysisGroup {
  id: string;
  label: string;
  nodeIds: string[];
  meta?: Record<string, string | number>;
}

/** Result payload returned by a graph analysis run. */
export interface AnalysisResult {
  type: AnalysisType;
  groups: AnalysisGroup[];
  /** Human-readable summary of the analysis result. */
  summary: string;
}

/** Active analysis view state. */
export interface AnalysisMode {
  type: AnalysisType;
  result: AnalysisResult;
  /** Selected analysis group, or `null` when none is active. */
  activeGroupId: string | null;
}
