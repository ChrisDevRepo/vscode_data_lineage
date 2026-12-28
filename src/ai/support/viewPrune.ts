/** Pure prune helper for `present_result`. */

/**
 * Removes listed nodes and every edge touching one. Edges are deliberately not reconnected across
 * pruned nodes: that would invent edges between unrelated siblings of a shared hub.
 */
export function prunePreserveOnly(
  nodeIds: ReadonlyArray<string>,
  edges: ReadonlyArray<[string, string, string]>,
  pruneIds: ReadonlyArray<string>,
): { nodeIds: string[]; edges: [string, string, string][] } {
  const pruneSet = new Set(pruneIds);
  return {
    nodeIds: nodeIds.filter(id => !pruneSet.has(id)),
    edges: edges.filter(([src, tgt]) => !pruneSet.has(src) && !pruneSet.has(tgt)),
  };
}
