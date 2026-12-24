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
  ParseStats,
  ExtractedObject,
  ExtractedDependency,
  CatalogEntry,
  NeighborIndex,
} from './types';
import { parseSqlBody, extractExternalRefs, type CompiledParseRules } from './sqlBodyParser';
import { quoteIdentifier, stripBrackets, splitSqlName, schemaKey } from '../utils/sql';
import { Logger, trunc, sanitizeForLog } from '../utils/log';
import { redactSecrets } from '../utils/redact';
import { SYSTEM_SCHEMAS, CLR_TYPE_METHODS } from './shared/sqlMetadata';
import { normalizeName } from './shared/sqlIdentifier';
import { computeSchemas } from './shared/modelSchemas';
import { legacyExternalFileId } from './shared/nodeIdResolution';

export { normalizeName };

/** Number of scripted bodies to per-rule trace before falling back to aggregate stats only. */
const PARSE_TRACE_BUDGET = 5;

/**
 * Per-rule trace callback for the next sampled body, or `undefined` once the budget is spent. Logs
 * under `[Parse]` so DBAs can verify YAML rule firing.
 */
function makeParseTraceCallback(
  node: LineageNode,
  ctx: EdgeContext,
): ((ruleName: string, category: string, added: number) => void) | undefined {
  if (!ctx.parseTrace || ctx.parseTrace.budget <= 0) return undefined;
  ctx.parseTrace.budget--;
  const label = `${node.schema}.${node.name}`;
  const sqlPreview = trunc(sanitizeForLog((node.bodyScript ?? '').trim()), 200);
  ctx.parseTrace.logger.debug(`Trace [${label}] sql=${sqlPreview}`);
  return (ruleName, category, added) => {
    ctx.parseTrace!.logger.debug(`Trace [${label}]   rule=${ruleName} cat=${category} +${added} refs`);
  };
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
): DatabaseModel {
  const { nodes, edges, stats, neighborPairs } = buildNodesAndEdges(parseRules, objects, deps, allObjects, currentDatabase, externalRefsEnabled, logger, identifierCaseSensitive);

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

  for (const node of nodes) {
    if (node.type === 'external' || node.externalType === 'file' || node.externalType === 'db') {
      catalog[node.id] = externalCatalogEntry(node.name, node.externalType, node.externalType === 'db' ? node.schema : '');
    }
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
    const id = normalizeName(obj.fullName, identifierCaseSensitive);
    if (obj.type === 'external') {
      // A catalog external table is listed like a rendered external node (see buildModel), in or
      // out of the schema filter.
      catalog[id] = externalCatalogEntry(objectName, obj.externalType ?? 'et');
      continue;
    }
    const displaySchema = schemaCanonical.get(schemaKey(schema, identifierCaseSensitive)) ?? schema;
    catalog[id] = {
      schema: displaySchema, name: objectName, type: obj.type,
      ...(obj.externalType && { externalType: obj.externalType }),
    };
  }
  return catalog;
}

/** Catalog entry of an external object. A cross-database reference retains its remote schema. */
function externalCatalogEntry(
  name: string,
  externalType: CatalogEntry['externalType'],
  schema = '',
): CatalogEntry {
  return { schema, name, type: 'external', externalType };
}

/** Builds an O(1) neighbor index for graph traversal and UI interaction. */
function buildNeighborIndex(
  edges: LineageEdge[],
  extraPairs?: Array<{ source: string; target: string }>,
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
  for (const pair of extraPairs ?? []) addPair(pair.source, pair.target);

  const index: NeighborIndex = {};
  for (const [id, inSet] of inSets) {
    index[id] = { in: Array.from(inSet), out: Array.from(outSets.get(id)!) };
  }
  return index;
}

/** Parses a full SQL name into schema and object, honoring brackets; unqualified means `dbo`. */
export function parseName(fullName: string): { schema: string; objectName: string } {
  const parts = splitSqlName(fullName).map(p => stripBrackets(p));
  if (parts.length >= 2) {
    return { schema: parts[0], objectName: parts[1] };
  }
  return { schema: 'dbo', objectName: parts[0] };
}

