/**
 * Builds a `DatabaseModel` for both the dacpac and DMV extractors: normalizes names, resolves
 * dependencies into edges, infers read/write direction for procedures and views, and creates
 * virtual nodes for external references.
 */

import { createHash } from 'node:crypto';
import {
  DatabaseModel,
  LineageNode,
  LineageEdge,
  ObjectType,
  SCRIPT_TYPES,
  ParseStats,
  ExtractedObject,
  ExtractedDependency,
  ExternalRef,
  CatalogEntry,
  NeighborIndex,
} from './types';
import { parseSqlBody, readsAsTypeMethod, type BodyName, type CompiledParseRules, type ParsedBody } from './sqlBodyParser';
import { quoteIdentifier, stripBrackets, schemaKey } from '../utils/sql';
import { sanitizeForLog, type Logger } from '../utils/log';
import { redactFilePathSecrets, redactSecrets } from '../utils/redact';
import { COMPATIBILITY_VIEWS, SYSTEM_DATABASES, SYSTEM_SCHEMAS } from './shared/sqlMetadata';
import { nameParts, nodeId, normalizeName } from './shared/sqlIdentifier';
import type { NameUse } from './shared/sqlReader';
import { computeSchemas } from './shared/modelSchemas';
import { legacyExternalFileId } from './shared/nodeIdResolution';

export { normalizeName };

/** Builds a complete DatabaseModel from extracted objects and dependencies. */
export function buildModel(
  parseRules: CompiledParseRules,
  objects: ExtractedObject[],
  deps: ExtractedDependency[],
  allObjects?: ExtractedObject[],
  currentDatabase?: string,
  externalRefsEnabled = true,
  logger?: Logger,
  identifierCaseSensitive = false,
  fromPackage = false,
  dataSources: ReadonlyMap<string, string> = new Map(),
): DatabaseModel {
  const { nodes, edges, stats, neighborPairs } = buildNodesAndEdges(parseRules, objects, deps, allObjects, currentDatabase, externalRefsEnabled, logger, identifierCaseSensitive, fromPackage, dataSources);

  const schemaCanonical = new Map<string, string>();
  for (const node of nodes) {
    const k = schemaKey(node.schema, identifierCaseSensitive);
    if (!schemaCanonical.has(k)) schemaCanonical.set(k, node.schema);
  }
  for (const node of nodes) {
    node.schema = schemaCanonical.get(schemaKey(node.schema, identifierCaseSensitive))!;
  }

  const schemas = computeSchemas(nodes, identifierCaseSensitive);
  const catalog = buildCatalog(allObjects ?? objects, schemaCanonical, identifierCaseSensitive);

  for (const { id, name, type, externalType, schema } of nodes) {
    if (type !== 'external') continue;
    const named = externalType === 'db' || externalType === 'unverified';
    catalog[id] = { schema: named ? schema : '', name, type, externalType };
  }

  const neighborIndex = buildNeighborIndex(edges, neighborPairs);

  return {
    nodes, edges, schemas, catalog, neighborIndex,
    ...(identifierCaseSensitive && { identifierCaseSensitive }),
    parseStats: stats,
  };
}

/** Constructs a display catalog for cross-schema resolution and neighbor discovery. */
function buildCatalog(
  allObjects: ExtractedObject[],
  schemaCanonical: Map<string, string>,
  identifierCaseSensitive: boolean,
): Record<string, CatalogEntry> {
  const catalog: Record<string, CatalogEntry> = {};
  for (const obj of allObjects) {
    const { schema, objectName } = parseName(obj.fullName);
    const displaySchema = schemaCanonical.get(schemaKey(schema, identifierCaseSensitive)) ?? schema;
    catalog[normalizeName(obj.fullName, identifierCaseSensitive)] = {
      schema: displaySchema, name: objectName, type: obj.type,
      ...(obj.externalType && { externalType: obj.externalType }),
    };
  }
  return catalog;
}

/** Builds an O(1) neighbor index for graph traversal and UI interaction. */
function buildNeighborIndex(
  edges: LineageEdge[],
  extraPairs: Array<{ source: string; target: string }>,
): NeighborIndex {
  const inSets  = new Map<string, Set<string>>();
  const outSets = new Map<string, Set<string>>();
  const ensure = (id: string) => {
    if (!inSets.has(id))  inSets.set(id, new Set());
    if (!outSets.has(id)) outSets.set(id, new Set());
  };
  const addPair = (source: string, target: string) => {
    ensure(source);
    ensure(target);
    inSets.get(target)!.add(source);
    outSets.get(source)!.add(target);
  };
  for (const edge of edges) addPair(edge.source, edge.target);
  for (const pair of extraPairs) addPair(pair.source, pair.target);

  const index: NeighborIndex = {};
  for (const [id, inSet] of inSets) {
    index[id] = { in: Array.from(inSet), out: Array.from(outSets.get(id)!) };
  }
  return index;
}

