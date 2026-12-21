import { memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { FloatingFocusManager, FloatingPortal, useInteractions, useListNavigation } from '@floating-ui/react';
import { ShortcutContext, useAppShortcut } from '../hooks/useKeyboardShortcut';
import { useDropdown } from '../hooks/useDropdown';
import type { ObjectType, AnalysisType, GraphMode } from '../engine/types';
import { Button } from './ui/Button';
import { Tooltip } from './ui/Tooltip';
import { ANALYSIS_TYPE_INFO, ALL_ANALYSIS_TYPES } from '../utils/analysisInfo';
import { SchemaFilterDropdown } from './SchemaFilterDropdown';
import { TypeFilterDropdown } from './TypeFilterDropdown';
import { ExternalRefsDropdown } from './ExternalRefsDropdown';
import { ExclusionDropdown } from './ExclusionDropdown';
import { SavedViewsDropdown } from './SavedViewsDropdown';
import { SearchWithAutocomplete } from './SearchWithAutocomplete';
import type { SearchTarget } from '../utils/autocomplete';
import type { FilterProfile } from '../engine/projectStore';
import { ESC_PRIORITY, shortcutCaption, type AppShortcutId } from '../ui/keyboardShortcuts';
import { ToolbarOverflowMenu, useToolbarOverflow, type ToolbarItem } from './toolbarOverflow';

/** Toolbar props supplied by the graph canvas. */
export interface ForwardedToolbarProps {
  onToggleType: (type: ObjectType) => void;
  onToggleIsolated: () => void;
  onToggleFocusSchema: (schema: string) => void;
  /** Toggles one schema's visibility. */
  onToggleSchema?: (schema: string) => void;
  onSelectAllSchemas?: (schemas: string[]) => void;
  onSelectNoneSchemas?: (schemas: string[]) => void;
  /** Refreshes the graph view from the current project data. */
  onRefresh: () => void;
  /** Re-extracts metadata and rebuilds the graph. */
  onRebuild?: () => void;
  rebuildLabel?: string;
  /** Omit when the host handles source navigation. */
  onBack?: () => void;
  /** Enables the help button and its keyboard shortcut. */
  onHelp?: () => void;
  onOpenDdlViewer?: () => void;
  onToggleExternalRefs?: () => void;
  onToggleExternalRefType?: (subType: 'file' | 'db') => void;
  /** Glob patterns that exclude objects by name. */
  exclusionPatterns?: string[];
  onAddExclusionPattern?: (pattern: string) => void;
  onRemoveExclusionPattern?: (pattern: string) => void;
  /** List of saved filter profiles (bookmarks) for the current project. */
  filterProfiles?: FilterProfile[];
  /** The ID of the currently loaded project. */
  activeProjectId?: string | null;
  /** The ID of the currently applied saved view. */
  activeViewId?: string | null;
  /** Whether the current filter state differs from the applied saved view. */
  isViewModified?: boolean;
  onSaveView?: (name: string) => void;
  onApplyView?: (profile: FilterProfile) => void;
  onDeleteView?: (profileId: string) => void;
  onUpdateView?: (profileId: string) => void;
  /** Whether the filters have been modified since the last project load/save. */
  isFilterDirty?: boolean;
  /** Incremented by the host to request Back; runs the Back action, including its unsaved-changes
  * prompt. */
  backRequest?: number;
  /** Whether UI interactions that would change the graph structure are disabled. */
  isModeLocked?: boolean;
  /** Whether a fresh trace/path/analysis mode can be started from the current view. */
  canStartNewScopedMode?: boolean;
  /** Whether Object View / Schema View can be toggled from the current view. */
  canSwitchGraphMode?: boolean;
  onGraphModeChange?: (mode: GraphMode) => void;
  /** Callback to collapse all expanded schemas and return to Schema View. */
  onResetExpandedSchemaView?: () => void;
  /** Whether collapsed schema clusters are visible beside expanded object nodes. */
  showExpandedSchemaClusters?: boolean;
  /** Callback to hide/show collapsed schema clusters without changing filters. */
  onToggleExpandedSchemaClusters?: () => void;
  expandedSchemaCount?: number;
  /** Callback to expand all schemas at once and enter Expanded Schema View. */
  onExpandAllSchemas?: () => void;
  /** Node count after all filters, shown in the status bar; null while no graph is built. */
  filteredNodeCount: number | null;
  /**
   * Set on initial load/reset: `true` when the model is below the overview threshold. Disables the
   * Schema View button until the user opts in via settings; never re-derived from filter changes.
   */
  schemaViewSoftDisabled?: boolean;
}

interface ToolbarProps extends ForwardedToolbarProps {
  types: Set<ObjectType>;
  /** Whether nodes with no edges are currently hidden. */
  hideIsolated: boolean;
  /** Set of schemas that are currently highlighted or "focused" in the graph. */
  focusSchemas: Set<string>;
  selectedSchemas?: Set<string>;
  /** List of all unique schema names present in the current model. */
  availableSchemas?: string[];
  /** Whether a rebuild (re-extract or config-triggered) is currently in flight. */
  isRebuilding?: boolean;
  onExportDrawio?: () => void;
  /** Whether a node is currently selected/highlighted in the canvas. */
  hasHighlightedNode?: boolean;
  onExecuteSearch?: (target: SearchTarget) => void;
  onStartTrace?: (nodeId: string) => void;
  /**
   * Nodes in the working set but collapsed inside a schema cluster; {@link SearchWithAutocomplete}
   * uses them for three-state search partitioning.
   */
  collapsedSchemaNodeIds?: Set<string>;
  onToggleDetailSearch?: () => void;
  isDetailSearchOpen?: boolean;
  /** Whether an analysis mode (islands, hubs, etc.) is currently active. */
  isAnalysisActive?: boolean;
  analysisType?: AnalysisType | null;
  onOpenAnalysis?: (type: AnalysisType) => void;
  /** Whether external references (cross-DB, files) are shown. */
  showExternalRefs?: boolean;
  externalRefTypes?: Set<'file' | 'db'>;
  /** Object View / Schema View state. */
  graphMode: GraphMode;
  /** Whether overview currently renders schema clusters and object nodes. */
  isExpandedSchemaViewActive?: boolean;
  /** Complete list of nodes available in the project model. */
  allNodes?: Array<{ id: string; name: string; schema: string; type: ObjectType }>;
  /** The set of node IDs that passed through all current filters. */
  visibleNodeIds: Set<string>;
  /** Nodes React Flow actually renders. */
  renderedNodeCount: number;
  /** Object count above which a newly loaded graph starts in Schema View (`overview.threshold`). */
  overviewThreshold: number;
  /** Rendered-node ceiling above which a limit warning replaces the graph (`renderLimit`). */
  renderLimit: number;
}

const METRIC_NUMBER_FORMAT = new Intl.NumberFormat();
const DEFAULT_EXTERNAL_REF_TYPES = new Set<'file' | 'db'>(['file', 'db']);

function formatMetricCount(value: number): string {
  return METRIC_NUMBER_FORMAT.format(value);
}

function buildMetricsTooltip(
  allNodes: Array<{ type: ObjectType }>,
  filteredNodeCount: number,
  renderedNodeCount: number,
  overviewThreshold: number,
  renderLimit: number,
  modeLines: readonly string[] = [],
): string {
  const counts: Partial<Record<ObjectType, number>> = {};
  for (const n of allNodes) counts[n.type] = (counts[n.type] ?? 0) + 1;
  const total = allNodes.length;
  const typeRows: string[] = [];
  if (counts.table)     typeRows.push(`  ${formatMetricCount(counts.table)} tables`);
  if (counts.view)      typeRows.push(`  ${formatMetricCount(counts.view)} views`);
  if (counts.procedure) typeRows.push(`  ${formatMetricCount(counts.procedure)} procedures`);
  if (counts.function)  typeRows.push(`  ${formatMetricCount(counts.function)} functions`);
  if (counts.external)  typeRows.push(`  ${formatMetricCount(counts.external)} external`);
  const header = [
    `Rendered: ${formatMetricCount(renderedNodeCount)} graph nodes mounted`,
    `Filtered: ${formatMetricCount(filteredNodeCount)} catalog objects in scope`,
    `Total: ${formatMetricCount(total)} loaded catalog objects`,
    `Initial Schema View threshold ${formatMetricCount(overviewThreshold)}; render limit ${formatMetricCount(renderLimit)}`,
  ];
  return [...modeLines, ...(modeLines.length > 0 ? [''] : []), ...header, '', ...typeRows].join('\n');
}

function expandedSchemaStatusText(expandedSchemaCount: number): string {
  return expandedSchemaCount === 1 ? '1 schema expanded' : `${expandedSchemaCount} schemas expanded`;
}


/** Graph search, filtering, analysis, navigation and keyboard controls. */
export const Toolbar = memo(function Toolbar({
  types,
  onToggleType,
  hideIsolated,
  onToggleIsolated,
  focusSchemas,
  onToggleFocusSchema,
  selectedSchemas: propSelectedSchemas,
  onToggleSchema,
  onSelectAllSchemas,
  onSelectNoneSchemas,
  availableSchemas,
  onRefresh,
  onRebuild,
  rebuildLabel = 'Refresh (re-read settings and rebuild graph)',
  isRebuilding = false,
  onBack,
  onHelp,
  onOpenDdlViewer,
  onExportDrawio,
  hasHighlightedNode = false,
  onExecuteSearch,
  onStartTrace,
  collapsedSchemaNodeIds,
  onToggleDetailSearch,
  isDetailSearchOpen = false,
  isAnalysisActive = false,
  analysisType = null,
  onOpenAnalysis,
  showExternalRefs = true,
  externalRefTypes = DEFAULT_EXTERNAL_REF_TYPES,
  onToggleExternalRefs,
  onToggleExternalRefType,
  exclusionPatterns = [],
  onAddExclusionPattern,
  onRemoveExclusionPattern,
  filterProfiles = [],
  activeProjectId,
  activeViewId,
  isViewModified,
  onSaveView,
  onApplyView,
  onDeleteView,
  onUpdateView,
  isFilterDirty = false,
  backRequest = 0,
  isModeLocked = false,
  canStartNewScopedMode = !isModeLocked,
  canSwitchGraphMode = !isModeLocked,
  graphMode,
  onGraphModeChange,
  isExpandedSchemaViewActive = false,
  onResetExpandedSchemaView,
  showExpandedSchemaClusters = true,
  onToggleExpandedSchemaClusters,
  expandedSchemaCount = 0,
  onExpandAllSchemas,
  allNodes = [],
  visibleNodeIds,
  filteredNodeCount,
  renderedNodeCount,
  overviewThreshold,
  renderLimit,
  schemaViewSoftDisabled = false,
}: ToolbarProps) {
  const [confirmingBack, setConfirmingBack] = useState(false);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const requestBack = () => onBack && (isFilterDirty ? setConfirmingBack(true) : onBack());
  const requestBackRef = useRef(requestBack);
  requestBackRef.current = requestBack;
  const handledBackRequest = useRef(backRequest);
  useEffect(() => {
    if (backRequest === handledBackRequest.current) return;
    handledBackRequest.current = backRequest;
    requestBackRef.current();
  }, [backRequest]);
  const analysis = useDropdown();
  const analysisItemsRef = useRef<Array<HTMLElement | null>>([]);
  const [analysisActiveIndex, setAnalysisActiveIndex] = useState<number | null>(null);
  const analysisListNav = useListNavigation(analysis.context, {
    listRef: analysisItemsRef,
    activeIndex: analysisActiveIndex,
    onNavigate: setAnalysisActiveIndex,
    loop: true,
  });
  const analysisNav = useInteractions([analysisListNav]);
  const shortcuts = useContext(ShortcutContext);
  const hint = (id: AppShortcutId) => shortcuts.has(id) ? ` (${shortcutCaption(id)})` : '';
  useAppShortcut('exitMode', analysis.close, false, { priority: ESC_PRIORITY.overlay, active: analysis.isOpen });

  useAppShortcut('openHelp', () => onHelp?.(), false, { active: !!onHelp });
  useAppShortcut('toggleSchemaView', () => {
    if (!onGraphModeChange || !canSwitchGraphMode || schemaViewSoftDisabled) return;
    onGraphModeChange(graphMode === 'overview' ? 'full' : 'overview');
  });
  useAppShortcut('hideExpandedSchemaClusters', () => {
    if (isExpandedSchemaViewActive && onToggleExpandedSchemaClusters) onToggleExpandedSchemaClusters();
  });

  const schemas = availableSchemas || [];
  const selectedSchemas = propSelectedSchemas || new Set(schemas);
  const graphModeDisabledReason = schemaViewSoftDisabled
    ? `Schema View is optimised for larger databases (threshold: ${overviewThreshold} objects)`
    : !onGraphModeChange
      ? 'Schema View is disabled in settings'
      : !canSwitchGraphMode
        ? 'Exit current mode to switch views'
        : null;
  const viewModeTooltipLines = isExpandedSchemaViewActive
    ? [
        'View: Expanded Schema View',
        expandedSchemaStatusText(expandedSchemaCount),
        showExpandedSchemaClusters ? 'Schema clusters visible' : 'Schema clusters hidden',
      ]
    : graphMode === 'overview'
      ? ['View: Schema View', 'Graph is shown as schema clusters. Double-click a schema cluster to expand it.']
      : ['View: Object View', 'Graph is shown as individual object nodes.'];

  const limitRatio = renderLimit > 0 ? renderedNodeCount / renderLimit : 0;
  const metricColor = limitRatio >= 0.9
    ? 'var(--ln-validation-error-border)'
    : limitRatio >= 0.75
      ? 'var(--ln-warning-fg)'
      : undefined;

  const filterEditDisabledReason = isModeLocked ? 'Exit the current trace or view to edit filters' : undefined;

  const activeFilterCount = useMemo(() => [
    selectedSchemas.size < schemas.length && schemas.length > 0,
    types.size < 5,
    !showExternalRefs || externalRefTypes.size < 2,
    exclusionPatterns.length > 0,
  ].filter(Boolean).length, [selectedSchemas.size, schemas.length, types.size, showExternalRefs, externalRefTypes.size, exclusionPatterns.length]);

  const candidates: ToolbarItem[] = [
    { key: 'saved-views', node: onSaveView && onApplyView && onDeleteView ? (
        <SavedViewsDropdown
          filterProfiles={filterProfiles}
          isEnabled={!!activeProjectId}
          activeViewId={activeViewId}
          isViewModified={isViewModified}
          onSaveView={onSaveView}
          onApplyView={onApplyView}
          onDeleteView={onDeleteView}
          onUpdateView={onUpdateView}
        />
      ) : null },
    { key: 'detail-search', node: onToggleDetailSearch ? (
        <Tooltip content="Detail Search (full-text search in SQL bodies)">
          <Button onClick={onToggleDetailSearch} variant="icon" className={isDetailSearchOpen ? 'ln-btn-icon-active' : ''} aria-label="Detail Search" aria-pressed={isDetailSearchOpen}>
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 8.25v3m0 0v3m0-3h3m-3 0h-3" />
            </svg>
          </Button>
        </Tooltip>
      ) : null },
    { key: 'schema-view', node: (
        <Tooltip content={graphModeDisabledReason ?? `Schema View${hint('toggleSchemaView')}`}>
          <Button
            onClick={() => onGraphModeChange?.(graphMode === 'overview' ? 'full' : 'overview')}
            variant="icon"
            className={graphMode === 'overview' ? 'ln-btn-icon-active' : ''}
            disabled={!onGraphModeChange || !canSwitchGraphMode || schemaViewSoftDisabled}
            aria-label="Schema View"
            aria-pressed={graphMode === 'overview'}
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 7.5h15v5.25h-15V7.5ZM7.5 15.75h3.75M12.75 15.75h3.75M9.375 12.75v3M14.625 12.75v3" />
            </svg>
          </Button>
        </Tooltip>
      ) },
    { key: 'schema-filter', node: (
        <SchemaFilterDropdown schemas={schemas} selectedSchemas={selectedSchemas} focusSchemas={focusSchemas} onToggleSchema={onToggleSchema} onSelectAll={onSelectAllSchemas} onSelectNone={onSelectNoneSchemas} onToggleFocusSchema={onToggleFocusSchema} isNarrowed={selectedSchemas.size < schemas.length && schemas.length > 0} disabled={isModeLocked} disabledReason={filterEditDisabledReason} />
      ) },
    { key: 'type-filter', node: (
        <TypeFilterDropdown types={types} onToggleType={onToggleType} isNarrowed={types.size < 5} disabled={isModeLocked} disabledReason={filterEditDisabledReason} />
      ) },
    { key: 'external-refs', node: onToggleExternalRefs && onToggleExternalRefType ? (
        <ExternalRefsDropdown
          showExternalRefs={showExternalRefs}
          externalRefTypes={externalRefTypes}
          onToggleMaster={onToggleExternalRefs}
          onToggleSubType={onToggleExternalRefType}
          isNarrowed={!showExternalRefs || externalRefTypes.size < 2}
          disabled={isModeLocked}
          disabledReason={filterEditDisabledReason}
        />
      ) : null },
    { key: 'refresh-view', node: (
        <div className="relative inline-flex">
          <Tooltip content={activeFilterCount > 0 ? `Refresh View (${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'} active)` : 'Refresh View'}>
            <Button onClick={() => { onRefresh(); onResetExpandedSchemaView?.(); }} variant="icon" aria-label="Refresh View" disabled={isRebuilding}>
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 0 1-.659 1.591l-5.432 5.432a2.25 2.25 0 0 0-.659 1.591v2.927a2.25 2.25 0 0 1-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 0 0-.659-1.591L3.659 7.409A2.25 2.25 0 0 1 3 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0 1 12 3Z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M17 17l5 5M22 17l-5 5" />
              </svg>
            </Button>
          </Tooltip>
          {activeFilterCount > 0 && (
            <span
              className="absolute -top-1 -right-1 flex items-center justify-center rounded-full pointer-events-none ln-counter-badge"
              aria-label={`${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'} active`}
            >
              {activeFilterCount}
            </span>
          )}
        </div>
      ) },
    { key: 'hide-isolated', divider: true, node: (
        <Tooltip content={analysisType === 'orphans' ? 'Disabled during Orphan analysis' : 'Hide Isolated Nodes'}>
          <Button onClick={onToggleIsolated} variant="icon" className={hideIsolated ? 'ln-btn-icon-active' : ''} disabled={analysisType === 'orphans'} aria-label="Hide Isolated Nodes" aria-pressed={hideIsolated}>
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 0 0 1.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.451 10.451 0 0 1 12 4.5c4.756 0 8.773 3.162 10.065 7.498a10.522 10.522 0 0 1-4.293 5.774M6.228 6.228 3 3m3.228 3.228 3.65 3.65m7.894 7.894L21 21m-3.228-3.228-3.65-3.65m0 0a3 3 0 1 0-4.243-4.243m4.242 4.242L9.88 9.88" />
            </svg>
          </Button>
        </Tooltip>
      ) },
    { key: 'exclusion', node: onAddExclusionPattern && onRemoveExclusionPattern ? (
        <ExclusionDropdown
          exclusionPatterns={exclusionPatterns}
          onAddPattern={onAddExclusionPattern}
          onRemovePattern={onRemoveExclusionPattern}
          disabled={isModeLocked}
          disabledReason={filterEditDisabledReason}
        />
      ) : null },
    { key: 'analysis', node: (
        <>
                <Tooltip content={!canStartNewScopedMode && !isAnalysisActive ? 'Exit current mode to start analysis' : 'Graph Analysis'}>
                  <Button
                    ref={analysis.refs.setReference}
                    {...analysisNav.getReferenceProps({ onClick: analysis.toggle })}
                    variant="icon"
                    className={isAnalysisActive ? 'ln-btn-icon-active ln-btn-icon-active--analysis' : ''}
                    disabled={!canStartNewScopedMode && !isAnalysisActive}
                    aria-label="Graph Analysis"
                    aria-pressed={isAnalysisActive}
                    aria-haspopup="menu"
                    aria-expanded={analysis.isOpen}
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5m.75-9 3-3 2.148 2.148A12.061 12.061 0 0 1 16.5 7.605" />
                    </svg>
                  </Button>
                </Tooltip>
                <FloatingPortal>
                  {analysis.isOpen && (
                    <FloatingFocusManager context={analysis.context} modal={false}>
                      <div
                        ref={analysis.refs.setFloating}
                        style={{ ...analysis.floatingStyles, boxShadow: 'var(--ln-dropdown-shadow)' }}
                        className="w-52 rounded-md shadow-lg z-50 ln-dropdown"
                        role="menu"
                        aria-label="Graph analysis tools"
                        {...analysis.getFloatingProps(analysisNav.getFloatingProps())}
                      >
                        <div className="py-1">
                          {ALL_ANALYSIS_TYPES.map((type, index) => (
                            <button
                              key={type}
                              role="menuitem"
                              tabIndex={analysisActiveIndex === index ? 0 : -1}
                              className="w-full text-left px-3 py-1.5 text-sm ln-list-item flex items-center gap-2"
                              {...analysisNav.getItemProps({
                                ref: (node: HTMLButtonElement | null) => { analysisItemsRef.current[index] = node; },
                                onClick: () => { analysis.close(); onOpenAnalysis?.(type); },
                              })}
                            >
                              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4"><path strokeLinecap="round" strokeLinejoin="round" d={ANALYSIS_TYPE_INFO[type].icon} /></svg>
                              {ANALYSIS_TYPE_INFO[type].title}
                            </button>
                          ))}
                        </div>
                      </div>
                    </FloatingFocusManager>
                  )}
                </FloatingPortal>
        </>
      ) },
    { key: 'ddl', divider: true, node: onOpenDdlViewer ? (
        <Tooltip content={hasHighlightedNode ? 'View DDL / SQL source for selected object' : 'View DDL / SQL source'}>
          <Button onClick={onOpenDdlViewer} variant="icon" aria-label="View DDL / SQL source">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M17.25 6.75 22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3-4.5 16.5" />
            </svg>
          </Button>
        </Tooltip>
      ) : null },
    { key: 'rebuild', node: onRebuild ? (
        <Tooltip content={rebuildLabel}>
          <Button onClick={onRebuild} variant="icon" aria-label={rebuildLabel} disabled={isRebuilding}>
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
          </Button>
        </Tooltip>
      ) : null },
    { key: 'export', node: onExportDrawio ? (
        <Tooltip content={graphMode === 'overview' ? 'Export Schema View as Draw.io' : 'Export as Draw.io'}>
          <Button onClick={onExportDrawio} variant="icon" aria-label="Export as Draw.io">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" />
            </svg>
          </Button>
        </Tooltip>
      ) : null },
    { key: 'help', node: onHelp ? (
        <Tooltip content="Help">
          <Button onClick={onHelp} variant="icon" aria-label="Help">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827v.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 5.25h.008v.008H12v-.008Z" />
            </svg>
          </Button>
        </Tooltip>
      ) : null },
    { key: 'expanded', divider: true, node: graphMode === 'overview' && (onExpandAllSchemas || onResetExpandedSchemaView) ? (
        <>
                    {isExpandedSchemaViewActive && onToggleExpandedSchemaClusters && (
                      <Tooltip content={[
                        expandedSchemaStatusText(expandedSchemaCount),
                        `${showExpandedSchemaClusters ? 'Schema clusters visible. Hide' : 'Schema clusters hidden. Show'}${hint('hideExpandedSchemaClusters')}`,
                      ].join('\n')} multiline>
                        <Button
                          onClick={onToggleExpandedSchemaClusters}
                          variant="icon"
                          className={!showExpandedSchemaClusters ? 'ln-btn-icon-active' : ''}
                          aria-label="Hide schema clusters"
                          aria-pressed={!showExpandedSchemaClusters}
                        >
                          {showExpandedSchemaClusters ? (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12s3.75-6.75 9.75-6.75S21.75 12 21.75 12 18 18.75 12 18.75 2.25 12 2.25 12Z" />
                              <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                            </svg>
                          ) : (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M3 3l18 18" />
                              <path strokeLinecap="round" strokeLinejoin="round" d="M10.58 10.58A2 2 0 0 0 12 14a2 2 0 0 0 1.42-.58M9.1 5.52A8.96 8.96 0 0 1 12 5.25c6 0 9.75 6.75 9.75 6.75a16.6 16.6 0 0 1-3.02 3.69M6.35 7.35A17.28 17.28 0 0 0 2.25 12S6 18.75 12 18.75a9.2 9.2 0 0 0 4.1-.98" />
                            </svg>
                          )}
                        </Button>
                      </Tooltip>
                    )}
                    {isExpandedSchemaViewActive && onResetExpandedSchemaView ? (
                      <Tooltip content={[
                        expandedSchemaStatusText(expandedSchemaCount),
                        showExpandedSchemaClusters ? 'Schema clusters visible' : 'Schema clusters hidden',
                        'Collapse all expanded schemas and return to Schema View',
                      ].join('\n')} multiline>
                        <Button onClick={onResetExpandedSchemaView} variant="icon" aria-label="Collapse all schemas">
                          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9 3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5 5.25 5.25" />
                          </svg>
                        </Button>
                      </Tooltip>
                    ) : onExpandAllSchemas ? (
                      <Tooltip content="Expand all schemas">
                        <Button onClick={onExpandAllSchemas} variant="icon" aria-label="Expand all schemas">
                          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
                          </svg>
                        </Button>
                      </Tooltip>
                    ) : null}
        </>
      ) : null },
    { key: 'metrics', divider: true, className: 'ml-auto', node: filteredNodeCount !== null ? (
        <Tooltip content={buildMetricsTooltip(allNodes, filteredNodeCount, renderedNodeCount, overviewThreshold, renderLimit, viewModeTooltipLines)} delay={400} multiline>
          <div
            className="shrink-0 flex items-center gap-2 pr-1 cursor-default select-none"
            aria-label={isExpandedSchemaViewActive
              ? `Rendered ${renderedNodeCount}, filtered ${filteredNodeCount}, total ${allNodes.length}`
              : `${filteredNodeCount} filtered nodes`}
          >
            <span className="text-xs ln-text-muted whitespace-nowrap tabular-nums flex items-baseline gap-1">
              {isExpandedSchemaViewActive ? (
                <>
                  <span className="font-medium" style={{ color: metricColor }}>{formatMetricCount(renderedNodeCount)}</span>
                  <span className="opacity-45">/</span>
                  <span className="font-medium">{formatMetricCount(filteredNodeCount)}</span>
                  <span className="opacity-45">/</span>
                  <span>{formatMetricCount(allNodes.length)}</span>
                </>
              ) : (
                <>
                  <span className="font-medium" style={{ color: metricColor }}>{formatMetricCount(filteredNodeCount)}</span>
                  <span>nodes</span>
                </>
              )}
            </span>
          </div>
        </Tooltip>
      ) : null },
  ];
  const barItems = candidates.filter(item => item.node !== null);
  const { inBar, overflowed } = useToolbarOverflow(barRef, barItems);

  return (
    <>
      <div ref={barRef} className="ln-toolbar flex flex-nowrap items-center gap-2 px-4 py-2.5">
        {onBack && <div className="flex shrink-0 items-center gap-2" data-bar-fixed="">
          <Tooltip content="Load New Project">
            <Button ref={backButtonRef} onClick={requestBack} variant="icon" aria-label="Load New Project">
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 9.776c.112-.017.227-.026.344-.026h15.812c.117 0 .232.009.344.026m-16.5 0a2.25 2.25 0 0 0-1.883 2.542l.857 6a2.25 2.25 0 0 0 2.227 1.932H19.05a2.25 2.25 0 0 0 2.227-1.932l.857-6a2.25 2.25 0 0 0-1.883-2.542m-16.5 0V6A2.25 2.25 0 0 1 6 3.75h3.879a1.5 1.5 0 0 1 1.06.44l2.122 2.12a1.5 1.5 0 0 0 1.06.44H18A2.25 2.25 0 0 1 20.25 9v.776" />
              </svg>
            </Button>
          </Tooltip>
          <div className="w-px h-6 ln-divider" />
        </div>}
        <div className="flex-1 min-w-[160px] max-w-[340px]" data-bar-fixed="" data-bar-min="160">
            <SearchWithAutocomplete
              onExecuteSearch={onExecuteSearch}
              onStartTrace={onStartTrace}
              startTraceDisabledReason={!canStartNewScopedMode ? 'Exit the current mode to start a new trace' : undefined}
              allNodes={allNodes}
              visibleNodeIds={visibleNodeIds}
              collapsedSchemaNodeIds={collapsedSchemaNodeIds}
            />
        </div>
        {inBar.map((item) => (
          <div key={item.key} data-bar-item={item.key} className={`flex shrink-0 items-center gap-2 ${item.className ?? ''}`}>
            {item.divider && <div className="w-px h-6 ln-divider" />}
            {item.node}
          </div>
        ))}
        {overflowed.length > 0 && <ToolbarOverflowMenu items={overflowed} />}
      </div>

      {onBack && confirmingBack && (
        <div className="px-4 py-1.5 flex items-center gap-2 text-xs" style={{ background: 'var(--ln-bg-secondary)', borderBottom: '1px solid var(--ln-border)' }}>
          <span className="ln-text-muted">Leave current view? Unsaved changes will be lost.</span>
          <Button variant="ghost" className="h-6 px-2 text-xs" style={{ color: 'var(--ln-warning-fg)' }} onClick={() => { setConfirmingBack(false); onBack(); }}>Leave</Button>
          <Button variant="ghost" className="h-6 px-2 text-xs" onClick={() => { setConfirmingBack(false); backButtonRef.current?.focus(); }} autoFocus>Cancel</Button>
        </div>
      )}

    </>
  );
});
