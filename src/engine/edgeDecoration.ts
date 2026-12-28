import type { Edge as FlowEdge } from '@xyflow/react';
import { LIT_CLASS_NAME, pruneStaleEntries, sameKey } from './nodeDecoration';

/** One edge id's last decoration, kept with the source object that produced it. */
interface EdgeCacheEntry {
  source: FlowEdge;
  key: readonly unknown[];
  result: FlowEdge;
}

/** Retains the decorated edge produced for each id across renders. */
type EdgeDecorationCache = Map<string, EdgeCacheEntry>;

/** Rendered edge count up to which edges keep their full color and width. */
const SPARSE_EDGE_COUNT = 100;
/** Rendered edge count from which edges sit at the theme's floor color strength and width. */
const DENSE_EDGE_COUNT = 2000;
/** Density step; rounding keeps one trimmed or added edge from repainting every edge. */
const DENSITY_STEP = 0.05;

/**
 * Edge density in [0, 1], log-linear between {@link SPARSE_EDGE_COUNT} and
 * {@link DENSE_EDGE_COUNT}. The canvas exposes it as `--ln-edge-density`; `src/index.css` fades
 * and thins edges by it so dense graphs read as density rather than solid ink.
 */
export function edgeDensity(edgeCount: number): number {
  if (edgeCount <= SPARSE_EDGE_COUNT) return 0;
  if (edgeCount >= DENSE_EDGE_COUNT) return 1;
  const density = Math.log(edgeCount / SPARSE_EDGE_COUNT) / Math.log(DENSE_EDGE_COUNT / SPARSE_EDGE_COUNT);
  return Number((Math.round(density / DENSITY_STEP) * DENSITY_STEP).toFixed(2));
}

/** Retention map {@link decorateFlowEdges} reuses across renders. */
export function createEdgeDecorationCache(): EdgeDecorationCache {
  return new Map();
}

/**
 * Click-selection styling for edges, mirroring {@link decorateFlowNodes}. Lit and dimmed looks are
 * CSS rules (`src/index.css`) reading `--ln-edge-w`; an edge keeps its object identity unless its
 * own connectedness changes.
 *
 * @param connectedTo - Node whose incident edges are lit; null/undefined when nothing is focused.
 * @param litAnimated - Whether a lit edge animates, already resolved from config and the rendered
 *   edge count.
 * @param cache - Retention map from {@link createEdgeDecorationCache}, mutated in place.
 * @param routeEdgeIds - `source→target` keys of a lit route; when given, only route edges are lit
 *   (either direction, matching bidirectional-edge aliasing) instead of every incident edge.
 */
export function decorateFlowEdges(
  edges: readonly FlowEdge[],
  connectedTo: string | null | undefined,
  litAnimated: boolean,
  cache: EdgeDecorationCache,
  routeEdgeIds?: ReadonlySet<string>,
): FlowEdge[] {
  const present = new Set<string>();
  const decorated = edges.map((edge) => {
    present.add(edge.id);
    const connected = routeEdgeIds
      ? routeEdgeIds.has(`${edge.source}→${edge.target}`) || routeEdgeIds.has(`${edge.target}→${edge.source}`)
      : !!connectedTo && (edge.source === connectedTo || edge.target === connectedTo);
    const key = [connected, connected && litAnimated] as const;
    const cached = cache.get(edge.id);
    if (cached && cached.source === edge && sameKey(cached.key, key)) {
      return cached.result;
    }
    const result: FlowEdge = connected
      ? { ...edge, className: LIT_CLASS_NAME, animated: litAnimated }
      : edge;
    cache.set(edge.id, { source: edge, key, result });
    return result;
  });
  pruneStaleEntries(cache, present);
  return decorated;
}
