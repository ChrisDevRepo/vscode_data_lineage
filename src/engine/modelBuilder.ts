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
import { ColumnStore } from './columnStore';
import { SYSTEM_SCHEMAS, XML_METHODS, CLR_TYPE_METHODS } from './shared/sqlMetadata';
import { normalizeName } from './shared/sqlIdentifier';
import { computeSchemas } from './shared/modelSchemas';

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

/** Transfers heavy metadata (columns, DDL) from nodes into the ColumnStore. */
export function populateColumnStore(model: DatabaseModel, store: ColumnStore): void {
  for (const node of model.nodes) {
    if (node.columns && node.columns.length > 0) {
      store.setColumns(node.id, node.columns);
      node.hasColumns = true;
    }
    if (node.bodyScript) {
      store.setDdl(node.id, node.bodyScript);
      node.hasDdl = true;
    }
  }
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
  if (ctx?.identifierCaseSensitive && (ctx.nodeIds.has(name) || ctx.allNodeIds.has(name))) return false;
  const schema = stripBrackets(splitSqlName(name)[0] ?? '').toLowerCase();
  return SYSTEM_SCHEMAS.has(schema);
}

/** Compares a three-part reference database with known current-database metadata. */
function isCurrentDatabase(db: string, currentDatabase: string | undefined): boolean {
  return !!currentDatabase && stripBrackets(db).toLowerCase() === stripBrackets(currentDatabase).toLowerCase();
}

/**
 * Classifies how a script mutates a specific object from the parsed mutation statements, never the
 * body text; used to infer flow direction for SPs.
 *
 * @param target - `[schema, object]` of a local object, or the full parts of a cross-database one.
 * @returns `'delete'` when every matching mutation is a DELETE or TRUNCATE (rows removed, no column
 *   data supplied); `'write'` when any is an INSERT, UPDATE or MERGE; otherwise `'read'`.
 */
function classifyMutation(
  mutations: ReturnType<typeof parseSqlBody>['mutations'],
  target: string[],
  currentDatabase: string | undefined,
  identifierCaseSensitive: boolean,
): 'write' | 'delete' | 'read' {
  const same = (a: string, b: string) => schemaKey(a, identifierCaseSensitive) === schemaKey(b, identifierCaseSensitive);
  let deleted = false;
  for (const { parts, kind } of mutations) {
    const matches = target.length === 2
      ? parts.length === 1 ? same(parts[0], target[1])
        : parts.length === 2 ? parts.every((part, i) => same(part, target[i]))
        : parts.length === 3 && isCurrentDatabase(parts[0], currentDatabase) && parts.slice(1).every((part, i) => same(part, target[i]))
      : parts.length === target.length && parts.every((part, i) => same(part, target[i]));
    if (!matches) continue;
    if (kind === 'write') return 'write';
    deleted = true;
  }
  return deleted ? 'delete' : 'read';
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

/** Builds the full cross-schema catalog for Phase 2 dependency resolution. */
function buildFullCatalog(allObjects: ExtractedObject[] | undefined, identifierCaseSensitive: boolean): {
  allNodeIds: Set<string>;
  allObjectMeta: Map<string, { schema: string; name: string; type: ObjectType }>;
} {
  const allNodeIds = new Set<string>();
  const allObjectMeta = new Map<string, { schema: string; name: string; type: ObjectType }>();
  if (allObjects) {
    for (const obj of allObjects) {
      const id = normalizeName(obj.fullName, identifierCaseSensitive);
      allNodeIds.add(id);
      const { schema, objectName } = parseName(obj.fullName);
      allObjectMeta.set(id, { schema, name: objectName, type: obj.type });
    }
  }
  return { allNodeIds, allObjectMeta };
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
  allNodeIds: Set<string>,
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
      if (allNodeIds.size > 0 && allNodeIds.has(sourceId) && nodeIds.has(targetId)) {
        inboundNeighborPairs.push({ source: targetId, target: sourceId });
      }
      continue;
    }

    if (nodeIds.has(targetId)) {
      if (!depsPerSource.has(sourceId)) depsPerSource.set(sourceId, []);
      depsPerSource.get(sourceId)!.push(targetId);
    } else if (allNodeIds.size > 0 && allNodeIds.has(targetId)) {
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
  /** Parsed mutations of every procedure body, by node id. */
  mutationsByNode: Map<string, ReturnType<typeof parseSqlBody>['mutations']>;
  /** IDs of all nodes in the current filtered scope. */
  nodeIds: Set<string>;
  /** IDs of all nodes in the database catalog. */
  allNodeIds: Set<string>;
  /** Metadata lookup for nodes in the full catalog. */
  allObjectMeta: Map<string, { schema: string; name: string; type: ObjectType }>;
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
  crossDbRegexRefs: Map<string, { sources: string[]; targets: string[] }>;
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
 * Resolves regex-parsed references into graph edges or neighbor index pairs.
 *
 * @param outRefs - Collection for successful resolutions.
 * @param unrelated - Collection for unresolvable drops.
 * @returns The number of successfully resolved edges.
 */
function processRegexRefs(
  refs: string[],
  sourceId: string,
  direction: 'in' | 'out',
  edgeType: 'body' | 'exec',
  ctx: EdgeContext,
  outRefs: string[],
  unrelated: UnresolvedRefs,
): number {
  let count = 0;
  for (const dep of refs) {
    if (!isSchemaQualified(dep)) continue;
    if (isSystemRef(dep, ctx)) continue;
    const depId = dep;
    ctx.stats.parsedRefs++;
    if (depId !== sourceId) {
      if (ctx.nodeIds.has(depId)) {
        if (direction === 'in') {
          addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, edgeType);
        } else {
          addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, edgeType);
        }
        ctx.stats.resolvedEdges++;
        count++;
        const n = ctx.nodeMap.get(depId);
        const label = n ? `${n.schema}.${n.name}` : dep;
        outRefs.push(edgeType === 'exec' ? label + ' (exec)' : label);
      } else if (ctx.allNodeIds.size > 0 && ctx.allNodeIds.has(depId)) {
        if (direction === 'in') {
          ctx.neighborPairs.push({ source: depId, target: sourceId });
        } else {
          ctx.neighborPairs.push({ source: sourceId, target: depId });
        }
      } else {
        unrelated.add(depId, dep, edgeType === 'exec', false);
      }
    }
  }
  return count;
}

