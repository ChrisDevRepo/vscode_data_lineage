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
 * the set keeps both out of the external objects and the names that are not loaded.
 *
 * @see
 *   {@link https://learn.microsoft.com/en-us/sql/t-sql/data-types/hierarchyid-data-type-method-reference | HierarchyID Methods}
 * @see
 *   {@link https://learn.microsoft.com/en-us/sql/t-sql/spatial-geometry/ogc-methods-on-geometry-instances | Geometry Methods}
 */
export const CLR_TYPE_METHODS: Set<string> = new Set([
  'getancestor', 'getdescendant', 'getlevel', 'getroot', 'getreparentedvalue',
  'isdescendantof', 'reparent', 'tostring', 'parse',

  'value', 'query', 'exist', 'modify', 'nodes',

  'starea', 'stasbinary', 'stastext', 'astextzm', 'stboundary', 'stbuffer', 'stcentroid',
  'stcontains', 'stconvexhull', 'stcrosses', 'stdifference', 'stdimension',
  'stdisjoint', 'stdistance', 'stendpoint', 'stenvelope', 'stequals',
  'stexteriorring', 'stgeometryn', 'stgeometrytype', 'stinteriorringn',
  'stintersection', 'stintersects', 'stisclosed', 'stisempty', 'stisring',
  'stissimple', 'stisvalid', 'stlength', 'stnumcurves', 'stnumgeometries',
  'stnuminteriorring', 'stnumpoints', 'stoverlaps', 'stpointn', 'strelate',
  'stsrid', 'ststartpoint', 'stsymdifference', 'sttouches', 'stunion',
  'stwithin', 'stx', 'sty',

  'stgeomfromtext', 'stgeomfromwkb', 'stpointfromtext', 'stpointfromwkb',
  'stlinefromtext', 'stlinefromwkb', 'stpolyfromtext', 'stpolyfromwkb',
  'stgeomcollfromtext', 'stgeomcollfromwkb',

  'makevalid', 'reduce', 'bufferwithtolerance',
  'asbinaryzm', 'asgml', 'bufferwithcurves', 'curvetolinewithtolerance', 'envelopeangle',
  'envelopecenter', 'filter', 'isvaliddetailed', 'mindbcompatibilitylevel', 'numrings',
  'reorientobject', 'ringn', 'shortestlineto', 'stcurven', 'stcurvetoline', 'stpointonsurface',
]);
