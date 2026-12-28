/** SVG path data of the trace/lineage glyph; banners and the help card take the path itself. */
export const TRACE_ICON = 'M15.042 21.672 13.684 16.6m0 0-2.51 2.225.569-9.47 5.227 7.917-3.286-.672Zm-7.518-.267A8.25 8.25 0 1 1 20.25 10.5M8.288 14.212A5.25 5.25 0 1 1 17.25 10.5';

/** The decorative trace/lineage glyph (w-4 h-4) as a stroked SVG; its button carries the label. */
export function TraceIcon({ strokeWidth = 2 }: { strokeWidth?: number }) {
  return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={strokeWidth} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d={TRACE_ICON} />
    </svg>
  );
}