/** Parses a module body and records each construct that is not fully supported. */
function parseNode(node: LineageNode, ctx: EdgeContext): ReturnType<typeof parseSqlBody> {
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

    for (const r of parsed.crossDbSources) {
      spInRefs.push(r);
    }

    if (parsed.crossDbSources.length > 0 || parsed.crossDbTargets.length > 0) {
      const existing = ctx.crossDbRegexRefs.get(sourceId);
      if (existing) {
        existing.sources.push(...parsed.crossDbSources);
        existing.targets.push(...parsed.crossDbTargets);
      } else {
        ctx.crossDbRegexRefs.set(sourceId, { sources: parsed.crossDbSources, targets: parsed.crossDbTargets });
      }
    }
    const xmlDepIds = new Set(xmlDeps);

    for (const dep of parsed.sources) {
      if (!isSchemaQualified(dep)) continue;
      if (isSystemRef(dep, ctx)) continue;
      const depId = dep;
      if (depId === sourceId || xmlDepIds.has(depId)) continue;
      ctx.stats.parsedRefs++;
      if (ctx.nodeIds.has(depId)) {
        addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, 'body');
        ctx.stats.resolvedEdges++;
        const n = ctx.nodeMap.get(depId);
        spInRefs.push(n ? `${n.schema}.${n.name}` : dep);
      } else if (ctx.allNodeIds.size > 0 && ctx.allNodeIds.has(depId)) {
        ctx.neighborPairs.push({ source: depId, target: sourceId });
      } else {
        const parts = splitSqlName(dep);
        const objPart = stripBrackets(parts[parts.length - 1]).toLowerCase();
        if (XML_METHODS.has(objPart)) continue;
        unrelated.add(depId, dep, false, false);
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
  ctx.mutationsByNode.set(sourceId, parsed.mutations);
  const spLabel = `${node.schema}.${node.name}`;
  const spInRefs: string[] = [];
  const spOutRefs: string[] = [];
  const unrelated = new UnresolvedRefs();

  if (parsed.crossDbSources.length > 0 || parsed.crossDbTargets.length > 0) {
    ctx.crossDbRegexRefs.set(sourceId, { sources: parsed.crossDbSources, targets: parsed.crossDbTargets });
  }

  const outboundIds = new Set<string>();
  for (const dep of parsed.targets) {
    if (isSchemaQualified(dep) && !isSystemRef(dep, ctx)) outboundIds.add(dep);
  }
  for (const dep of parsed.execCalls) {
    if (isSchemaQualified(dep) && !isSystemRef(dep, ctx)) outboundIds.add(dep);
  }

  for (const depId of xmlDeps) {
    if (!outboundIds.has(depId)) {
      const depNode = ctx.nodeMap.get(depId);
      if (depNode?.type === 'procedure') {
        addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'exec');
      } else if (
        (depNode?.type === 'table' || depNode?.type === 'external') &&
        node.bodyScript
      ) {
        const mutation = classifyMutation(parsed.mutations, [depNode.schema, depNode.name], ctx.currentDatabase, ctx.identifierCaseSensitive);
        if (mutation === 'read') addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, 'body');
        else addEdge(ctx.edges, ctx.edgeKeys, sourceId, depId, 'body', mutation === 'delete');
      } else {
        addEdge(ctx.edges, ctx.edgeKeys, depId, sourceId, 'body');
      }
    }
  }
  for (const csDepId of ctx.grouped.crossSchemaDepsForNode.get(sourceId) ?? []) {
    if (!outboundIds.has(csDepId)) {
      const meta = ctx.allObjectMeta.get(csDepId);
      if (meta?.type === 'procedure') {
        ctx.neighborPairs.push({ source: sourceId, target: csDepId });
      } else if (
        (meta?.type === 'table' || meta?.type === 'external') &&
        node.bodyScript &&
        classifyMutation(parsed.mutations, [meta.schema, meta.name], ctx.currentDatabase, ctx.identifierCaseSensitive) !== 'read'
      ) {
        ctx.neighborPairs.push({ source: sourceId, target: csDepId });
      } else {
        ctx.neighborPairs.push({ source: csDepId, target: sourceId });
      }
    }
  }

  for (const rawName of ctx.grouped.unresolvableDepsForNode.get(sourceId) ?? []) {
    unrelated.add(normalizeName(rawName, ctx.identifierCaseSensitive), rawName, false, true);
  }

  const spIn = processRegexRefs(parsed.sources, sourceId, 'in', 'body', ctx, spInRefs, unrelated) + parsed.crossDbSources.length;
  const spOut =
    processRegexRefs(parsed.targets, sourceId, 'out', 'body', ctx, spOutRefs, unrelated) +
    processRegexRefs(parsed.execCalls, sourceId, 'out', 'exec', ctx, spOutRefs, unrelated) +
    parsed.crossDbTargets.length;

  for (const r of parsed.crossDbSources) spInRefs.push(r);
  for (const r of parsed.crossDbTargets) spOutRefs.push(r);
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
  const { allNodeIds, allObjectMeta } = buildFullCatalog(allObjects, identifierCaseSensitive);
  const grouped = groupDependencies(deps, nodeIds, allNodeIds, identifierCaseSensitive);

  const edges: LineageEdge[] = [];
  const edgeKeys = new Set<string>();
  const stats: ParseStats = { parsedRefs: 0, resolvedEdges: 0, droppedRefs: [], spDetails: [] };
  const neighborPairs: Array<{ source: string; target: string }> = [...grouped.inboundNeighborPairs];
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const crossDbRegexRefs = new Map<string, { sources: string[]; targets: string[] }>();

  const parseTrace: ParseTraceCtx | undefined = logger
    ? { budget: PARSE_TRACE_BUDGET, logger }
    : undefined;
  const traceStartBudget = parseTrace?.budget ?? 0;

  const ctx: EdgeContext = { identifierCaseSensitive, currentDatabase, mutationsByNode: new Map(), nodeIds, allNodeIds, allObjectMeta, nodeMap, edges, edgeKeys, stats, neighborPairs, grouped, crossDbRegexRefs, parseTrace };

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

  createVirtualNodes(nodes, nodeIds, edges, edgeKeys, crossDbRegexRefs, grouped.crossDbMetaDeps, ctx.mutationsByNode, currentDatabase, identifierCaseSensitive, externalRefsEnabled);

  const typeById = new Map(nodes.map(n => [n.id, n.type]));
  const sanitized: LineageEdge[] = [];
  for (const e of edges) {
    const src = typeById.get(e.source);
    const tgt = typeById.get(e.target);
    if ((src === 'view' || src === 'function') && tgt === 'external') continue;
    sanitized.push(e);
  }

  return { nodes, edges: sanitized, stats, neighborPairs };
}

