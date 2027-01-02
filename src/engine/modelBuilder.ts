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
import { parseSqlBody, queryOfBody, readsAsTypeMethod, type BodyName, type CompiledParseRules, type ParsedBody } from './sqlBodyParser';
import { quoteIdentifier, schemaKey } from '../utils/sql';
import { sanitizeForLog, type Logger } from '../utils/log';
import { COMPATIBILITY_VIEWS, SYSTEM_DATABASES, SYSTEM_SCHEMAS } from './shared/sqlMetadata';
import { nameParts, nodeId, normalizeName } from './shared/sqlIdentifier';
import type { NameUse, Query } from './shared/sqlReader';
import { computeSchemas } from './shared/modelSchemas';

export { normalizeName };

function finishModel(ctx: LinkContext): DatabaseModel {
  const { identifierCaseSensitive, neighborPairs, stats } = ctx;
  const nodes = [...ctx.nodes.values()], edges = [...ctx.edges.values()];
  const schemaCanonical = new Map<string, string>();
  for (const node of nodes) {
    const k = schemaKey(node.schema, identifierCaseSensitive);
    const schema = schemaCanonical.get(k);
    if (schema === undefined) schemaCanonical.set(k, node.schema);
    else node.schema = schema;
  }

  const schemas = computeSchemas(nodes, identifierCaseSensitive);
  const catalog = buildCatalog(ctx.types, schemaCanonical, identifierCaseSensitive);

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
  types: LinkContext['types'],
  schemaCanonical: Map<string, string>,
  identifierCaseSensitive: boolean,
): Record<string, CatalogEntry> {
  const catalog: Record<string, CatalogEntry> = {};
  for (const [id, obj] of types) {
    const { schema, objectName } = parseName(obj.fullName);
    const displaySchema = schemaCanonical.get(schemaKey(schema, identifierCaseSensitive)) ?? schema;
    catalog[id] = {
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
  const pairs = new Map<string, { in: Set<string>; out: Set<string> }>();
  function neighbors(id: string) {
    const known = pairs.get(id);
    if (known) return known;
    const entry = { in: new Set<string>(), out: new Set<string>() };
    pairs.set(id, entry);
    return entry;
  }
  for (const group of [edges, extraPairs]) {
    for (const { source, target } of group) {
      neighbors(source).out.add(target);
      neighbors(target).in.add(source);
    }
  }
  const index: NeighborIndex = {};
  for (const [id, pair] of pairs) index[id] = { in: [...pair.in], out: [...pair.out] };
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
  /** A package declares local synonyms outside the lineage catalog. Absent for live imports. */
  packageSynonyms?: ReadonlySet<string>;
  resolveFile: (source: string, path: string) => string;
  /** IDs of the loaded objects. */
  loaded: ReadonlySet<string>;
  /** Type of every object the catalog lists, loaded or not. */
  types: ReadonlyMap<string, ExtractedObject>;
  /** IDs per name without schema: in the full catalog and, behind a module ID, as reported. */
  sameNamed: ReadonlyMap<string, ReadonlySet<string>>;
  /** Canonical schemas of the loaded objects. */
  schemas: ReadonlySet<string>;
  /** Names the database reports per loaded object, as written there. */
  reported: ReadonlyMap<string, string[]>;
  systemNames: ReadonlySet<string>;
  /** Loaded objects, then the files and remote objects found. */
  nodes: Map<string, LineageNode>;
  edges: Map<string, LineageEdge>;
  neighborPairs: Array<{ source: string; target: string }>;
  /** The query of each view or function asked for. */
  queries: Map<string, Query | undefined>;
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
 * SQLLens schema.js (tableCandidates): the objects a name without schema can mean. One resolves
 * it, several are ambiguous, none is unknown. What is reported for the module goes first.
 */
function candidates(bare: string, module: LineageNode, ctx: LinkContext, use: NameUse): readonly string[] {
  const fits = (id: string): boolean => {
    const type = ctx.types.get(id)?.type;
    if (use === 'call') return type === 'function';
    // `EXEC` also runs a function; nothing else names a procedure and nothing changes a function.
    return use === 'exec' ? type === 'procedure' || type === 'function' : type !== 'procedure' && !(type === 'function' && isChange(use));
  };
  const name = schemaKey(bare, ctx.identifierCaseSensitive);
  const reported = [...ctx.sameNamed.get(`${module.id}→${name}`) ?? []].filter(fits);
  if (reported.length > 0) return reported;
  // Objects of every kind share the names of a schema, so each one counts here.
  const all = [...ctx.sameNamed.get(name) ?? []];
  return all.length === 1 ? all.filter(fits) : all;
}

/**
 * Whether the database part of a three-part name stands for the own database. Without a known
 * database name, so does any other whose object the model holds. A package keeps a name that is
 * none of its objects as written.
 */
function isOwnDatabase([database, ...object]: readonly string[], ctx: LinkContext): boolean {
  const written = schemaKey(database);
  const id = nodeId(object, ctx.identifierCaseSensitive);
  if (written !== OWN_DATABASE_VARIABLE && written !== ctx.database) {
    return ctx.database === undefined && !SYSTEM_DATABASES.has(written) && ctx.loaded.has(id);
  }
  return !ctx.packageSynonyms || !object[0] || ctx.types.has(id) || ctx.packageSynonyms.has(id);
}

/** The `T` of `T`, `.T` and, in the own database, `Own..T`; nothing for a name that says more. */
function withoutSchema(parts: readonly string[], ctx: LinkContext): string | undefined {
  const bare = !parts.at(-2) && (!parts.slice(0, -2).some(Boolean) || (parts.length === 3 && isOwnDatabase(parts, ctx)));
  return bare ? parts.at(-1) : undefined;
}

/**
 * The ID a name stands for in the own database: as written, or without schema the one candidate.
 * SQLLens schema.js (columnsFor).
 */
function ownObject(parts: readonly string[], module: LineageNode, ctx: LinkContext, use: NameUse = 'read'): string | undefined {
  const bare = withoutSchema(parts, ctx);
  if (!bare) return nodeId(parts.length === 3 && isOwnDatabase(parts, ctx) ? parts.slice(1) : parts, ctx.identifierCaseSensitive);
  const ids = candidates(bare, module, ctx, use);
  return ids.length === 1 ? ids[0] : undefined;
}

/**
 * The one place that normalizes a name and looks it up. An equal local name makes no other database
 * the own one, as long as the own one has a name.
 *
 * @param reported - What the database reports for the module. It gives a name without schema its
 *   table; else only a name the database holds once has one. Absent for such a report itself.
 * @returns Nothing for such a name otherwise or from a rule, for `db..T` of another database, for a
 *   system object, for a method of a type, which reads like a call, and for a name of the own
 *   database that no catalog lists, unless a rule gives it.
 */
function lookUp(
  { parts: name, use, rule, rowset }: BodyName, module: LineageNode, reported: ReadonlyMap<string, FoundObject> | undefined, ctx: LinkContext,
): FoundObject | undefined {
  // `server..schema.object` and `server...object` leave the rest to the linked server.
  const noDatabase = name.length === 4 && !name[1];
  if (!name.at(-2) && !noDatabase) {
    const id = rule || !reported || !withoutSchema(name, ctx) ? undefined : ownObject(name, module, ctx, rowset ? 'call' : use);
    return id ? { id, parts: nameParts(id), type: ctx.types.get(id)!.type, place: ctx.nodes.has(id) ? 'loaded' : 'known' } : undefined;
  }
  const own = name.length === 3 && isOwnDatabase(name, ctx);
  const parts = own ? name.slice(1) : name;
  if (parts.length > 4 || parts.some((part, at) => !part && !(noDatabase && (at === 1 || at === 2)))) return undefined;
  const id = nodeId(parts, ctx.identifierCaseSensitive);
  const type = ctx.types.get(id)?.type;
  const [, schema, database = ''] = parts.map(part => part.toLowerCase()).reverse();
  const byDatabase = type !== undefined && (!reported || reported.has(id));
  const system = SYSTEM_SCHEMAS.has(schema)
    || (parts.length === 2 && !byDatabase && SYSTEM_DATABASE_SCHEMAS.has(schema))
    // `dbo.sysobjects` is a view SQL Server owns, unless the database lists an own object so named.
    || (type === undefined && schema === 'dbo' && COMPATIBILITY_VIEWS.has(parts.at(-1)!.toLowerCase()));
  // A case-sensitive catalog may list a user schema such as `Sys`.
  const listed = ctx.identifierCaseSensitive && type !== undefined;
  if (SYSTEM_DATABASES.has(database) || (system && !listed)) return undefined;
  // In two parts it is a method unless the model has a schema of that name; in more parts the
  // statement reader has told the two apart, only the database reports both alike.
  if (readsAsTypeMethod({ use, parts }) && type === undefined
    && (name.length > 2 ? !reported : !ctx.schemas.has(schemaKey(parts[0], ctx.identifierCaseSensitive)))) return undefined;
  if (parts.length > 2) {
    // A listed name keeps its spelling; one the SQL writes folds as the database compares names.
    const spelled = reported ? parts.map(part => schemaKey(part, ctx.identifierCaseSensitive)) : parts;
    return { id, parts: spelled, place: 'remote' };
  }
  if (own && !rule && !type) return undefined;
  const place = type ? (ctx.nodes.has(id) ? 'loaded' : 'known') : rule?.verify === false ? 'unverified' : 'unknown';
  return { id, parts, type, place };
}

/** Only a function of the right return kind can supply a value or a rowset. */
function invocationType(object: ExtractedObject | undefined, rowset: boolean): ObjectType | undefined {
  return object?.tableValued === undefined || object.tableValued === rowset ? object?.type : undefined;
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
}

/** Uses by weight: the heaviest change of an object names its link, a read is a link of its own. */
const USES: readonly NameUse[] = ['read', 'call', 'truncate', 'delete', 'write', 'exec'];
type Change = Exclude<NameUse, 'read' | 'call'>;
const isChange = (use: NameUse): use is Change => use !== 'read' && use !== 'call';

/** Every object a module uses, once: as the database reports it and as its SQL uses it. */
function usesOf(
  node: LineageNode, body: ParsedBody | undefined, ctx: LinkContext, excluded: Set<string | undefined>,
): { uses: ObjectUse[]; changes: ObjectUse[]; listed: ReadonlyMap<string, FoundObject>; missing: ReadonlySet<BodyName>; ambiguous: boolean } {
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
  for (const name of body?.replaced ? [] : ctx.reported.get(node.id) ?? []) {
    const object = lookUp({ use: 'call', parts: nameParts(name) }, node, undefined, ctx);
    if (object) useOf(object);
  }
  const reported = new Map([...uses].map(([id, { object }]) => [id, object]));

  // SQL Server refuses a change in a function or view; a rule of the user may still state one.
  // The heaviest use comes last, so it is the one that stays.
  const names = (body?.names ?? [])
    .filter(({ use, rule }) => rule || node.type === 'procedure' || use === 'read' || use === 'call' || use === 'exec')
    .sort((a, b) => USES.indexOf(a.use) - USES.indexOf(b.use));
  const missing = new Set<BodyName>();
  const logged = new Set<string>();
  let ambiguous = false;
  for (const parts of body?.defined ?? []) excluded.add(lookUp({ use: 'read', parts }, node, reported, ctx)?.id);
  for (const parts of body?.suppressedExec ?? []) {
    const found = lookUp({ use: 'exec', parts }, node, reported, ctx);
    if (found && (found.place === 'remote' || found.type === 'procedure')) excluded.add(found.id);
    const bare = withoutSchema(parts, ctx);
    if (bare) {
      for (const candidate of ctx.sameNamed.get(schemaKey(bare, ctx.identifierCaseSensitive)) ?? []) {
        if (ctx.types.get(candidate)?.type === 'procedure') excluded.add(candidate);
      }
    }
  }
  for (const name of names) {
    const bare = withoutSchema(name.parts, ctx);
    if (ctx.logger && ctx.externalRefsEnabled && ctx.database && !bare && name.parts.length === 3 && !name.parts[1]) {
      const key = nodeId(name.parts, ctx.identifierCaseSensitive);
      if (!logged.has(key)) ctx.logger.debug(`Cannot resolve schema for ${nodeId(name.parts, true)} in ${node.fullName}`);
      logged.add(key);
    }
    let object = lookUp(name, node, reported, ctx);
    // The body creates this table in its default schema, so one in another schema is not meant.
    if (object && bare && body!.created.includes(schemaKey(bare, ctx.identifierCaseSensitive)) && !reported.has(object.id)
      && ![node.schema, 'dbo'].some(schema => nodeId([schema, bare], ctx.identifierCaseSensitive) === object!.id)) object = undefined;
    if (object?.type && (name.use === 'call' || name.rowset)
      && invocationType(ctx.types.get(object.id), !!name.rowset) !== 'function') {
      excluded.add(object.id);
      continue;
    }
    // A function can only `EXEC` another function.
    const inFunction = name.use === 'exec' && node.type !== 'procedure';
    if (!inFunction || object?.type !== 'procedure') {
      record(object, inFunction ? 'call' : name.use, Boolean(name.parts.at(-2)), reported.has(object?.id ?? ''));
    }
    const several = object || name.rule || !bare ? [] : candidates(bare, node, ctx, name.rowset ? 'call' : name.use);
    if (several.length > 1) {
      ambiguous = true;
      if (isChange(name.use)) for (const id of several) excluded.add(id);
    }
    if (object?.place === 'unknown' || object?.place === 'unverified') missing.add(name);
  }

  // The database reports no direction, the SQL tells it. Only what the SQL does not name is taken
  // as read, a procedure as called.
  if (ctx.loaded.has(node.id)) for (const object of reported.values()) {
    const use = uses.get(object.id)!;
    // Metadata alone cannot turn a definition or incompatible invocation into a data source.
    if (!use.read && !use.change && excluded.has(object.id)) {
      uses.delete(object.id);
      continue;
    }
    // Recording the object of the use keeps the spelling of the SQL.
    if (!use.change) record(use.object, object.type === 'procedure' ? 'exec' : 'read');
  }
  const changes = [...new Set([...written, ...uses.values()])].filter(({ change }) => change);
  return { uses: [...uses.values()], changes, listed: reported, missing, ambiguous };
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

/** The query an object stands for; read once, however many statements ask. */
function queryOf(id: string | undefined, { nodes, queries, identifierCaseSensitive }: LinkContext): Query | undefined {
  const body = id && nodes.get(id)?.bodyScript;
  if (body && !queries.has(id)) queries.set(id, queryOfBody(body, identifierCaseSensitive));
  return queries.get(id!);
}

/** Links a module to all it uses, lists what is not loaded and logs what its SQL names. */
function linkModule(node: LineageNode, ctx: LinkContext): void {
  const excluded = new Set<string | undefined>();
  const body = node.bodyScript
    ? parseSqlBody(ctx.parseRules, node.bodyScript, `${node.schema}.${node.name}`, ctx.identifierCaseSensitive, {
      unresolvedTarget: () => ctx.logger?.debug(`Cannot resolve write target in ${node.fullName} to a single object`),
      resolveFile: ctx.resolveFile,
      bareTvf(name) {
        const key = schemaKey(name, ctx.identifierCaseSensitive);
        const reported = [...ctx.sameNamed.get(`${node.id}→${key}`) ?? []].some(id => ctx.types.get(id)?.tableValued);
        if (!ctx.systemNames.has(key) || (reported && !ctx.packageSynonyms)) return reported || undefined;
        // A package lists its own function even where the server runs the system one.
        for (const id of ctx.sameNamed.get(key) ?? []) if (ctx.types.get(id)?.type === 'function') excluded.add(id);
        ctx.logger?.debug(`Cannot resolve bare function ${name} in ${node.id} because a system function shares its name`);
        return false;
      },
      // Scalar user functions require a schema. A bare function candidate here supplies rows.
      localType: (parts, use = 'read') => parts.length > 1 ? invocationType(ctx.types.get(ownObject(parts, node, ctx, use)!), false)
        : candidates(parts[0], node, ctx, 'call').some(id => invocationType(ctx.types.get(id), true) === 'function') ? 'function' : undefined,
      query: parts => queryOf(ownObject(parts, node, ctx), ctx),
      object: (parts, physicalTarget) => {
        const id = ownObject(parts, node, ctx);
        if (id && (!physicalTarget || parts.length > 1 || [node.schema,'dbo'].some(schema =>
          nodeId([schema,parts[0]],ctx.identifierCaseSensitive)===id))) return id;
        return nodeId(parts,ctx.identifierCaseSensitive);
      },
      columns: parts => ctx.nodes.get(ownObject(parts, node, ctx)!)?.columns,
    })
    : undefined;
  const scripted = body && SCRIPT_TYPES.has(node.type);
  const { uses, changes, listed, missing, ambiguous } = usesOf(node, scripted ? body : undefined, ctx, excluded);
  // Hidden modules supply neighbor direction only. Never publish their files, nodes or edges.
  if (!ctx.loaded.has(node.id)) {
    for (const { object, read, change } of uses) {
      if (object.place !== 'loaded') continue;
      // SQL cannot change a function through a report alone, so a reported one is read.
      if (read || (!change && object.type === 'function' && !excluded.has(object.id)))
        ctx.neighborPairs.push({ source: object.id, target: node.id });
      if (change) ctx.neighborPairs.push({ source: node.id, target: object.id });
    }
    return;
  }
  if (ctx.externalRefsEnabled) for (const file of body?.files ?? []) linkFile(node, file, ctx);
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
  if (ambiguous) ctx.logger?.debug(`Cannot resolve schema for an ambiguous local name in ${node.fullName}`);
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
  packageSynonyms?: ReadonlySet<string>,
  dataSources: ReadonlyMap<string, string> = new Map(),
): DatabaseModel {
  const nodes = buildNodeList(objects, identifierCaseSensitive);
  const loaded = [...nodes.values()];
  const types = new Map([...allObjects ?? [], ...objects].map(obj =>
    [normalizeName(obj.fullName, identifierCaseSensitive), obj]));
  const sameNamed = new Map<string, Set<string>>();
  const hold = (id: string, prefix = ''): void => {
    const name = nameParts(id).at(-1)!, key = prefix + name;
    // SQL Server reads its own view.
    if (!COMPATIBILITY_VIEWS.has(name)) sameNamed.set(key, (sameNamed.get(key) ?? new Set()).add(id));
  };
  const reported = new Map<string, string[]>();
  const systemNames = new Set(allObjects?.filter(o => o.hasSystemTvfNamesake).map(o =>
    schemaKey(nameParts(o.fullName).at(-1)!, identifierCaseSensitive)));
  for (const id of allObjects ? types.keys() : []) hold(id);
  const neighborPairs: LinkContext['neighborPairs'] = [];
  for (const { sourceName, targetName, neighborRole } of deps) {
    const source = normalizeName(sourceName, identifierCaseSensitive);
    const obj = types.get(source);
    if (!obj) continue;
    const target = normalizeName(targetName, identifierCaseSensitive);
    if (!nodes.has(source) && !obj.bodyScript) {
      if (neighborRole === 'computed' && obj.type === 'table' && nodes.get(target)?.type === 'function')
        neighborPairs.push({ source: target, target: source });
      if (neighborRole === 'call' && obj.type === 'procedure' && nodes.get(target)?.type === 'procedure')
        neighborPairs.push({ source, target });
      continue;
    }
    const names = reported.get(source);
    if (names) names.push(targetName);
    else reported.set(source, [targetName]);
  }
  const ctx: LinkContext = {
    parseRules, identifierCaseSensitive, externalRefsEnabled, types, sameNamed, reported, nodes, neighborPairs, queries: new Map(),
    database: currentDatabase && schemaKey(currentDatabase),
    packageSynonyms, systemNames,
    resolveFile(source, path) {
      // `T10:00.csv` is a relative path, not a URL.
      if (/^[a-z][\w+.-]*:[\\/]/i.test(path)) return path;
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

  for (const [module, names] of reported) for (const parts of names.map(nameParts)) {
    const id = nodeId(parts.length === 3 && isOwnDatabase(parts, ctx) ? parts.slice(1) : parts, identifierCaseSensitive);
    if (types.has(id)) hold(id, `${module}→`);
  }
  for (const [id, obj] of types) {
    if (nodes.has(id) || !obj.bodyScript || !SCRIPT_TYPES.has(obj.type)) continue;
    const { schema, objectName: name } = parseName(obj.fullName);
    linkModule({ ...obj, id, schema, name }, ctx);
  }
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

  return finishModel(ctx);
}

/**
 * File ID with SHA-256 over the URL's UTF-16 code units, preserving unpaired surrogates.
 */
function externalFileId(url: string): string {
  // Scheme and host ignore case; Azure treats `container@account` and `account/container` alike.
  const key = url.replace(/^[a-z][\w+.-]*:\/\/[^/?#]*/i, start => start.toLowerCase())
    .replace(/^(abs|adls):\/\/([^@/?#]+)@([^/?#]+)/, '$1://$3/$2');
  const hash = createHash('sha256').update(key, 'utf16le').digest('hex');
  return `[__ext__].[${hash}]`;
}

/** Extracts the last path segment of a URL, capped at `maxLen` characters. */
function lastUrlSegment(url: string, maxLen = 40): string {
  const local = /^(?:[a-z]:|\\\\)/i.test(url);
  const segments = (local ? url : url.replace(/\?.*$/, '').replace(/(\.\w+)#.*$/, '$1')).split(local && url.length > maxLen ? /[\\/]/ : '/');
  const last = segments.pop() || segments.pop() || url;
  return last.length > maxLen ? last.slice(-maxLen) : last;
}

/**
 * Links a file or URL into the module that reads it. There is no admission budget here; `maxNodes`
 * is checked afterwards by {@link checkObjectLimit} in `modelFilters.ts`.
 */
function linkFile(module: LineageNode, { url }: ExternalRef, ctx: LinkContext): void {
  const id = externalFileId(url);
  ctx.nodes.set(id, ctx.nodes.get(id) ?? {
    id, schema: '', name: lastUrlSegment(url), fullName: id, type: 'external',
    externalType: 'file', externalUrl: url,
  });
  addEdge(ctx, id, module.id);
}