/** Parses a full SQL name into schema and object, honoring brackets; unqualified means `dbo`. */
export function parseName(fullName: string): { schema: string; objectName: string } {
  const parts = nameParts(fullName);
  if (parts.length >= 2) {
    return { schema: parts[0], objectName: parts[1] };
  }
  return { schema: 'dbo', objectName: parts[0] };
}

/** The SQLCMD variable a database project writes for its own database. */
const OWN_DATABASE_VARIABLE = '$(databasename)';

/**
 * Schemas that stand for a system database in a two-part name, unless the database itself reports
 * the object. `model` is left out: SQL Server reads `model.T` from the user schema.
 */
const SYSTEM_DATABASE_SCHEMAS: ReadonlySet<string> = new Set(['master', 'msdb', 'tempdb']);

/** The catalog a name is looked up in and the model its links go to. */
interface LinkContext {
  parseRules: CompiledParseRules;
  identifierCaseSensitive: boolean;
  externalRefsEnabled: boolean;
  /** Lower-case name of the own database, when the package or connection gives it. */
  database?: string;
  /** The objects come from a `.dacpac`, not from the database itself. */
  fromPackage: boolean;
  resolveFile: (source: string, path: string) => string;
  /** IDs of the loaded objects. */
  loaded: ReadonlySet<string>;
  /** Type of every object the catalog lists, loaded or not. */
  types: ReadonlyMap<string, ObjectType>;
  /** IDs of all objects per name without schema; empty without the full catalog. */
  sameNamed: ReadonlyMap<string, readonly string[]>;
  /** Canonical schemas of the loaded objects. */
  schemas: ReadonlySet<string>;
  /** Names the database reports per loaded object, as written there. */
  reported: ReadonlyMap<string, string[]>;
  /** Loaded objects, then the files and remote objects found. */
  nodes: Map<string, LineageNode>;
  edges: Map<string, LineageEdge>;
  neighborPairs: Array<{ source: string; target: string }>;
  stats: ParseStats;
  logger?: Logger;
}

/**
 * An object a name stands for, and where it lies: `unknown` is in no catalog, `unverified` neither,
 * but a rule of the user draws it.
 */
interface FoundObject {
  id: string;
  parts: readonly string[];
  place: 'loaded' | 'known' | 'remote' | 'unverified' | 'unknown';
  type?: ObjectType;
}

/**
 * The table a name without schema stands for, among those the database reports for this module. SQL
 * Server looks in the schema of the module, then in dbo; the database may also report the only
 * table of that name in another schema.
 *
 * @param named - IDs the SQL names with their schema. Such a name explains its report, which then
 *   says nothing about the bare name if the module's schema holds a table of that name too.
 */
function reportedTable(
  name: string, module: LineageNode, reported: readonly FoundObject[], named: ReadonlySet<string>, ctx: LinkContext,
): FoundObject | undefined {
  const cs = ctx.identifierCaseSensitive;
  const tables = reported.filter(({ type, parts }) =>
    (type === 'table' || type === 'view' || type === 'external') && schemaKey(parts[1], cs) === schemaKey(name, cs));
  const [own, dbo] = [module.schema, 'dbo'].map(schema => nodeId([schema, name], cs));
  if (!ctx.types.has(own) && !ctx.types.has(dbo)) return tables.length === 1 ? tables[0] : undefined;
  const table = (wanted: string) => tables.find(({ id }) => id === wanted);
  return table(own) ?? (ctx.types.has(own) && named.has(dbo) ? undefined : table(dbo));
}

/** The IDs in the whole database, unloaded schemas included, a name without schema can mean. */
const sameNamed = (name: string, ctx: LinkContext): readonly string[] =>
  ctx.sameNamed.get(schemaKey(name, ctx.identifierCaseSensitive)) ?? [];

