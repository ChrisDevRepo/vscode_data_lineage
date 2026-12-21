/**
 * Shared by `schemaProjection` (webview) and `schemaAdjacency` (host) so the bidirectional-collapse
 * rules cannot drift.
 */

/** Separator that cannot appear in schema names, for composite edge keys. */
const SCHEMA_EDGE_KEY_SEPARATOR = '\u0000';

/** Aggregated schema-to-schema dependency edge; antiparallel pairs merge into one edge. */
export interface CollapsedSchemaEdge {
  /** Source schema (lexicographically first when bidirectional). */
  sourceSchema: string;
  targetSchema: string;
  count: number;
  reverseCount: number;
  totalCount: number;
  bidirectional: boolean;
}

/** Returns the pair sorted lexicographically ascending. */
function orderedSchemas(a: string, b: string): [string, string] {
  return a.localeCompare(b) <= 0 ? [a, b] : [b, a];
}

/** Builds the directed composite key for a schema pair. */
function schemaEdgeKey(sourceSchema: string, targetSchema: string): string {
  return `${sourceSchema}${SCHEMA_EDGE_KEY_SEPARATOR}${targetSchema}`;
}

/** Increments the directed schema→schema edge count in the raw aggregation map. */
export function addRawSchemaEdge(rawEdges: Map<string, number>, sourceSchema: string, targetSchema: string): void {
  const key = schemaEdgeKey(sourceSchema, targetSchema);
  rawEdges.set(key, (rawEdges.get(key) ?? 0) + 1);
}

/**
 * Collapses raw directed counts (keyed by {@link schemaEdgeKey}) into edges, merging antiparallel
 * pairs. Output follows sorted-key order.
 */
export function collapseRawSchemaEdges(rawEdges: ReadonlyMap<string, number>): CollapsedSchemaEdge[] {
  const consumed = new Set<string>();
  const edges: CollapsedSchemaEdge[] = [];

  for (const key of [...rawEdges.keys()].sort((a, b) => a.localeCompare(b))) {
    if (consumed.has(key)) continue;
    const [sourceSchema, targetSchema] = key.split(SCHEMA_EDGE_KEY_SEPARATOR);
    const reverseKey = schemaEdgeKey(targetSchema, sourceSchema);
    const reverseCount = rawEdges.get(reverseKey);

    if (reverseCount !== undefined) {
      const [source, target] = orderedSchemas(sourceSchema, targetSchema);
      const forwardKey = schemaEdgeKey(source, target);
      const backwardKey = schemaEdgeKey(target, source);
      const count = rawEdges.get(forwardKey) ?? 0;
      const reverse = rawEdges.get(backwardKey) ?? 0;
      consumed.add(forwardKey);
      consumed.add(backwardKey);
      edges.push({
        sourceSchema: source,
        targetSchema: target,
        count,
        reverseCount: reverse,
        totalCount: count + reverse,
        bidirectional: true,
      });
      continue;
    }

    consumed.add(key);
    const count = rawEdges.get(key)!;
    edges.push({
      sourceSchema,
      targetSchema,
      count,
      reverseCount: 0,
      totalCount: count,
      bidirectional: false,
    });
  }

  return edges;
}
