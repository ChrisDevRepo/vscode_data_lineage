/** Schema metrics shared by the model builder (host) and the in-webview Visualize scoping. */
import { LineageNode, SchemaInfo, createEmptySchemaInfo, isVirtual } from '../types';
import { schemaKey } from '../../utils/sql';

/** Virtual database and file references do not belong to a local schema selection. */
export function hasLocalSchema(node: Pick<LineageNode, 'externalType'>): boolean {
  return !isVirtual(node.externalType);
}

/**
 * Key of the `schema.name` of a local object, under which its parse results stand. A virtual
 * reference has none: an object of another database can repeat both names.
 */
export function localNameKey(
  node: Pick<LineageNode, 'schema' | 'name' | 'externalType'>,
  identifierCaseSensitive = false,
): string | undefined {
  return hasLocalSchema(node)
    ? schemaKey(`${node.schema}.${node.name}`, identifierCaseSensitive) : undefined;
}

/** Computes schema metrics from the resolved node list, sorted by node count. */
export function computeSchemas(nodes: LineageNode[], identifierCaseSensitive = false): SchemaInfo[] {
  const map = new Map<string, SchemaInfo>();
  for (const node of nodes) {
    if (!hasLocalSchema(node)) continue;
    const key = schemaKey(node.schema, identifierCaseSensitive);
    let info = map.get(key);
    if (!info) {
      info = createEmptySchemaInfo(node.schema);
      map.set(key, info);
    }
    info.nodeCount++;
    info.types[node.type]++;
  }
  return Array.from(map.values()).sort((a, b) => b.nodeCount - a.nodeCount);
}