/** The object a name without schema stands for when the database holds that name once. */
function onlyObject(name: string, use: NameUse, ctx: LinkContext): FoundObject | undefined {
  const [id, ...others] = sameNamed(name, ctx);
  const type = id === undefined || others.length > 0 ? undefined : ctx.types.get(id);
  // `EXEC` also runs a function; nothing else names a procedure.
  if (!type || (use === 'exec' ? type !== 'procedure' && type !== 'function' : type === 'procedure')) return undefined;
  return { id, parts: nameParts(id), type, place: ctx.nodes.has(id) ? 'loaded' : 'known' };
}

/**
 * Whether the database part of a three-part name stands for the own database. Without a known
 * database name, so does any other whose object the model holds. A package keeps a name that is
 * none of its objects as written.
 */
function isOwnDatabase([database, ...object]: readonly string[], ctx: LinkContext): boolean {
  const written = database.toLowerCase();
  const id = nodeId(object, ctx.identifierCaseSensitive);
  if (written !== OWN_DATABASE_VARIABLE && written !== ctx.database) {
    return ctx.database === undefined && !SYSTEM_DATABASES.has(written) && ctx.loaded.has(id);
  }
  return !ctx.fromPackage || !object[0] || ctx.types.has(id);
}

/** The `T` of `T`, `.T` and, in the own database, `Own..T`; nothing for a name that says more. */
function withoutSchema(parts: readonly string[], ctx: LinkContext): string | undefined {
  const bare = !parts.at(-2) && (!parts.slice(0, -2).some(Boolean) || (parts.length === 3 && isOwnDatabase(parts, ctx)));
  return bare ? parts.at(-1) : undefined;
}

/**
 * The one place that normalizes a name and looks it up. An equal local name makes no other database
 * the own one, as long as the own one has a name.
 *
 * @param reported - What the database reports for the module. It gives a name without schema its
 *   table; else only a name the database holds once has one. Absent for such a report itself.
 * @param named - See {@link reportedTable}.
 * @returns Nothing for such a name otherwise or from a rule, for `db..T` of another database, for a
 *   system object, for a method of a type, which reads like a call, and for a name of the own
 *   database that no catalog lists, unless a rule gives it.
 */
function lookUp(
  { parts: name, use, rule }: BodyName, module: LineageNode, reported: readonly FoundObject[] | undefined, ctx: LinkContext,
  named: ReadonlySet<string> = new Set(),
): FoundObject | undefined {
  if (!name.at(-2)) {
    const bare = withoutSchema(name, ctx);
    return rule || !reported || !bare ? undefined
      : reportedTable(bare, module, reported, named, ctx) ?? onlyObject(bare, use, ctx);
  }
  const own = name.length === 3 && isOwnDatabase(name, ctx);
  const parts = own ? name.slice(1) : name;
  // `server..schema.object` leaves the database to the linked server.
  const noDatabase = parts.length === 4 && !parts[1];
  if (parts.length > 4 || parts.some((part, at) => !part && !(noDatabase && at === 1))) return undefined;
  const id = nodeId(parts, ctx.identifierCaseSensitive);
  const type = ctx.types.get(id);
  const [, schema, database = ''] = parts.map(part => part.toLowerCase()).reverse();
  const byDatabase = type !== undefined && (!reported || reported.some(other => other.id === id));
  const system = SYSTEM_SCHEMAS.has(schema)
    || (parts.length === 2 && !byDatabase && SYSTEM_DATABASE_SCHEMAS.has(schema))
    // `dbo.sysobjects` is a view SQL Server owns, unless the database lists an own object so named.
    || (parts.length === 2 && type === undefined && schema === 'dbo' && COMPATIBILITY_VIEWS.has(parts[1].toLowerCase()));
  // A case-sensitive catalog may list a user schema such as `Sys`.
  const listed = ctx.identifierCaseSensitive && type !== undefined;
  if (SYSTEM_DATABASES.has(database) || (system && !listed)) return undefined;
  // In two parts, only the SQL can mean a method: a column of that name is no schema of the model.
  if (readsAsTypeMethod({ use, parts }) && type === undefined
    && (name.length > 2 || (reported && !ctx.schemas.has(schemaKey(parts[0], ctx.identifierCaseSensitive))))) return undefined;
  if (parts.length > 2) {
    // A listed name keeps its spelling; one the SQL writes folds as the database compares names.
    const spelled = reported ? parts.map(part => schemaKey(part, ctx.identifierCaseSensitive)) : parts;
    return { id, parts: spelled, place: 'remote' };
  }
  if (own && !rule && !type) return undefined;
  const place = type ? (ctx.nodes.has(id) ? 'loaded' : 'known') : rule?.verify === false ? 'unverified' : 'unknown';
  return { id, parts, type, place };
}

