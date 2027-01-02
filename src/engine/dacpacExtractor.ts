/**
 * Extracts database metadata and lineage from SQL Server DACPAC archives. Phase one builds the
 * schema preview and object catalog; phase two extracts columns, DDL, constraints, dependencies and
 * platform metadata for the selected schemas.
 */

import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  DatabaseModel,
  SchemaInfo,
  SchemaPreview,
  ELEMENT_TYPE_MAP,
  SCRIPT_TYPES,
  TRACKED_ELEMENT_TYPES,
  XmlElement,
  XmlProperty,
  XmlReference,
  ExtractedObject,
  ExtractedDependency,
  ColumnDef,
  ForeignKeyInfo,
  ConstraintMaps,
  buildColumnDef,
  UNRESOLVED_COLUMN_TYPE,
  enrichColumnsWithConstraints,
  addUniqueKey,
  createEmptySchemaInfo,
  DEFAULT_CONFIG,
} from './types';
import { buildModel, parseName, normalizeName } from './modelBuilder';
import type { CompiledParseRules } from './sqlBodyParser';
import { tokenizeSql } from './shared/sqlTokens';
import { quoteIdentifier, stripBrackets, schemaKey, normalizeColName, splitSqlName } from '../utils/sql';
import { Logger, trunc, sanitizeForLog } from '../utils/log';

interface DacpacExtractionOptions {
  externalRefsEnabled?: boolean;
  /** Checked metadata returned by this extractor's schema preview; absent preserves CI. */
  identifierCaseSensitive?: boolean;
  /**
   * The package's own database, so that a three-part name with it means a local object. A full
   * load reads it from the package; a filtered load takes it from the schema preview.
   */
  databaseName?: string;
  /** Uncompressed `model.xml` cap in bytes; overrides the 500 MB limit in tests. @internal */
  maxModelXmlBytes?: number;
}

function countObjectsByType(objs: ExtractedObject[]): Record<'table' | 'view' | 'procedure' | 'function', number> {
  const c = { table: 0, view: 0, procedure: 0, function: 0 };
  for (const o of objs) {
    if (o.type === 'table' || o.type === 'view' || o.type === 'procedure' || o.type === 'function') c[o.type]++;
  }
  return c;
}

/**
 * Extracts a complete {@link DatabaseModel} from a DACPAC archive buffer.
 *
 * Accepts `Uint8Array` so callers pass `readFile` output directly: Node pools small reads, so
 * `.buffer` of a small dacpac is a 64KB pool shared with later allocations, not the file's bytes.
 *
 * @param options - Runtime extraction settings from the host.
 * @throws If the buffer is not a valid ZIP archive or `model.xml` is missing or corrupted; the
 *   archive error is the `cause`.
 */
export async function extractDacpac(
  parseRules: CompiledParseRules,
  buffer: Uint8Array | ArrayBuffer,
  logger?: Logger,
  options: DacpacExtractionOptions = {},
): Promise<DatabaseModel> {
  const { xml, databaseName } = await readPackage(buffer, options.maxModelXmlBytes);
  logger?.debug(`Dacpac: ZIP loaded — model.xml=${xml.length} chars`);

  const { elements, dspName, identifierCaseSensitive } = parseElements(xml);
  logger?.debug(`Dacpac: model.xml parsed — ${elements.length} elements (dsp=${dspName || 'unspecified'})`);

  const emptyWarning = elements.length === 0
    ? 'This dacpac appears to be empty.'
    : 'No tables, views, or stored procedures found in this file.';
  return buildDacpacModel(parseRules, undefined, elements, dspName,
    { ...options, identifierCaseSensitive, databaseName }, emptyWarning, logger);
}

/**
 * Phase 1 extraction: a lightweight preview that counts schemas and object types without parsing
 * body scripts, columns or deep dependencies.
 *
 * @param options - Optional extraction overrides (such as the `model.xml` byte cap in tests).
 * @returns The schema preview and the pre-parsed XML elements for Phase 2.
 */
export async function extractSchemaPreview(
  buffer: Uint8Array | ArrayBuffer,
  options?: Pick<DacpacExtractionOptions, 'maxModelXmlBytes'>,
): Promise<{
  preview: SchemaPreview;
  elements: XmlElement[];
  dspName: string;
  identifierCaseSensitive: boolean;
  databaseName?: string;
}> {
  const { xml, databaseName } = await readPackage(buffer, options?.maxModelXmlBytes);
  const { elements, dspName, identifierCaseSensitive } = parseElements(xml);
  const preview = computeSchemaPreviewFromElements(elements, identifierCaseSensitive);
  return { preview, elements, dspName, identifierCaseSensitive, ...(databaseName && { databaseName }) };
}

/**
 * Phase 2 full extraction filtered to a set of schemas, using the pre-parsed elements from Phase 1.
 *
 * @param dspName - Source DSP name from the DACPAC metadata.
 * @param options - Runtime extraction settings from the host.
 * @returns A DatabaseModel containing only the filtered objects.
 */
export function extractDacpacFiltered(
  parseRules: CompiledParseRules,
  elements: XmlElement[],
  selectedSchemas: Set<string>,
  dspName?: string,
  logger?: Logger,
  options: DacpacExtractionOptions = {},
): DatabaseModel {
  const identifierCaseSensitive = options.identifierCaseSensitive === true;
  logger?.debug(`Dacpac: Filtering by schemas=[${trunc(Array.from(selectedSchemas), 20)}]`);

  const lowerSchemas = new Set(Array.from(selectedSchemas).map(s => schemaKey(s, identifierCaseSensitive)));
  return buildDacpacModel(parseRules, lowerSchemas, elements, dspName, options, 'No tables, views, or stored procedures found for selected schemas.', logger);
}

