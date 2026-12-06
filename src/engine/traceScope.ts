/**
 * Pure helpers for interactive trace scope edits, keeping the webview trace UX aligned with SM
 * graph-integrity rules: the origin is an anchor, a prune takes the subtree reachable only through
 * the pruned node with it, and traversal is cycle-safe.
 */

import type Graph from 'graphology';
import type { DatabaseModel, LineageEdge, TraceState } from './types';
import { bfsFromNode } from 'graphology-traversal';
import { buildGraphologyGraph } from './graphBuilder';
import { analyzeRemoval, bfsReachable, directedScopeReachable, type NeighborSide, type RemovalSide } from './graphGuards';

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
 * Previews shared directed pruning for a visible trace node or a batch in its outer level.
 * Trace nodes have no committed AI analysis, so the trace
 * supplies no visited anchors. Surviving directed joins stop the open cut. Preview and application
 * must supply the same levels through {@link traceRemovalSides}; the origin is always protected. A
 * visible node outside the directed legs (a manually added neighbour) that this removal leaves with
 * no visible link to the origin leaves too, so the trace stays connected; one already unlinked is
 * kept.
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
  return checkTraceRemoval(graph, originNodeId, visibleNodeIds, candidateNodeId, sides, requested);
}

function checkTraceRemoval(
  graph: Graph,
  originNodeId: string | null,
  visibleNodeIds: ReadonlySet<string>,
  candidateNodeId: string,
  sides: ReadonlyArray<RemovalSide>,
  removed: ReadonlySet<string>,
): TracePruneCheck {
  if (!originNodeId || candidateNodeId === originNodeId) return { safe: false, reason: 'origin' };
  if (!visibleNodeIds.has(candidateNodeId) || !graph.hasNode(candidateNodeId)) return { safe: false, reason: 'not-visible' };
  if (!visibleNodeIds.has(originNodeId) || !graph.hasNode(originNodeId)) return { safe: false, reason: 'origin' };
  const analysis = analyzeRemoval(graph, {
    originId: originNodeId, scope: visibleNodeIds, removedBefore: new Set(),
    removedAfter: removed, currentNodeId: candidateNodeId, visited: new Set(), sides,
  });
  if (analysis.rejection) return { safe: false, reason: analysis.rejection === 'origin' ? 'origin' : 'not-visible' };
  const leaving = new Set([...removed, ...analysis.cutIds]);
  const linkedBefore = bfsReachable(graph, originNodeId, new Set(), undefined, visibleNodeIds);
  const linkedAfter = bfsReachable(graph, originNodeId, leaving, undefined, visibleNodeIds);
  const stranded = [...linkedBefore].filter(id => !leaving.has(id) && !linkedAfter.has(id));
  const arm = [...removed].filter(id => id !== candidateNodeId);
  return { safe: true, cutNodeIds: [...arm, ...analysis.cutIds, ...stranded] };
}

/** Canvas rail context for resolving a neighbor prune against the current trace scope. */
export interface TracePruneIntent {
  clickedNodeId: string;
  side: NeighborSide;
}

function reverseLeg(side: RemovalSide): RemovalSide {
  return side === 'upstream' ? 'downstream' : 'upstream';
}

/**
 * Previews the minus choices on one trace side. A branch toward the origin can be removed up to
 * the split that still supports the clicked node. The last origin-facing arm targets the clicked
 * node itself. Each choice uses the shared graph cut for its proposed removals.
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
  if (visibleNeighborIds.length === 0 || !graph.hasNode(originNodeId) || !visibleNodeIds.has(nodeId)) return choices;
  const walk = (start: string, leg: RemovalSide, removed: ReadonlySet<string>) =>
    directedScopeReachable(graph, start, leg, visibleNodeIds, removed);
  const inwardLeg = side === 'in' ? 'downstream' : 'upstream';
  const returnLeg = reverseLeg(inwardLeg);
  const beforeClicked = new Set([nodeId]);
  const withoutOrigin = new Set([originNodeId]);
  const inwardSupport = sides.includes(inwardLeg) ? walk(originNodeId, inwardLeg, beforeClicked) : new Set<string>();
  const returnSupport = sides.includes(returnLeg) ? walk(originNodeId, returnLeg, beforeClicked) : new Set<string>();
  const returnAncestors = returnSupport.size > 0 ? walk(nodeId, inwardLeg, withoutOrigin) : new Set<string>();
  const hasIndirectRoute = () => [...returnAncestors].some(id => returnSupport.has(id))
    || (inwardSupport.size > 0 && [...walk(nodeId, returnLeg, withoutOrigin)].some(id => inwardSupport.has(id)));
  const preview = (id: string) => canPruneTraceNode(graph, originNodeId, visibleNodeIds, id, sides);

  for (const neighborId of visibleNeighborIds) {
    // A direct origin edge has no arm nodes to remove while an indirect route survives.
    if (neighborId === originNodeId && hasIndirectRoute()) continue;
    const neighborCheck = preview(neighborId);
    if (neighborCheck.reason === 'origin' || neighborCheck.cutNodeIds?.includes(nodeId)) {
      if (!choices.has(nodeId)) choices.set(nodeId, preview(nodeId));
      continue;
    }
    const inward = inwardSupport.has(neighborId);
    const loop = returnSupport.has(neighborId) && returnAncestors.has(neighborId);
    if (!neighborCheck.safe || (!inward && !loop)) {
      choices.set(neighborId, neighborCheck);
      continue;
    }

    const leg = inward ? inwardLeg : returnLeg;
    const support = inward ? inwardSupport : returnSupport;
    const omittedNeighbor = new Set([neighborId]);
    const bypass = new Set([originNodeId, neighborId]);
    const protectedNodes = new Set([originNodeId]);
    // Keep every ancestor on a surviving origin-to-clicked route, even on the opposite leg.
    for (const activeLeg of sides) {
      const otherSupport = walk(originNodeId, activeLeg, omittedNeighbor);
      for (const id of walk(nodeId, reverseLeg(activeLeg), bypass)) {
        if (otherSupport.has(id)) protectedNodes.add(id);
      }
    }
    const arm = new Set([...walk(neighborId, reverseLeg(leg), beforeClicked)]
      .filter(id => support.has(id) && !protectedNodes.has(id)));
    const check = arm.size > 1
      ? checkTraceRemoval(graph, originNodeId, visibleNodeIds, neighborId, sides, arm)
      : neighborCheck;
    choices.set(neighborId, check);
  }
  return choices;
}