/**
 * What one module does with an object: it can read it and also change or call it. `readNamed` and
 * `changeNamed` mark what the parse log counts: a name the SQL writes with its schema; of a listed
 * local object, only a change that writes rows or calls.
 */
interface ObjectUse {
  object: FoundObject;
  read: boolean;
  readNamed?: boolean;
  change?: Change;
  changeNamed?: boolean;
  changesRows?: boolean;
}

/** Uses by weight: the heaviest change of an object names its link, a read is a link of its own. */
const USES: readonly NameUse[] = ['read', 'call', 'truncate', 'delete', 'write', 'exec'];
type Change = Exclude<NameUse, 'read' | 'call'>;
const isChange = (use: NameUse): use is Change => use !== 'read' && use !== 'call';

/** Every object a module uses, once: as the database reports it and as its SQL uses it. */
function usesOf(
  node: LineageNode, body: ParsedBody | undefined, ctx: LinkContext,
): { uses: ObjectUse[]; changes: ObjectUse[]; listed: ReadonlySet<string>; missing: ReadonlySet<BodyName>; ambiguous: boolean } {
  const uses = new Map<string, ObjectUse>(), written = new Set<ObjectUse>();
  const useOf = (object: FoundObject): ObjectUse => {
    const known = uses.get(object.id) ?? { object, read: false };
    uses.set(object.id, known);
    return known;
  };
  const record = (object: FoundObject | undefined, use: NameUse, named = false, listed = false): void => {
    if (!object) return;
    const known = useOf(object);
    // The SQL gives the object its spelling; a name one rule accepts unchecked stays accepted.
    if (known.object.place !== 'unverified') known.object = object;
    if (isChange(use)) {
      known.change = known.object.type === 'procedure' ? 'exec' : use;
      if (use === 'write' || use === 'exec') written.add(known);
      known.changeNamed ||= named && (!listed || use === 'write' || use === 'exec' || object.place === 'remote');
    } else {
      known.read = true;
      known.readNamed ||= named;
    }
  };
  const withDatabase = new Set<string>();
  for (const name of body?.replaced ? [] : ctx.reported.get(node.id) ?? []) {
    const parts = nameParts(name);
    const object = lookUp({ use: 'call', parts }, node, undefined, ctx);
    if (!object) continue;
    useOf(object);
    if (parts.length > 2) withDatabase.add(object.id);
  }
  const reported = [...uses.values()].map(({ object }) => object);

  const listed = new Set(reported.map(({ id }) => id));
  // SQL Server refuses a change in a function or view; a rule of the user may still state one.
  // The heaviest use comes last, so it is the one that stays.
  const names = (body?.names ?? [])
    .filter(({ use, rule }) => rule || node.type === 'procedure' || use === 'read' || use === 'call')
    .sort((a, b) => USES.indexOf(a.use) - USES.indexOf(b.use));
  const missing = new Set<BodyName>();
  let ambiguous = false;
  const named = new Set(names.flatMap(name => (name.parts.at(-2) ? lookUp(name, node, reported, ctx)?.id ?? [] : [])));
  for (const name of names) {
    const object = lookUp(name, node, reported, ctx, named);
    record(object, name.use, Boolean(name.parts.at(-2)), listed.has(object?.id ?? ''));
    if (object && name.changesRows) useOf(object).changesRows = true;
    const bare = withoutSchema(name.parts, ctx);
    if (!object && !name.rule && bare) ambiguous ||= sameNamed(bare, ctx).length > 1;
    if (object?.place === 'unknown' || object?.place === 'unverified') missing.add(name);
  }

  // The database reports no direction: what the SQL does not change is read, a procedure is called.
  // A table listed with its database, loaded or of another one, stays read where the SQL changes
  // rows of it that are there.
  const defined = new Set((body?.defined ?? []).map(parts => lookUp({ use: 'read', parts }, node, reported, ctx, named)?.id));
  for (const object of reported) {
    const use = uses.get(object.id)!;
    // It also lists what the SQL only defines, as in `ALTER TABLE T`: no data flows there.
    if (!use.read && !use.change && defined.has(object.id)) {
      uses.delete(object.id);
      continue;
    }
    // Recording the object of the use keeps the spelling of the SQL.
    if (!use.change) record(use.object, object.type === 'procedure' ? 'exec' : 'read');
    else if (use.changesRows && object.place !== 'known' && withDatabase.has(object.id)) use.read = true;
  }
  const changes = [...new Set([...written, ...uses.values()])].filter(({ change }) => change);
  return { uses: [...uses.values()], changes, listed, missing, ambiguous };
}