/** Whether a name has a schema qualifier ('dbo.Table' vs 'Table' or '[obj.with.dot]'). */
function isSchemaQualified(name: string): boolean {
  return splitSqlName(name).length >= 2;
}

/** Whether a reference points to a known system schema (e.g. sys, INFORMATION_SCHEMA). */
function isSystemRef(name: string, ctx?: EdgeContext): boolean {
  if (ctx?.identifierCaseSensitive && (ctx.nodeIds.has(name) || ctx.allObjectTypes.has(name))) return false;
  const schema = stripBrackets(splitSqlName(name)[0] ?? '').toLowerCase();
  return SYSTEM_SCHEMAS.has(schema);
}

type ParsedBody = ReturnType<typeof parseSqlBody>;
type MutationKind = ParsedBody['mutations'][number]['kind'] | 'exec';

/** An explicit current-database qualifier names the same object as its two-part name. */
function referenceId(parts: string[], ctx: EdgeContext): string {
  const { currentDatabase, identifierCaseSensitive } = ctx;
  const current = parts.length === 3 && currentDatabase
    && parts[0].toLowerCase() === stripBrackets(currentDatabase).toLowerCase();
  return normalizeName(
    (current ? parts.slice(1) : parts).map(part => part && quoteIdentifier(part)).join('.'),
    identifierCaseSensitive,
  );
}

/** SQL Server looks for a name without schema in the schema of the module, then in dbo. */
function bindLocalName(name: string, dependencies: ReadonlySet<string>, ownSchema: string, ctx: EdgeContext): string | undefined {
  const candidates = ctx.mutationCandidates.get(schemaKey(name, ctx.identifierCaseSensitive)) ?? [];
  const bound = [ownSchema, 'dbo'].map(schema => referenceId([schema, name], ctx)).find(id => candidates.includes(id));
  return bound && dependencies.has(bound) ? bound : undefined;
}

/** Binds each mutation once and combines the verbs before any edge can be deduplicated. */
function bindMutations(
  parsed: ParsedBody,
  dependencies: ReadonlySet<string>,
  ownSchema: string,
  ctx: EdgeContext,
): Map<string, MutationKind> {
  const mutations = new Map<string, MutationKind>();
  const record = (id: string, kind: MutationKind): void => {
    const known = mutations.get(id);
    if (known !== 'write' && !(known === 'delete' && kind === 'truncate')) mutations.set(id, kind);
  };
  for (const { parts, kind, noRule } of parsed.mutations) {
    const id = referenceId(parts, ctx);
    if (parts.length > 1 && (!noRule || dependencies.has(id))) record(id, kind);
  }
  for (const ref of [...parsed.targets, ...parsed.crossDbTargets]) {
    const id = referenceId(splitSqlName(ref).map(stripBrackets), ctx);
    if (!mutations.has(id)) mutations.set(id, 'write');
  }
  for (const ref of parsed.crossDbExecCalls) mutations.set(referenceId(splitSqlName(ref).map(stripBrackets), ctx), 'exec');
  for (const { parts: [name, ...qualified], kind } of parsed.mutations) {
    const bound = qualified.length > 0 ? undefined : bindLocalName(name, dependencies, ownSchema, ctx);
    if (bound) record(bound, kind);
  }
  return mutations;
}

/**
 * Adds a directed edge, deduplicated by source→target. `deleteOnly` marks a write whose every
 * mutation is a DELETE or TRUNCATE, `truncateOnly` one whose every mutation is a TRUNCATE.
 */
function addEdge(
  edges: LineageEdge[],
  edgeKeys: Set<string>,
  source: string,
  target: string,
  type: 'body' | 'exec',
  mutation?: MutationKind,
) {
  const key = `${source}→${target}`;
  if (!edgeKeys.has(key)) {
    edgeKeys.add(key);
    edges.push({ source, target, type, ...(mutation && mutation !== 'write' ? { deleteOnly: true } : {}), ...(mutation === 'truncate' ? { truncateOnly: true } : {}) });
  }
}