// AliasedToDbo TVFs in SQL Server 2025 master. A Sql160 project can also run on 2022.
// A collision makes the bare package reference inconclusive, even with BodyDependencies.
const SYSTEM_ALIASES = `fn_EnumCurrentPrincipals fn_MSxe_read_event_stream fn_PageResCracker fn_PhysLocCracker fn_RowDumpCracker
fn_builtin_permissions fn_check_object_signatures fn_column_store_row_groups fn_db_backup_file_snapshots
fn_dblog fn_dblog_xtp fn_dbslog fn_dump_dblog fn_dump_dblog_xtp
fn_external_policy_actions_assigned_to_principal fn_filelog fn_full_dblog fn_get_audit_file
fn_get_audit_file_v2 fn_get_sql fn_hadr_distributed_ag_database_replica fn_hadr_distributed_ag_replica
fn_helpcollations fn_helpdatatypemap fn_ledger_retrieve_digests_from_url fn_listextendedproperty
fn_my_permissions fn_replgetcolidfrombitmap fn_servershareddrives fn_sqlagent_job_history fn_sqlagent_jobs
fn_sqlagent_jobsteps fn_sqlagent_jobsteps_logs fn_sqlagent_subsystems fn_stmt_sql_handle_from_sql_stmt
fn_trace_geteventinfo fn_trace_getfilterinfo fn_trace_getinfo fn_trace_gettable fn_translate_permissions
fn_validate_plan_guide fn_virtualfilestats fn_virtualservernodes fn_xe_file_target_read_file`.split(/\s+/);

function buildDacpacModel(
  parseRules: CompiledParseRules,
  schemas: ReadonlySet<string> | undefined,
  allElements: XmlElement[],
  dspName: string | undefined,
  options: DacpacExtractionOptions,
  emptyWarning: string,
  logger?: Logger,
): DatabaseModel {
  const identifierCaseSensitive = options.identifierCaseSensitive === true;
  // No package proves that a bare call of a colliding name means the user function.
  const aliases = new Set(SYSTEM_ALIASES.map(name => schemaKey(name, identifierCaseSensitive)));
  if (!dspName?.endsWith('.Sql170DatabaseSchemaProvider')) aliases.add('fn_xcs_get_file_rowcount');
  const { objects, allObjects } = extractObjects(allElements, schemas, aliases, identifierCaseSensitive);
  const deps = extractDependencies(allElements);
  const c = countObjectsByType(objects);
  logger?.info(`Dacpac extracted — ${objects.length} objects (table=${c.table}, view=${c.view}, procedure=${c.procedure}, function=${c.function}) ${deps.length} deps`);

  if (options.databaseName) logger?.debug(`Dacpac: database name ${sanitizeForLog(options.databaseName)}`);
  else logger?.warn('Dacpac: no readable database name in DacMetadata.xml — a three-part name links the local object of the same name, if there is one');

  const dataSources = new Map<string, string>();
  const synonyms = new Set<string>();
  for (const el of allElements) {
    if (el['@_Type'] === 'SqlSynonym' && el['@_Name']) synonyms.add(normalizeName(el['@_Name'], identifierCaseSensitive));
    if (el['@_Type'] !== 'SqlExternalDataSource' || !el['@_Name']) continue;
    const property = asArray(el.Property).find(p => p['@_Name'] === 'Location');
    const location = property && extractPropertyValue(property);
    if (location) dataSources.set(schemaKey(lastNamePart(el['@_Name']), identifierCaseSensitive), location);
  }
  const model = buildModel(
    parseRules,
    objects,
    deps,
    allObjects,
    options.databaseName,
    options.externalRefsEnabled ?? DEFAULT_CONFIG.externalRefs.enabled,
    logger,
    identifierCaseSensitive,
    synonyms,
    dataSources,
  );
  return {
    ...model,
    warnings: model.nodes.length === 0 ? [emptyWarning] : undefined,
    dbPlatform: (dspName && parseDspPlatform(dspName)) || undefined,
    source: 'dacpac',
  };
}

function computeSchemaPreviewFromElements(elements: XmlElement[], identifierCaseSensitive: boolean): SchemaPreview {
  const schemaMap = new Map<string, SchemaInfo>();
  const seen = new Set<string>();
  let totalObjects = 0;

  for (const el of elements) {
    const type = el['@_Type'];
    const name = el['@_Name'];
    if (!name || !TRACKED_ELEMENT_TYPES.has(type) || getRelRefs(el, 'ParentProc').length > 0) continue;

    const id = normalizeName(name, identifierCaseSensitive);
    if (seen.has(id)) continue;
    seen.add(id);

    const { schema } = parseName(name);
    const objType = ELEMENT_TYPE_MAP[type];

    const key = schemaKey(schema, identifierCaseSensitive);
    let info = schemaMap.get(key);
    if (!info) {
      info = createEmptySchemaInfo(schema);
      schemaMap.set(key, info);
    }
    info.nodeCount++;
    info.types[objType]++;
    totalObjects++;
  }

  const schemas = Array.from(schemaMap.values()).sort((a, b) => b.nodeCount - a.nodeCount);
  const warnings: string[] = [];
  if (elements.length === 0) {
    warnings.push('This dacpac appears to be empty.');
  } else if (totalObjects === 0) {
    warnings.push('No tables, views, or stored procedures found in this file.');
  }

  return { schemas, totalObjects, ...(identifierCaseSensitive && { identifierCaseSensitive }), warnings: warnings.length > 0 ? warnings : undefined };
}

/** Just under the longest JavaScript string, which the decoded XML has to fit. */
const MAX_MODEL_XML_BYTES = 500 * 1024 * 1024;

const COLUMN_BEARING_DACPAC_TYPES = new Set([
  'SqlTable', 'SqlExternalTable', 'SqlView',
  'SqlInlineTableValuedFunction', 'SqlMultiStatementTableValuedFunction',
]);

/**
 * JSZip's documented platform-neutral chunk stream (`ZipObject#internalStream`), which its typings
 * omit. Unlike `nodeStream`, it needs no Node buffers, so the extraction also runs in a browser.
 */
