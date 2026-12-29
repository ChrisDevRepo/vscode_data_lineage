import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { PaneBox } from '../ui/paneLayout';

const KEY_STEP = 24;

/** The inner edge of a pane: how the pointer moves along it and which key moves it outward. */
const EDGES = {
  left: { axis: 'clientX', outward: -1, grow: 'ArrowLeft', shrink: 'ArrowRight', orientation: 'vertical' },
  right: { axis: 'clientX', outward: 1, grow: 'ArrowRight', shrink: 'ArrowLeft', orientation: 'vertical' },
  top: { axis: 'clientY', outward: -1, grow: 'ArrowUp', shrink: 'ArrowDown', orientation: 'horizontal' },
} as const;

interface ResizeHandleProps {
  label: string;
  /** The edge of the pane that faces the graph. */
  edge: keyof typeof EDGES;
  box: PaneBox;
  /** Asks for a size (px) that the owner holds within the limits; `done` ends the resize. */
  onResize: (size: number, done: boolean) => void;
}

/** Handle along the inner edge of a docked pane, for the pointer and the arrow keys. */
export function ResizeHandle({ label, edge, box, onResize }: ResizeHandleProps) {
  const { axis, outward, grow, shrink, orientation } = EDGES[edge];
  const [drag, setDrag] = useState<{ from: number; size: number; pointerId: number } | null>(null);
  const resize = useRef(onResize);
  resize.current = onResize;

  useEffect(() => {
    if (!drag) return;
    let size: number | undefined;
    const onMove = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      size = drag.size + outward * (e[axis] - drag.from);
      resize.current(size, false);
    };
    const onEnd = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== drag.pointerId) return;
      if (size !== undefined) resize.current(size, true);
      setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [drag, axis, outward]);

  function handlePointerDown(e: PointerEvent<HTMLElement>): void {
    if (e.button !== 0) return;
    setDrag({ from: e[axis], size: box.size, pointerId: e.pointerId });
  }

  function handleKeyDown(e: KeyboardEvent<HTMLElement>): void {
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    onResize(box.size + (e.key === grow ? KEY_STEP : -KEY_STEP), true);
  }

  return (
    <div
      className="ln-resize-handle"
      data-edge={edge}
      data-resizing={drag ? '' : undefined}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={box.size}
      aria-valuemin={box.min}
      aria-valuemax={box.max}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
    >
      {/* Covers the page during a drag, so the graph and embedded frames get no pointer events. */}
      {drag && <div className="ln-resize-shield" />}
    </div>
  );
}
