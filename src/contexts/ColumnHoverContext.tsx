import { createContext, useContext, type ReactNode } from 'react';

/**
 * Column-view thread read by row renderers outside React Flow node data. Hover stays out of
 * `ColumnTraceNodeData`: rebuilding node objects on each pointer move makes React Flow re-measure
 * in a loop.
 */
export interface ColumnHoverState {
  /** Row keys from `columnRowKey` on the active thread; null when nothing is lit. Pin wins over
  * hover. */
  hoveredPath: ReadonlySet<string> | null;
  /** Reports a row hover or focus enter with its column name, and a leave with `null`. */
  onColumnHover: (nodeId: string, column: string | null) => void;
  /** Reports a row click; the same row again clears the pin. */
  onColumnSelect: (nodeId: string, column: string) => void;
  /** `columnRowKey` of the clicked row, which the path cannot identify; null for a hover-only
  * preview and for the direct lineage lit on opening. */
  pinnedRow: string | null;
}

const ColumnHoverContext = createContext<ColumnHoverState>({
  hoveredPath: null,
  onColumnHover: () => {},
  onColumnSelect: () => {},
  pinnedRow: null,
});

/** Publishes the column-view thread to the node renderers below it. */
export const ColumnHoverProvider = ({ value, children }: { value: ColumnHoverState; children: ReactNode }) => (
  <ColumnHoverContext.Provider value={value}>{children}</ColumnHoverContext.Provider>
);

/** Reads the column-view thread; outside a provider, an empty thread and no-op reporters. */
export const useColumnHover = () => useContext(ColumnHoverContext);