interface ChunkStream {
  on(event: 'data', listener: (chunk: Uint8Array) => void): ChunkStream;
  on(event: 'error', listener: (err: unknown) => void): ChunkStream;
  on(event: 'end', listener: () => void): ChunkStream;
  pause(): ChunkStream;
  resume(): ChunkStream;
}
type ChunkStreamSource = JSZip.JSZipObject & { internalStream(type: 'uint8array'): ChunkStream };

export const MAX_DACPAC_BYTES = 50 * 1024 * 1024;

/** Why an archive of `bytes` is refused; `undefined` within the limit. */
export function dacpacSizeFault(bytes: number): string | undefined {
  if (bytes <= MAX_DACPAC_BYTES) return;
  return `Dacpac too large (${(bytes / 1024 / 1024).toFixed(1)} MB). Max supported is ${MAX_DACPAC_BYTES / 1024 / 1024} MB.`;
}

/** Loads the dacpac buffer and returns its `model.xml` and the database it was built from. */
async function readPackage(
  buffer: Uint8Array | ArrayBuffer,
  maxModelXmlBytes = MAX_MODEL_XML_BYTES,
): Promise<{ xml: string; databaseName?: string }> {
  const oversized = dacpacSizeFault(buffer.byteLength);
  if (oversized) throw new Error(oversized);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('end of central directory') || msg.includes('is this a zip file'))
      throw Object.assign(new Error('Not a valid .dacpac file'), { cause: err });
    if (msg.includes('End of data reached') || msg.includes('Corrupted zip'))
      throw Object.assign(new Error('File appears to be corrupted or truncated'), { cause: err });
    throw new Error(`Invalid .dacpac file: ${msg || 'unknown error'}`);
  }
  const modelFile = zip.file('model.xml') as ChunkStreamSource | null;
  if (!modelFile) throw new Error('model.xml not found in .dacpac');
  const xml = await readEntry(modelFile, maxModelXmlBytes);
  const metadata = zip.file('DacMetadata.xml') as ChunkStreamSource | null;
  // An unreadable name stops no load; the build warns that it has none.
  const databaseName = metadata
    ? await readEntry(metadata, maxModelXmlBytes).then(packageName).catch(() => undefined)
    : undefined;
  return { xml, databaseName };
}

/** `<Name>` of `DacMetadata.xml`: the database name the package was built or extracted under. */
function packageName(metadata: string): string | undefined {
  const parsed = new XMLParser({ parseTagValue: false, processEntities: false }).parse(metadata) as
    { DacType?: { Name?: unknown } } | undefined;
  const name = parsed?.DacType?.Name;
  return typeof name === 'string' && name ? decodeXmlText(name) : undefined;
}

/** The text of one archive entry, refused above `maxBytes` of uncompressed size. */
function readEntry(file: ChunkStreamSource, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let settled = false;
    const stream = file.internalStream('uint8array');
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.pause();
      reject(err);
    };
    stream.on('data', (chunk: Uint8Array) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        const limit = maxBytes >= 1024 * 1024 ? `${maxBytes / (1024 * 1024)} MB` : `${maxBytes} bytes`;
        fail(new Error(`${file.name} exceeds maximum uncompressed size of ${limit}`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(new TextDecoder('utf-8').decode(merged));
    });
    stream.resume();
  });
}

/**
 * Parses the raw XML string with `fast-xml-parser`. Entity processing stays off so a hostile
 * DOCTYPE cannot expand entities. The five predefined entities and character references in `Name`
 * attributes are decoded afterwards by {@link decodeXmlText} (so an object named `a&b` reads as
 * `a&b`); `Value` attributes and text are decoded where read.
 */
function parseElements(xml: string): { elements: XmlElement[]; dspName: string; identifierCaseSensitive: boolean } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    isArray: (name) => name === 'Element' || name === 'Entry' || name === 'Property' || name === 'Relationship' || name === 'Annotation',
    parseTagValue: false,
    // DacFx counts every character of HeaderContents when it records the script length.
    trimValues: false,
    jPath: false,
    processEntities: false,
    tagValueProcessor: (tag, value) => tag === 'Value' ? value : value.trim(),
    attributeValueProcessor: (name, value, path) => {
      if (name === 'Value' && typeof path !== 'string' && path.getAttrValue('Name') === 'HeaderContents') return value;
      return name === 'Name' ? decodeXmlText(value.trim()) : value.trim();
    },
    cdataPropName: CDATA_PROP,
  });

  let doc: unknown;
  try {
    // A CR in a catalog name is an XML reference, but the same name in SQL CDATA
    // uses a literal CR. Shield it from XML line folding with a character XML 1.0
    // forbids. Keep normal line folding for packages without CR in a name.
    if (xml.includes('\0')) throw new Error('Invalid XML character');
    const protectedXml = /\bName=(?:"[^"]*|'[^']*)&#(?:x0*[Dd]|0*13);/.test(xml)
      ? xml.replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, section => section.replaceAll('\r', '\0'))
      : xml;
    doc = parser.parse(protectedXml, true);
  } catch (err) {
    throw Object.assign(new Error('Failed to parse model.xml — the file may be corrupted'), { cause: err });
  }
  const schemaModel = (doc as {
    DataSchemaModel?: {
      Model?: { Element?: unknown };
      '@_DspName'?: string;
      '@_CollationCaseSensitive'?: string;
    };
  } | undefined)?.DataSchemaModel;
  const model = schemaModel?.Model;
  if (!model) throw new Error('Invalid model.xml: missing DataSchemaModel/Model');

  const elements: XmlElement[] = asArray(model.Element as XmlElement | XmlElement[] | undefined);
  const dspName: string = schemaModel?.['@_DspName'] ?? '';
  const optionElements = elements.filter(el => el['@_Type'] === 'SqlDatabaseOptions');
  const databaseOptions = asArray(optionElements[0]?.Property);
  const catalogs = databaseOptions.filter(prop => prop['@_Name'] === 'CatalogCollation');
  const containments = databaseOptions.filter(prop => prop['@_Name'] === 'Containment');
  const catalog = catalogs[0]?.['@_Value'];
  // Azure's data collation may differ from its catalog. Only DATABASE_DEFAULT explicitly ties them.
  const containment = containments[0]?.['@_Value'];
  const checkedOptions = optionElements.length <= 1 && catalogs.length <= 1 && containments.length <= 1;
  const catalogUsesModel = (!/SqlAzure|SqlHyperscale|SqlDbFabric/.test(dspName) && (containment === undefined || containment === '0')) || catalog === '0';
  const identifierCaseSensitive = schemaModel?.['@_CollationCaseSensitive'] === 'True' && checkedOptions && catalogUsesModel && (catalog === undefined || catalog === '0');
  return { elements, dspName, identifierCaseSensitive };
}