/**
 * The one place that makes a link: into the module for a read, out of it for a change or call. A
 * module has none with itself.
 */
function link(module: LineageNode, { id, parts, place }: FoundObject, ctx: LinkContext, change?: Change): void {
  if (id === module.id || place === 'unknown' || (place === 'remote' && !ctx.externalRefsEnabled)) return;
  const [source, target] = change ? [module.id, id] : [id, module.id];
  if (place === 'known') {
    ctx.neighborPairs.push({ source, target });
    return;
  }
  if (!ctx.nodes.has(id)) {
    const [schema, name] = parts.slice(-2);
    ctx.nodes.set(id, {
      id, schema, name, fullName: id, type: 'external',
      ...(place === 'remote'
        ? { externalType: 'db', externalDatabase: parts.slice(0, -2).filter(Boolean).join('.') } : { externalType: 'unverified' }),
    });
  }
  addEdge(ctx, source, target, change);
}

/**
 * Adds a directed edge once. `deleteOnly` marks a write whose every change is a DELETE or TRUNCATE,
 * `truncateOnly` one whose every change is a TRUNCATE.
 */
function addEdge({ edges }: LinkContext, source: string, target: string, change?: Change): void {
  const key = `${source}→${target}`;
  if (edges.has(key)) return;
  edges.set(key, {
    source, target, type: change === 'exec' ? 'exec' : 'body',
    ...((change === 'delete' || change === 'truncate') && { deleteOnly: true }),
    ...(change === 'truncate' && { truncateOnly: true }),
  });
}

/** One line per rule of the user that holds for a module: what it found and what gives no link. */
function logRules(module: LineageNode, { rules, names }: ParsedBody, missing: ReadonlySet<BodyName>, ctx: LinkContext): void {
  for (const rule of rules) {
    const found = names.filter(name => name.rule === rule);
    const listed = (some: readonly BodyName[]): string => [...new Set(some.map(({ parts }) => parts.join('.')))].join(', ');
    const lists = [
      ['source', found.filter(({ use }) => use === 'read')],
      ['target', found.filter(({ use }) => use === 'write')],
      ['not in the model', found.filter(name => missing.has(name))],
      ['without schema', found.filter(({ parts }) => !parts.at(-2))],
    ] as const;
    const effect = rule.replace ? 'replaced' : 'added';
    ctx.logger?.debug(sanitizeForLog(`Parse rule ${rule.name} on ${module.schema}.${module.name}: ${
      found.length === 0 ? 'found nothing' : [effect, ...lists
        .filter(([, some]) => some.length > 0).map(([title, some]) => `${title}: ${listed(some)}`)].join('; ')}`));
  }
}

