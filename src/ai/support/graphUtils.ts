/**
 * Snapshot accessors over a loaded {@link DatabaseModel}: the traversal graph, the id→node map and
 * the per-node column/DDL reads. No tool-layer dependency, so every layer can reach them.
 */
import Graph from 'graphology';
import type {
  ColumnDef,
  DatabaseModel,
  LineageNode,
} from '../../engine/types';
import { projectGraphNode } from '../../engine/shared/graphNodeAttributes';
import { projectObject, type NodeSnapshotStore } from '../../engine/shared/objectDetail';
import { normalizeBodyScript, normalizeColName, schemaKey, splitSqlName } from '../../utils/sql';

/** Directed traversal graph of a DatabaseModel, with the visual graph's node attributes. */
export function buildBareGraph(model: DatabaseModel): Graph {
  const graph = new Graph({ type: 'directed', multi: false });

  for (const node of model.nodes) {
    graph.addNode(node.id, projectGraphNode(node));
  }

  for (const edge of model.edges) {
    if (graph.hasNode(edge.source) && graph.hasNode(edge.target)) {
      if (!graph.hasEdge(edge.source, edge.target)) {
        graph.addEdge(edge.source, edge.target, { type: edge.type });
      }
    }
  }

  return graph;
}

/** The graph a column trace walks: `graph` without links that only EXEC or only TRUNCATE. */
export function columnTraceGraph(graph: Graph, model: DatabaseModel): Graph {
  const flows = new Set(model.edges.filter(edge => edge.type !== 'exec' && !edge.truncateOnly).map(edge => `${edge.source}→${edge.target}`));
  const walk = graph.copy();
  for (const { source, target } of model.edges) if (!flows.has(`${source}→${target}`) && walk.hasEdge(source, target)) walk.dropEdge(source, target);
  return walk;
}

/** Builds a lookup map for nodes by their ID. */
export function buildNodeMap(model: DatabaseModel): Map<string, LineageNode> {
  const m = new Map<string, LineageNode>();
  for (const n of model.nodes) m.set(n.id, n);
  return m;
}

/**
 * Per-model id→node lookup shared by the tools. Keyed by model instance, so loading a new database
 * (a fresh `DatabaseModel`) invalidates it.
 */
const modelNodeMapCache = new WeakMap<DatabaseModel, Map<string, LineageNode>>();

/** Returns the memoized id→node map for `model`, building it once per model instance. */
export function getModelNodeMap(model: DatabaseModel): Map<string, LineageNode> {
  const cached = modelNodeMapCache.get(model);
  if (cached) return cached;
  const map = buildNodeMap(model);
  modelNodeMapCache.set(model, map);
  return map;
}

/** Column definitions of a node, preferring the ColumnStore when available. */
export function getNodeColumns(
  nodeId: string, nodeMap: Map<string, LineageNode>,
  store?: NodeSnapshotStore,
): ColumnDef[] | undefined {
  return projectObject(nodeMap.get(nodeId) ?? { id: nodeId }, store).columns;
}

/** Resolves SQL references or already decoded names against declared columns. */
export function matchDeclaredColumns(
  requested: readonly string[],
  declared: readonly string[],
  caseSensitive = false,
): { resolved: string[]; unmatched: string[] } {
  const key = (name: string) => normalizeColName(name, caseSensitive);
  // Catalog names are already decoded; delimiters and whitespace can belong to their identity.
  const byName = new Map(declared.map(name => [schemaKey(name, caseSensitive), name]));
  const resolved = new Set<string>();
  const unmatched: string[] = [];
  for (const raw of requested) {
    const column = byName.get(schemaKey(raw, caseSensitive))
      ?? byName.get(key(raw)) ?? byName.get(key(splitSqlName(raw).at(-1) ?? raw));
    if (column === undefined) unmatched.push(raw);
    else resolved.add(column);
  }
  return { resolved: [...resolved], unmatched };
}

/** Finds qualified columns that name another object. A declared column may contain a period. */
export function foreignQualifiedColumns(origin: string, requested: readonly string[], declared: readonly string[], caseSensitive = false): string[] {
  const key = (name: string) => normalizeColName(name, caseSensitive);
  const declaredKeys = new Set(declared.map(key));
  const originParts = splitSqlName(origin).map(key);
  return requested.filter(raw => {
    if (declaredKeys.has(key(raw))) return false;
    const qualifier = splitSqlName(raw).slice(0, -1);
    const expected = originParts.slice(originParts.length - qualifier.length);
    return qualifier.length > originParts.length || qualifier.some((part, index) => key(part) !== expected[index]);
  });
}

/** Retrieves the stored DDL for a specific node (blank lines dropped, tabs expanded). */
export function getNodeDdl(
  nodeId: string, nodeMap: Map<string, LineageNode>,
  store?: NodeSnapshotStore,
): string | undefined {
  const raw = projectObject(nodeMap.get(nodeId) ?? { id: nodeId }, store).ddl;
  return raw ? normalizeBodyScript(raw) : undefined;
}
