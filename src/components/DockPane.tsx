import type { KeyboardEvent, ReactNode } from 'react';
import { usePaneDock, usePaneFrames } from '../contexts/PaneDockContext';
import type { PaneId } from '../ui/paneLayout';
import { ResizeHandle } from './ResizeHandle';

interface DockPaneProps {
  pane: PaneId;
  label: string;
  /** Name of the resize handle. */
  resizeLabel: string;
  /** The edge that faces the graph and carries the handle. Defaults to the left one. */
  edge?: 'left' | 'right' | 'top';
  className: string;
  children: ReactNode;
}

/** Frame of a docked pane: its size, its handle and Escape. Collapsed, it stays mounted. */
export function DockPane({ pane, label, resizeLabel, edge = 'left', className, children }: DockPaneProps) {
  const { boxes, elementId, touchPane, resizePane } = usePaneFrames();
  const { collapsePane } = usePaneDock();
  const box = boxes[pane];
  const markUsed = () => touchPane(pane);

  function handleKeyDown(e: KeyboardEvent<HTMLElement>): void {
    // React bubbles keys from portals through the pane even when the popup lives outside it.
    if (e.key !== 'Escape' || e.defaultPrevented || !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.stopPropagation();
    collapsePane(pane);
  }

  return (
    <aside
      id={elementId(pane)}
      className={`ln-dock-pane ${className}`}
      hidden={!box}
      style={{ [edge === 'top' ? 'height' : 'width']: box?.size }}
      aria-label={label}
      onKeyDown={handleKeyDown}
      onFocusCapture={markUsed}
      onPointerDownCapture={markUsed}
    >
      {box && (
        <ResizeHandle
          label={resizeLabel}
          edge={edge}
          box={box}
          onResize={(size, done) => resizePane(pane, size, done)}
        />
      )}
      {children}
    </aside>
  );
}