/** Links a module to all it uses, lists what is not loaded and logs what its SQL names. */
function linkModule(node: LineageNode, ctx: LinkContext): void {
  const body = node.bodyScript
    ? parseSqlBody(ctx.parseRules, node.bodyScript, `${node.schema}.${node.name}`, ctx.identifierCaseSensitive, {
      resolveFile: ctx.resolveFile,
      localFunction: parts => !parts.at(-2)
        ? onlyObject(parts.at(-1)!, 'read', ctx)?.type === 'function'
        : parts.length === 3 && parts[0].toLowerCase() === ctx.database
          && ctx.types.get(nodeId(parts.slice(1), ctx.identifierCaseSensitive)) === 'function',
      targetSchema: name => ctx.types.has(nodeId([node.schema, name], ctx.identifierCaseSensitive)) ? node.schema : 'dbo',
    })
    : undefined;
  if (ctx.externalRefsEnabled) for (const file of body?.files ?? []) linkFile(node, file, ctx);
  const scripted = body && SCRIPT_TYPES.has(node.type);
  const { uses, changes, listed, missing, ambiguous } = usesOf(node, scripted ? body : undefined, ctx);
  const reads = uses.filter(({ read }) => read);
  // The AI reads lists in the order of the links: first what only the database lists, then what the
  // SQL names as read, as changed and as called.
  for (const { object, read, readNamed, change, changeNamed } of uses) {
    if (!listed.has(object.id) || changeNamed) continue;
    if (read && !(change && readNamed)) link(node, object, ctx);
    if (change) link(node, object, ctx, change);
  }
  for (const { object } of reads) link(node, object, ctx);
  for (const { object, change } of changes) link(node, object, ctx, change);
  if (!scripted) return;

  logRules(node, body, missing, ctx);
  const unsupported = [...body.unsupported, ...(ambiguous ? ['Name without schema'] : [])];
  if (unsupported.length > 0) node.unsupported = unsupported;
  for (const label of unsupported) ((ctx.stats.unsupported ??= {})[label] ??= []).push(node.fullName);
  const label = `${node.schema}.${node.name}`;
  // A listed name that no catalog holds shows as the database wrote it.
  let spelled: Map<string, string> | undefined;
  const written = (id: string): string => (spelled ??= new Map(ctx.reported.get(node.id)
    ?.map(name => [normalizeName(name, ctx.identifierCaseSensitive), name]))).get(id) ?? id;
  const shown = ({ id, parts, place }: FoundObject, change?: Change): string => {
    const loaded = place === 'loaded' ? ctx.nodes.get(id)! : undefined;
    const name = loaded ? `${loaded.schema}.${loaded.name}` : place === 'unknown' ? written(id) : parts.join('.');
    return change === 'exec' ? `${name} (exec)` : name;
  };
  // Of a local object the database reports too, a view or function counts nothing.
  const isProcedure = node.type === 'procedure';
  const counts = ({ id, place }: FoundObject): boolean =>
    isProcedure || place === 'remote' || !listed.has(id);
  const namedReads = reads.filter(({ object, readNamed }) => readNamed && counts(object));
  const namedChanges = changes.filter(({ object, changeNamed }) => changeNamed && counts(object));
  const local = [...namedReads, ...namedChanges].filter(({ object }) => object.place !== 'remote');
  // A module that calls or reads itself is counted as found, but has no link.
  const inModel = ({ object: { id, place } }: ObjectUse): boolean =>
    id !== node.id && place !== 'known' && place !== 'unknown';
  const inRefs = namedReads.filter(inModel).map(({ object }) => shown(object));
  const outRefs = namedChanges.filter(inModel).map(({ object, change }) => shown(object, change));
  const unrelated = uses.filter(({ object }) => object.place === 'unknown')
    .map(({ object, change }) => shown(object, change));

  if (unrelated.length > 0) node.notLoaded = unrelated;
  ctx.stats.droppedRefs.push(...unrelated.map(name => `${label} → ${name}`));
  ctx.stats.parsedRefs += local.length;
  ctx.stats.resolvedEdges += local.filter(inModel).length;
  if (!isProcedure && inRefs.length === 0 && unrelated.length === 0) return;
  ctx.stats.spDetails.push({
    name: label, inCount: inRefs.length, outCount: outRefs.length,
    ...(inRefs.length > 0 && { inRefs }), ...(outRefs.length > 0 && { outRefs }), unrelated,
  });
}

function buildNodeList(objects: ExtractedObject[], identifierCaseSensitive: boolean): Map<string, LineageNode> {
  const nodes = new Map<string, LineageNode>();
  for (const obj of objects) {
    const { schema, objectName } = parseName(obj.fullName);
    const id = normalizeName(obj.fullName, identifierCaseSensitive);
    if (nodes.has(id)) continue;
    nodes.set(id, {
      id, schema, name: objectName, fullName: obj.fullName, type: obj.type,
      ...(obj.bodyScript && { bodyScript: obj.bodyScript }),
      ...(obj.columns && obj.columns.length > 0 && { columns: obj.columns }),
      ...(obj.fks !== undefined && { fks: obj.fks }),
      ...(obj.uniqueKeys && { uniqueKeys: obj.uniqueKeys }),
      ...(obj.externalType && { externalType: obj.externalType }),
    });
  }
  return nodes;
}

