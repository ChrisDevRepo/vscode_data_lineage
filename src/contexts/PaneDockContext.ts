import { createContext, useContext, type ReactNode } from 'react';
import type { PaneBoxes, PaneId, ReportPosition } from '../ui/paneLayout';

/** A pane the host adds to the dock, for example the source of the selected object. @public */
export interface HostPane {
  /** Text of the tab and accessible name of the pane. */
  name: string;
  /** Stays mounted while the pane is collapsed. */
  content: ReactNode;
  open: boolean;
  /** The user opened or collapsed the pane, or it gave way to the graph or to another pane. */
  onOpenChange: (open: boolean) => void;
}

/** What the canvas tells the dock and reads from it. Unchanged while a pane is resized. */
export interface PaneDock {
  reportOpen: boolean;
  reportPosition: ReportPosition;
  /** Names the report on its tab; `undefined` removes the tab and closes the pane. */
  setReportTitle: (title: string | undefined) => void;
  setReportPosition: (position: ReportPosition) => void;
  setPaneOpen: (pane: PaneId, open: boolean) => void;
  /** Collapses a pane from inside it: the focus goes to its tab. */
  collapsePane: (pane: PaneId) => void;
}

/** What a pane needs to draw itself. Changes with every step of a resize. */
export interface PaneFrames {
  boxes: PaneBoxes;
  hostPane?: HostPane;
  /** The tabs of all panes, drawn on the graph at its right edge. */
  tabs?: ReactNode;
  elementId: (pane: PaneId) => string;
  touchPane: (pane: PaneId) => void;
  /** Sizes a pane; `done` ends the resize and keeps the size for the next session. */
  resizePane: (pane: PaneId, size: number, done: boolean) => void;
  /** Reports the height that the graph shares with a report docked at the bottom. */
  setRegionHeight: (height: number) => void;
}

export const PaneDockContext = createContext<PaneDock | null>(null);
export const PaneFramesContext = createContext<PaneFrames | null>(null);

function required<T>(value: T | null): T {
  if (!value) throw new Error('A pane needs the ChatDock around it.');
  return value;
}

export const usePaneDock = (): PaneDock => required(useContext(PaneDockContext));
export const usePaneFrames = (): PaneFrames => required(useContext(PaneFramesContext));