/**
 * Stable virtual node ID of a URL: SHA-256 over its UTF-16 code units, so distinct URLs never share
 * an ID and an unpaired surrogate stays distinct (UTF-8 would turn it into U+FFFD).
 */
function hashUrl(url: string): string {
  return createHash('sha256').update(url, 'utf16le').digest('hex');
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
 * @param crossDbRegexRefs - Database- or server-qualified references found by regex.
 * @param crossDbMetaDeps - Database- or server-qualified references found in model metadata.
 * @param mutationsByNode - Parsed mutations per procedure, deciding the edge direction.
 * @param externalRefsEnabled - When false, only references to the current database become local
 *   edges.
 */
function createVirtualNodes(
  nodes: LineageNode[],
  nodeIds: Set<string>,
  edges: LineageEdge[],
  edgeKeys: Set<string>,
  crossDbRegexRefs: Map<string, { sources: string[]; targets: string[] }>,
  crossDbMetaDeps: Map<string, string[]>,
  mutationsByNode: EdgeContext['mutationsByNode'],
  currentDatabase?: string,
  identifierCaseSensitive = false,
  externalRefsEnabled = true,
): void {
  const nodeMap = new Map(nodes.map(n => [n.id, n]));

  const fileNodeMap = new Map<string, string>();
  const nodeSnapshot = [...nodes];
  for (const node of nodeSnapshot) {
    if (!externalRefsEnabled || !node.bodyScript) continue;
    const refs = extractExternalRefs(node.bodyScript);
    for (const ref of refs) {
      const safeUrl = sanitizeExternalUrl(ref.url);
      let virtualId = fileNodeMap.get(safeUrl);
      if (!virtualId) {
        const hash = hashUrl(safeUrl);
        virtualId = `[__ext__].[${hash}]`;
        fileNodeMap.set(safeUrl, virtualId);
        if (!nodeIds.has(virtualId)) {
          nodeIds.add(virtualId);
          nodes.push({
            id: virtualId, schema: '', name: lastUrlSegment(safeUrl),
            fullName: virtualId, type: 'external', externalType: 'file',
            externalUrl: safeUrl,
          });
        }
      }
      addEdge(edges, edgeKeys, virtualId, node.id, 'body');
    }
  }

  const link = (sourceId: string, ref: string, direction: 'read' | 'write' | 'metadata'): void => {
    const parts = splitSqlName(ref).map(stripBrackets);
    if (parts.length !== 3 && parts.length !== 4) return;
    const [schema, object] = parts.slice(-2);
    if (CLR_TYPE_METHODS.has(object.toLowerCase())) return;
    const current = parts.length === 3 && isCurrentDatabase(parts[0], currentDatabase);
    const localId = normalizeName(`${quoteIdentifier(schema)}.${quoteIdentifier(object)}`, identifierCaseSensitive);
    const local = current || (parts.length === 3 && !currentDatabase && nodeIds.has(localId));
    const targetId = local ? localId : normalizeName(ref, identifierCaseSensitive);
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
    const write = direction === 'write' || (direction === 'metadata' && nodeMap.get(sourceId)?.type === 'procedure'
      && classifyMutation(mutationsByNode.get(sourceId) ?? [], current ? [schema, object] : parts,
        currentDatabase, identifierCaseSensitive) !== 'read');
    if (write) addEdge(edges, edgeKeys, sourceId, targetId, 'body');
    else addEdge(edges, edgeKeys, targetId, sourceId, 'body');
  };

  for (const [sourceId, { sources, targets }] of crossDbRegexRefs) {
    for (const ref of sources) link(sourceId, ref, 'read');
    if (nodeMap.get(sourceId)?.type === 'procedure') {
      for (const ref of targets) link(sourceId, ref, 'write');
    }
  }
  for (const [sourceId, refs] of crossDbMetaDeps) {
    // Without a procedure body the catalog cannot tell a read from a write.
    if (nodeMap.get(sourceId)?.definitionUnreadable) continue;
    for (const ref of refs) link(sourceId, ref, 'metadata');
  }
}
