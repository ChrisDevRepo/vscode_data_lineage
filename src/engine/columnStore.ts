/**
 * Extension-host store for column metadata and DDL. Keeps heavy metadata off the webview model;
 * serves the Detail panel, AI tools and DDL search on demand.
 */

import type { ColumnDef, DatabaseModel } from './types';

/** Built once per model load and cleared on reload to prevent memory leaks. */
export class ColumnStore {
  /** Ordered by source ordinal position. */
  private readonly cols = new Map<string, ColumnDef[]>();

  private readonly ddl = new Map<string, string>();

  /** Stores columns for a node id (e.g. `schema.object`). */
  setColumns(nodeId: string, columns: ColumnDef[]): void {
    this.cols.set(nodeId, columns);
  }

  /** Returns the ordered columns, or `undefined` if the node is not stored. */
  getColumns(nodeId: string): ColumnDef[] | undefined {
    return this.cols.get(nodeId);
  }

  /** Stores the raw DDL (bodyScript) for a node. */
  setDdl(nodeId: string, body: string): void {
    this.ddl.set(nodeId, body);
  }

  /** Returns the raw DDL, or `undefined` if not stored. */
  getDdl(nodeId: string): string | undefined {
    return this.ddl.get(nodeId);
  }

  /** Releases both maps; call on model reload or extension shutdown. */
  clear(): void {
    this.cols.clear();
    this.ddl.clear();
  }
}

/** Transfers heavy metadata (columns, DDL) from nodes into the ColumnStore. */
export function populateColumnStore(model: DatabaseModel, store: ColumnStore): void {
  for (const node of model.nodes) {
    if (node.columns && node.columns.length > 0) {
      store.setColumns(node.id, node.columns);
      node.hasColumns = true;
    }
    if (node.bodyScript) {
      store.setDdl(node.id, node.bodyScript);
      node.hasDdl = true;
    }
  }
}
