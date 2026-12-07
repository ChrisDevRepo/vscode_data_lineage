import type { LineageNode } from '../engine/types';

/** Which layout the detail panel shows for a node. */
export type DetailLayout = 'table' | 'tabs' | 'columns' | 'body';

/** Routes a node to its detail layout: tables and externals show columns; other objects with columns show them (beside the body script when there is one). */
export function detailLayout(node: Pick<LineageNode, 'type' | 'columns' | 'bodyScript'>): DetailLayout {
  if (node.type === 'table' || node.type === 'external') return 'table';
  if (!node.columns?.length) return 'body';
  return node.bodyScript ? 'tabs' : 'columns';
}
