/**
 * The pipeline both dacpac and DMV extractors use to build a `DatabaseModel`: normalizes schema and
 * object names (case-insensitivity, bracketed identifiers), resolves dependencies into edges,
 * infers read vs. write direction for procedures and views, resolves cross-schema and
 * cross-database references, creates virtual nodes for external references, and computes schema
 * statistics and neighbor indexes.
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
import { parseSqlBody, extractExternalRefs } from './sqlBodyParser';
import { quoteIdentifier, stripBrackets, splitSqlName, schemaKey } from '../utils/sql';
import { Logger, trunc, sanitizeForLog } from '../utils/log';
import { redactSecrets } from '../utils/redact';
import { SYSTEM_SCHEMAS, XML_METHODS, CLR_TYPE_METHODS } from './shared/sqlMetadata';
import { normalizeName } from './shared/sqlIdentifier';
import { computeSchemas } from './shared/modelSchemas';
import { legacyExternalFileId } from './shared/nodeIdResolution';

export { normalizeName };

/** Number of scripted bodies to per-rule trace before falling back to aggregate stats only. */
const PARSE_TRACE_BUDGET = 5;

/**
 * Builds a per-rule trace callback for the next sampled body and decrements
 * `ctx.parseTrace.budget`; `undefined` when the sampling budget is spent. Emits a header
 * `Trace [schema.name] sql=<preview>` once per traced body, then a line per rule that contributed a
 * new ref, routed to the `[Parse]` category so DBAs can verify YAML rule firing without
 * instrumenting code.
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

/**
 * Builds a complete DatabaseModel from extracted objects and dependencies.
 *
 * @param allObjects - Catalog of all known objects in scope.
 * @param currentDatabase - Current database name for local-object resolution.
 * @param externalRefsEnabled - Whether external reference nodes should be emitted.
 * @param identifierCaseSensitive - Checked catalog comparison policy; missing metadata stays CI.
 */
export function buildModel(
  objects: ExtractedObject[],
  deps: ExtractedDependency[],
  allObjects?: ExtractedObject[],
  currentDatabase?: string,
  externalRefsEnabled = true,
  logger?: Logger,
  identifierCaseSensitive = false,
): DatabaseModel {
  const { nodes, edges, stats, neighborPairs } = buildNodesAndEdges(objects, deps, allObjects, currentDatabase, externalRefsEnabled, logger, identifierCaseSensitive);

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
      catalog[node.id] = externalCatalogEntry(node.name, node.externalType);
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

/** Catalog entry of an external object: listed without a schema, under the UI's External group. */
function externalCatalogEntry(
  name: string,
  externalType: CatalogEntry['externalType'],
): CatalogEntry {
  return { schema: '', name, type: 'external', externalType };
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
type MutationKind = ParsedBody['mutations'][number]['kind'];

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

/** Binds each mutation once and combines the verbs before any edge can be deduplicated. */
function bindMutations(
  parsed: ParsedBody,
  dependencies: ReadonlySet<string>,
  ctx: EdgeContext,
): Map<string, MutationKind> {
  const mutations = new Map<string, MutationKind>();
  const record = (id: string, kind: MutationKind): void => {
    if (mutations.get(id) !== 'write') mutations.set(id, kind);
  };
  const unqualified: ParsedBody['mutations'] = [];
  for (const { parts, kind } of parsed.mutations) {
    if (parts.length === 1) unqualified.push({ parts, kind });
    else record(referenceId(parts, ctx), kind);
  }
  for (const ref of [...parsed.targets, ...parsed.crossDbTargets]) {
    const id = referenceId(splitSqlName(ref).map(stripBrackets), ctx);
    if (!mutations.has(id)) mutations.set(id, 'write');
  }
  if (unqualified.length > 0) {
    const qualifiedIds = new Set([
      ...mutations.keys(), ...parsed.sources,
      ...parsed.crossDbSources.map(ref => referenceId(splitSqlName(ref).map(stripBrackets), ctx)),
    ]);
    for (const { parts: [name], kind } of unqualified) {
      const candidates = ctx.mutationCandidates.get(schemaKey(name, ctx.identifierCaseSensitive)) ?? [];
      // Among same-named objects, metadata can identify a target left unexplained by the body.
      const inferred = candidates.filter(id => dependencies.has(id)
        && (candidates.length === 1 || !qualifiedIds.has(id)));
      if (inferred.length === 1) record(inferred[0], kind);
    }
  }
  return mutations;
}

/**
 * Adds a directional edge to the lineage graph, deduplicated by the source→target key in
 * `edgeKeys`.
 *
 * @param deleteOnly - Marks a write edge whose every mutation is a DELETE or TRUNCATE.
 */
function addEdge(
  edges: LineageEdge[],
  edgeKeys: Set<string>,
  source: string,
  target: string,
  type: 'body' | 'exec',
  deleteOnly = false,
) {
  const key = `${source}→${target}`;
  if (!edgeKeys.has(key)) {
    edgeKeys.add(key);
    edges.push(deleteOnly ? { source, target, type, deleteOnly: true } : { source, target, type });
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
      ...(obj.externalType && { externalType: obj.externalType }),
    });
  }

  return { nodes, nodeIds };
}