function buildNodeList(objects: ExtractedObject[], identifierCaseSensitive: boolean): { nodes: LineageNode[]; nodeIds: Set<string> } {
  const nodes: LineageNode[] = [];
  const nodeIds = new Set<string>();

  for (const obj of objects) {
    const { schema, objectName } = parseName(obj.fullName);
    const id = normalizeName(obj.fullName, identifierCaseSensitive);

    if (nodeIds.has(id)) continue;
    nodeIds.add(id);

    nodes.push({
      id, schema, name: objectName, fullName: obj.fullName, type: obj.type,
      ...(obj.bodyScript && { bodyScript: obj.bodyScript }),
      ...(obj.columns && obj.columns.length > 0 && { columns: obj.columns }),
      ...(obj.fks !== undefined && { fks: obj.fks }),
      ...(obj.uniqueKeys && { uniqueKeys: obj.uniqueKeys }),
      ...(obj.externalType && { externalType: obj.externalType }),
    });
  }

  return { nodes, nodeIds };
}

/** Dependencies grouped by visibility and resolution status. */
interface GroupedDeps {
  depsPerSource: Map<string, string[]>;
  /** Exist in the catalog but outside the active schema filter. */
  crossSchemaDepsForNode: Map<string, string[]>;
  /** Schema-qualified but found in no catalog. */
  unresolvableDepsForNode: Map<string, string[]>;
  inboundNeighborPairs: Array<{ source: string; target: string }>;
  crossDbMetaDeps: Map<string, string[]>;
}

/** Categorizes dependencies by visibility and resolution status in the current catalog. */
function groupDependencies(
  deps: ExtractedDependency[],
  nodeIds: Set<string>,
  allObjectTypes: ReadonlyMap<string, ObjectType>,
  identifierCaseSensitive: boolean,
): GroupedDeps {
  const depsPerSource = new Map<string, string[]>();
  const crossSchemaDepsForNode = new Map<string, string[]>();
  const unresolvableDepsForNode = new Map<string, string[]>();
  const inboundNeighborPairs: Array<{ source: string; target: string }> = [];
  const crossDbMetaDeps = new Map<string, string[]>();

  for (const dep of deps) {
    const targetParts = splitSqlName(dep.targetName);
    if (targetParts.length >= 3) {
      const sourceId = normalizeName(dep.sourceName, identifierCaseSensitive);
      if (nodeIds.has(sourceId)) {
        if (!crossDbMetaDeps.has(sourceId)) crossDbMetaDeps.set(sourceId, []);
        crossDbMetaDeps.get(sourceId)!.push(dep.targetName);
      }
      continue;
    }

    const sourceId = normalizeName(dep.sourceName, identifierCaseSensitive);
    const targetId = normalizeName(dep.targetName, identifierCaseSensitive);

    if (sourceId === targetId) continue;

    if (!nodeIds.has(sourceId)) {
      if (allObjectTypes.has(sourceId) && nodeIds.has(targetId)) {
        inboundNeighborPairs.push({ source: targetId, target: sourceId });
      }
      continue;
    }

    if (nodeIds.has(targetId)) {
      if (!depsPerSource.has(sourceId)) depsPerSource.set(sourceId, []);
      depsPerSource.get(sourceId)!.push(targetId);
    } else if (allObjectTypes.has(targetId)) {
      if (!crossSchemaDepsForNode.has(sourceId)) crossSchemaDepsForNode.set(sourceId, []);
      crossSchemaDepsForNode.get(sourceId)!.push(targetId);
    } else {
      if (isSchemaQualified(dep.targetName) && !isSystemRef(dep.targetName)) {
        if (!unresolvableDepsForNode.has(sourceId)) unresolvableDepsForNode.set(sourceId, []);
        unresolvableDepsForNode.get(sourceId)!.push(dep.targetName);
      }
    }
  }

  return { depsPerSource, crossSchemaDepsForNode, unresolvableDepsForNode, inboundNeighborPairs, crossDbMetaDeps };
}

