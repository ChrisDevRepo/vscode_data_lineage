/**
 * Snapshot accessors over a loaded {@link DatabaseModel} — the bare traversal graph, the id→node
 * map, and the per-node column/DDL reads.
 *
 * @remarks
 * Model-layer reads with no tool-layer dependency, so the navigation engine, the prompting layer
 * and the tools all reach them without importing across a layer boundary. Pure: no `vscode`, no
 * registry, no presentation.
 */
import Graph from 'graphology';
import type {
  ColumnDef,
  DatabaseModel,
  LineageNode,
} from '../../engine/types';
import { projectGraphNode } from '../../engine/shared/graphNodeAttributes';
import { projectObject, type NodeSnapshotStore } from '../../engine/shared/objectDetail';
import { normalizeBodyScript } from '../../utils/sql';

/**
 * Constructs a directed traversal graph from a DatabaseModel.
 *
 * @remarks
 * Independent of layout dependencies. Uses the shared graph node attributes so analysis can read
 * the same identity and display fields as the visual graph.
 */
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

/** Builds a lookup map for nodes by their ID. */
export function buildNodeMap(model: DatabaseModel): Map<string, LineageNode> {
  const m = new Map<string, LineageNode>();
  for (const n of model.nodes) m.set(n.id, n);
  return m;
}

/** Column definitions of a node, preferring the ColumnStore when available. */
export function getNodeColumns(
  nodeId: string, nodeMap: Map<string, LineageNode>,
  store?: NodeSnapshotStore,
): ColumnDef[] | undefined {
  return projectObject(nodeMap.get(nodeId) ?? { id: nodeId }, store).columns;
}

/** Retrieves the stored DDL for a specific node (blank lines dropped, tabs expanded). */
export function getNodeDdl(
  nodeId: string, nodeMap: Map<string, LineageNode>,
  store?: NodeSnapshotStore,
): string | undefined {
  const raw = projectObject(nodeMap.get(nodeId) ?? { id: nodeId }, store).ddl;
  return raw ? normalizeBodyScript(raw) : undefined;
}