/**
 * Maps the DspName attribute of a dacpac's DataSchemaModel element (e.g.
 * 'Sql160DatabaseSchemaProvider') to a human-readable platform string, or the raw provider string
 * if unrecognized.
 */
export function parseDspPlatform(dsp: string): string {
  if (!dsp) return '';
  if (dsp.includes('SqlDwUnified'))       return 'Fabric Data Warehouse';
  if (dsp.includes('SqlDbFabric'))        return 'SQL Database in Fabric';
  if (dsp.includes('SqlDwDatabase'))      return 'Synapse Dedicated Pool';
  if (dsp.includes('SqlManagedInstance')) return 'Azure SQL Managed Instance';
  if (dsp.includes('SqlHyperscale'))      return 'Azure SQL Hyperscale';
  if (dsp.includes('SqlAzureV12'))        return 'Azure SQL Database';

  const verMap: [string, string][] = [
    ['Sql170', 'SQL Server 2025'], ['Sql160', 'SQL Server 2022'],
    ['Sql150', 'SQL Server 2019'], ['Sql140', 'SQL Server 2017'],
    ['Sql130', 'SQL Server 2016'], ['Sql120', 'SQL Server 2014'],
    ['Sql110', 'SQL Server 2012'], ['Sql100', 'SQL Server 2008'],
    ['Sql90',  'SQL Server 2005'], ['Sql80',  'SQL Server 2000'],
  ];
  for (const [key, label] of verMap) if (dsp.includes(key)) return label;

  const m = dsp.match(/\.(\w+?)DatabaseSchemaProvider$/);
  return m ? m[1] : dsp;
}

/** Bind every object. Load columns and constraints only for selected schemas. */
function extractObjects(elements: XmlElement[], schemas: ReadonlySet<string> | undefined, aliases: ReadonlySet<string>, identifierCaseSensitive: boolean) {
  const allObjects: ExtractedObject[] = [];
  const objects: ExtractedObject[] = [];
  const seen = new Set<string>();
  const constraintMaps = extractConstraintMaps(elements, identifierCaseSensitive);
  const computedSources = new Map<string, string>();
  const columnDefaults = new Map<string, string>();
  const sourceElementTypes = new Map<string, string>();
  const pendingElements = [...elements];
  while (pendingElements.length > 0) {
    const element = pendingElements.pop()!;
    if (element['@_Type'] === 'SqlDefaultConstraint') {
      const column = getRelRefs(element, 'ForColumn')[0];
      const script = asArray(element.Property).find(p => p['@_Name'] === 'DefaultExpressionScript');
      const expression = script && extractPropertyValue(script);
      if (column && expression) columnDefaults.set(expressionReferenceKey(column, identifierCaseSensitive), expression);
    }
    if (element['@_Name'] && element['@_ExternalSource'] === undefined) {
      sourceElementTypes.set(expressionReferenceKey(element['@_Name'], identifierCaseSensitive), element['@_Type']);
    }
    for (const child of asArray(element.Element)) pendingElements.push(child);
    for (const relationship of asArray(element.Relationship)) {
      for (const entry of asArray(relationship.Entry)) {
        for (const child of asArray(entry.Element)) pendingElements.push(child);
      }
    }
  }

  // A numbered procedure (`p;2`) is no object of its own: its body belongs to `ParentProc`.
  const numbered = new Map<string, string[]>();
  for (const el of elements) {
    const parent = getRelRefs(el, 'ParentProc')[0];
    if (!parent) continue;
    const { schema, objectName } = parseName(parent);
    const body = getBodyScript(el, el['@_Type'], schema, objectName);
    if (body) {
      const parentId = normalizeName(parent, identifierCaseSensitive);
      numbered.set(parentId, [...numbered.get(parentId) ?? [], body]);
    }
  }

  for (const el of elements) {
    const type = el['@_Type'];
    const name = el['@_Name'];
    if (getRelRefs(el, 'ParentProc').length > 0) continue;
    if (!name || !TRACKED_ELEMENT_TYPES.has(type)) continue;

    const id = normalizeName(name, identifierCaseSensitive);
    if (seen.has(id)) continue;
    seen.add(id);

    const objType = ELEMENT_TYPE_MAP[type];
    const { schema, objectName } = parseName(name);
    const obj: ExtractedObject = { fullName: name, type: objType };
    allObjects.push(obj);
    if (objType === 'function') {
      obj.tableValued = type !== 'SqlScalarFunction';
      obj.hasSystemTvfNamesake = obj.tableValued && aliases.has(schemaKey(objectName, identifierCaseSensitive));
    }
    const selected = !schemas || schemas.has(schemaKey(schema, identifierCaseSensitive));
    if (selected || SCRIPT_TYPES.has(objType)) {
      const body = getBodyScript(el, type, schema, objectName);
      const parts = [body, ...(numbered.get(id) ?? [])].filter((part): part is string => Boolean(part));
      if (parts.length > 0) obj.bodyScript = parts.join('\n;\n');
    }
    if (!selected) continue;

    if (COLUMN_BEARING_DACPAC_TYPES.has(type)) {
      obj.columns = extractColumnsFromXml(el, computedSources, sourceElementTypes, columnDefaults, identifierCaseSensitive);
      if (obj.columns && (type === 'SqlTable' || type === 'SqlExternalTable')) {
        obj.fks = enrichColumnsWithConstraints(obj.columns, id, constraintMaps, identifierCaseSensitive);
        obj.uniqueKeys = constraintMaps.uniqueKeyMap.get(id);
      }
    }
    if (type === 'SqlExternalTable') obj.externalType = 'et';
    objects.push(obj);
  }

  resolveComputedColumnTypes(objects, computedSources, identifierCaseSensitive);
  return { objects, allObjects };
}