/** Shared context for processing dependency edges per node. */
interface EdgeContext {
  parseRules: CompiledParseRules;
  identifierCaseSensitive: boolean;
  currentDatabase?: string;
  /** Bound mutations of every procedure body, by node id. */
  mutationsByNode: Map<string, Map<string, MutationKind>>;
  /** Catalog objects eligible to bind an unqualified mutation, indexed by object name. */
  mutationCandidates: Map<string, string[]>;
  /** IDs of all nodes in the current filtered scope. */
  nodeIds: Set<string>;
  /** Type lookup for nodes in the full catalog. */
  allObjectTypes: Map<string, ObjectType>;
  /** Lookup map for nodes in the current filtered scope. */
  nodeMap: Map<string, LineageNode>;
  edges: LineageEdge[];
  /** Set used to deduplicate edges. */
  edgeKeys: Set<string>;
  stats: ParseStats;
  /** Pairs to be added to the O(1) neighbor index. */
  neighborPairs: Array<{ source: string; target: string }>;
  grouped: GroupedDeps;
  /** Tracked cross-DB references discovered during regex analysis. */
  crossDbSources: Map<string, string[]>;
  /** Optional sample-mode parse-rule trace; bounded by `budget` to avoid log flood. */
  parseTrace?: ParseTraceCtx;
}

/** Sample-mode parse-rule trace state; `budget` caps traced bodies to avoid a log flood. */
interface ParseTraceCtx {
  budget: number;
  logger: Logger;
}

/**
 * One module's unresolved references, one entry per canonical id. The catalog spelling wins, and a
 * call from the body marks the entry ` (exec)`. Each entry counts as one dropped reference.
 */
class UnresolvedRefs {
  private readonly entries = new Map<
    string,
    { display: string; exec: boolean; fromCatalog: boolean }
  >();

  add(id: string, display: string, exec: boolean, fromCatalog: boolean): void {
    const entry = this.entries.get(id);
    if (!entry) {
      this.entries.set(id, { display, exec, fromCatalog });
      return;
    }
    if (exec) entry.exec = true;
    if (fromCatalog && !entry.fromCatalog) {
      entry.display = display;
      entry.fromCatalog = true;
    }
  }

  /** Lists the entries in first-seen order, on the node and as dropped references. */
  flush(node: LineageNode, label: string, stats: ParseStats): string[] {
    const list = [...this.entries.values()].map(entry =>
      entry.exec ? `${entry.display} (exec)` : entry.display,
    );
    for (const ref of list) stats.droppedRefs.push(`${label} → ${ref}`);
    if (list.length > 0) node.notLoaded = list;
    return list;
  }
}

/**
 * Resolves local body references into graph edges or neighbor index pairs. Returns the edge count.
 */
function processBodyRefs(
  refs: string[],
  sourceId: string,
  direction: 'in' | 'out',
  edgeType: 'body' | 'exec',
  ctx: EdgeContext,
  outRefs: string[],
  unrelated: UnresolvedRefs,
  mutations?: ReadonlyMap<string, MutationKind>,
): number {
  let count = 0;
  for (const dep of refs) {
    if (!isSchemaQualified(dep)) continue;
    if (isSystemRef(dep, ctx)) continue;
    ctx.stats.parsedRefs++;
    if (dep !== sourceId) {
      if (ctx.nodeIds.has(dep)) {
        if (direction === 'in') {
          addEdge(ctx.edges, ctx.edgeKeys, dep, sourceId, edgeType);
        } else {
          addEdge(ctx.edges, ctx.edgeKeys, sourceId, dep, edgeType, mutations?.get(dep));
        }
        ctx.stats.resolvedEdges++;
        count++;
        const n = ctx.nodeMap.get(dep);
        const label = n ? `${n.schema}.${n.name}` : dep;
        outRefs.push(edgeType === 'exec' ? label + ' (exec)' : label);
      } else if (ctx.allObjectTypes.has(dep)) {
        if (direction === 'in') {
          ctx.neighborPairs.push({ source: dep, target: sourceId });
        } else {
          ctx.neighborPairs.push({ source: sourceId, target: dep });
        }
      } else {
        unrelated.add(dep, dep, edgeType === 'exec', false);
      }
    }
  }
  return count;
}

