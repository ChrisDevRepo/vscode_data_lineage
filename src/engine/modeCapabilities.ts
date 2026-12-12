import type { TraceState } from './types';

/** UI mode policy inputs derived by the app shell. */
export interface ModeCapabilityInput {
  traceMode: TraceState['mode'];
  /** Whether a graph analysis result currently owns the scoped surface. */
  hasAnalysisMode: boolean;
  /** Whether an AI-authored preview currently owns the scoped surface. */
  hasAiPreview: boolean;
  /** Whether a saved allowlist-backed view currently owns the scoped surface. */
  hasAdvancedView: boolean;
}

/**
 * Centralized UI permissions for graph interaction modes. The app shell computes this once via
 * {@link deriveModeCapabilities} and threads the booleans to toolbar/context-menu/canvas controls
 * so each consumer enables or disables affordances from a single, consistent policy instead of
 * re-deriving ad-hoc conditions.
 */
export interface ModeCapabilities {
  /** A trace, path or analysis owns the canvas until the user leaves that mode. */
  canAcceptPreview: boolean;
  /** Whether any scoped mode is active and should lock conflicting controls. */
  isModeLocked: boolean;
  /** Whether the interactive-trace hook's traced subset (not the raw base graph) should render. */
  isTraceActive: boolean;
  /** Whether Delete adds the highlighted node to the exclusion filters (plain graph only). */
  canExcludeHighlightedNode: boolean;
  /**
   * Whether an AI preview or saved view stands alone: its objects are fixed, so nothing is removed
   * from it.
   */
  isCuratedView: boolean;
  /** Whether direct-neighbor add/prune controls are enabled for the trace. */
  canEditTraceScope: boolean;
  /** Whether a new trace, analysis, or saved scoped mode may be started. */
  canStartNewScopedMode: boolean;
  canSwitchGraphMode: boolean;
}

/**
 * Derives graph UI capabilities from the currently active scoped mode.
 *
 * Keep this as the single source of truth for mode-specific control gating.
 *
 * @remarks
 * A trace, an analysis run or a saved advanced view locks the filter and view controls. A shown
 * AI preview leaves the schema/type filter editable (the run read the selection at its start; an
 * edit reaches the host once the preview is discarded), but a new trace, analysis or Schema View
 * would replace the preview it owns, so those stay locked while it is shown.
 */
export function deriveModeCapabilities(input: ModeCapabilityInput): ModeCapabilities {
  const isTraceView = input.traceMode === 'applied' || input.traceMode === 'filtered';
  const isPathView = input.traceMode === 'path-applied';
  const hasTraceMode = isTraceView || isPathView || input.traceMode === 'configuring' || input.traceMode === 'pathfinding';
  const isTraceActive = isTraceView || isPathView || input.traceMode === 'analysis';

  const hasScopedView = hasTraceMode || input.hasAnalysisMode || input.hasAdvancedView;

  return {
    canAcceptPreview: input.traceMode === 'none' && !input.hasAnalysisMode,
    isModeLocked: hasScopedView,
    isTraceActive,
    canExcludeHighlightedNode: !hasScopedView && !input.hasAiPreview,
    isCuratedView: (input.hasAiPreview || input.hasAdvancedView) && !input.hasAnalysisMode && !hasTraceMode,
    canEditTraceScope: isTraceView,
    canStartNewScopedMode: !hasScopedView && !input.hasAiPreview,
    canSwitchGraphMode: !hasScopedView && !input.hasAiPreview,
  };
}

/** The action Delete (or its menu/button equivalents) performs, per {@link ModeCapabilities}. */
export type RemoveAction =
  | { kind: 'exclude' }
  | { kind: 'trace-prune' }
  | { kind: 'refuse'; reason: string };

/**
 * Decides what "remove from what is on screen" does for the highlighted node, from the same
 * {@link ModeCapabilities} every other control reads — one dispatcher, one source of truth,
 * instead of each caller (keyboard shortcut, context menu item, node button) re-deriving its own
 * notion of what Delete means in the current mode.
 *
 * @param capabilities - The active mode's capability set.
 * @param context - Per-node facts {@link ModeCapabilities} does not carry.
 * @returns The action to perform, a refusal with a user-facing reason, or `null` in a curated
 *   view, which offers no remove at all.
 */
export function resolveRemoveAction(
  capabilities: Pick<ModeCapabilities, 'canExcludeHighlightedNode' | 'canEditTraceScope' | 'isCuratedView'>,
  context: { hasAnalysisMode: boolean; isTraceOrigin: boolean },
): RemoveAction | null {
  if (capabilities.canEditTraceScope) {
    if (context.isTraceOrigin) return { kind: 'refuse', reason: 'This is the trace source — it cannot be removed' };
    return { kind: 'trace-prune' };
  }
  if (capabilities.isCuratedView) return null;
  if (capabilities.canExcludeHighlightedNode) return { kind: 'exclude' };
  if (context.hasAnalysisMode) return { kind: 'refuse', reason: 'Exit analysis to remove nodes from the view' };
  return { kind: 'refuse', reason: 'Nothing can be removed from this view' };
}
