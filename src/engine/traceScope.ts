/**
 * Pure helpers for interactive trace scope edits, keeping the webview trace UX aligned with SM
 * graph-integrity rules: the origin is an anchor, a prune takes the subtree reachable only through
 * the pruned node with it, and traversal is cycle-safe.
 */

import type Graph from 'graphology';
import type { DatabaseModel, LineageEdge, TraceState } from './types';
import { bfsFromNode } from 'graphology-traversal';
import { buildGraphologyGraph } from './graphBuilder';
import { analyzeRemoval, bfsReachable, type NeighborSide, type RemovalSide } from './graphGuards';

/**
 * Whether a trace mode permits manual add/prune edits: only an applied or filter-narrowed trace;
 * config, pathfinding and analysis-subset modes expose no neighbor controls.
 */
export function isEditableTraceMode(mode: TraceState['mode']): boolean {
  return mode === 'applied' || mode === 'filtered';
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

/**
 * Detects (does not apply) an in-place trace-scope edit on top of the same original BFS scope, so
 * the canvas keeps the viewport while the user adds or prunes neighbours. Fresh traces, depth
 * changes, full-model toggles, path changes and analysis scopes return `false` and use the normal
 * fit/zoom.
 */
export function isManualTraceScopeEdit(previous: TraceState, next: TraceState): boolean {
  if (!isEditableTraceMode(previous.mode) || !isEditableTraceMode(next.mode)) return false;
  if (previous.selectedNodeId !== next.selectedNodeId) return false;
  if (previous.targetNodeId !== next.targetNodeId) return false;
  if (previous.upstreamLevels !== next.upstreamLevels) return false;
  if (previous.downstreamLevels !== next.downstreamLevels) return false;
  if (previous.autoPromoted !== next.autoPromoted) return false;
  if (!sameIdSet(previous.baseNodeIds, next.baseNodeIds)) return false;
  if (!sameIdSet(previous.baseEdgeIds, next.baseEdgeIds)) return false;

  return !sameIdSet(previous.manualAddedNodeIds, next.manualAddedNodeIds)
    || !sameIdSet(previous.manualPrunedNodeIds, next.manualPrunedNodeIds);
}

/**
 * Result of validating whether a visible trace node can be pruned. A prune takes its subtree with
 * it, so only the origin and a node outside the visible scope are refused.
 */
export interface TracePruneCheck {
  /** True when the candidate is prunable; only the origin and out-of-scope nodes are refused. */
  safe: boolean;
  /** Stable reason code when pruning is rejected. */
  reason?: 'origin' | 'not-visible';
  /** Node ids that leave together with the candidate (its subtree). Present only when `safe`. */
  cutNodeIds?: string[];
}

function edgeId(source: string, target: string): string {
  return `${source}→${target}`;
}

/** Returns the model edge IDs whose endpoints are both in the node scope. */
export function collectScopeEdgeIds(
  edges: ReadonlyArray<LineageEdge>,
  nodeIds: ReadonlySet<string>,
): Set<string> {
  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
      edgeIds.add(edgeId(edge.source, edge.target));
    }
  }
  return edgeIds;
}

/**
 * Applies manual add/prune sets to an original BFS trace scope; returns visible node IDs and
 * connecting edge IDs.
 */
export function buildVisibleTraceScope(
  baseNodeIds: ReadonlySet<string>,
  manualAddedNodeIds: ReadonlySet<string>,
  manualPrunedNodeIds: ReadonlySet<string>,
  edges: ReadonlyArray<LineageEdge>,
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>(baseNodeIds);
  for (const id of manualAddedNodeIds) nodeIds.add(id);
  for (const id of manualPrunedNodeIds) nodeIds.delete(id);
  return { nodeIds, edgeIds: collectScopeEdgeIds(edges, nodeIds) };
}

/**
 * Builds the traversal graph for a trace scope from the full model (edges leaving the scope are
 * dropped). Mirrors the scope graph `applyTraceToFlow` builds when synthesis runs, so focus and
 * path operations see the same membership on every trace.
 */
export function buildTraceScopeGraph(model: DatabaseModel, nodeIds: ReadonlySet<string>): Graph {
  return buildGraphologyGraph({
    ...model,
    nodes: model.nodes.filter((n) => nodeIds.has(n.id)),
    edges: model.edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target)),
  });
}

/**
 * Unions every origin↔target connecting path for a route set. A route is every node on some
 * directed path between origin and target (descendants of the source intersected with ancestors of
 * the sink, both from `bfsFromNode`, neither walk passing through the other endpoint) plus the
 * edges inside that set, so both branches of a diamond are kept and a cycle through an endpoint is
 * not. Each target is tried downstream first, then upstream. Returns null when the origin is
 * unknown or any target is unreachable: all-or-nothing, never a partial union.
 *
 * @param targetIds - Route end node ids; the origin itself is skipped.
 */
export function unionConnectingPaths(
  graph: Graph,
  originId: string,
  targetIds: ReadonlyArray<string>,
): { nodeIds: Set<string>; edgeIds: Set<string> } | null {
  if (!graph.hasNode(originId)) return null;
  const nodeIds = new Set<string>([originId]);
  const edgeIds = new Set<string>();
  for (const targetId of targetIds) {
    if (targetId === originId) continue;
    if (!graph.hasNode(targetId)) return null;
    const route = pathsBetween(graph, originId, targetId) ?? pathsBetween(graph, targetId, originId);
    if (!route) return null;
    for (const id of route.nodeIds) nodeIds.add(id);
    for (const id of route.edgeIds) edgeIds.add(id);
  }
  return { nodeIds, edgeIds };
}