/** Parses a module body and records each construct that is not fully supported. */
function parseNode(node: LineageNode, ctx: EdgeContext): ParsedBody {
  const parsed = parseSqlBody(ctx.parseRules, node.bodyScript!, makeParseTraceCallback(node, ctx), ctx.identifierCaseSensitive);
  for (const label of parsed.unsupported) ((ctx.stats.unsupported ??= {})[label] ??= []).push(node.fullName);
  if (parsed.unsupported.length > 0) node.unsupported = parsed.unsupported;
  // `column.method(...)` reads like a function call; keep catalog names and loaded schemas.
  parsed.sources = parsed.sources.filter(id => !parsed.methodCalls.includes(id) || ctx.allObjectTypes.has(id)
    || [...ctx.nodeIds].some(nodeId => nodeId.startsWith(`${splitSqlName(id)[0]}.`)));
  return parsed;
}

/** Edges for non-procedural nodes (tables, views, functions); `xmlDeps` from the DACPAC XML. */
function processNonSpEdges(node: LineageNode, xmlDeps: string[], ctx: EdgeContext): void {
  const sourceId = node.id;

  for (const depId of xmlDeps) {
    addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, 'body');
  }
  for (const csDepId of ctx.grouped.crossSchemaDepsForNode.get(sourceId) ?? []) {
    ctx.neighborPairs.push({ source: csDepId, target: sourceId });
  }

  if (node.bodyScript && (node.type === 'view' || node.type === 'function')) {
    const parsed = parseNode(node, ctx);
    const spLabel = `${node.schema}.${node.name}`;
    const spInRefs: string[] = [];
    const unrelated = new UnresolvedRefs();

    spInRefs.push(...parsed.crossDbSources);

    if (parsed.crossDbSources.length > 0) ctx.crossDbSources.set(sourceId, parsed.crossDbSources);
    const xmlDepIds = new Set(xmlDeps);

    for (const dep of parsed.sources) {
      if (!isSchemaQualified(dep)) continue;
      if (isSystemRef(dep, ctx)) continue;
      if (dep === sourceId || xmlDepIds.has(dep)) continue;
      ctx.stats.parsedRefs++;
      if (ctx.nodeIds.has(dep)) {
        addEdge(ctx.edges, ctx.edgeKeys, dep, sourceId, 'body');
        ctx.stats.resolvedEdges++;
        const n = ctx.nodeMap.get(dep);
        spInRefs.push(n ? `${n.schema}.${n.name}` : dep);
      } else if (ctx.allObjectTypes.has(dep)) {
        ctx.neighborPairs.push({ source: dep, target: sourceId });
      } else {
        unrelated.add(dep, dep, false, false);
      }
    }

    for (const rawName of ctx.grouped.unresolvableDepsForNode.get(sourceId) ?? []) {
      unrelated.add(normalizeName(rawName, ctx.identifierCaseSensitive), rawName, false, true);
    }
    const spUnrelated = unrelated.flush(node, spLabel, ctx.stats);

    if (spInRefs.length > 0 || spUnrelated.length > 0) {
      ctx.stats.spDetails.push({
        name: spLabel, inCount: spInRefs.length, outCount: 0,
        ...(spInRefs.length > 0 && { inRefs: spInRefs }),
        unrelated: spUnrelated,
      });
    }
  }
}