/**
 * Names the column a computed-column expression passes through unchanged: the referenced name when
 * the whole `ExpressionScript` is a bare column reference such as `([Qty])` or `Qty`; `null` for
 * any other expression and for a column with no script.
 */
function bareColumnReference(script: string | undefined): string | null {
  if (script === undefined) return null;
  let body = script.trim();
  while (body.startsWith('(') && body.endsWith(')')) body = body.slice(1, -1).trim();
  const [token] = tokenizeSql(body);
  return token?.text === body && token.parts.length === 1 && !body.startsWith('@') ? token.parts[0] : null;
}

/**
 * Gives a computed column the declared type of the column its expression passes through unchanged.
 * A computed column carries no `TypeSpecifier`, so an unresolved one renders as `—`. Only a
 * bare-column-reference `ExpressionScript` takes the referenced type; other expressions
 * (arithmetic, `CONVERT`, a call) and view or function columns (no `ExpressionScript`) keep `—`.
 *
 * Repeats until a pass resolves nothing, so chains resolve; each pass only replaces `—`, which
 * guarantees termination.
 *
 * @param objects - Extracted objects, mutated in place.
 * @param computedSources - Computed column key → the column its bare-reference expression names.
 */
function resolveComputedColumnTypes(objects: ExtractedObject[], computedSources: Map<string, string>, identifierCaseSensitive: boolean): void {
  if (computedSources.size === 0) return;
  const declared = new Map<string, string>();
  for (const obj of objects) {
    const objectId = normalizeName(obj.fullName, identifierCaseSensitive);
    for (const col of obj.columns ?? []) declared.set(`${objectId}::${normalizeColName(col.name, identifierCaseSensitive)}`, col.type);
  }

  const keyOf = (reference: string): string | null => {
    const parts = splitSqlName(reference).map(stripBrackets);
    if (parts.length < 2) return null;
    const column = parts[parts.length - 1];
    const owner = parts.slice(0, -1).map(quoteIdentifier).join('.');
    return `${normalizeName(owner, identifierCaseSensitive)}::${normalizeColName(column, identifierCaseSensitive)}`;
  };

  for (;;) {
    let resolved = 0;
    for (const obj of objects) {
      const objectId = normalizeName(obj.fullName, identifierCaseSensitive);
      for (const col of obj.columns ?? []) {
        if (col.type !== UNRESOLVED_COLUMN_TYPE) continue;
        const key = `${objectId}::${normalizeColName(col.name, identifierCaseSensitive)}`;
        const reference = computedSources.get(key);
        if (!reference) continue;
        const sourceKey = keyOf(reference);
        const sourceType = sourceKey ? declared.get(sourceKey) : undefined;
        if (!sourceType || sourceType === UNRESOLVED_COLUMN_TYPE) continue;
        col.type = sourceType;
        declared.set(key, sourceType);
        resolved++;
      }
    }
    if (resolved === 0) return;
  }
}

function extractDependencies(allElements: XmlElement[]): ExtractedDependency[] {
  const deps: ExtractedDependency[] = [];
  // None of these is an object of its own; `Disambiguator` tells one from a table of the same name.
  const keyOf = (item: XmlElement | XmlReference) => `${item['@_Disambiguator'] ?? ''} ${item['@_Name']}`;
  const noObjects = new Set(allElements.filter(el => /(Constraint|Type|XmlSchemaCollection)$/.test(el['@_Type'] ?? '')).map(keyOf));
  for (const el of allElements) if (TRACKED_ELEMENT_TYPES.has(el['@_Type'])) noObjects.delete(keyOf(el));

  for (const el of allElements) {
    const name = el['@_Name'];
    const type = el['@_Type'];
    if (!name || !TRACKED_ELEMENT_TYPES.has(type)) continue;

    const bodyDeps = extractBodyDependencies(el);
    const owner = getRelRefs(el, 'ParentProc')[0] ?? name;
    for (const dep of bodyDeps) {
      if (!noObjects.has(keyOf(dep))) deps.push({ sourceName: owner, targetName: dep['@_Name'], neighborRole: dep.neighborRole });
    }
  }

  return deps;
}

/** Keys references by every qualified SQL identifier part, keeping their emitted identity. */
function expressionReferenceKey(reference: string, identifierCaseSensitive: boolean): string {
  return JSON.stringify(splitSqlName(reference).map(part => schemaKey(stripBrackets(part), identifierCaseSensitive)));
}

