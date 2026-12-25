import type { DatabaseModel } from './types';
import { groupByWeaklyConnected } from './unionFind';
import { hasLocalSchema } from './shared/modelSchemas';
import { addRawSchemaEdge, collapseRawSchemaEdges } from './schemaEdgeHelpers';

/**
 * Aggregated relation between two schemas. Direction follows the object-level edge convention
 * (`source` is depended upon, `target` is the dependent).
 */
interface SchemaInterEdge {
  /** Lexicographically first when bidirectional. */
  source: string;
  target: string;
  count: number;
  reverseCount: number;
  totalCount: number;
  bidirectional: boolean;
}

interface SchemaComponent {
  schemas: string[];
  /** Single schema with no inter-schema edge. */
  isolated: boolean;
}

/**
 * Filter-independent schema-level quotient of the full model. Every schema is present regardless
 * of the GUI filter, so the debug dump shows which schema bridges which.
 */
export interface ModelConnectivity {
  schemaObjectCounts: Array<{ schema: string; objectCount: number }>;
  interSchemaEdges: SchemaInterEdge[];
  components: SchemaComponent[];
  isolatedSchemas: string[];
}

/** Computes the schema-level connectivity of the entire model. */
export function summarizeModelConnectivity(model: DatabaseModel): ModelConnectivity {
  const schemaUniverse = new Set<string>();
  const objectCounts = new Map<string, number>();
  const nodeSchema = new Map<string, string>();

  for (const s of model.schemas) {
    if (s.name) schemaUniverse.add(s.name);
  }
  for (const node of model.nodes.filter(hasLocalSchema)) {
    nodeSchema.set(node.id, node.schema);
    if (!node.schema) continue;
    schemaUniverse.add(node.schema);
    objectCounts.set(node.schema, (objectCounts.get(node.schema) ?? 0) + 1);
  }

  const rawEdges = new Map<string, number>();
  for (const edge of model.edges) {
    const src = nodeSchema.get(edge.source);
    const tgt = nodeSchema.get(edge.target);
    if (!src || !tgt || src === tgt) continue;
    addRawSchemaEdge(rawEdges, src, tgt);
  }

  const interSchemaEdges: SchemaInterEdge[] = collapseRawSchemaEdges(rawEdges).map((e) => ({
    source: e.sourceSchema, target: e.targetSchema, count: e.count, reverseCount: e.reverseCount, totalCount: e.totalCount, bidirectional: e.bidirectional,
  }));
  interSchemaEdges.sort((x, y) => x.source.localeCompare(y.source) || x.target.localeCompare(y.target));

  const components: SchemaComponent[] = groupByWeaklyConnected(
    [...schemaUniverse],
    interSchemaEdges.map((e) => [e.source, e.target] as const),
    (schema) => schema,
  ).map((schemas) => ({ schemas, isolated: schemas.length === 1 }));

  const isolatedSchemas = components.filter((c) => c.isolated).map((c) => c.schemas[0]).sort((a, b) => a.localeCompare(b));

  const schemaObjectCounts = [...schemaUniverse]
    .sort((a, b) => a.localeCompare(b))
    .map((schema) => ({ schema, objectCount: objectCounts.get(schema) ?? 0 }));

  return { schemaObjectCounts, interSchemaEdges, components, isolatedSchemas };
}

/** Formats the `MODEL CONNECTIVITY` debug-dump block: indented, no trailing newline. */
export function formatModelConnectivity(conn: ModelConnectivity): string {
  const lines: string[] = [];
  const countsBySchema = new Map(conn.schemaObjectCounts.map((s) => [s.schema, s.objectCount]));
  lines.push(`  Components: ${conn.components.length}`);
  conn.components.forEach((c, i) => {
    const members = c.schemas.map((s) => `${s} (${countsBySchema.get(s) ?? 0})`).join(', ');
    const tag = c.isolated ? ' — ISOLATED (no inter-schema edges)' : '';
    lines.push(`  [${i + 1}] ${members}${tag}`);
    const schemaSet = new Set(c.schemas);
    const inside = conn.interSchemaEdges.filter((e) => schemaSet.has(e.source) && schemaSet.has(e.target));
    for (const e of inside) {
      const arrow = e.bidirectional ? `↔ (${e.count}/${e.reverseCount})` : `→ (${e.count})`;
      lines.push(`        ${e.source} ${arrow} ${e.target}`);
    }
  });
  if (conn.isolatedSchemas.length > 0) {
    lines.push(`  Schemas with no inter-schema edge: ${conn.isolatedSchemas.join(', ')}`);
  }
  return lines.join('\n');
}
