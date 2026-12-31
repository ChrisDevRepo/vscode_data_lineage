/**
 * Pure helpers for interactive trace edits. The origin is an anchor, a prune takes the subtree
 * reachable only through the pruned node, and traversal is cycle-safe.
 */

import type Graph from 'graphology';
import type { DatabaseModel, LineageEdge, TraceState } from './types';
import { restrictToNodes } from './shared/modelFilters';
import { bfsFromNode } from 'graphology-traversal';
import { buildGraphologyGraph } from './graphBuilder';
import { analyzeRemoval, bfsReachable, directedScopeReachable, type RemovalSide } from './graphGuards';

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
 * True for an in-place add/prune on the same original BFS scope, so the canvas keeps its viewport.
 * Any other change (new trace, depth, path, analysis) returns false and refits.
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
 * Scope graph built the same way `applyTraceToFlow` builds it, so focus and path see the same
 * membership.
 */
export function buildTraceScopeGraph(model: DatabaseModel, nodeIds: ReadonlySet<string>): Graph {
  return buildGraphologyGraph(restrictToNodes(model, nodeIds));
}

/** A selectable route in the trace navigator. Reciprocal objects have a route on each side. */
export interface TraceRouteTarget {
  nodeId: string;
  side: 'up' | 'down';
}

/**
 * Unions the origin↔target paths for a route set: nodes on some directed path (both branches of a
 * diamond kept, cycles through an endpoint excluded). Returns null if the origin is unknown or any
 * target is unreachable; all-or-nothing.
 *
 * @param targets - A tree target fixes the route direction. An unqualified ID tries both directions.
 */
export function unionConnectingPaths(
  graph: Graph,
  originId: string,
  targets: ReadonlyArray<string | TraceRouteTarget>,
): { nodeIds: Set<string>; edgeIds: Set<string> } | null {
  if (!graph.hasNode(originId)) return null;
  const nodeIds = new Set<string>([originId]);
  const edgeIds = new Set<string>();
  for (const target of targets) {
    const targetId = typeof target === 'string' ? target : target.nodeId;
    if (targetId === originId) continue;
    if (!graph.hasNode(targetId)) return null;
    const side = typeof target === 'string' ? undefined : target.side;
    let route = side === 'up' ? pathsBetween(graph, targetId, originId) : pathsBetween(graph, originId, targetId);
    if (!route && !side) route = pathsBetween(graph, targetId, originId);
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
): Set<string> {
  const seen = new Set<string>();
  bfsFromNode(graph, startId, (id) => {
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
 * Previews the shared directed prune for a visible trace node or its outer-level batch. Trace nodes
 * have no committed AI analysis, so there are no visited anchors. Preview and apply must pass the
 * same {@link traceRemovalSides}. A manually added neighbour left with no visible link to the
 * origin leaves too; one already unlinked stays.
 *
 * @param graph - Full directed model graph; traversal is restricted to the visible scope.
 * @param visibleNodeIds - Current scope, including manually added nodes.
 * @param sides - Open direction legs from the trace levels.
 * @param requested - Entire level for an atomic edit, including the primary candidate.
 * @returns Prune verdict and exclusive open nodes that leave with the clicked node.
 */
export function canPruneTraceNode(
  graph: Graph,
  originNodeId: string | null,
  visibleNodeIds: ReadonlySet<string>,
  candidateNodeId: string,
  sides: ReadonlyArray<RemovalSide>,
  requested: ReadonlySet<string> = new Set([candidateNodeId]),
): TracePruneCheck {
  if (!originNodeId || candidateNodeId === originNodeId) return { safe: false, reason: 'origin' };
  if (!visibleNodeIds.has(candidateNodeId) || !graph.hasNode(candidateNodeId)) return { safe: false, reason: 'not-visible' };
  if (!visibleNodeIds.has(originNodeId) || !graph.hasNode(originNodeId)) return { safe: false, reason: 'origin' };
  const analysis = analyzeRemoval(graph, {
    originId: originNodeId, scope: visibleNodeIds, removedBefore: new Set(),
    removedAfter: requested, currentNodeId: candidateNodeId, visited: new Set(), sides,
  });
  if (analysis.rejection) return { safe: false, reason: analysis.rejection === 'origin' ? 'origin' : 'not-visible' };
  const leaving = new Set([...requested, ...analysis.cutIds]);
  const linkedBefore = bfsReachable(graph, originNodeId, new Set(), undefined, visibleNodeIds);
  const linkedAfter = bfsReachable(graph, originNodeId, leaving, undefined, visibleNodeIds);
  const stranded = [...linkedBefore].filter(id => !leaving.has(id) && !linkedAfter.has(id));
  const arm = [...requested].filter(id => id !== candidateNodeId);
  return { safe: true, cutNodeIds: [...arm, ...analysis.cutIds, ...stranded] };
}

/**
 * Previews the minus choices on one trace side. A neighbor on a route between the origin and the
 * clicked node (or the origin itself), or whose removal would take the clicked node, offers the
 * clicked node, whether one route or several; any other neighbor offers itself. Each choice uses
 * the shared graph cut. An origin or clicked node the graph lacks offers no choice.
 */
export function traceSidePruneChoices(
  graph: Graph,
  originNodeId: string,
  visibleNodeIds: ReadonlySet<string>,
  nodeId: string,
  visibleNeighborIds: readonly string[],
  sides: ReadonlyArray<RemovalSide>,
): ReadonlyMap<string, TracePruneCheck> {
  if (!graph.hasNode(originNodeId) || !graph.hasNode(nodeId)) return new Map();
  const toOrigin = new Set([originNodeId]);
  for (const leg of sides) {
    const fromOrigin = directedScopeReachable(graph, originNodeId, leg, visibleNodeIds, new Set([nodeId]));
    const backLeg = leg === 'upstream' ? 'downstream' : 'upstream';
    for (const id of directedScopeReachable(graph, nodeId, backLeg, visibleNodeIds, new Set([originNodeId]))) {
      if (fromOrigin.has(id)) toOrigin.add(id);
    }
  }
  const preview = (id: string) => canPruneTraceNode(graph, originNodeId, visibleNodeIds, id, sides);
  const choices = new Map<string, TracePruneCheck>();
  for (const neighborId of visibleNeighborIds) {
    const away = toOrigin.has(neighborId) ? undefined : preview(neighborId);
    if (away && !away.cutNodeIds?.includes(nodeId)) choices.set(neighborId, away);
    else if (!choices.has(nodeId)) choices.set(nodeId, preview(nodeId));
  }
  return choices;
}
