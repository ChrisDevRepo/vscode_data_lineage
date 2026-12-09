import type { LineageNode } from '../types';

/** Identity, display fields and flags carried by a traversal node. */
export type GraphNodeAttributes = ReturnType<typeof projectGraphNode>;

/** Projects model metadata to the fields that navigation and graph rendering read. */
export function projectGraphNode({
  id, schema, name, fullName, type, externalType, externalUrl, externalDatabase,
  hasDdl, hasColumns, definitionUnreadable,
}: LineageNode) {
  return {
    id, schema, name, fullName, type,
    ...(externalType !== undefined && { externalType }),
    ...(externalUrl !== undefined && { externalUrl }),
    ...(externalDatabase !== undefined && { externalDatabase }),
    ...(hasDdl !== undefined && { hasDdl }),
    ...(hasColumns !== undefined && { hasColumns }),
    ...(definitionUnreadable !== undefined && { definitionUnreadable }),
  };
}
