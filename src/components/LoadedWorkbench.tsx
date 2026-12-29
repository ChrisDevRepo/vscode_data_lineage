import {
  useState,
  useCallback,
  useRef,
  useEffect,
  startTransition,
  useMemo,
  type CSSProperties,
} from 'react';
import { ReactFlowProvider, type Node as FlowNode } from '@xyflow/react';
import { GraphCanvas } from './GraphCanvas';
import type { SearchSqlBodies } from './DetailSearchSidebar';
import { HelpModal, type HelpContent } from './HelpModal';
import { ChatDock } from './ChatDock';
import { NodeContextMenu, SchemaContextMenu } from './NodeContextMenu';
import { useExpandedSchemaView, type ExpandedSchemaViewState } from '../hooks/useExpandedSchemaView';
import { useGraphology } from '../hooks/useGraphology';
import { buildSchemaGraph } from '../engine/graphBuilder';
import {
  deriveGraphDisplayMode,
  deriveInitialGraphMode,
  renderLimitNotice as renderLimitText,
  deriveViewSnapshotTransition,
  userFilterForHost,
  aiPreviewDisplayFilter,
  filterAfterAiPreviewDiscard,
  collapseLastExpandedSchema,
  retainExistingSchemas,
  serializeExpandedSchemas,
  type ViewSnapshot,
  effectiveOverviewThreshold,
} from '../engine/graphDisplayMode';
import { summarizeRenderedConnectivity } from '../engine/renderConnectivity';
import { deriveModeCapabilities, resolveRemoveAction } from '../engine/modeCapabilities';
import { useInteractiveTrace } from '../hooks/useInteractiveTrace';
import { HostContext, useHost } from '../contexts/HostContext';
import type { HostPane } from '../contexts/PaneDockContext';
import type { HostTransport, ReportAction, SaveViewResultMsg, ViewPersistenceScope } from '../ports';
import type {
  ColumnTraceNodeData,
  DatabaseModel,
  ObjectType,
  FilterState,
  ExtensionConfig,
  AnalysisMode,
  AnalysisType,
  GraphMode,
} from '../engine/types';
import { DEFAULT_CONFIG, mergeConfig, type ExternalKind } from '../engine/types';
import { runAnalysis } from '../engine/graphAnalysis';
import { computeNeighborSchemas } from '../engine/shared/modelFilters';
import { hasLocalSchema } from '../engine/shared/modelSchemas';
import { useHostDiagnostics } from '../hooks/useHostDiagnostics';
import {
  reconcileAiView,
  reconcileSavedView,
  migrateSavedView,
  annotatedNodeIdsFromAiMetadata,
} from './aiViewReconcile';
import { subscribeMainView } from '../contexts/mainViewFrames';
import { escapeRegexLiteral } from '../utils/sql';
import type {
  FilterProfile,
  SerializedFilterState,
  AIViewMetadata,
} from '../engine/projectStore';
import { serializeFilter, deserializeFilter } from '../engine/projectStore';
import { ShortcutRoot, useAppShortcut } from '../hooks/useKeyboardShortcut';

/**
 * Elevated-surface chrome (background + shadow) of the render-limit overlays; each adds `color`.
 */
const RENDER_LIMIT_SURFACE_STYLE: CSSProperties = {
  background: 'var(--ln-bg-elevated, var(--ln-bg))',
  boxShadow: 'var(--ln-dropdown-shadow)',
};

/** Transient AI-curated view shown before it is saved as a bookmark. */
interface AiPreview {
  previewId?: string;
  onRendered: (count: number, exact: boolean) => void;
  name: string;
  nodeIds: Set<string>;
  /** AI-provided purpose and logic of this view. */
  aiMetadata: AIViewMetadata;
}

/** Tracks an in-flight scoped bookmark save awaiting host acknowledgement. */
interface PendingViewSave extends ViewPersistenceScope {
  requestId: string;
  profile: FilterProfile;
  nextFilter?: FilterState;
  clearAiPreview?: boolean;
  activateProfile?: boolean;
  aiPreviewSnapshot: AiPreview | null;
}

/** Watchdog for the host's `rebuild-config` reply; only that reply clears the rebuild spinner. */
const REBUILD_TIMEOUT_MS = 15_000;

/** Watchdog for the host's `save-view-result` reply so a dropped ack cannot deadlock saves. */
const SAVE_VIEW_TIMEOUT_MS = 15_000;

/** Position and target of the active context menu. */
interface ObjectContextMenuState {
  kind: 'object';
  x: number;
  y: number;
  nodeId: string;
  nodeName: string;
  schema: string;
  externalType?: ExternalKind;
  externalUrl?: string;
  fullName?: string;
  objectType: ObjectType;
}

/** Position and target of a right-clicked schema cluster in Schema View. */
interface SchemaContextMenuState {
  kind: 'schema';
  x: number;
  y: number;
  schema: string;
  isExpanded: boolean;
}

type ContextMenuState = ObjectContextMenuState | SchemaContextMenuState;

/** The default filter state over the given schemas: everything shown, isolated nodes hidden. */
const getResetFilter = (schemas: ReadonlyArray<{ name: string }>): FilterState => ({
  schemas: new Set(schemas.map(s => s.name)),
  types: new Set<ObjectType>(['table', 'view', 'procedure', 'function', 'external']),
  searchTerm: '',
  hideIsolated: true,
  focusSchemas: new Set(),
  showExternalRefs: true,
  externalRefTypes: new Set<'file' | 'db'>(['file', 'db']),
  exclusionPatterns: [],
});

/** A filter's comparison key: its lists are sets, so their order does not count. */
const filterKey = (filter: SerializedFilterState): string =>
  JSON.stringify(filter, (_, value) => Array.isArray(value) ? [...value].sort() : value);

function newProfile(
  name: string,
  filter: SerializedFilterState,
  extra?: Pick<FilterProfile, 'source' | 'aiMetadata'>,
): FilterProfile {
  return { id: crypto.randomUUID(), name, createdAt: new Date().toISOString(), filter, ...extra };
}

/** Reconciles a saved view against the loaded model and warns about the references it drops. */
function reconcileWithWarning(
  profile: FilterProfile,
  model: DatabaseModel | null,
  host: HostTransport,
): FilterProfile {
  if (!model) return profile;
  const { profile: reconciled, unresolved } = reconcileSavedView(profile, model);
  if (unresolved.length) {
    host.post({
      type: 'show-warning',
      text: `Saved view has ${unresolved.length} unresolved object or schema reference(s). Those references were not restored.`,
    });
  }
  return reconciled;
}

/** Optional host capabilities for the lineage application. */
export interface AppProps {
  /** Whether chat works for this mount. Omitted: the host has no chat, and there is no chat tab. */
  chatEnabled?: boolean;
  /** Why chat is off while `chatEnabled` is false; its pane shows it. */
  chatUnavailableReason?: string;
  helpContent?: HelpContent;
  /** The logo the start screens show. */
  logoUri?: string;
  /** The host's name for its settings in the render-limit notice. */
  settingsName?: string;
  /** The host's name for a setting key in the object-limit text; absent: the bare key. */
  settingName?: (key: string) => string;
  /** Searches bodies for the active source. Column search always uses the model. */
  searchSqlBodies?: SearchSqlBodies;
  /**
   * The AI report's action, named by a host that handles `ai-report`; absent: no action, and
   * nothing is posted.
   */
  reportAction?: ReportAction;
  /** Whether the host handles Draw.io exports. Defaults to enabled. */
  drawioExport?: boolean;
}

/** A validated model and settings snapshot. Change revision when replacing the snapshot. @public */
export interface LoadedWorkbenchProps extends AppProps {
  host: HostTransport;
  /** Opaque viewer/session key. Change it on authorization or account changes. */
  sessionKey: string;
  sourceId: string;
  revision: string;
  sourceName: string;
  model: DatabaseModel;
  config: ExtensionConfig;
  /** Supply controlled profiles to enable save-view and delete-view on the scoped transport. */
  profiles?: FilterProfile[];
  /** The host keeps this revision mounted until a successful source refresh. */
  onReload?: () => void;
  reloading?: boolean;
  /** The host's own pane in the dock; its tab shows while this is set. */
  hostPane?: HostPane;
}

/** Props from the desktop project shell. */
export interface DesktopWorkbenchProps {
  model: DatabaseModel;
  config: ExtensionConfig;
  sourceName?: string;
  projectId: string | null;
  filterProfiles: FilterProfile[];
  isLoadPending: boolean;
  active: boolean;
  hidden: boolean;
  onInitialGraphReady: (model: DatabaseModel) => void;
  onConfigChange: (config: ExtensionConfig) => void;
  onSaveProfiles: (projectId: string, profiles: FilterProfile[]) => void;
  onDeleteProfile: (projectId: string, profileId: string) => void;
  onBack: () => void;
  onReloadSource: () => void;
}

/** Mounts one graph revision without starting project discovery or the source wizard. @public */
export function LoadedWorkbench(props: LoadedWorkbenchProps) {
  const root = useRef<HTMLDivElement>(null);
  const revisionKey = JSON.stringify([props.sessionKey, props.sourceId, props.revision]);
  return (
    <HostContext.Provider value={props.host}>
      <ShortcutRoot.Provider value={root}>
        <div ref={root} tabIndex={-1} className="ln-root h-full min-h-0">
          <ChatDock
            paneKey={revisionKey}
            enabled={props.chatEnabled}
            unavailableReason={props.chatUnavailableReason}
            hostPane={props.hostPane}
          >
            <GraphWorkbench
              key={revisionKey}
              loaded={props}
              searchSqlBodies={props.searchSqlBodies}
              helpContent={props.helpContent}
              reportAction={props.reportAction}
              drawioExport={props.drawioExport}
              settingsName={props.settingsName}
              settingName={props.settingName}
            />
          </ChatDock>
        </div>
      </ShortcutRoot.Provider>
    </HostContext.Provider>
  );
}