/** Extracts column definitions for tables, views and functions from the XML model. */
function extractColumnsFromXml(el: XmlElement, computedSources: Map<string, string>, sourceElementTypes: ReadonlyMap<string, string>, columnDefaults: ReadonlyMap<string, string>, identifierCaseSensitive: boolean): ColumnDef[] {
  const cols: ColumnDef[] = [];
  const objectId = normalizeName(el['@_Name'] ?? '', identifierCaseSensitive);

  for (const colEl of relatedElements(el, 'Columns')) {
    const colName = lastNamePart(colEl['@_Name'] ?? '');
    const props = asArray(colEl.Property);
    const isIdentity = props.find(p => p['@_Name'] === 'IsIdentity')?.['@_Value'] === 'True';
    const isComputed = colEl['@_Type'] === 'SqlComputedColumn';
    // A persisted computed column states it under a name of its own.
    const declaredNullable = (props.find(p => p['@_Name'] === 'IsNullable')
      ?? props.find(p => p['@_Name'] === 'IsPersistedNullable'))?.['@_Value'];
    // A simple column without the property is nullable (DACPAC default); a computed column
    // (every view column included) without it has no declared nullability.
    const isNullable = declaredNullable === undefined ? (isComputed ? undefined : true) : declaredNullable !== 'False';

    let typeName = '?';
    let length: string | undefined;
    let precision: string | undefined;
    let scale: string | undefined;

    const scriptProp = isComputed ? props.find(p => p['@_Name'] === 'ExpressionScript') : undefined;
    const formula = scriptProp && extractPropertyValue(scriptProp);
    if (isComputed) {
      const bareName = bareColumnReference(formula);
      const source = bareName === null ? undefined : relatedReferences(colEl, 'ExpressionDependencies')
        .map(ref => ref['@_Name'])
        .find((n): n is string => !!n
          && normalizeColName(stripBrackets(splitSqlName(n).pop() ?? ''), identifierCaseSensitive) === normalizeColName(bareName, identifierCaseSensitive));
      if (source) computedSources.set(`${objectId}::${normalizeColName(colName, identifierCaseSensitive)}`, source);
    }

    if (!isComputed) {
      for (const tsEl of relatedElements(colEl, 'TypeSpecifier')) {
        const tsProps = asArray(tsEl.Property);
        const isMax = tsProps.find(p => p['@_Name'] === 'IsMax')?.['@_Value'] === 'True';
        length = isMax ? '-1' : tsProps.find(p => p['@_Name'] === 'Length')?.['@_Value'];
        precision = tsProps.find(p => p['@_Name'] === 'Precision')?.['@_Value'];
        scale = tsProps.find(p => p['@_Name'] === 'Scale')?.['@_Value'];
        for (const ref of relatedReferences(tsEl, 'Type')) {
          typeName = ref['@_Name'] ? stripBrackets(ref['@_Name']).replace(/^sys\./i, '') : '?';
        }
      }
    }

    const column = buildColumnDef(colName, typeName, isNullable, isIdentity, isComputed, length, precision, scale, true);
    if (props.some(p => p['@_Name'] === 'IsHidden' && p['@_Value'] === 'True')) column.hidden = true;
    const fullName = colEl['@_Name'];
    const defaultExpression = fullName && columnDefaults.get(expressionReferenceKey(fullName, identifierCaseSensitive));
    if (defaultExpression) column.defaultExpression = defaultExpression;
    // A column of a view or of a query result is a SqlComputedColumn without a formula.
    if (isComputed && !formula && el['@_Type'] !== 'SqlTable') column.extra = '';
    else if (formula) column.computedExpression = formula;
    const expressionDependencies = relatedReferences(colEl, 'ExpressionDependencies')
      .filter(reference => typeof reference['@_Name'] === 'string' && reference['@_Name'].trim().length > 0)
      .map(reference => {
        const externalSource = reference['@_ExternalSource'];
        const sourceElementType = externalSource === undefined
          ? sourceElementTypes.get(expressionReferenceKey(reference['@_Name'], identifierCaseSensitive)) : undefined;
        return {
          reference: reference['@_Name'],
          ...(sourceElementType !== undefined && { sourceElementType }),
          ...(externalSource !== undefined && { externalSource }),
        };
      });
    if (expressionDependencies.length > 0) column.expressionDependencies = expressionDependencies;
    cols.push(column);
  }

  return cols;
}

/** Child elements of every `relName` relationship of `el`, in document order. */
function relatedElements(el: XmlElement, relName: string): XmlElement[] {
  return asArray(el.Relationship)
    .filter(r => r['@_Name'] === relName)
    .flatMap(r => asArray(r.Entry))
    .flatMap(entry => asArray(entry.Element));
}

/** Reference nodes of every `relName` relationship of `el`, in document order. */
function relatedReferences(el: XmlElement, relName: string): XmlReference[] {
  return asArray(el.Relationship)
    .filter(r => r['@_Name'] === relName)
    .flatMap(r => asArray(r.Entry))
    .flatMap(entry => asArray(entry.References));
}

/** Extracts the `@_Name` values of one Relationship. */
function getRelRefs(el: XmlElement, relName: string): string[] {
  const rel = asArray(el.Relationship).find(r => r['@_Name'] === relName);
  if (!rel) return [];
  return asArray(rel.Entry).flatMap(e =>
    asArray(e.References).map(r => r['@_Name'] ?? '').filter(Boolean)
  );
}

/** SQL Server foreign-key delete actions, numeric ID to keyword. */
const FK_DELETE_ACTION: Record<string, string> = { '1': 'CASCADE', '2': 'SET NULL', '3': 'SET DEFAULT' };

/** Normalized key of the table a constraint (`DefiningTable`) or index (`IndexedObject`) is on. */
function tableKeyOf(el: XmlElement, identifierCaseSensitive: boolean, relName = 'DefiningTable'): string | undefined {
  const tableRef = getRelRefs(el, relName)[0];
  return tableRef ? normalizeName(tableRef, identifierCaseSensitive) : undefined;
}

/** Ordered column names of a constraint's ColumnSpecifications, skipping specs without a column. */
function specColumns(el: XmlElement): string[] {
  return relatedElements(el, 'ColumnSpecifications').flatMap(specEl => {
    const colRef = getRelRefs(specEl, 'Column')[0];
    return colRef ? [lastNamePart(colRef)] : [];
  });
}

/** True when the model marks a constraint or index disabled: it enforces nothing. */
function isDisabled(el: XmlElement): boolean {
  return asArray(el.Property).some(p => p['@_Name'] === 'IsDisabled' && p['@_Value'] === 'True');
}

