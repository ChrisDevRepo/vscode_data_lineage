/**
 * Border-box size in px, padding included. The canvas reserves exactly this space, so a content
 * box would let the graph overlap the panel padding.
 */
export function panelBorderBox(entry: ResizeObserverEntry): { width: number; height: number } {
  const box = entry.borderBoxSize[0];
  return { width: Math.round(box.inlineSize), height: Math.round(box.blockSize) };
}