/** Shared graph workbench rendered by both `LoadedWorkbench` and the desktop project shell. */
export function GraphWorkbench({
  loaded,
  desktop,
  chatEnabled,
  chatUnavailableReason,
  helpContent,
  settingsName,
  settingName,
  searchSqlBodies,
  reportAction,
  drawioExport,
}: AppProps & { loaded?: LoadedWorkbenchProps; desktop?: DesktopWorkbenchProps }) {
  const host = useHost();
  const { webLog, notifyUser, refuseOverObjectLimit, graphDiagnostics } =
    useHostDiagnostics(settingName);
  const embedded = !!loaded;
  const isActive = embedded || (desktop?.active ?? false);
  const isHidden = desktop?.hidden === true;
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [model, setModel] = useState<DatabaseModel | null>(null);
  const [config, setConfig] = useState<ExtensionConfig>(
    loaded?.config ?? desktop?.config ?? DEFAULT_CONFIG,
  );
  const bookmarksEnabled = !loaded || !!loaded.profiles;
  const activeProjectId = loaded?.profiles ? loaded.sourceId : (desktop?.projectId ?? null);
  /** The active saved view as applied (reconciled), the baseline of the modified check. */
  const [activeView, setActiveView] = useState<FilterProfile | null>(null);
  const activeViewId = activeView?.id ?? null;
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const closeContextMenu = useCallback(() => {
    setContextMenu(current => current === contextMenu ? null : current);
  }, [contextMenu]);

  const sourceName = loaded?.sourceName ?? desktop?.sourceName ?? null;
  const [filter, setFilter] = useState<FilterState>(() => getResetFilter([]));
  const [graphMode, setGraphMode] = useState<GraphMode>('full');
  const [schemaViewSoftDisabled, setSchemaViewSoftDisabled] = useState(false);

  const {
    flowNodes,
    flowEdges,
    graph,
    renderLimitHit,
    filteredCount,
    renderedSchemas,
    buildFromModel,
    refusesBuild,
  } = useGraphology(settingName);
  const isBaseRenderLimited = renderLimitHit > 0 || filteredCount > config.renderLimit;
  const {
    trace,
    tracedNodes,
    tracedEdges,
    traceGraph,
    startTraceConfig,
    startTraceImmediate,
    applyTrace,
    startPathFinding,
    applyPath,
    applyAnalysisSubset,
    endTrace,
    useFullModel,
    toggleUseFullModel,
    filteredOutCount: traceFilteredOutCount,
    addTraceNeighbor,
    pruneTraceNode,
    pruneTraceLevel,
    estimateTraceSize,
    setFocusTargets,
    exitFocusPaths,
    isFocusPaths,
    focusTargetIds,
    navigatorTrace,
    resetTraceToStart,
    addTraceNeighbors,
    growableTraceNodeIds,
    traceScopeGraph,
    fullGraph,
  } = useInteractiveTrace(graph, flowNodes, flowEdges, config, model, isBaseRenderLimited);

  const [isRebuilding, setIsRebuilding] = useState(false);
  const [canvasResetKey, setCanvasResetKey] = useState(0);
  const [highlightedNodeId, setHighlightedNodeId] = useState<string | null>(null);
  const [expandedSchemaView, setExpandedSchemaView] = useState<ExpandedSchemaViewState | null>(null);
  const [showExpandedSchemaClusters, setShowExpandedSchemaClusters] = useState(true);
  const [viewportPreserveVersion, setViewportPreserveVersion] = useState(0);
  const [infoBarNodeId, setInfoBarNodeId] = useState<string | null>(null);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [isDetailSearchOpen, setIsDetailSearchOpen] = useState(false);
  const [isTraceTreeCollapsed, setIsTraceTreeCollapsed] = useState(true);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode | null>(null);
  const pendingAnalysisRef = useRef<AnalysisType | null>(null);
  const pendingSaveRef = useRef<PendingViewSave | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Stops the pending {@link SAVE_VIEW_TIMEOUT_MS} bookmark-save watchdog. */
  const clearSaveTimeout = useCallback(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearSaveTimeout, [clearSaveTimeout]);

  /** The currently active advanced bookmark profile (allowlist-based view). */
  const [activeAdvancedProfile, setActiveAdvancedProfile] = useState<FilterProfile | null>(null);
  const activeAdvancedProfileRef = useRef(activeAdvancedProfile);
  activeAdvancedProfileRef.current = activeAdvancedProfile;
  /** Transient AI preview, shown until the user saves or discards it. */
  const [aiPreview, setAiPreview] = useState<AiPreview | null>(null);
  const aiPreviewRef = useRef(aiPreview);
  aiPreviewRef.current = aiPreview;
  /** View (filter, mode, expanded schemas, viewport) saved before a locked mode; restored on exit.
   */
  const viewSnapshotRef = useRef<ViewSnapshot | null>(null);
  /** Live viewport reported by the canvas, read back when a locked mode is entered. */
  const currentViewportRef = useRef<{ x: number; y: number; zoom: number } | undefined>(undefined);
  /** Viewport to apply once after the next rebuild, then cleared. */
  const [pendingViewport, setPendingViewport] = useState<
    { x: number; y: number; zoom: number } | undefined
  >(undefined);

  const filterRef = useRef(filter);
  filterRef.current = filter;
  const modelRef = useRef(model);
  modelRef.current = model;
  const configRef = useRef(config);
  configRef.current = config;
  const graphModeRef = useRef(graphMode);
  graphModeRef.current = graphMode;
  const expandedSchemaViewRef = useRef(expandedSchemaView);
  expandedSchemaViewRef.current = expandedSchemaView;
  const pendingRefreshReset = useRef(false);
  const prevIsModeLocked = useRef(false);
  const rebuildStartRef = useRef(0);
  const rebuildTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const migratedViewsRef = useRef(new WeakMap<DatabaseModel, Set<string>>());
  const readyModelRef = useRef<DatabaseModel | null>(null);

  /**
   * Rebuilds the graph from `m` and `f`. Returns the node count (0 for deferred builds), or -1 when
   * the maxNodes admission check refused it. Both paths report synchronously, so no caller arms a
   * camera restore for a change that will not come.
   *
   * @param forceLayout - Build synchronously so the caller can read the node count at once.
   * @param modeOverride - Mode to build for when `graphMode` is flipped in the same tick.
   * @param annotatedNodeIds - Ids with an AI badge or footnote, so Dagre reserves their band;
   *   defaults to those of the shown AI preview or bookmark.
   */
  const rebuild = useCallback(
    (
      m: DatabaseModel,
      f: FilterState,
      cfg?: ExtensionConfig,
      forceLayout = false,
      modeOverride?: GraphMode,
      annotatedNodeIds?: readonly string[],
    ): number => {
      const mode = modeOverride ?? graphMode;
      const skipLayout = mode === 'overview';
      const display = aiPreviewDisplayFilter(
        f,
        aiPreviewRef.current !== null,
        m.schemas.map(s => s.name),
      );
      const shownAiMetadata =
        aiPreviewRef.current?.aiMetadata ?? activeAdvancedProfileRef.current?.aiMetadata;
      const annotated =
        annotatedNodeIds ??
        (shownAiMetadata ? annotatedNodeIdsFromAiMetadata(shownAiMetadata) : undefined);
      if (forceLayout) {
        return buildFromModel(m, display, cfg || config, skipLayout, annotated);
      }
      if (refusesBuild(m, display, cfg || config)) return -1;
      startTransition(() => {
        buildFromModel(m, display, cfg || config, skipLayout, annotated);
      });
      return 0;
    },
    [buildFromModel, refusesBuild, config, graphMode],
  );

  const rebuildRef = useRef(rebuild);
  rebuildRef.current = rebuild;

  const installModel = useCallback((trimmed: DatabaseModel) => {
    const f = getResetFilter(trimmed.schemas);
    const initialGraphMode = deriveInitialGraphMode({ filteredCount: trimmed.nodes.length, config });
    modelRef.current = trimmed;
    filterRef.current = f;
    graphModeRef.current = initialGraphMode;
    expandedSchemaViewRef.current = null;
    setModel(trimmed);
    setFilter(f);
    setGraphMode(initialGraphMode);
    setSchemaViewSoftDisabled(trimmed.nodes.length <= effectiveOverviewThreshold(config));
    setExpandedSchemaView(null);
    setActiveView(null);
    rebuild(trimmed, f, config, initialGraphMode === 'full', initialGraphMode);
  }, [config, rebuild]);

  // A finished build sets `graph`, also with nothing to draw; a running or failed one leaves none.
  useEffect(() => {
    if (!desktop || !model || model !== desktop.model || !graph) return;
    if (readyModelRef.current === model) return;
    readyModelRef.current = model;
    desktop.onInitialGraphReady(model);
  }, [desktop, model, graph]);

  const hostConfig = loaded?.config ?? desktop?.config;
  useEffect(() => {
    if (!hostConfig) return;
    setConfig(prev => (JSON.stringify(prev) === JSON.stringify(hostConfig) ? prev : hostConfig));
  }, [hostConfig]);

  /**
   * Rebuilds on settings change. Stands down while a load is pending, since that load rebuilds with
   * the new settings. A `rebuild-config` frame updates `prevConfigRef`, so one change builds once.
   */
  const prevConfigRef = useRef(config);
  const isLoadPending = desktop?.isLoadPending ?? false;
  useEffect(() => {
    const changed = prevConfigRef.current !== config;
    prevConfigRef.current = config;
    if (changed && !isLoadPending && model && isActive) {
      rebuild(model, filter, config);
    }
  }, [config, isLoadPending, model, isActive, filter, rebuild]);

  /**
   * Drops a pending AI-preview save once its preview is discarded or replaced, so it neither blocks
   * later saves nor surfaces a late failure over the new view.
   */
  const clearPendingAiPreviewSave = useCallback((previewSnapshot: AiPreview | null) => {
    const pending = pendingSaveRef.current;
    if (pending?.clearAiPreview && pending.aiPreviewSnapshot === previewSnapshot) {
      pendingSaveRef.current = null;
      clearSaveTimeout();
    }
  }, [clearSaveTimeout]);

  /**
   * Ends every scoped mode and drops the saved view snapshot, so no state built on the old model
   * survives a source change.
   */
  const resetScopedModes = useCallback(() => {
    clearPendingAiPreviewSave(aiPreviewRef.current);
    viewSnapshotRef.current = null;
    aiPreviewRef.current = null;
    setAiPreview(null);
    setActiveAdvancedProfile(null);
    setAnalysisMode(null);
    endTrace();
  }, [clearPendingAiPreviewSave, endTrace]);

  const targetModel = loaded?.model ?? desktop?.model;
  useEffect(() => {
    if (!targetModel || targetModel === model) return;
    if (model) resetScopedModes();
    installModel(targetModel);
  }, [targetModel, model, installModel, resetScopedModes]);

  /** Re-runs the load behind the current graph so a reload-class setting takes effect. */
  const reloadSourceRef = useRef<() => void>(() => {});
  const [backRequest, setBackRequest] = useState(0);
  reloadSourceRef.current = () => {
    if (!isActive) return;
    if (loaded) {
      if (!loaded.reloading) loaded.onReload?.();
      return;
    }
    desktop?.onReloadSource();
  };

  /** Returns to the start screen and resets exploration state. */
  const handleBack = useCallback(() => {
    resetScopedModes();
    setIsDetailOpen(false);
    setActiveView(null);
    desktop?.onBack();
  }, [resetScopedModes, desktop]);

  /** Names of allowlist node IDs missing from the model (stale objects). */
  const bookmarkStaleNames = useMemo(() => {
    if (!activeAdvancedProfile || !model) return [];
    const ids = activeAdvancedProfile.filter.allowlistNodeIds ?? [];
    return ids
      .filter(id => !model.catalog[id])
      .map(id => id.split('.').pop()?.replace(/[\[\]]/g, '') ?? id);
  }, [activeAdvancedProfile, model]);

  /** Single source of truth for scoped-mode UI permissions. */
  const modeCapabilities = useMemo(() => deriveModeCapabilities({
    traceMode: trace.mode,
    hasAnalysisMode: !!analysisMode,
    hasAiPreview: !!aiPreview,
    hasAdvancedView: !!activeAdvancedProfile,
  }), [trace.mode, analysisMode, aiPreview, activeAdvancedProfile]);
  const isModeLocked = modeCapabilities.isModeLocked;

  /**
   * Makes the canvas skip its fit on the next graph-data change. Arm it only once the change is
   * certain: a refused rebuild changes no data, so an armed skip would swallow a later fit.
   */
  const preserveViewportOnNextGraphChange = useCallback(() => {
    setViewportPreserveVersion((version) => version + 1);
  }, []);

  /** Reads the pre-lock view (filter, mode, expanded schemas, focus, viewport) from the live refs.
   */
  const captureViewSnapshot = useCallback((): ViewSnapshot => ({
    filter: filterRef.current,
    graphMode: graphModeRef.current,
    expandedSchemas: expandedSchemaViewRef.current
      ? Array.from(expandedSchemaViewRef.current.expandedSchemas)
      : [],
    focusNodeId: expandedSchemaViewRef.current?.focusNodeId ?? null,
    viewport: currentViewportRef.current,
  }), []);

  /** Records the live viewport for the snapshot taken on lock entry. */
  const handleCameraChange = useCallback((viewport: { x: number; y: number; zoom: number }) => {
    currentViewportRef.current = viewport;
  }, []);

  /** Keeps expanded schemas still in the model on settings change or Refresh. */
  const reconcileExpandedSchemaView = useCallback((m: DatabaseModel) => {
    const current = expandedSchemaViewRef.current;
    if (!current) return;
    const kept = retainExistingSchemas(current.expandedSchemas, new Set(m.schemas.map((s) => s.name)));
    setExpandedSchemaView(kept ? { focusNodeId: current.focusNodeId, expandedSchemas: kept } : null);
  }, []);

  /**
   * Restores the view saved on entering a locked mode or the AI preview, then clears the snapshot
   * and any AI preview. No-op when none is saved.
   *
   * The saved camera is armed only when the rebuild is admitted; a refused one leaves it pending
   * and it would snap to a stale viewport later.
   *
   * @param selection - Filter to apply; defaults to the saved one.
   */
  const restoreViewSnapshot = useCallback((selection?: FilterState) => {
    clearPendingAiPreviewSave(aiPreviewRef.current);
    const saved = viewSnapshotRef.current;
    viewSnapshotRef.current = null;
    aiPreviewRef.current = null;
    setAiPreview(null);
    if (saved && modelRef.current) {
      const restored = selection ?? saved.filter;
      setFilter(restored);
      setGraphMode(saved.graphMode);
      setExpandedSchemaView(saved.expandedSchemas.length > 0
        ? { focusNodeId: saved.focusNodeId, expandedSchemas: new Set(saved.expandedSchemas) }
        : null);
      const outcome = rebuildRef.current(
        modelRef.current,
        restored,
        configRef.current,
        false,
        saved.graphMode,
      );
      if (outcome !== -1) {
        preserveViewportOnNextGraphChange();
        if (saved.viewport) setPendingViewport(saved.viewport);
      }
    }
  }, [clearPendingAiPreviewSave, preserveViewportOnNextGraphChange]);

  useEffect(() => {
    const { shouldSnapshot, shouldRestore } = deriveViewSnapshotTransition(
      isModeLocked,
      prevIsModeLocked.current,
      !!viewSnapshotRef.current,
    );
    prevIsModeLocked.current = isModeLocked;

    if (shouldSnapshot) {
      viewSnapshotRef.current = captureViewSnapshot();
    } else if (shouldRestore && !aiPreviewRef.current) {
      restoreViewSnapshot();
    }
  }, [isModeLocked, captureViewSnapshot, restoreViewSnapshot]);

  const refreshView = useCallback((source: DatabaseModel, settings: ExtensionConfig) => {
    if (filterRef.current.allowlistNodeIds) {
      rebuildRef.current(source, filterRef.current, settings, true, 'full');
      return;
    }
    const f: FilterState = {
      ...getResetFilter(source.schemas),
      hideIsolated: filterRef.current.hideIsolated,
      exclusionPatterns: filterRef.current.exclusionPatterns,
    };
    setFilter(f);
    const mode = deriveInitialGraphMode({ filteredCount: source.nodes.length, config: settings });
    setGraphMode(mode);
    setSchemaViewSoftDisabled(source.nodes.length <= effectiveOverviewThreshold(settings));
    reconcileExpandedSchemaView(source);
    rebuildRef.current(source, f, settings, mode === 'full', mode);
  }, [reconcileExpandedSchemaView]);

  /** Stops the rebuild watchdog ({@link REBUILD_TIMEOUT_MS}) or the minimum-spinner hold. */
  const clearRebuildTimeout = useCallback(() => {
    if (rebuildTimeoutRef.current) {
      clearTimeout(rebuildTimeoutRef.current);
      rebuildTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearRebuildTimeout, [clearRebuildTimeout]);

  const armRebuildTimeout = useCallback(() => {
    clearRebuildTimeout();
    rebuildTimeoutRef.current = setTimeout(() => {
      rebuildTimeoutRef.current = null;
      pendingRefreshReset.current = false;
      setIsRebuilding(false);
      notifyUser('Refresh timed out. The view was reset. Try again.');
    }, REBUILD_TIMEOUT_MS);
  }, [clearRebuildTimeout, notifyUser]);

  /** Embedded views already hold their settings; the project shell requests the latest ones. */
  const handleRefresh = useCallback(() => {
    setCanvasResetKey((k) => k + 1);
    if (embedded) {
      if (model) refreshView(model, config);
      return;
    }
    pendingRefreshReset.current = true;
    armRebuildTimeout();
    host.post({ type: 'rebuild' });
  }, [embedded, model, config, refreshView, armRebuildTimeout, host]);

  const handleResetAll = useCallback(() => {
    if (model) {
      viewSnapshotRef.current = null;
      const f = getResetFilter(model.schemas);
      setFilter(f);
      const initialGraphMode = deriveInitialGraphMode({ filteredCount: model.nodes.length, config });
      setGraphMode(initialGraphMode);
      setSchemaViewSoftDisabled(model.nodes.length <= effectiveOverviewThreshold(config));
      setExpandedSchemaView(null);
      endTrace();
      rebuild(model, f, config, initialGraphMode === 'full', initialGraphMode);
    }
  }, [model, config, rebuild, endTrace]);

  /**
   * Rebuilds the graph structure, keeping the filter. Remounts the canvas ({@link canvasResetKey})
   * and arms a watchdog, so a lost reply cannot pin the spinner.
   */
  const handleRebuild = useCallback(() => {
    if (model) {
      setIsRebuilding(true);
      rebuildStartRef.current = Date.now();
      armRebuildTimeout();
    }
    setCanvasResetKey((k) => k + 1);
    host.post({ type: 'rebuild' });
  }, [host, model, armRebuildTimeout]);

  const isTraceActive = modeCapabilities.isTraceActive;

  const effectiveGraph = useMemo(
    () => (isTraceActive && traceGraph) ? traceGraph : graph,
    [isTraceActive, traceGraph, graph],
  );

  const effectiveNodes = useMemo(
    () => isTraceActive ? tracedNodes : flowNodes,
    [isTraceActive, tracedNodes, flowNodes],
  );

  useEffect(() => {
    if (
      highlightedNodeId &&
      effectiveNodes.length > 0 &&
      !effectiveNodes.some(n => n.id === highlightedNodeId)
    ) {
      setHighlightedNodeId(null);
    }
  }, [highlightedNodeId, effectiveNodes]);

  /**
   * Highlights a node; `toggle`, set for a click on the node itself, clears the highlight of the
   * highlighted one. Opens details on a find query or updates an open panel.
   */
  const handleNodeClick = useCallback(
    (nodeId: string, findQuery?: string, toggle = false) => {
      const highlighted = toggle && highlightedNodeId === nodeId ? null : nodeId;
      setHighlightedNodeId(highlighted);
      setInfoBarNodeId(prev => prev !== null ? highlighted : null);

      const node = model?.nodes.find(n => n.id === nodeId);
      if (!node) {
        webLog('Bridge', 'warn', 'handleNodeClick: node not in model');
        webLog('Bridge', 'debug', `handleNodeClick: "${nodeId}" not in model (${model?.nodes.length ?? 0} nodes)`);
        return;
      }
      if (!host.actions?.detail) return;
      if (isDetailOpen) {
        host.post({ type: 'update-detail', node, findQuery });
      } else if (findQuery) {
        host.post({ type: 'show-detail', node, findQuery });
        setIsDetailOpen(true);
      }
    },
    [model, host, isDetailOpen, highlightedNodeId, webLog],
  );

  /** Clears the node selection without selecting another. Used for the canvas click-away reset. */
  const handleClearSelection = useCallback(() => {
    setHighlightedNodeId(null);
    setInfoBarNodeId(null);
  }, []);

  const handleSchemaNodeSelect = useCallback(() => {
    setHighlightedNodeId(null);
    setInfoBarNodeId(null);
    if (host.actions?.detail && isDetailOpen) host.post({ type: 'update-detail' });
  }, [isDetailOpen, host]);

  /** Applies a trace from a node. The trace opens unselected, so no node dims. */
  const handleTraceApply = useCallback((cfg: { upstreamLevels: number; downstreamLevels: number }) => {
    handleClearSelection();
    applyTrace(cfg.upstreamLevels, cfg.downstreamLevels);
  }, [applyTrace, handleClearSelection]);

  /** Starts a trace with the default levels; the trace opens unselected, so no node dims. */
  const handleStartTraceImmediate = useCallback((nodeId: string) => {
    handleClearSelection();
    startTraceImmediate(nodeId);
  }, [startTraceImmediate, handleClearSelection]);

  const handleNodeContextMenu = useCallback(
    (node: FlowNode, x: number, y: number) => {
      if (node.type === 'schemaNode') {
        const schemaName = String((node.data as { schemaName?: string }).schemaName ?? '');
        if (!schemaName) { setContextMenu(null); return; }
        setContextMenu({
          kind: 'schema',
          x,
          y,
          schema: schemaName,
          isExpanded: expandedSchemaView?.expandedSchemas.has(schemaName) ?? false,
        });
        return;
      }
      if (node.type === 'columnTraceNode') {
        const { view } = node.data as ColumnTraceNodeData;
        const modelNode = modelRef.current?.nodes.find(n => n.id === view.id);
        setContextMenu({
          kind: 'object',
          x,
          y,
          nodeId: view.id,
          nodeName: view.label,
          schema: view.schema,
          objectType: view.objectType as ObjectType,
          externalType: modelNode?.externalType,
          externalUrl: modelNode?.externalUrl,
          fullName: modelNode?.fullName ?? view.id,
        });
        return;
      }
      const data = node.data;
      setContextMenu({
        kind: 'object',
        x,
        y,
        nodeId: node.id,
        nodeName: String(data.label),
        schema: String(data.schema),
        objectType: data.objectType as ObjectType,
        externalType: data.externalType as ExternalKind | undefined,
        externalUrl: data.externalUrl as string | undefined,
        fullName: String(data.fullName),
      });
    },
    [expandedSchemaView],
  );

  const handleViewDdl = useCallback(
    (nodeId: string) => {
      const node = model?.nodes.find(n => n.id === nodeId);
      if (!node || !host.actions?.detail) return;
      host.post({ type: 'show-detail', node });
      setIsDetailOpen(true);
    },
    [model, host],
  );

  const handleToggleType = useCallback(
    (type: ObjectType) => {
      const current = filterRef.current;
      const types = new Set(current.types);
      if (types.has(type)) types.delete(type);
      else types.add(type);
      const next = { ...current, types };
      filterRef.current = next;
      setFilter(next);
      if (modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
    },
    [],
  );

  /** Toggles whether isolated (no-edge) nodes should be hidden. */
  const handleToggleIsolated = useCallback(() => {
    const current = filterRef.current;
    const next = { ...current, hideIsolated: !current.hideIsolated };
    filterRef.current = next;
    setFilter(next);
    if (modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, []);

  /**
   * Checks a schema selection against `maxNodes`; the admission check shows the
   * refusal warning. Every in-canvas schema-filter handler calls it before committing.
   *
   * @returns `true` when the selection is within the limit.
   */
  const guardSchemaSelection = useCallback(
    (m: DatabaseModel, schemas: Set<string>): boolean => !refusesBuild(m, { schemas }, config),
    [refusesBuild, config],
  );

  /**
   * Schema focus control handler.
   *
   * @param schema - Target schema, or null to unfocus.
   * @param options - toggle, forceLayout, includeNeighbors.
   * @returns Post-filter node count, or `0` when the selection is refused.
   */
  const applyStarSchema = useCallback((
    schema: string | null,
    options: { toggle?: boolean; forceLayout?: boolean; includeNeighbors?: boolean } = {},
  ): number => {
    const { toggle = false, forceLayout = false, includeNeighbors = true } = options;
    const m = modelRef.current;
    if (!m) return 0;
    const current = filterRef.current;

    if (schema === null || (toggle && current.focusSchemas.has(schema))) {
      const allSchemas = new Set(m.schemas.map(s => s.name));
      if (!guardSchemaSelection(m, allSchemas)) return 0;
      const next = { ...current, focusSchemas: new Set<string>(), schemas: allSchemas };
      filterRef.current = next;
      const count = rebuildRef.current(m, next, configRef.current, forceLayout);
      setFilter(next);
      return count;
    }

    const schemas = includeNeighbors
      ? computeNeighborSchemas(m, schema)
      : new Set<string>([schema]);
    if (!guardSchemaSelection(m, schemas)) return 0;
    const next = {
      ...current,
      focusSchemas: includeNeighbors ? new Set([schema]) : new Set<string>(),
      schemas,
    };
    webLog(
      'Filter',
      'debug',
      `applyStarSchema: schema="${schema}", schemas=[${[...schemas].join(',')}], forceLayout=${forceLayout}`,
    );
    filterRef.current = next;
    const count = rebuildRef.current(m, next, configRef.current, forceLayout);
    setFilter(next);
    return count;
  }, [guardSchemaSelection, webLog]);

  const handleToggleFocusSchema = useCallback(
    (schema: string) => { applyStarSchema(schema, { toggle: true }); },
    [applyStarSchema],
  );

  const handleGraphModeChange = useCallback((mode: GraphMode) => {
    if (mode === graphModeRef.current) return;
    graphModeRef.current = mode;
    setGraphMode(mode);
    if (mode === 'full' && modelRef.current) {
      rebuildRef.current(modelRef.current, filterRef.current, configRef.current, true, 'full');
    }
  }, []);

  useEffect(() => {
    if (config.overview.enabled || graphMode === 'full') return;
    setGraphMode('full');
    if (model) rebuild(model, filter, config, true, 'full');
  }, [config, filter, graphMode, model, rebuild]);

  const { schemaNodes, schemaEdges } = useMemo(() => {
    if (!graph) return { schemaNodes: [], schemaEdges: [] };
    const { nodes, edges } = buildSchemaGraph(graph, config, graphDiagnostics);
    return { schemaNodes: nodes, schemaEdges: edges };
  }, [config, graph, graphDiagnostics]);

  const {
    clearExpandedSchemaView,
    collapsedSchemaNodeIds,
    collapseExpandedSchemaViewSchema: handleCollapseExpandedSchemaViewSchema,
    expandAllSchemas,
    expandedSchemaCount,
    expandedSchemaViewGraph,
    expandedSchemaViewRenderedCount,
    expandExpandedSchemaViewSchema: handleExpandExpandedSchemaViewSchema,
    openExpandedSchemaViewForNode: handleOpenExpandedSchemaViewForNode,
    toggleExpandedSchemaClusters: handleToggleExpandedSchemaClusters,
    centerExpandedSchemaViewSchema: handleCenterExpandedSchemaViewSchema,
  } = useExpandedSchemaView({
    config,
    expandedSchemaView,
    filterSchemas: filter.schemas,
    graph,
    graphMode,
    model,
    preserveViewportOnNextGraphChange,
    setExpandedSchemaView,
    setShowExpandedSchemaClusters,
    showExpandedSchemaClusters,
  });

  const handleExpandAllSchemas = useCallback(() => {
    expandAllSchemas(model?.schemas.map(s => s.name) ?? []);
  }, [expandAllSchemas, model]);

  const handleToggleExternalRefs = useCallback(() => {
    const current = filterRef.current;
    const next = { ...current, showExternalRefs: !current.showExternalRefs };
    filterRef.current = next;
    setFilter(next);
    if (modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, []);

  const handleToggleExternalRefType = useCallback((subType: 'file' | 'db') => {
    const current = filterRef.current;
    const externalRefTypes = new Set(current.externalRefTypes);
    if (externalRefTypes.has(subType)) externalRefTypes.delete(subType);
    else externalRefTypes.add(subType);
    const next = { ...current, externalRefTypes };
    filterRef.current = next;
    setFilter(next);
    if (modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, []);

  /** Adds a global exclusion regex pattern to filter out specific objects. */
  const handleAddExclusionPattern = useCallback((pattern: string) => {
    const current = filterRef.current;
    if (current.exclusionPatterns.includes(pattern)) return;
    const next = { ...current, exclusionPatterns: [...current.exclusionPatterns, pattern] };
    filterRef.current = next;
    setFilter(next);
    if (modelRef.current && rebuildRef.current(modelRef.current, next, configRef.current) !== -1) {
      preserveViewportOnNextGraphChange();
    }
  }, [preserveViewportOnNextGraphChange]);

  const handleRemoveExclusionPattern = useCallback((pattern: string) => {
    const current = filterRef.current;
    const next = { ...current, exclusionPatterns: current.exclusionPatterns.filter(p => p !== pattern) };
    filterRef.current = next;
    setFilter(next);
    if (modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, []);

  /** Applies a schema selection and rebuilds, unless the maxNodes guard refuses it. */
  const commitSchemaSelection = useCallback((nextSchemas: Set<string>) => {
    const prev = filterRef.current;
    const m = modelRef.current;
    if (m && !guardSchemaSelection(m, nextSchemas)) return;
    const next = { ...prev, schemas: nextSchemas, focusSchemas: new Set<string>() };
    filterRef.current = next;
    setFilter(next);
    if (m) rebuildRef.current(m, next, configRef.current);
  }, [guardSchemaSelection]);

  const handleToggleSchema = useCallback((schema: string) => {
    const schemas = new Set(filterRef.current.schemas);
    if (schemas.has(schema)) schemas.delete(schema);
    else schemas.add(schema);
    commitSchemaSelection(schemas);
  }, [commitSchemaSelection]);

  const handleSelectAllSchemas = useCallback((schemas: string[]) => {
    commitSchemaSelection(new Set([...filterRef.current.schemas, ...schemas]));
  }, [commitSchemaSelection]);

  const handleSelectNoneSchemas = useCallback((schemas: string[]) => {
    const nextSchemas = new Set(filterRef.current.schemas);
    for (const s of schemas) nextSchemas.delete(s);
    commitSchemaSelection(nextSchemas);
  }, [commitSchemaSelection]);

  const startAnalysis = useCallback((analysisGraph: NonNullable<typeof graph>, type: AnalysisType) => {
    const result = runAnalysis(analysisGraph, type, config.analysis, config.maxNodes);
    const totalNodes = result.groups.reduce((sum, g) => sum + g.nodeIds.length, 0);
    webLog(
      'Filter',
      'debug',
      `Analysis run: type="${type}" → ${result.groups.length} groups, ${totalNodes} total nodes`,
    );
    setAnalysisMode({ type, result, activeGroupId: null });
  }, [config.analysis, config.maxNodes, webLog]);

  const openAnalysis = useCallback((type: AnalysisType) => {
    endTrace();
    setIsDetailSearchOpen(false);
    setHighlightedNodeId(null);
    setInfoBarNodeId(null);

    const currentFilter = filterRef.current;
    if (type === 'orphans' && currentFilter.hideIsolated) {
      if (!viewSnapshotRef.current) viewSnapshotRef.current = captureViewSnapshot();
      const nextFilter = { ...currentFilter, hideIsolated: false };
      setFilter(nextFilter);
      pendingAnalysisRef.current = 'orphans';
      if (model) buildFromModel(model, nextFilter, config, graphMode === 'overview');
      return;
    }

    if (graph) startAnalysis(graph, type);
  }, [endTrace, model, graph, graphMode, config, buildFromModel, captureViewSnapshot, startAnalysis]);

  useEffect(() => {
    if (pendingAnalysisRef.current && graph) {
      const type = pendingAnalysisRef.current;
      pendingAnalysisRef.current = null;
      startAnalysis(graph, type);
    }
  }, [graph, startAnalysis]);

  useAppShortcut('excludeHighlightedNode', () => {
    if (!modeCapabilities.canExcludeHighlightedNode) return;
    if (!highlightedNodeId) return;
    const node = effectiveNodes.find((n) => n.id === highlightedNodeId);
    // As in the context menu: a pattern of an external reference can name a local object.
    if (!node || !hasLocalSchema({ externalType: node.data.externalType as ExternalKind | undefined })) return;
    const pattern = `^${escapeRegexLiteral(String(node.data.schema))}\\.${escapeRegexLiteral(String(node.data.label))}$`;
    handleAddExclusionPattern(pattern);
  });

  const closeAnalysis = useCallback(() => {
    endTrace();
    setAnalysisMode(null);
  }, [endTrace]);

  const selectAnalysisGroup = useCallback((groupId: string) => {
    if (!analysisMode || !graph) return;
    const group = analysisMode.result.groups.find(g => g.id === groupId);
    if (!group) return;

    webLog(
      'Filter',
      'debug',
      `Group selected: ${groupId} — ${group.nodeIds.length} nodeIds, flowNodes: ${flowNodes.length}`,
    );

    setAnalysisMode(prev => prev ? { ...prev, activeGroupId: groupId } : null);

    const nodeIdSet = new Set(group.nodeIds);
    if (analysisMode.type === 'hubs') {
      for (const hubId of group.nodeIds) {
        if (graph.hasNode(hubId)) {
          graph.forEachNeighbor(hubId, (neighbor) => nodeIdSet.add(neighbor));
        }
      }
    }

    const edgeIds = new Set<string>();
    if (analysisMode.type === 'longest-path') {
      for (let i = 0; i < group.nodeIds.length - 1; i++) {
        const edge = graph.edge(group.nodeIds[i], group.nodeIds[i + 1]);
        if (edge) edgeIds.add(edge);
      }
    } else {
      graph.forEachEdge((edge, _attrs, source, target) => {
        if (nodeIdSet.has(source) && nodeIdSet.has(target)) {
          edgeIds.add(edge);
        }
      });
    }

    const originId =
      analysisMode.type === 'hubs' || analysisMode.type === 'longest-path'
        ? group.nodeIds[0]
        : undefined;

    applyAnalysisSubset(nodeIdSet, edgeIds, originId, analysisMode.type);
  }, [analysisMode, graph, flowNodes.length, applyAnalysisSubset, webLog]);

  const clearAnalysisGroup = useCallback(() => {
    if (!analysisMode) return;
    setAnalysisMode(prev => prev ? { ...prev, activeGroupId: null } : null);
    endTrace();
  }, [analysisMode, endTrace]);

  const handlePendingViewportApplied = useCallback(() => {
    setPendingViewport(undefined);
  }, []);

  /**
   * Discards the AI preview and keeps the current selection. Restores the pre-preview mode,
   * expanded schemas and viewport. Under a locked mode the snapshot's filter is replaced instead,
   * so that mode's exit restores the rest.
   */
  const handleDiscardAiPreview = useCallback(() => {
    const selection = filterAfterAiPreviewDiscard(filterRef.current);
    if (!isModeLocked) {
      restoreViewSnapshot(selection);
      return;
    }
    clearPendingAiPreviewSave(aiPreviewRef.current);
    aiPreviewRef.current = null;
    setAiPreview(null);
    setFilter(selection);
    if (modelRef.current && rebuildRef.current(modelRef.current, selection, configRef.current) !== -1) {
      preserveViewportOnNextGraphChange();
    }
    if (viewSnapshotRef.current) {
      viewSnapshotRef.current = { ...viewSnapshotRef.current, filter: selection };
    }
  }, [isModeLocked, restoreViewSnapshot, clearPendingAiPreviewSave, preserveViewportOnNextGraphChange]);

  const discardAiPreviewRef = useRef(handleDiscardAiPreview);
  discardAiPreviewRef.current = handleDiscardAiPreview;

  /** Exits the active advanced bookmark view, which also ends it as the saved view to update. */
  const handleExitAdvancedBookmark = useCallback(() => {
    setActiveAdvancedProfile(null);
    setActiveView(null);
  }, []);

  useAppShortcut('exitMode', () => {
    if (aiPreview) {
      handleDiscardAiPreview();
    } else if (activeAdvancedProfile) {
      handleExitAdvancedBookmark();
    } else if (analysisMode) {
      if (analysisMode.activeGroupId) clearAnalysisGroup();
      else closeAnalysis();
    } else if (trace.mode !== 'none') {
      endTrace();
    } else if (expandedSchemaView) {
      const remaining = collapseLastExpandedSchema(expandedSchemaView.expandedSchemas);
      preserveViewportOnNextGraphChange();
      setExpandedSchemaView(remaining ? { focusNodeId: null, expandedSchemas: remaining } : null);
    }
  }, false, { allowEmptyTextEntry: true });

  const handleApplyView = useCallback((saved: FilterProfile) => {
    const profile = reconcileWithWarning(saved, model, host);
    const isAdvanced = profile.filter.allowlistNodeIds !== undefined;
    const restored = deserializeFilter(profile.filter);
    if (!isAdvanced && model && !guardSchemaSelection(model, restored.schemas)) return;
    clearPendingAiPreviewSave(aiPreviewRef.current);
    aiPreviewRef.current = null;
    setAiPreview(null);
    setAnalysisMode(null);
    endTrace();
    if (isAdvanced) {
      if (!viewSnapshotRef.current) viewSnapshotRef.current = captureViewSnapshot();
    } else {
      viewSnapshotRef.current = null;
      setActiveAdvancedProfile(null);
    }
    const shapeMode: GraphMode | undefined = isAdvanced
      ? 'full'
      : profile.graphMode
        && (profile.graphMode === 'full' || (config.overview.enabled && !schemaViewSoftDisabled))
        ? profile.graphMode
        : undefined;
    if (shapeMode) {
      graphModeRef.current = shapeMode;
      setGraphMode(shapeMode);
      setExpandedSchemaView(profile.expandedSchemaView
        ? {
            focusNodeId: profile.expandedSchemaView.focusNodeId,
            expandedSchemas: new Set(profile.expandedSchemaView.expandedSchemas),
          }
        : null);
      setShowExpandedSchemaClusters(profile.showExpandedSchemaClusters ?? true);
    }
    const targetMode = shapeMode ?? graphMode;
    if (isAdvanced) {
      if (model) restored.schemas = new Set(model.schemas.map(s => s.name));
      restored.types = new Set<ObjectType>(['table', 'view', 'procedure', 'function', 'external']);
      filterRef.current = restored;
      setFilter(restored);
      setActiveAdvancedProfile(profile);
      const annotatedNodeIds = profile.aiMetadata
        ? annotatedNodeIdsFromAiMetadata(profile.aiMetadata)
        : undefined;
      if (model) rebuild(model, restored, config, false, targetMode, annotatedNodeIds);
    } else {
      filterRef.current = restored;
      setFilter(restored);
      if (model) rebuild(model, restored, config, false, targetMode);
    }
    setActiveView({ ...profile, filter: serializeFilter(restored) });
  }, [model, config, rebuild, graphMode, schemaViewSoftDisabled, guardSchemaSelection, captureViewSnapshot, clearPendingAiPreviewSave, endTrace, host]);

  const onDesktopConfigChange = desktop?.onConfigChange;
  useEffect(() => subscribeMainView(host, msg => {
      if (msg.type === 'detail-closed') {
        setIsDetailOpen(false);
      } else if (msg.type === 'rebuild-config') {
        clearRebuildTimeout();
        const merged = mergeConfig(msg.config);
        setConfig(merged);
        prevConfigRef.current = merged;
        onDesktopConfigChange?.(merged);

        if (pendingRefreshReset.current && modelRef.current) {
          pendingRefreshReset.current = false;
          refreshView(modelRef.current, merged);
        } else if (modelRef.current && rebuildRef.current) {
          reconcileExpandedSchemaView(modelRef.current);
          rebuildRef.current(modelRef.current, filterRef.current, merged, false, graphModeRef.current);
        }

        const elapsed = Date.now() - rebuildStartRef.current;
        const MIN_REBUILD_SPINNER_MS = 2000;
        if (elapsed >= MIN_REBUILD_SPINNER_MS) {
          setIsRebuilding(false);
        } else {
          rebuildTimeoutRef.current = setTimeout(() => {
            rebuildTimeoutRef.current = null;
            setIsRebuilding(false);
          }, MIN_REBUILD_SPINNER_MS - elapsed);
        }
      } else if (msg.type === 'reload-source') {
        reloadSourceRef.current();
      } else if (msg.type === 'request-back') {
        setBackRequest((n) => n + 1);
      } else if (msg.type === 'ai-view-clear') {
        const active = aiPreviewRef.current;
        if (active && active.previewId === msg.previewId) discardAiPreviewRef.current();
      } else if (msg.type === 'save-view-result') {
        const ack: SaveViewResultMsg = msg;
        const pending = pendingSaveRef.current;
        if (!loaded || !pending) return;
        if (
          ack.sessionKey !== loaded.sessionKey
          || ack.sourceId !== loaded.sourceId
          || ack.revision !== loaded.revision
          || ack.requestId !== pending.requestId
          || ack.profileId !== pending.profile.id
          || (ack.profile && ack.profile.id !== pending.profile.id)
        ) {
          return;
        }
        pendingSaveRef.current = null;
        clearSaveTimeout();
        if (ack.status === 'failed') {
          notifyUser(ack.error || 'Failed to save bookmark.');
          return;
        }
        if (pending.clearAiPreview && aiPreviewRef.current !== pending.aiPreviewSnapshot) {
          return;
        }
        const committed = ack.profile ?? pending.profile;
        if (pending.nextFilter) {
          filterRef.current = pending.nextFilter;
          setFilter(pending.nextFilter);
        }
        if (pending.clearAiPreview) {
          aiPreviewRef.current = null;
          setAiPreview(null);
        }
        if (pending.activateProfile && committed.filter.allowlistNodeIds !== undefined) {
          setActiveAdvancedProfile(committed);
        }
        setActiveView(prev => (pending.activateProfile || prev?.id === committed.id ? committed : prev));
      } else if (msg.type === 'ai-view-preview') {
        const renderModel = modelRef.current;
        const { previewId, nodeIds } = msg;
        const receipt = (rendered: number, unresolved: string[], status: 'rendered' | 'refused') => {
          host.post({ type: 'view-render-result', previewId, status, rendered, of: nodeIds.length, unresolved });
        };
        if (!renderModel || !isActive || !modeCapabilities.canAcceptPreview || loaded?.reloading) {
          receipt(0, [], 'refused');
          return;
        }
        const { nodeIds: resolvedIds, unresolved, metadata } = reconcileAiView(nodeIds, msg.aiMetadata, renderModel);
        if (resolvedIds.length !== nodeIds.length || resolvedIds.length > configRef.current.renderLimit) {
          receipt(0, unresolved, 'refused');
          return;
        }
        // The canvas remounts on Refresh; the preview stays active across it.
        let reported = false;
        const preview: AiPreview = {
          previewId,
          name: msg.name,
          nodeIds: new Set(resolvedIds),
          aiMetadata: metadata,
          onRendered: (count, exact) => {
            if (reported || aiPreviewRef.current !== preview || modelRef.current !== renderModel) return;
            reported = true;
            receipt(count, unresolved, exact ? 'rendered' : 'refused');
          },
        };
        if (refuseOverObjectLimit(renderModel, configRef.current.maxNodes, 'Filter') !== null) {
          receipt(0, unresolved, 'refused');
          return;
        }
        if (!viewSnapshotRef.current) viewSnapshotRef.current = captureViewSnapshot();
        const bookmarkExitSelection = activeAdvancedProfileRef.current ? viewSnapshotRef.current.filter : null;
        if (activeAdvancedProfileRef.current) handleExitAdvancedBookmark();
        const allowlist = preview.nodeIds;
        clearPendingAiPreviewSave(aiPreviewRef.current);
        aiPreviewRef.current = preview;
        const next: FilterState = { ...(bookmarkExitSelection ?? filterRef.current), allowlistNodeIds: allowlist };
        filterRef.current = next;
        setFilter(next);
        graphModeRef.current = 'full';
        setGraphMode('full');
        setExpandedSchemaView(null);
        // Commit the preview with its graph so the previous layout cannot acknowledge it.
        rebuildRef.current(
          renderModel,
          next,
          configRef.current,
          true,
          'full',
          annotatedNodeIdsFromAiMetadata(metadata),
        );
        setAiPreview(preview);
      }
  }), [
    host,
    loaded,
    onDesktopConfigChange,
    modeCapabilities.canAcceptPreview,
    refreshView,
    refuseOverObjectLimit,
    isActive,
    clearRebuildTimeout,
    clearSaveTimeout,
    captureViewSnapshot,
    clearPendingAiPreviewSave,
    handleExitAdvancedBookmark,
    reconcileExpandedSchemaView,
    notifyUser,
  ]);

  const filterProfiles = loaded?.profiles ?? desktop?.filterProfiles ?? [];

  const scopedViewShown = !!aiPreview || !!activeAdvancedProfile;
  const filterKeyForHost = useMemo(() => {
    const { searchTerm: _, ...rest } = serializeFilter(
      userFilterForHost(filter, scopedViewShown, viewSnapshotRef.current),
    );
    return JSON.stringify(rest);
  }, [filter, scopedViewShown]);
  useEffect(() => {
    if (!model) return;
    const { searchTerm: _, ...filterForHost } = serializeFilter(
      userFilterForHost(filter, scopedViewShown, viewSnapshotRef.current),
    );
    const uiState = {
      filter: filterForHost,
      expandedSchemaView: expandedSchemaView
        ? {
            focusNodeId: expandedSchemaView.focusNodeId,
            expandedSchemas: serializeExpandedSchemas(expandedSchemaView.expandedSchemas),
          }
        : null,
      trace: {
        mode: trace.mode,
        selectedNodeId: trace.selectedNodeId,
        targetNodeId: trace.targetNodeId,
        upstreamLevels: trace.upstreamLevels,
        downstreamLevels: trace.downstreamLevels,
        analysisType: trace.analysisType,
        autoPromoted: trace.autoPromoted,
      },
      graphMode,
      filteredCount,
      renderLimitHit,
      screenState: {
        analytics: analysisMode
          ? {
              type: analysisMode.type,
              activeGroupId: analysisMode.activeGroupId,
              groups: analysisMode.result.groups.map(g => ({ id: g.id, label: g.label, nodeIds: g.nodeIds })),
            }
          : null,
        bookmark: activeAdvancedProfile
          ? {
              id: activeAdvancedProfile.id,
              name: activeAdvancedProfile.name,
              source: activeAdvancedProfile.source ?? null,
              allowlistNodeIds: activeAdvancedProfile.filter.allowlistNodeIds ?? [],
            }
          : null,
        detailOpen: isDetailOpen,
      },
    };
    host.post({ type: 'filter-changed', uiState });
  }, [
    filterKeyForHost,
    scopedViewShown,
    model,
    host,
    expandedSchemaView,
    trace.mode,
    trace.selectedNodeId,
    trace.targetNodeId,
    trace.upstreamLevels,
    trace.downstreamLevels,
    trace.analysisType,
    trace.autoPromoted,
    graphMode,
    filteredCount,
    renderLimitHit,
    analysisMode,
    activeAdvancedProfile,
    isDetailOpen,
  ]);

  const differsFromView = useMemo(
    () => activeView !== null && filterKey(serializeFilter(filter)) !== filterKey(activeView.filter),
    [activeView, filter],
  );
  /** Offers Update. Under an AI preview the shown filter is the preview's, not the user's. */
  const isViewModified = differsFromView && !aiPreview;

  const loadedSessionKey = loaded?.sessionKey;
  const loadedSourceId = loaded?.sourceId;
  const loadedRevision = loaded?.revision;
  // Legacy-encoded views are rewritten once per loaded model and persisted as v2.
  const onDesktopSaveProfiles = desktop?.onSaveProfiles;
  useEffect(() => {
    if (!model || !activeProjectId) return;
    let posted = migratedViewsRef.current.get(model);
    if (!posted) {
      posted = new Set<string>();
      migratedViewsRef.current.set(model, posted);
    }
    const migrated = filterProfiles
      .filter(profile => !posted.has(`${activeProjectId}:${profile.id}`))
      .flatMap(profile => migrateSavedView(profile, model) ?? []);
    if (!migrated.length) return;
    for (const profile of migrated) posted.add(`${activeProjectId}:${profile.id}`);
    if (!embedded) onDesktopSaveProfiles?.(activeProjectId, migrated);
    const scope = embedded && loadedSessionKey && loadedSourceId && loadedRevision
      ? { sessionKey: loadedSessionKey, sourceId: loadedSourceId, revision: loadedRevision }
      : undefined;
    for (const profile of migrated) {
      host.post({ type: 'save-view', projectId: activeProjectId, profile, ...scope });
    }
  }, [
    embedded,
    loadedSessionKey,
    loadedSourceId,
    loadedRevision,
    model,
    activeProjectId,
    filterProfiles,
    host,
    onDesktopSaveProfiles,
  ]);

  const isFilterDirty = useMemo(() => {
    if (!model) return false;
    if (activeViewId && !differsFromView) return false;
    const clean = getResetFilter(model.schemas);
    return filterKey(serializeFilter(filter)) !== filterKey(serializeFilter(clean));
  }, [model, filter, activeViewId, differsFromView]);

  /** Persists a filter profile to the store and the host. */
  const persistFilterProfile = useCallback((
    profile: FilterProfile,
    options?: {
      nextFilter?: FilterState;
      clearAiPreview?: boolean;
      activateProfile?: boolean;
    },
  ) => {
    if (!activeProjectId) return;

    const stamped: FilterProfile = {
      ...profile,
      nodeIdEncodingVersion: 2,
      graphMode,
      showExpandedSchemaClusters,
      expandedSchemaView: expandedSchemaView
        ? {
            focusNodeId: expandedSchemaView.focusNodeId,
            expandedSchemas: serializeExpandedSchemas(expandedSchemaView.expandedSchemas),
          }
        : undefined,
    };

    if (embedded && loaded) {
      if (pendingSaveRef.current) return;
      const requestId = crypto.randomUUID();
      pendingSaveRef.current = {
        requestId,
        sessionKey: loaded.sessionKey,
        sourceId: loaded.sourceId,
        revision: loaded.revision,
        profile: stamped,
        nextFilter: options?.nextFilter,
        clearAiPreview: options?.clearAiPreview,
        activateProfile: options?.activateProfile,
        aiPreviewSnapshot: aiPreviewRef.current,
      };
      clearSaveTimeout();
      saveTimeoutRef.current = setTimeout(() => {
        saveTimeoutRef.current = null;
        if (pendingSaveRef.current?.requestId !== requestId) return;
        pendingSaveRef.current = null;
        notifyUser('Saving bookmark timed out. Try again.');
      }, SAVE_VIEW_TIMEOUT_MS);
      host.post({
        type: 'save-view',
        projectId: activeProjectId,
        profile: stamped,
        requestId,
        sessionKey: loaded.sessionKey,
        sourceId: loaded.sourceId,
        revision: loaded.revision,
      });
      return;
    }

    onDesktopSaveProfiles?.(activeProjectId, [stamped]);
    host.post({ type: 'save-view', projectId: activeProjectId, profile: stamped });

    if (options?.clearAiPreview) setAiPreview(null);
    if (options?.activateProfile && stamped.filter.allowlistNodeIds !== undefined) {
      setActiveAdvancedProfile(stamped);
    }
    setActiveView(prev => (options?.activateProfile || prev?.id === stamped.id ? stamped : prev));
  }, [
    embedded,
    loaded,
    activeProjectId,
    host,
    graphMode,
    showExpandedSchemaClusters,
    expandedSchemaView,
    clearSaveTimeout,
    notifyUser,
    onDesktopSaveProfiles,
  ]);

  const handleSaveView = useCallback((name: string) => {
    if (!activeProjectId) {
      webLog('Project', 'warn', 'No active project — view not saved');
      return;
    }
    persistFilterProfile(newProfile(name, serializeFilter(filter)), { activateProfile: true });
  }, [activeProjectId, filter, persistFilterProfile, webLog]);

  const handleUpdateView = useCallback((profileId: string) => {
    if (!activeProjectId) return;
    const existing = filterProfiles.find(p => p.id === profileId);
    if (!existing) return;
    persistFilterProfile({ ...reconcileWithWarning(existing, model, host), filter: serializeFilter(filter) });
  }, [activeProjectId, filter, filterProfiles, persistFilterProfile, model, host]);

  /** Saves a node allowlist (trace, path or analysis result) as a permanent bookmark. */
  const saveAllowlistBookmark = useCallback((name: string, nodeIds: string[], source: 'trace' | 'analysis') => {
    const profile = newProfile(name, { ...serializeFilter(filter), allowlistNodeIds: nodeIds }, { source });
    persistFilterProfile(profile);
  }, [filter, persistFilterProfile]);

  const handleSaveTraceAsBookmark = useCallback((name: string, nodeIds: string[]) => {
    saveAllowlistBookmark(name, nodeIds, 'trace');
  }, [saveAllowlistBookmark]);

  const handleSaveAnalysisBookmark = useCallback((name: string, nodeIds: string[]) => {
    saveAllowlistBookmark(name, nodeIds, 'analysis');
  }, [saveAllowlistBookmark]);

  const handleSaveAiBookmark = useCallback((name: string) => {
    if (!aiPreview || !model) return;
    const display = aiPreviewDisplayFilter(filter, true, model.schemas.map(s => s.name));
    const profile = newProfile(
      name,
      { ...serializeFilter(display), allowlistNodeIds: Array.from(aiPreview.nodeIds) },
      { source: 'ai', aiMetadata: aiPreview.aiMetadata },
    );
    if (!embedded) setFilter(display);
    persistFilterProfile(profile, {
      clearAiPreview: true,
      activateProfile: true,
      nextFilter: embedded ? display : undefined,
    });
  }, [embedded, filter, aiPreview, model, persistFilterProfile]);

  const onDesktopDeleteProfile = desktop?.onDeleteProfile;
  const handleDeleteView = useCallback((profileId: string) => {
    if (!activeProjectId) return;
    if (activeViewId === profileId) setActiveView(null);
    if (activeAdvancedProfileRef.current?.id === profileId) setActiveAdvancedProfile(null);
    if (!embedded) onDesktopDeleteProfile?.(activeProjectId, profileId);
    host.post({ type: 'delete-view', projectId: activeProjectId, profileId });
  }, [embedded, activeProjectId, activeViewId, host, onDesktopDeleteProfile]);

  const filteredObjectIds = useMemo(() => new Set(flowNodes.map(n => n.id)), [flowNodes]);

  const { mode: displayMode } = deriveGraphDisplayMode({
    graphMode,
    filteredCount,
    config,
    renderLimitHit,
    expandedSchemaCount,
    schemaOverviewRenderedCount: schemaNodes.length,
    expandedSchemaViewRenderedCount,
    scopedModeActive: isTraceActive || !!aiPreview,
    scopedRenderedCount: isTraceActive ? trace.tracedNodeIds.size : tracedNodes.length,
  });

  const showRenderLimitNotice = displayMode === 'renderLimit';

  const renderSurface = useMemo(() => showRenderLimitNotice
    ? { nodes: [], edges: [] }
    : displayMode === 'scoped'
      ? { nodes: tracedNodes, edges: tracedEdges }
      : (displayMode === 'schemaExpanded' && expandedSchemaViewGraph)
        ? { nodes: expandedSchemaViewGraph.flowNodes, edges: expandedSchemaViewGraph.flowEdges }
        : displayMode === 'schemaOverview'
          ? { nodes: schemaNodes, edges: schemaEdges }
          : { nodes: flowNodes, edges: flowEdges },
  [showRenderLimitNotice, displayMode, tracedNodes, tracedEdges, expandedSchemaViewGraph, schemaNodes, schemaEdges, flowNodes, flowEdges]);
  const renderNodes = renderSurface.nodes;
  const renderEdges = renderSurface.edges;

  /**
   * Diagnostics context for the canvas error boundary and `render-state`; derived only when a
   * rendered input changes.
   */
  const graphErrorContext = useMemo(() => ({
    projectId: activeProjectId,
    sourceName,
    displayMode,
    graphMode,
    traceMode: trace.mode,
    expandedSchemas: serializeExpandedSchemas(expandedSchemaView?.expandedSchemas),
    renderedNodeCount: renderNodes.length,
    renderedEdgeCount: renderEdges.length,
    filteredCount,
    renderLimitHit,
    connectivity: summarizeRenderedConnectivity(
      renderNodes.map((n) => ({
        id: n.id,
        label: (n.data as { schemaName?: string; label?: string })?.schemaName
          ?? (n.data as { schemaName?: string; label?: string })?.label,
      })),
      renderEdges.map((e) => ({ source: e.source, target: e.target })),
    ),
  }), [
    activeProjectId,
    sourceName,
    displayMode,
    graphMode,
    trace.mode,
    expandedSchemaView,
    renderNodes,
    renderEdges,
    filteredCount,
    renderLimitHit,
  ]);

  if (isHidden) {
    return null;
  }

  const graphErrorResetKey = JSON.stringify({
    project: activeProjectId,
    source: sourceName,
    mode: displayMode,
    graphMode,
    traceMode: trace.mode,
    filter: serializeFilter(filter),
    expandedSchemas: serializeExpandedSchemas(expandedSchemaView?.expandedSchemas),
    showExpandedSchemaClusters,
  });

  const renderLimitNotice = showRenderLimitNotice ? (
    <div
      className="absolute inset-0 z-40 flex items-center justify-center"
      style={{ background: 'color-mix(in srgb, var(--ln-bg) 70%, transparent)' }}
    >
      <div
        className="text-center p-8 max-w-md rounded-lg"
        style={{ ...RENDER_LIMIT_SURFACE_STYLE, color: 'var(--ln-fg)' }}
      >
        <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>Render limit reached</div>
        <div style={{ fontSize: 13, color: 'var(--ln-fg-muted)' }}>
          {renderLimitText(settingsName)}
        </div>
      </div>
    </div>
  ) : null;

  const graphCanvas = (
    <ReactFlowProvider key={canvasResetKey}>
      <GraphCanvas
        renderLimitNotice={renderLimitNotice}
        flowNodes={renderNodes}
        flowEdges={renderEdges}
        graphMode={graphMode}
        onGraphModeChange={config.overview.enabled ? handleGraphModeChange : undefined}
        schemaViewSoftDisabled={schemaViewSoftDisabled}
        filteredObjectIds={filteredObjectIds}
        onOpenExpandedSchemaViewForNode={handleOpenExpandedSchemaViewForNode}
        onExpandExpandedSchemaViewSchema={handleExpandExpandedSchemaViewSchema}
        onCenterExpandedSchemaViewSchema={handleCenterExpandedSchemaViewSchema}
        isExpandedSchemaViewActive={displayMode === 'schemaExpanded' && !!expandedSchemaViewGraph}
        expandedSchemas={expandedSchemaView?.expandedSchemas}
        onResetExpandedSchemaView={clearExpandedSchemaView}
        showExpandedSchemaClusters={showExpandedSchemaClusters}
        onToggleExpandedSchemaClusters={handleToggleExpandedSchemaClusters}
        expandedSchemaCount={expandedSchemaCount}
        onExpandAllSchemas={handleExpandAllSchemas}
        collapsedSchemaNodeIds={collapsedSchemaNodeIds}
        trace={trace}
        filter={filter}
        filteredNodeCount={graph ? graph.order : null}
        highlightedNodeId={highlightedNodeId}
        graph={effectiveGraph}
        config={config}
        model={model}
        infoBarNodeId={infoBarNodeId}
        onCloseInfoBar={() => setInfoBarNodeId(null)}
        isDetailSearchOpen={isDetailSearchOpen}
        searchSqlBodies={searchSqlBodies}
        reportAction={reportAction}
        drawioExport={drawioExport}
        onToggleDetailSearch={() => setIsDetailSearchOpen(prev => !prev)}
        isTraceTreeCollapsed={isTraceTreeCollapsed}
        onToggleTraceTreeCollapsed={() => setIsTraceTreeCollapsed(prev => !prev)}
        traceScopeGraph={traceScopeGraph}
        modelGraph={fullGraph}
        setFocusTargets={setFocusTargets}
        exitFocusPaths={exitFocusPaths}
        isFocusPaths={isFocusPaths}
        focusTargetIds={focusTargetIds}
        navigatorTrace={navigatorTrace}
        onResetTrace={resetTraceToStart}
        onAddTraceNeighbors={addTraceNeighbors}
        onShrinkTraceLevel={pruneTraceLevel}
        growableTraceNodeIds={growableTraceNodeIds}
        onNodeClick={handleNodeClick}
        onClearSelection={handleClearSelection}
        onSchemaNodeSelect={handleSchemaNodeSelect}
        onNodeContextMenu={handleNodeContextMenu}
        onShowDetails={setInfoBarNodeId}
        onStartTraceImmediate={handleStartTraceImmediate}
        onTraceApply={handleTraceApply}
        onTraceEnd={endTrace}
        onResetAll={handleResetAll}
        onToggleType={handleToggleType}
        onToggleIsolated={handleToggleIsolated}
        onToggleFocusSchema={handleToggleFocusSchema}
        onToggleSchema={handleToggleSchema}
        onSelectAllSchemas={handleSelectAllSchemas}
        onSelectNoneSchemas={handleSelectNoneSchemas}
        onToggleExternalRefs={handleToggleExternalRefs}
        onToggleExternalRefType={handleToggleExternalRefType}
        exclusionPatterns={filter.exclusionPatterns}
        onAddExclusionPattern={handleAddExclusionPattern}
        onRemoveExclusionPattern={handleRemoveExclusionPattern}
        availableSchemas={model?.schemas.map(s => s.name) || []}
        renderedSchemas={renderedSchemas}
        graphErrorContext={graphErrorContext}
        graphErrorResetKey={graphErrorResetKey}
        analysisMode={analysisMode}
        onOpenAnalysis={openAnalysis}
        onCloseAnalysis={closeAnalysis}
        onSelectAnalysisGroup={selectAnalysisGroup}
        onClearAnalysisGroup={clearAnalysisGroup}
        onApplyPath={applyPath}
        isRebuilding={isRebuilding || !!loaded?.reloading}
        estimateTraceSize={estimateTraceSize}
        onRefresh={handleRefresh}
        onRebuild={loaded ? loaded.onReload : handleRebuild}
        rebuildLabel={loaded ? 'Refresh source' : undefined}
        onBack={loaded ? undefined : handleBack}
        onHelp={() => setIsHelpOpen(true)}
        sourceName={sourceName ?? undefined}
        filterProfiles={filterProfiles}
        activeProjectId={activeProjectId}
        activeViewId={activeViewId}
        isViewModified={isViewModified}
        onSaveView={bookmarksEnabled ? handleSaveView : undefined}
        onApplyView={handleApplyView}
        onDeleteView={handleDeleteView}
        onUpdateView={handleUpdateView}
        isFilterDirty={isFilterDirty}
        backRequest={backRequest}
        isModeLocked={isModeLocked}
        canEditTraceScope={modeCapabilities.canEditTraceScope}
        canStartNewScopedMode={modeCapabilities.canStartNewScopedMode}
        canSwitchGraphMode={modeCapabilities.canSwitchGraphMode}
        onSaveTraceBookmark={activeProjectId ? handleSaveTraceAsBookmark : undefined}
        onSaveAnalysisBookmark={activeProjectId ? handleSaveAnalysisBookmark : undefined}
        aiPreview={aiPreview}
        onSaveAiBookmark={activeProjectId ? handleSaveAiBookmark : undefined}
        onDiscardAiPreview={handleDiscardAiPreview}
        activeAdvancedProfile={activeAdvancedProfile}
        bookmarkStaleNames={bookmarkStaleNames}
        onExitAdvancedBookmark={handleExitAdvancedBookmark}
        viewportPreserveVersion={viewportPreserveVersion}
        onCameraChange={handleCameraChange}
        pendingViewport={pendingViewport}
        onPendingViewportApplied={handlePendingViewportApplied}
        useFullModel={useFullModel}
        onToggleFullModel={toggleUseFullModel}
        filteredOutCount={traceFilteredOutCount}
        onTraceAddNeighbor={addTraceNeighbor}
        onTracePruneNode={pruneTraceNode}
        onOpenDdlViewer={host.actions?.detail ? () => {
          const node = highlightedNodeId
            ? model?.nodes.find(candidate => candidate.id === highlightedNodeId)
            : undefined;
          if (node) {
            handleViewDdl(node.id);
          } else {
            host.post({ type: 'show-detail' });
            setIsDetailOpen(true);
          }
        } : undefined}
      />
    </ReactFlowProvider>
  );

  return (
    <>
      {loaded
        ? graphCanvas
        : (
          <ChatDock enabled={chatEnabled} unavailableReason={chatUnavailableReason}>
            {graphCanvas}
          </ChatDock>
        )}
      <HelpModal
        content={helpContent}
        bookmarksEnabled={bookmarksEnabled}
        drawioExport={drawioExport}
        detailEnabled={!!host.actions?.detail}
        isOpen={isHelpOpen}
        onClose={() => setIsHelpOpen(false)}
      />

      {contextMenu?.kind === 'object' && (
        <NodeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          nodeId={contextMenu.nodeId}
          nodeName={contextMenu.nodeName}
          schema={contextMenu.schema}
          objectType={contextMenu.objectType}
          externalType={contextMenu.externalType}
          externalUrl={contextMenu.externalUrl}
          fullName={contextMenu.fullName}
          isTracing={isModeLocked}
          removeAction={resolveRemoveAction(modeCapabilities, {
            hasAnalysisMode: !!analysisMode,
            isTraceOrigin: contextMenu.nodeId === trace.selectedNodeId,
          })}
          onClose={closeContextMenu}
          onTrace={(nodeId) => startTraceConfig(nodeId)}
          onFindPath={(nodeId) => startPathFinding(nodeId)}
          onViewDdl={host.actions?.detail ? handleViewDdl : undefined}
          onShowDetails={(nodeId) => setInfoBarNodeId(nodeId)}
          onExcludeNode={handleAddExclusionPattern}
          onTracePruneNode={pruneTraceNode}
          onCollapseSchema={
            displayMode === 'schemaExpanded' && hasLocalSchema(contextMenu)
              && expandedSchemaView?.expandedSchemas.has(contextMenu.schema)
              ? handleCollapseExpandedSchemaViewSchema
              : undefined
          }
        />
      )}

      {contextMenu?.kind === 'schema' && (
        <SchemaContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          schema={contextMenu.schema}
          isExpanded={contextMenu.isExpanded}
          disabledReason={isModeLocked ? 'Exit the active mode to change schema expansion' : undefined}
          onClose={closeContextMenu}
          onExpand={handleExpandExpandedSchemaViewSchema}
          onCollapse={handleCollapseExpandedSchemaViewSchema}
        />
      )}
    </>
  );
}