/** True when `columns` holds every key column; a list missing one would claim more than the key. */
function isCompleteKey(el: XmlElement, columns: string[]): boolean {
  return columns.length > 0 && columns.length === relatedElements(el, 'ColumnSpecifications').length;
}

/** Extracts constraint metadata (UQ, CK, FK, PK) for the entire model. */
function extractConstraintMaps(elements: XmlElement[], identifierCaseSensitive: boolean): ConstraintMaps {
  const uqColMap      = new Map<string, string>();
  const uniqueKeyMap  = new Map<string, string[][]>();
  const indexKeys: [string, string[]][] = [];
  const ckColMap      = new Map<string, string>();
  const fkMap         = new Map<string, ForeignKeyInfo[]>();
  const pkOrdinalMap  = new Map<string, number>();

  for (const el of elements) {
    const type = el['@_Type'];

    if (type === 'SqlUniqueConstraint') {
      const tableKey = tableKeyOf(el, identifierCaseSensitive);
      if (!tableKey) continue;
      const ann = asArray(el.Annotation).find(a => a['@_Type'] === 'SqlInlineConstraintAnnotation');
      const constraintName = ann ? parseName(ann['@_Name'] ?? '').objectName : 'UQ';
      const columns = specColumns(el);
      for (const colName of columns) {
        uqColMap.set(`${tableKey}.${schemaKey(colName, identifierCaseSensitive)}`, constraintName);
      }
      if (!isDisabled(el) && isCompleteKey(el, columns)) addUniqueKey(uniqueKeyMap, tableKey, columns, identifierCaseSensitive);

    } else if (type === 'SqlIndex') {
      // A filtered index covers part of the table: its filter stays. A disabled one is no key.
      const props = asArray(el.Property);
      const unique = props.some(p => p['@_Name'] === 'IsUnique' && p['@_Value'] === 'True') && !isDisabled(el);
      const filter = props.find(p => p['@_Name'] === 'FilterPredicate');
      const predicate = filter && extractPropertyValue(filter);
      const tableKey = unique && (!filter || predicate) ? tableKeyOf(el, identifierCaseSensitive, 'IndexedObject') : undefined;
      const columns = specColumns(el);
      if (tableKey && isCompleteKey(el, columns)) indexKeys.push([tableKey, predicate ? [...columns, `WHERE ${predicate}`] : columns]);

    } else if (type === 'SqlCheckConstraint') {
      const tableKey = tableKeyOf(el, identifierCaseSensitive);
      if (!tableKey) continue;
      const constraintName = parseName(el['@_Name'] ?? '').objectName;
      if (!constraintName) continue;
      const ckColRefs = getRelRefs(el, 'CheckExpressionDependencies');
      if (ckColRefs.length === 1) {
        const colName = lastNamePart(ckColRefs[0]);
        if (colName) ckColMap.set(`${tableKey}.${schemaKey(colName, identifierCaseSensitive)}`, constraintName);
      }

    } else if (type === 'SqlForeignKeyConstraint') {
      const tableKey = tableKeyOf(el, identifierCaseSensitive);
      if (!tableKey) continue;
      const constraintName = parseName(el['@_Name'] ?? '').objectName;
      if (!constraintName) continue;
      const foreignTableRef = getRelRefs(el, 'ForeignTable')[0];
      if (!foreignTableRef) continue;
      const { schema: refSchema, objectName: refTable } = parseName(foreignTableRef);
      const parentCols  = getRelRefs(el, 'Columns').map(r => lastNamePart(r)).filter(Boolean);
      const refColsList = getRelRefs(el, 'ForeignColumns').map(r => lastNamePart(r)).filter(Boolean);
      if (parentCols.length === 0 || parentCols.length !== refColsList.length) continue;
      const deleteVal = asArray(el.Property).find(p => p['@_Name'] === 'OnDeleteAction')?.['@_Value'] ?? '';
      const onDelete = FK_DELETE_ACTION[deleteVal] ?? 'NO ACTION';
      const list = fkMap.get(tableKey) ?? [];
      list.push({ name: constraintName, columns: parentCols, refSchema, refTable, refColumns: refColsList, onDelete });
      fkMap.set(tableKey, list);

    } else if (type === 'SqlPrimaryKeyConstraint') {
      const tableKey = tableKeyOf(el, identifierCaseSensitive);
      if (!tableKey) continue;
      let ordinal = 1;
      for (const colName of specColumns(el)) {
        if (colName) pkOrdinalMap.set(`${tableKey}.${schemaKey(colName, identifierCaseSensitive)}`, ordinal++);
      }
    }
  }

  // Constraints first, so a unique index with the same columns adds no second list.
  for (const [tableKey, columns] of indexKeys) addUniqueKey(uniqueKeyMap, tableKey, columns, identifierCaseSensitive);

  return { uqColMap, uniqueKeyMap, ckColMap, fkMap, pkOrdinalMap };
}

/** Relationship types that indicate object-to-object dependencies in dacpac XML. */
const DEPENDENCY_RELATIONSHIPS = new Set([
  'BodyDependencies',
  'QueryDependencies',
  'ExpressionDependencies',
  'CheckExpressionDependencies',
]);

function extractBodyDependencies(root: XmlElement) {
  const deps: (XmlReference & { neighborRole?: 'computed' })[] = [];
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop()!;
    const rels = asArray(el.Relationship);
    for (const rel of rels) {
      const entries = asArray(rel.Entry);
      if (DEPENDENCY_RELATIONSHIPS.has(rel['@_Name'])) {
        for (const entry of entries) {
          for (const ref of asArray(entry.References)) {
            if (ref['@_ExternalSource']) continue;
            const refName = ref['@_Name'];
            if (refName && isObjectLevelRef(refName)) {
              const computed = el['@_Type'] === 'SqlComputedColumn' && rel['@_Name'] === 'ExpressionDependencies';
              deps.push(computed ? { ...ref, neighborRole: 'computed' } : ref);
            }
          }
        }
      }
      for (const entry of entries) {
        for (const child of asArray(entry.Element)) stack.push(child);
      }
    }
  }
  return deps;
}