/** Edges for stored procedures from regex script analysis plus XML-declared dependencies. */
function processSpEdges(node: LineageNode, xmlDeps: string[], ctx: EdgeContext): void {
  const sourceId = node.id;
  const parsed = parseNode(node, ctx);
  const crossSchemaDeps = ctx.grouped.crossSchemaDepsForNode.get(sourceId) ?? [];
  const qualifiedDeps = ctx.grouped.crossDbMetaDeps.get(sourceId) ?? [];
  const dependencies = new Set([
    ...xmlDeps, ...crossSchemaDeps,
    ...qualifiedDeps.map(ref => referenceId(splitSqlName(ref).map(stripBrackets), ctx)),
  ]);
  const mutations = bindMutations(parsed, dependencies, node.schema, ctx);
  ctx.mutationsByNode.set(sourceId, mutations);
  // The catalog reports one reference for a table that is changed and read; both links are shown.
  const readBack = parsed.localReads.map(name => bindLocalName(name, dependencies, node.schema, ctx)).filter(id => id !== undefined);
  for (const id of readBack) {
    if (ctx.nodeIds.has(id)) addEdge(ctx.edges, ctx.edgeKeys, id, sourceId, 'body');
    else ctx.neighborPairs.push({ source: id, target: sourceId });
  }
  const spLabel = `${node.schema}.${node.name}`;
  const spInRefs: string[] = [];
  const spOutRefs: string[] = [];
  const unrelated = new UnresolvedRefs();

  if (parsed.crossDbSources.length > 0) ctx.crossDbSources.set(sourceId, parsed.crossDbSources);

  const targets = new Set([...parsed.targets, ...mutations.keys()]
    .filter(id => splitSqlName(id).length === 2 && mutations.get(id) !== 'exec'));
  // A call that names the loaded database is a local call.
  const execCalls = [...new Set([...parsed.execCalls, ...[...mutations.keys()].filter(id => mutations.get(id) === 'exec' && splitSqlName(id).length === 2)])];
  const outboundIds = new Set([...parsed.targets, ...execCalls].filter(dep =>
    isSchemaQualified(dep) && !isSystemRef(dep, ctx)));

  for (const depId of xmlDeps) {
    if (outboundIds.has(depId)) continue;
    const mutation = mutations.get(depId);
    if (ctx.nodeMap.get(depId)?.type === 'procedure') {
      addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'exec');
    } else if (mutation) {
      addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'body', mutation);
    } else {
      addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, 'body');
    }
    targets.delete(depId);
  }
  for (const depId of crossSchemaDeps) {
    if (outboundIds.has(depId)) continue;
    if (ctx.allObjectTypes.get(depId) === 'procedure' || mutations.has(depId)) {
      ctx.neighborPairs.push({ source: sourceId, target: depId });
    } else ctx.neighborPairs.push({ source: depId, target: sourceId });
    targets.delete(depId);
  }

  for (const rawName of ctx.grouped.unresolvableDepsForNode.get(sourceId) ?? []) {
    unrelated.add(normalizeName(rawName, ctx.identifierCaseSensitive), rawName, false, true);
  }

  const spIn = processBodyRefs(parsed.sources, sourceId, 'in', 'body', ctx, spInRefs, unrelated) + parsed.crossDbSources.length;
  const qualifiedTargets = [...mutations.keys()].filter(id => splitSqlName(id).length >= 3);
  const spOut =
    processBodyRefs([...targets], sourceId, 'out', 'body', ctx, spOutRefs, unrelated, mutations) +
    processBodyRefs(execCalls, sourceId, 'out', 'exec', ctx, spOutRefs, unrelated) +
    qualifiedTargets.length;

  for (const r of parsed.crossDbSources) spInRefs.push(r);
  for (const r of qualifiedTargets) spOutRefs.push(r);
  const spUnrelated = unrelated.flush(node, spLabel, ctx.stats);

  ctx.stats.spDetails.push({
    name: spLabel, inCount: spIn, outCount: spOut,
    ...(spInRefs.length > 0 && { inRefs: spInRefs }),
    ...(spOutRefs.length > 0 && { outRefs: spOutRefs }),
    unrelated: spUnrelated,
  });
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
): { nodes: LineageNode[]; edges: LineageEdge[]; stats: ParseStats; neighborPairs: Array<{ source: string; target: string }> } {
  const { nodes, nodeIds } = buildNodeList(objects, identifierCaseSensitive);
  const allObjectTypes = new Map((allObjects ?? []).map(obj => [
    normalizeName(obj.fullName, identifierCaseSensitive), obj.type,
  ]));
  const grouped = groupDependencies(deps, nodeIds, allObjectTypes, identifierCaseSensitive);

  const edges: LineageEdge[] = [];
  const edgeKeys = new Set<string>();
  const stats: ParseStats = { parsedRefs: 0, resolvedEdges: 0, droppedRefs: [], spDetails: [] };
  const neighborPairs: Array<{ source: string; target: string }> = [...grouped.inboundNeighborPairs];
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const mutationCandidates = new Map<string, string[]>();
  const objectTypes = new Map([...allObjectTypes, ...nodes.map(node => [node.id, node.type] as const)]);
  for (const [id, type] of objectTypes) {
    if (type !== 'table' && type !== 'external' && type !== 'view') continue;
    const parts = splitSqlName(id);
    if (parts.length !== 2) continue;
    const name = stripBrackets(parts[1]);
    const candidates = mutationCandidates.get(name);
    if (candidates) candidates.push(id);
    else mutationCandidates.set(name, [id]);
  }

  const parseTrace: ParseTraceCtx | undefined = logger
    ? { budget: PARSE_TRACE_BUDGET, logger }
    : undefined;
  const traceStartBudget = parseTrace?.budget ?? 0;

  const ctx: EdgeContext = {
    parseRules, identifierCaseSensitive, currentDatabase, mutationsByNode: new Map(), mutationCandidates,
    nodeIds, allObjectTypes, nodeMap, edges, edgeKeys, stats, neighborPairs, grouped,
    crossDbSources: new Map(), parseTrace,
  };

  let scriptedCount = 0;

  for (const node of nodes) {
    const xmlDeps = grouped.depsPerSource.get(node.id) ?? [];
    if (!node.bodyScript && node.type === 'procedure') {
      node.definitionUnreadable = true;
      (stats.unreadableDefinitions ??= []).push(node.fullName);
      continue;
    }
    if (node.bodyScript && node.type === 'procedure') {
      scriptedCount++;
      processSpEdges(node, xmlDeps, ctx);
    } else {
      if (node.bodyScript && (node.type === 'view' || node.type === 'function')) {
        scriptedCount++;
      }
      processNonSpEdges(node, xmlDeps, ctx);
    }
  }

  logger?.debug(`Finished processing. Scripted objects found: ${scriptedCount}`);
  if (parseTrace && traceStartBudget > 0 && parseTrace.budget === 0) {
    logger!.debug(`Parse trace sample limit reached (${traceStartBudget} bodies) — see [Parse] aggregate stats for full counts`);
  }

  createVirtualNodes(nodes, ctx, externalRefsEnabled);

  return { nodes, edges, stats, neighborPairs };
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
const AZURE_STORAGE_CONTAINER_PREFIX = /^((?:abfs|abfss|wasb|wasbs):\/\/[^/?#\s:@]+@)/i;

/** Applies secret redaction to a URL piece, decoding percent-escapes when that exposes a secret. */
function redactUrlText(text: string): string {
  const direct = redactSecrets(text);
  if (direct !== text) return direct;
  try {
    const decoded = decodeURIComponent(text);
    if (decoded !== text) {
      const redacted = redactSecrets(decoded);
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
function sanitizeExternalUrl(url: string): string {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    const keepContainer = AZURE_STORAGE_SCHEMES.has(parsed.protocol) && parsed.password === '';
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
    const safePath = parsed.pathname.split('/').map(redactUrlText).join('/');
    const safeHash = parsed.hash ? redactFragment(parsed.hash) : '';
    return `${authority}${safePath}${parsed.search}${safeHash}`;
  }
  const containerMatch = AZURE_STORAGE_CONTAINER_PREFIX.exec(url);
  if (containerMatch) {
    return containerMatch[1] + redactSecrets(url.slice(containerMatch[1].length));
  }
  return redactSecrets(url);
}

/** Extracts the last path segment of a URL, capped at `maxLen` characters. */
function lastUrlSegment(url: string, maxLen = 40): string {
  const cleaned = url.replace(/[?#].*$/, '');
  const segments = cleaned.split('/');
  const last = segments.pop() || segments.pop() || url;
  return last.length > maxLen ? last.slice(-maxLen) : last;
}

/**
 * Creates virtual nodes for external files and remote databases. There is no admission budget here;
 * `maxNodes` is checked afterwards by {@link checkObjectLimit} in `modelFilters.ts`.
 */
function createVirtualNodes(
  nodes: LineageNode[],
  ctx: EdgeContext,
  externalRefsEnabled: boolean,
): void {
  const { nodeIds, nodeMap, edges, edgeKeys, currentDatabase, mutationsByNode } = ctx;

  const files = new Map<string, { id: string; aliases?: Set<string> }>();
  for (const node of nodes) {
    if (!externalRefsEnabled || !node.bodyScript) continue;
    const refs = extractExternalRefs(ctx.parseRules, node.bodyScript);
    for (const ref of refs) {
      const safeUrl = sanitizeExternalUrl(ref.url);
      let file = files.get(safeUrl);
      if (!file) {
        file = { id: externalFileId(safeUrl) };
        files.set(safeUrl, file);
      }
      if (safeUrl !== ref.url) {
        const aliases = (file.aliases ??= new Set());
        aliases.add(externalFileId(ref.url));
        aliases.add(legacyExternalFileId(ref.url));
      }
      addEdge(edges, edgeKeys, file.id, node.id, 'body');
    }
  }
  for (const [url, { id, aliases }] of files) {
    if (nodeIds.has(id)) continue;
    nodeIds.add(id);
    nodes.push({
      id, schema: '', name: lastUrlSegment(url),
      fullName: id, type: 'external', externalType: 'file',
      externalUrl: url,
      ...(aliases && { externalFileIdAliases: [...aliases] }),
    });
  }

  const link = (sourceId: string, ref: string, useMutation: boolean): void => {
    const parts = splitSqlName(ref).map(stripBrackets);
    if (parts.length !== 3 && parts.length !== 4) return;
    const [schema, object] = parts.slice(-2);
    const id = referenceId(parts, ctx);
    const current = splitSqlName(id).length === 2;
    const localId = referenceId([schema, object], ctx);
    const local = current || (parts.length === 3 && currentDatabase === undefined && nodeIds.has(localId));
    const targetId = local ? localId : id;
    if (local) {
      if (!nodeIds.has(targetId) || targetId === sourceId) return;
    } else {
      if (!externalRefsEnabled) return;
      if (SYSTEM_SCHEMAS.has(parts[parts.length - 3].toLowerCase()) || /^(?:sys|information_schema)$/i.test(schema)) return;
      if (!nodeIds.has(targetId)) {
        nodeIds.add(targetId);
        nodes.push({
          id: targetId, schema, name: object,
          fullName: targetId, type: 'external', externalType: 'db',
          externalDatabase: parts.slice(0, -2).join('.'),
        });
      }
    }
    const mutation = useMutation ? mutationsByNode.get(sourceId)?.get(id) : undefined;
    if (mutation === 'exec') addEdge(edges, edgeKeys, sourceId, targetId, 'exec');
    else if (mutation) addEdge(edges, edgeKeys, sourceId, targetId, 'body', mutation);
    else addEdge(edges, edgeKeys, targetId, sourceId, 'body');
  };

  for (const [sourceId, sources] of ctx.crossDbSources) {
    for (const ref of sources) link(sourceId, ref, false);
  }
  for (const [sourceId, mutations] of mutationsByNode) {
    for (const id of mutations.keys()) {
      if (splitSqlName(id).length >= 3) link(sourceId, id, true);
    }
  }
  for (const [sourceId, refs] of ctx.grouped.crossDbMetaDeps) {
    // Without a procedure body the catalog cannot tell a read from a write.
    if (nodeMap.get(sourceId)?.definitionUnreadable) continue;
    // The catalog also lists `alias.column.method(...)` as a three-part name.
    const objects = refs.filter(ref => !CLR_TYPE_METHODS.has(stripBrackets(splitSqlName(ref).at(-1)!).toLowerCase()));
    for (const ref of objects) link(sourceId, ref, true);
  }
}