/** Dependencies grouped by visibility and resolution status. */
interface GroupedDeps {
  /** Resolved local dependencies. */
  depsPerSource: Map<string, string[]>;
  /** Dependencies that exist in the catalog but are outside the active schema filter. */
  crossSchemaDepsForNode: Map<string, string[]>;
  /** Dependencies that were schema-qualified but not found in any catalog. */
  unresolvableDepsForNode: Map<string, string[]>;
  /** Pairs where the neighbor depends on an in-scope node. */
  inboundNeighborPairs: Array<{ source: string; target: string }>;
  /** Database- or server-qualified dependencies. */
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

/**
 * Sample-mode parse-rule trace state: each firing rule of the first `budget` scripted bodies
 * through `parseSqlBody` is logged at debug through `logger`. Set `budget` to a representative
 * sample size (e.g. 5).
 */
interface ParseTraceCtx {
  /** Remaining bodies to trace before tracing stops. */
  budget: number;
  /** Receives each trace line at debug. */
  logger: Logger;
}

/**
 * One module's unresolved references, one entry per canonical id. A reference named by both the
 * catalog dependency rows and the SQL body is listed once: the catalog spelling is kept, and a
 * call from the body marks the entry ` (exec)`. Each entry is also one dropped reference.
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

  /** Lists the entries in first-seen order and records each as a dropped reference. */
  flush(label: string, stats: ParseStats): string[] {
    const list = [...this.entries.values()].map(entry =>
      entry.exec ? `${entry.display} (exec)` : entry.display,
    );
    for (const ref of list) stats.droppedRefs.push(`${label} → ${ref}`);
    return list;
  }
}

