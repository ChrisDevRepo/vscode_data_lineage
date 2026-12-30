/**
 * SQL Server system metadata (suppressed schemas, built-in CLR/XML methods): one source of truth
 * for objects excluded from lineage graphs, keeping the parser and model builder consistent.
 *
 * @packageDocumentation
 */

/** System schemas, whose objects are never lineage nodes, in any database. */
export const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(['sys', 'information_schema']);

/**
 * System databases, whose objects are never lineage nodes. Only the database part of a three- or
 * four-part name names one: a user schema may be called `model`.
 */
export const SYSTEM_DATABASES: ReadonlySet<string> = new Set(['master', 'model', 'msdb', 'tempdb']);

/** The compatibility views of SQL Server, which `dbo` also reaches, as in `dbo.sysobjects`. */
export const COMPATIBILITY_VIEWS: ReadonlySet<string> = new Set(('sysaltfiles syscacheobjects syscharsets syscolumns '
  + 'syscomments sysconfigures sysconstraints syscurconfigs sysdatabases sysdepends sysdevices sysfilegroups '
  + 'sysfiles sysforeignkeys sysfulltextcatalogs sysindexes sysindexkeys syslanguages syslockinfo syslogins '
  + 'sysmembers sysmessages sysobjects sysoledbusers sysopentapes sysperfinfo syspermissions sysprocesses '
  + 'sysprotects sysreferences sysremotelogins sysservers systypes sysusers').split(' '));

/**
 * Methods of built-in types such as XML, JSON, `HierarchyID`, `Geometry` or `Geography`.
 * `alias.column.method(` looks like `db.schema.object` and `column.method(` like `schema.object`;
 * the set keeps both out of the external objects and the names that are not loaded. SQL Server
 * compares these names by case in every database: `x.dbo.VALUE(..)` calls a function.
 *
 * @see
 *   {@link https://learn.microsoft.com/en-us/sql/t-sql/data-types/hierarchyid-data-type-method-reference | HierarchyID Methods}
 * @see
 *   {@link https://learn.microsoft.com/en-us/sql/t-sql/spatial-geometry/ogc-methods-on-geometry-instances | Geometry Methods}
 */
const CLR_TYPE_METHODS: ReadonlyMap<string, string> = new Map([
  'GetAncestor', 'GetDescendant', 'GetLevel', 'GetRoot', 'GetReparentedValue',
  'IsDescendantOf', 'Reparent', 'ToString', 'Parse',

  'value', 'query', 'exist', 'modify', 'nodes',

  'STArea', 'STAsBinary', 'STAsText', 'AsTextZM', 'STBoundary', 'STBuffer', 'STCentroid',
  'STContains', 'STConvexHull', 'STCrosses', 'STDifference', 'STDimension',
  'STDisjoint', 'STDistance', 'STEndPoint', 'STEnvelope', 'STEquals',
  'STExteriorRing', 'STGeometryN', 'STGeometryType', 'STInteriorRingN',
  'STIntersection', 'STIntersects', 'STIsClosed', 'STIsEmpty', 'STIsRing',
  'STIsSimple', 'STIsValid', 'STLength', 'STNumCurves', 'STNumGeometries',
  'STNumInteriorRing', 'STNumPoints', 'STOverlaps', 'STPointN', 'STRelate',
  'STSrid', 'STStartPoint', 'STSymDifference', 'STTouches', 'STUnion',
  'STWithin', 'STX', 'STY',

  'STGeomFromText', 'STGeomFromWKB', 'STPointFromText', 'STPointFromWKB',
  'STLineFromText', 'STLineFromWKB', 'STPolyFromText', 'STPolyFromWKB',
  'STGeomCollFromText', 'STGeomCollFromWKB',

  'MakeValid', 'Reduce', 'BufferWithTolerance',
  'AsBinaryZM', 'AsGml', 'BufferWithCurves', 'CurveToLineWithTolerance', 'EnvelopeAngle',
  'EnvelopeCenter', 'Filter', 'IsValidDetailed', 'MinDbCompatibilityLevel', 'NumRings',
  'ReorientObject', 'RingN', 'ShortestLineTo', 'STCurveN', 'STCurveToLine', 'STPointOnSurface',
].map(name => [name.toLowerCase(), name]));

/** Whether `name` is a method; in `anyCase` for a name that stands where no function can. */
export const isTypeMethod = (name: string, anyCase = false): boolean => {
  const method = CLR_TYPE_METHODS.get(name.toLowerCase());
  return method !== undefined && (anyCase || method === name);
};
