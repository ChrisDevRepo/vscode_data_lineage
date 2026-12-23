import { splitSqlName, stripBrackets } from '../../utils/sql';
import type { CustomNodeData, LineageNode } from '../types';

/** Identity, display fields and flags carried by a traversal node. */
export type GraphNodeAttributes = ReturnType<typeof projectGraphNode>;

/** Projects model metadata to the fields that navigation and graph rendering read. */
export function projectGraphNode({
  id, schema, name, fullName, type, externalType, externalUrl, externalDatabase,
  hasDdl, hasColumns, definitionUnreadable, unsupported, notLoaded,
}: LineageNode) {
  return {
    id, schema, name, fullName, type,
    ...(externalType !== undefined && { externalType }),
    ...(externalUrl !== undefined && { externalUrl }),
    ...(externalDatabase !== undefined && { externalDatabase }),
    ...(hasDdl !== undefined && { hasDdl }),
    ...(hasColumns !== undefined && { hasColumns }),
    ...(definitionUnreadable !== undefined && { definitionUnreadable }),
    ...(unsupported !== undefined && { unsupported }),
    ...(notLoaded !== undefined && { notLoaded }),
  };
}

/** Older saved models may already include the remote schema in the object label. */
export function databaseObjectLabel(schema: string, name: string, fullName?: string): string {
  if (!schema) return name;
  if (name.startsWith(schema + '.')) {
    const parts = fullName ? splitSqlName(fullName) : [];
    if (parts.length < 3 || stripBrackets(parts[parts.length - 1]).toLowerCase() !== name.toLowerCase()) return name;
  }
  return `${schema}.${name}`;
}

/** Graph card caption, including the schema for a cross-database object. */
export function graphObjectLabel(data: Pick<CustomNodeData, 'externalType' | 'schema' | 'label' | 'fullName'>): string {
  return data.externalType === 'db' ? databaseObjectLabel(data.schema, data.label, data.fullName) : data.label;
}