function pathsBetween(graph: Graph, sourceId: string, sinkId: string): { nodeIds: Set<string>; edgeIds: Set<string> } | null {
  const fromSource = reachable(graph, sourceId, 'outbound', sinkId);
  if (!fromSource.has(sinkId)) return null;
  const toSink = reachable(graph, sinkId, 'inbound', sourceId);
  const nodeIds = new Set([...fromSource].filter((id) => toSink.has(id)));
  const edgeIds = new Set<string>();
  for (const id of nodeIds) {
    if (id === sinkId) continue;
    graph.forEachOutEdge(id, (edge, _attrs, _source, target) => {
      if (target !== sourceId && nodeIds.has(target)) edgeIds.add(edge);
    });
  }
  return { nodeIds, edgeIds };
}

/** Nodes reachable from `startId` in `mode`, never expanding past `stopId`. */
function reachable(
  graph: Graph,
  startId: string,
  mode: 'inbound' | 'outbound',
  stopId: string,
  scope?: ReadonlySet<string>,
): Set<string> {
  const seen = new Set<string>();
  bfsFromNode(graph, startId, (id) => {
    if (scope && !scope.has(id)) return true;
    seen.add(id);
    return id === stopId;
  }, { mode });
  return seen;
}

/** The fixed pruning legs from the trace's effective open levels; zero-depth sides stay closed. */
export function traceRemovalSides(upstreamLevels: number, downstreamLevels: number): RemovalSide[] {
  const sides: RemovalSide[] = [];
  if (upstreamLevels > 0) sides.push('upstream');
  if (downstreamLevels > 0) sides.push('downstream');
  return sides;
}

/**
 * Previews the shared directed self-prune policy for one visible trace node. The clicked node is
 * the self-prune candidate; other visible nodes have no committed AI analysis, so the trace
 * supplies no visited anchors. Surviving directed joins stop the open cut. Preview and application
 * must supply the same levels through {@link traceRemovalSides}; the origin is always protected. A
 * visible node outside the directed legs (a manually added neighbour) that this removal leaves with
 * no visible link to the origin leaves too, so the trace stays connected; one already unlinked is
 * kept.
 *
 * @param graph - Full directed model graph; traversal is restricted to the visible scope.
 * @param visibleNodeIds - Current scope, including manually added nodes.
 * @param sides - Open direction legs from the trace levels.
 * @returns Prune verdict and exclusive open nodes that leave with the clicked node.
 */
export function canPruneTraceNode(
  graph: Graph,
  originNodeId: string | null,
  visibleNodeIds: ReadonlySet<string>,
  candidateNodeId: string,
  sides: ReadonlyArray<RemovalSide>,
): TracePruneCheck {
  if (!originNodeId || candidateNodeId === originNodeId) return { safe: false, reason: 'origin' };
  if (!visibleNodeIds.has(candidateNodeId) || !graph.hasNode(candidateNodeId)) return { safe: false, reason: 'not-visible' };
  if (!visibleNodeIds.has(originNodeId) || !graph.hasNode(originNodeId)) return { safe: false, reason: 'origin' };
  const analysis = analyzeRemoval(graph, {
    originId: originNodeId, scope: visibleNodeIds, removedBefore: new Set(),
    removedAfter: new Set([candidateNodeId]), currentNodeId: candidateNodeId, visited: new Set(), sides,
  });
  if (analysis.rejection) return { safe: false, reason: analysis.rejection === 'origin' ? 'origin' : 'not-visible' };
  const leaving = new Set([candidateNodeId, ...analysis.cutIds]);
  const linkedBefore = bfsReachable(graph, originNodeId, new Set(), undefined, visibleNodeIds);
  const linkedAfter = bfsReachable(graph, originNodeId, leaving, undefined, visibleNodeIds);
  const stranded = [...linkedBefore].filter(id => !leaving.has(id) && !linkedAfter.has(id));
  return { safe: true, cutNodeIds: [...analysis.cutIds, ...stranded] };
}

/**
 * Previews a node's minus choices on one trace side. A visible neighbor with an origin route
 * toward the clicked node targets the clicked node itself, including a return edge to an
 * earlier part of that route. A manually added connector whose removal would take the clicked
 * node with it also targets the clicked node.
 */
export function traceSidePruneChoices(
  graph: Graph,
  originNodeId: string,
  visibleNodeIds: ReadonlySet<string>,
  nodeId: string,
  side: NeighborSide,
  visibleNeighborIds: readonly string[],
  sides: ReadonlyArray<RemovalSide>,
): ReadonlyMap<string, TracePruneCheck> {
  const choices = new Map<string, TracePruneCheck>();
  if (visibleNeighborIds.length === 0 || !graph.hasNode(originNodeId)) return choices;
  const originLeg = side === 'in' ? 'outbound' : 'inbound';
  const returnLeg = side === 'in' ? 'inbound' : 'outbound';
  const towardOrigin = reachable(graph, originNodeId, originLeg, nodeId, visibleNodeIds);
  const returnLegSupport = reachable(graph, originNodeId, returnLeg, nodeId, visibleNodeIds);
  const returnLegAncestors = reachable(graph, nodeId, originLeg, originNodeId, visibleNodeIds);
  const preview = (id: string) => canPruneTraceNode(graph, originNodeId, visibleNodeIds, id, sides);

  for (const neighborId of visibleNeighborIds) {
    const loopsBack = returnLegSupport.has(neighborId) && returnLegAncestors.has(neighborId);
    const neighborCheck = towardOrigin.has(neighborId) || loopsBack ? undefined : preview(neighborId);
    if (!neighborCheck || neighborCheck.cutNodeIds?.includes(nodeId)) {
      if (!choices.has(nodeId)) choices.set(nodeId, preview(nodeId));
      continue;
    }
    choices.set(neighborId, neighborCheck);
  }
  return choices;
}