/** Internal builder for the node and edge lists. */
function buildNodesAndEdges(
  parseRules: CompiledParseRules,
  objects: ExtractedObject[],
  deps: ExtractedDependency[],
  allObjects?: ExtractedObject[],
  currentDatabase?: string,
  externalRefsEnabled = true,
  logger?: Logger,
  identifierCaseSensitive: boolean = false,
  fromPackage = false,
  dataSources: ReadonlyMap<string, string> = new Map(),
): { nodes: LineageNode[]; edges: LineageEdge[]; stats: ParseStats; neighborPairs: Array<{ source: string; target: string }> } {
  const nodes = buildNodeList(objects, identifierCaseSensitive);
  const loaded = [...nodes.values()];
  const types = new Map([...allObjects ?? [], ...loaded].map(({ fullName, type }) =>
    [normalizeName(fullName, identifierCaseSensitive), type]));
  const sameNamed = new Map<string, string[]>();
  for (const id of allObjects ? types.keys() : []) {
    const name = nameParts(id).at(-1)!;
    const ids = sameNamed.get(name);
    if (ids) ids.push(id);
    else sameNamed.set(name, [id]);
  }
  const reported = new Map<string, string[]>();
  const neighborPairs: LinkContext['neighborPairs'] = [];
  for (const { sourceName, targetName } of deps) {
    const source = normalizeName(sourceName, identifierCaseSensitive);
    const target = normalizeName(targetName, identifierCaseSensitive);
    if (nodes.has(source)) {
      const names = reported.get(source);
      if (names) names.push(targetName);
      else reported.set(source, [targetName]);
    } else if (types.has(source) && nodes.has(target)) neighborPairs.push({ source: target, target: source });
  }
  const ctx: LinkContext = {
    parseRules, identifierCaseSensitive, externalRefsEnabled, types, sameNamed, reported, nodes, neighborPairs,
    database: currentDatabase && stripBrackets(currentDatabase).toLowerCase(),
    fromPackage,
    resolveFile(source, path) {
      if (URL.canParse(path)) return path;
      // A storage location is a directory even without a trailing slash. Keep a named
      // fallback when metadata is hidden and never carry a root's query credentials.
      const root = dataSources.get(source)?.split(/[?#]/, 1)[0] || quoteIdentifier(source);
      return root.replace(/\/$/, '') + '/' + path.replace(/^\//, '');
    },
    loaded: new Set(nodes.keys()),
    schemas: new Set(loaded.map(({ schema }) => schemaKey(schema, identifierCaseSensitive))),
    edges: new Map(),
    stats: { parsedRefs: 0, resolvedEdges: 0, droppedRefs: [], spDetails: [] },
    logger,
  };

  for (const node of loaded) {
    if (node.bodyScript || node.type !== 'procedure') linkModule(node, ctx);
    else {
      node.definitionUnreadable = true;
      (ctx.stats.unreadableDefinitions ??= []).push(node.fullName);
      // The database still reports what it names with a database, its own one included.
      for (const parts of (ctx.reported.get(node.id) ?? []).map(nameParts).filter(({ length }) => length > 2)) {
        const object = lookUp({ use: 'read', parts }, node, undefined, ctx);
        if (object) link(node, object, ctx, object.type === 'procedure' ? 'exec' : undefined);
      }
    }
  }

  logger?.debug(`Finished processing. Scripted objects found: ${loaded.filter(({ bodyScript, type }) => bodyScript && SCRIPT_TYPES.has(type)).length}`);

  return { nodes: [...nodes.values()], edges: [...ctx.edges.values()], stats: ctx.stats, neighborPairs };
}

/**
 * File ID with SHA-256 over the URL's UTF-16 code units, preserving unpaired surrogates.
 */
function externalFileId(url: string): string {
  const hash = createHash('sha256').update(url, 'utf16le').digest('hex');
  return `[__ext__].[${hash}]`;
}

const SENSITIVE_QUERY_PARAM = /^(?:sig|sas|sv|token|access_token|api[-_]?key|key|secret|password|pwd|auth|authorization|credential)$/i;
const AZURE_STORAGE_SCHEMES = new Set(['abfs:', 'abfss:', 'wasb:', 'wasbs:']);
/** ADLS and ABS accept a container before the account on Azure storage endpoints. */
function azureContainer({ protocol, username, host }: URL): boolean {
  return (protocol === 'adls:' || (protocol === 'abs:' && /\.blob\./i.test(host)))
    && /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/.test(username)
    && /^[a-z0-9]{3,24}\.(?:dfs|blob)\.core\.windows\.net$/i.test(host);
}
const AZURE_STORAGE_CONTAINER_PREFIX = /^((?:abfs|abfss|wasb|wasbs):\/\/[^/?#\s:@]+@)/i;

/** Applies secret redaction to a URL piece, decoding percent-escapes when that exposes a secret. */
function redactUrlText(text: string, redact = redactSecrets): string {
  const direct = redact(text);
  if (direct !== text) return direct;
  try {
    const decoded = decodeURIComponent(text);
    if (decoded !== text) {
      const redacted = redact(decoded);
      if (redacted !== decoded) return redacted;
    }
  } catch {
    // Keep malformed percent-escapes untouched.
  }
  return text;
}

/** Redacts secret params and credential literals inside a URL fragment. */
function redactFragment(hash: string): string {
  const parts = hash.slice(1).split('&').map((part) => {
    const eq = part.indexOf('=');
    if (eq >= 0) {
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      if (SENSITIVE_QUERY_PARAM.test(k) || redactUrlText(v) !== v) return `${k}=REDACTED`;
    }
    return redactUrlText(part);
  });
  return `#${parts.join('&')}`;
}

/**
 * Strips URL userinfo (keeping Azure `container@account` when there is no password) and redacts
 * secrets in query, path and fragment before storage.
 */
function sanitizeExternalUrl(url: string, redactPath = redactFilePathSecrets): string {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    const keepContainer = parsed.password === '' && (AZURE_STORAGE_SCHEMES.has(parsed.protocol) || azureContainer(parsed));
    if (!keepContainer && (parsed.username || parsed.password)) {
      parsed.username = '';
      parsed.password = '';
    }
    for (const [k, v] of [...parsed.searchParams.entries()]) {
      if (
        SENSITIVE_QUERY_PARAM.test(k) ||
        redactUrlText(v) !== v ||
        redactSecrets(`${k}=${v}`) !== `${k}=${v}`
      ) {
        parsed.searchParams.set(k, 'REDACTED');
      } else if (redactUrlText(k) !== k) {
        parsed.searchParams.delete(k);
        parsed.searchParams.append('REDACTED', v);
      }
    }
    const serialized = parsed.toString();
    const tail = parsed.pathname + parsed.search + parsed.hash;
    const authority = serialized.slice(0, serialized.length - tail.length);
    const safePath = parsed.pathname.split('/').map(segment => redactUrlText(segment, redactPath)).join('/');
    const safeHash = parsed.hash ? redactFragment(parsed.hash) : '';
    const safe = `${authority}${safePath}${parsed.search}${safeHash}`;
    // With nothing cut, the text stays as the SQL writes it, not as the URL type spells it.
    return safe === new URL(url).toString() && redactPath(url) === url ? url : safe;
  }
  const containerMatch = AZURE_STORAGE_CONTAINER_PREFIX.exec(url);
  if (containerMatch) {
    return containerMatch[1] + redactPath(url.slice(containerMatch[1].length));
  }
  return redactPath(url);
}

/** Extracts the last path segment of a URL, capped at `maxLen` characters. */
function lastUrlSegment(url: string, maxLen = 40): string {
  const cleaned = url.replace(/[?#].*$/, '');
  const segments = cleaned.split('/');
  const last = segments.pop() || segments.pop() || url;
  return last.length > maxLen ? last.slice(-maxLen) : last;
}

/**
 * Links a file or URL into the module that reads it. There is no admission budget here; `maxNodes`
 * is checked afterwards by {@link checkObjectLimit} in `modelFilters.ts`.
 */
function linkFile(module: LineageNode, { url }: ExternalRef, ctx: LinkContext): void {
  const safeUrl = sanitizeExternalUrl(url);
  // A folder may look like a credential assignment (token=daily). Preserve its identity only in
  // the file hash. Userinfo, query and fragment credentials must never distinguish files.
  const path = URL.canParse(url) ? new URL(url).pathname : url.split(/[?#]/, 1)[0].replace(/^\w+:\/\/[^/]+/, '');
  const hiddenPath = path.split('/').some(segment => redactUrlText(segment, redactFilePathSecrets) !== segment);
  const id = externalFileId(hiddenPath ? JSON.stringify([safeUrl, path]) : safeUrl);
  const file: LineageNode = ctx.nodes.get(id) ?? {
    id, schema: '', name: lastUrlSegment(safeUrl), fullName: id, type: 'external',
    externalType: 'file', externalUrl: safeUrl,
  };
  ctx.nodes.set(id, file);
  const oldUrl = sanitizeExternalUrl(url, redactSecrets);
  if (safeUrl !== url || oldUrl !== safeUrl) {
    const aliases = [externalFileId(url), legacyExternalFileId(url), externalFileId(oldUrl), legacyExternalFileId(oldUrl)].filter(alias => alias !== id);
    file.externalFileIdAliases = [...new Set([...file.externalFileIdAliases ?? [], ...aliases])];
  }
  addEdge(ctx, id, module.id);
}