/**
 * Retrieves the full SQL body script for an element, synthesizing a header if necessary;
 * `undefined` when there is none.
 */
function getBodyScript(el: XmlElement, type: string, schema: string, objectName: string): string | undefined {
  const bodyScript = getDirectBodyScript(el, type);
  if (bodyScript) {
    const header = getScriptHeader(el);
    if (header) return `${header}\n${bodyScript}`;
  }

  // DACPAC scalar-function signatures belong to the implementation, not the
  // function element. Read its own header and body together, without rebuilding SQL.
  if (type.includes('Function')) {
    for (const implementation of relatedElements(el, 'FunctionBody')) {
      const header = getScriptHeader(implementation);
      const implementationBody = getDirectBodyScript(implementation, 'SqlScriptFunctionImplementation');
      if (header && implementationBody) return `${header}\n${implementationBody}`;
    }
  }

  // Failed DacFx validation can leave the entire scripted module in HeaderContents.
  if (!bodyScript) {
    const objType = ELEMENT_TYPE_MAP[type];
    return objType && SCRIPT_TYPES.has(objType) ? getScriptHeader(el, true) : undefined;
  }

  const keyword = getSqlKeyword(type);
  if (keyword) {
    return `CREATE ${keyword} ${quoteIdentifier(schema)}.${quoteIdentifier(objectName)}\nAS\n${bodyScript}`;
  }
  return bodyScript;
}

function getScriptHeader(el: XmlElement, whole = false): string | undefined {
  for (const annotation of asArray(el.Annotation)) {
    if (annotation['@_Type'] !== 'SysCommentsObjectAnnotation') continue;
    const props = asArray(annotation.Property);
    for (const prop of props) {
      if (prop['@_Name'] !== 'HeaderContents') continue;
      const header = extractPropertyValue(prop, whole);
      if (header && (!whole || header.length === Number(props.find(p => p['@_Name'] === 'Length')?.['@_Value']))) return header;
    }
  }
  return undefined;
}

/** Maps a dacpac element type to its SQL keyword (e.g. 'PROCEDURE', 'VIEW'), or `undefined`. */
function getSqlKeyword(type: string): string | undefined {
  if (type === 'SqlProcedure') return 'PROCEDURE';
  if (type === 'SqlView') return 'VIEW';
  if (type.includes('Function')) return 'FUNCTION';
  return undefined;
}

/** Extracts the raw script content from dacpac properties or function body elements. */
function getDirectBodyScript(el: XmlElement, type: string): string | undefined {
  const props = asArray(el.Property);
  for (const prop of props) {
    const pName = prop['@_Name'];
    if (pName === 'BodyScript' || pName === 'QueryScript') {
      return extractPropertyValue(prop);
    }
  }

  if (type.includes('Function')) {
    for (const inner of relatedElements(el, 'FunctionBody')) {
      for (const p of asArray(inner.Property)) {
        if (p['@_Name'] === 'BodyScript') return extractPropertyValue(p);
      }
    }
  }

  return undefined;
}

/** Key under which the parser keeps CDATA sections apart from entity-encoded text. */
const CDATA_PROP = '__cdata';

/** The five entities predefined by XML 1.0 §4.6. */
const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** XML 1.0 `Char` production: a reference to any other code point is not well-formed text. */
function isXmlChar(cp: number): boolean {
  return cp === 0x9 || cp === 0xA || cp === 0xD
    || (cp >= 0x20 && cp <= 0xD7FF) || (cp >= 0xE000 && cp <= 0xFFFD) || (cp >= 0x10000 && cp <= 0x10FFFF);
}

/**
 * Decodes XML character references and the five predefined entities in attribute or text content.
 * One pass, so decoded text is never decoded again: `&amp;lt;` and `&#38;lt;` both yield the
 * literal `&lt;`.
 */
function decodeXmlText(raw: string): string {
  return raw.replace(/&(?:#x([0-9A-Fa-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/g, (_, hex, dec, name) => {
    if (name) return PREDEFINED_ENTITIES[name];
    const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
    return isXmlChar(cp) ? String.fromCodePoint(cp) : '\uFFFD';
  });
}

/**
 * Extracts a property value, decoding XML references in attribute and text content. CDATA is
 * returned verbatim: it holds no references, and decoding would corrupt literal text such as
 * `'&lt;'` inside a SQL string.
 */
function extractPropertyValue(prop: XmlProperty, preserveWhitespace = false): string | undefined {
  // For ordinary properties keep XML's former trim-before-decoding behavior; an encoded
  // leading space is data. Whole-script length comparisons also need the literal spaces.
  const decode = (raw: string) => decodeXmlText(preserveWhitespace ? raw : raw.trim());
  if (prop['@_Value']) return decode(prop['@_Value']);
  const value = prop.Value;
  if (typeof value === 'string') return decode(value);
  if (value && typeof value === 'object') {
    const cdata = value[CDATA_PROP];
    if (cdata !== undefined) return (Array.isArray(cdata) ? cdata.join('') : cdata).replaceAll('\0', '\r');
    if (typeof value['#text'] === 'string') return decode(value['#text']);
  }
  return undefined;
}

/**
 * Last part of a qualified name, unbracketed; a dot inside `[...]` stays in the name
 * (`[View].[Name.Prefix]`).
 */
function lastNamePart(ref: string): string {
  return stripBrackets(splitSqlName(ref).pop() ?? '');
}

/** Whether a reference is object-level (schema.object) rather than column-level. */
function isObjectLevelRef(name: string): boolean {
  const parts = splitSqlName(name).map(stripBrackets);
  return parts.length === 2 && !parts[1].startsWith('@');
}

/** Wraps a single value in an array; arrays pass through. */
function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}