/**
 * Resolves local body references into graph edges or neighbor index pairs.
 *
 * @param outRefs - Collection for successful resolutions.
 * @param unrelated - Collection for unresolvable drops.
 * @returns The number of successfully resolved edges.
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
          addEdge(ctx.edges, ctx.edgeKeys, sourceId, dep, edgeType, mutations?.get(dep) === 'delete');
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
  const parsed = parseSqlBody(node.bodyScript!, makeParseTraceCallback(node, ctx), ctx.identifierCaseSensitive);
  for (const label of parsed.unsupported) ((ctx.stats.unsupported ??= {})[label] ??= []).push(node.fullName);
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
        const parts = splitSqlName(dep);
        const objPart = stripBrackets(parts[parts.length - 1]).toLowerCase();
        if (XML_METHODS.has(objPart)) continue;
        unrelated.add(dep, dep, false, false);
      }
    }

    for (const rawName of ctx.grouped.unresolvableDepsForNode.get(sourceId) ?? []) {
      unrelated.add(normalizeName(rawName, ctx.identifierCaseSensitive), rawName, false, true);
    }
    const spUnrelated = unrelated.flush(spLabel, ctx.stats);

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
  const mutations = bindMutations(parsed, dependencies, ctx);
  ctx.mutationsByNode.set(sourceId, mutations);
  const spLabel = `${node.schema}.${node.name}`;
  const spInRefs: string[] = [];
  const spOutRefs: string[] = [];
  const unrelated = new UnresolvedRefs();

  if (parsed.crossDbSources.length > 0) ctx.crossDbSources.set(sourceId, parsed.crossDbSources);

  const targets = new Set([...parsed.targets, ...mutations.keys()]
    .filter(id => splitSqlName(id).length === 2));
  const outboundIds = new Set([...parsed.targets, ...parsed.execCalls].filter(dep =>
    isSchemaQualified(dep) && !isSystemRef(dep, ctx)));

  for (const depId of xmlDeps) {
    if (outboundIds.has(depId)) continue;
    const mutation = mutations.get(depId);
    if (ctx.nodeMap.get(depId)?.type === 'procedure') {
      addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'exec');
    } else if (mutation) {
      addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'body', mutation === 'delete');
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
    processBodyRefs(parsed.execCalls, sourceId, 'out', 'exec', ctx, spOutRefs, unrelated) +
    qualifiedTargets.length;

  for (const r of parsed.crossDbSources) spInRefs.push(r);
  for (const r of qualifiedTargets) spOutRefs.push(r);
  const spUnrelated = unrelated.flush(spLabel, ctx.stats);

  ctx.stats.spDetails.push({
    name: spLabel, inCount: spIn, outCount: spOut,
    ...(spInRefs.length > 0 && { inRefs: spInRefs }),
    ...(spOutRefs.length > 0 && { outRefs: spOutRefs }),
    unrelated: spUnrelated,
  });
}

/**
 * Primary internal builder for the node and edge lists.
 *
 * @param logger - Optional sink for sampled parser diagnostics.
 * @returns Nodes, edges, statistics and neighbor index pairs.
 */
function buildNodesAndEdges(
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
    identifierCaseSensitive, currentDatabase, mutationsByNode: new Map(), mutationCandidates,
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
 * Strips URL userinfo (preserving Azure storage `container@account` when no password is present)
 * and redacts secrets across query, path and fragment before storage.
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
 * Creates virtual nodes for external systems such as cloud files or remote databases. Every
 * distinct external reference becomes a node and edge; there is no admission budget. A caller that
 * must honor `dataLineageViz.maxNodes` checks the assembled model afterward with
 * {@link checkObjectLimit} in `modelFilters.ts`.
 *
 * @param externalRefsEnabled - Whether to emit virtual nodes for files and remote references.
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
    const refs = extractExternalRefs(node.bodyScript);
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
    if (CLR_TYPE_METHODS.has(object.toLowerCase())) return;
    const id = referenceId(parts, ctx);
    const current = splitSqlName(id).length === 2;
    const localId = referenceId([schema, object], ctx);
    const local = current || (parts.length === 3 && !currentDatabase && nodeIds.has(localId));
    const targetId = local ? localId : id;
    if (local) {
      if (!nodeIds.has(targetId) || targetId === sourceId) return;
    } else {
      if (!externalRefsEnabled) return;
      if (!nodeIds.has(targetId)) {
        nodeIds.add(targetId);
        nodes.push({
          id: targetId, schema: '', name: `${schema}.${object}`,
          fullName: targetId, type: 'external', externalType: 'db',
          externalDatabase: parts.slice(0, -2).join('.'),
        });
      }
    }
    const mutation = useMutation ? mutationsByNode.get(sourceId)?.get(id) : undefined;
    if (mutation) addEdge(edges, edgeKeys, sourceId, targetId, 'body', mutation === 'delete');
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
    for (const ref of refs) link(sourceId, ref, true);
  }
}
