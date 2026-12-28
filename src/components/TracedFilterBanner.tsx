import { memo } from 'react';
import { ModeBanner } from './ModeBanner';
import { Tooltip } from './ui/Tooltip';
import { TRACE_ICON } from './ui/TraceIcon';
import { TRACE_ALL_LEVELS } from '../engine/shared/bridgeContract';

interface TracedFilterBannerProps {
  startNodeName: string;
  /** The number of levels to traverse upstream (parents). */
  upstreamLevels: number;
  /** The number of levels to traverse downstream (children). */
  downstreamLevels: number;
  /** Total number of nodes currently visible in the traced graph. */
  totalNodes: number;
  /** Total number of edges currently visible in the traced graph. */
  totalEdges: number;
  /**
   * Trace mode: 'applied' shows the trace as a temporary view; 'filtered' makes it a persistent
   * filter on the global graph.
   */
  mode: 'applied' | 'filtered';
  onEnd?: () => void;
  onReset: () => void;
  onSaveAsBookmark?: (name: string) => void;
  /** Whether the trace should ignore existing schema/type filters and use the full model. */
  useFullModel: boolean;
  onToggleFullModel: () => void;
  /** The number of nodes that are hidden due to active schema/type filters. */
  filteredOutCount: number;
}

/** Configures {@link ModeBanner} with active-trace scope, counts, and filter controls. */
export const TracedFilterBanner = memo(function TracedFilterBanner({
  startNodeName,
  upstreamLevels,
  downstreamLevels,
  totalNodes,
  totalEdges,
  mode,
  onEnd,
  onReset,
  onSaveAsBookmark,
  useFullModel,
  onToggleFullModel,
  filteredOutCount,
}: TracedFilterBannerProps) {
  const formatLevels = (levels: number) =>
    levels === TRACE_ALL_LEVELS ? 'All' : levels.toString();

  const filteredHint = !useFullModel && filteredOutCount > 0
    ? <span className="ln-text-muted"> (+{filteredOutCount} filtered)</span>
    : null;

  const subtitle = mode === 'applied' ? (
    <>
      <span className="font-bold">{totalNodes} nodes · {totalEdges} edges</span>
      {filteredHint}
      {' '}from <span className="font-mono font-semibold">"{startNodeName}"</span>
    </>
  ) : (
    <>
      Showing <span className="font-bold">{totalNodes} nodes</span>
      {filteredHint}
      {' '}from <span className="font-mono font-semibold">"{startNodeName}"</span>
      {' '}({formatLevels(upstreamLevels)} levels up / {formatLevels(downstreamLevels)} levels down)
    </>
  );

  const filterToggle = (
    <Tooltip content="When enabled, the trace can include objects outside the active filters">
      <label className="flex items-center gap-1 text-xs ln-text-muted cursor-pointer select-none whitespace-nowrap">
        <input
          type="checkbox"
          checked={useFullModel}
          onChange={onToggleFullModel}
          className="ln-checkbox"
        />
        Include objects outside the filters
      </label>
    </Tooltip>
  );

  return (
    <ModeBanner
      variant="trace"
      icon={TRACE_ICON}
      title={mode === 'applied' ? 'Tracing' : 'Trace Filter Active'}
      subtitle={subtitle}
      onClose={mode === 'applied' && onEnd ? onEnd : onReset}
      onSaveAsBookmark={onSaveAsBookmark}
      extraControls={filterToggle}
    />
  );
});
