/**
 * SQL Server system metadata (suppressed schemas, built-in CLR/XML methods): one source of truth
 * for objects excluded from lineage graphs, keeping the parser and model builder consistent.
 *
 * @packageDocumentation
 */

/**
 * Well-known system schemas whose objects must never appear as lineage nodes. `msdb`, `tempdb`,
 * `model` and `master` are system databases; their schemas (`dbo`, `sys`, ...) are commonly
 * referenced in stored procedures but are not user-defined data lineage.
 */
export const SYSTEM_SCHEMAS: Set<string> = new Set([
  'sys',
  'information_schema',
  'msdb',
  'tempdb',
  'model',
  'master'
]);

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

  'starea', 'stasbinary', 'stastext', 'stboundary', 'stbuffer', 'stcentroid',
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

  'makevalid', 'reduce', 'bufferwithtolerance', 'write',
  'envelopeangle', 'envelopecenter', 'numrings', 'ringn', 'reorientobject', 'instanceof', 'asgml',
  'astextzm', 'bufferwithcurves', 'curvetolinewithtolerance', 'isvaliddetailed', 'shortestlineto',
  'stcurven', 'stcurvetoline',
]);
