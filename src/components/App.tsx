import { useState, useCallback, useRef, useEffect, startTransition, useMemo, type CSSProperties } from 'react';
import { ReactFlowProvider, type Node as FlowNode } from '@xyflow/react';
import { StartScreen } from './StartScreen';
import { CreateFlow } from './CreateFlow';
import { VisualizingScreen, type LoadingPhase } from './VisualizingScreen';
import { GraphCanvas } from './GraphCanvas';
import type { SearchSqlBodies } from './DetailSearchSidebar';
import { HelpModal, type HelpContent } from './HelpModal';
import { ChatDock, ChatDockStateContext } from './ChatDock';
import { NodeContextMenu, SchemaContextMenu } from './NodeContextMenu';
import { useExpandedSchemaView, type ExpandedSchemaViewState } from '../hooks/useExpandedSchemaView';
import { useGraphology } from '../hooks/useGraphology';
import { buildSchemaGraph } from '../engine/graphBuilder';
import {
  deriveGraphDisplayMode,
  deriveInitialGraphMode,
  RENDER_LIMIT_NOTICE,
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
import { useDacpacLoader } from '../hooks/useDacpacLoader';
import { HostContext, useHost } from '../contexts/HostContext';
import type { HostTransport } from '../ports';
import type { ColumnTraceNodeData, DatabaseModel, ObjectType, FilterState, ExtensionConfig, AnalysisMode, AnalysisType, GraphMode } from '../engine/types';
import { DEFAULT_CONFIG } from '../engine/types';
import { runAnalysis } from '../engine/graphAnalysis';
import { scopeModelForVisualize } from '../engine/modelFilters';
import { useWebviewDiagnostics } from '../hooks/useWebviewDiagnostics';
import { reconcileAiView, reconcileSavedView, migrateSavedView, annotatedNodeIdsFromAiMetadata } from './aiViewReconcile';
import { BRIDGE_PROTOCOL_VERSION, ExtensionToWebviewMsgSchema, parseRejectionLogs, validateBridgeFrame } from '../engine/shared/bridgeContract';
import { escapeRegexLiteral } from '../utils/sql';
import type { Project, FilterProfile, DacpacConnection, AIViewMetadata } from '../engine/projectStore';
import { createProject, addFilterProfile, deleteFilterProfile, serializeFilter, deserializeFilter } from '../engine/projectStore';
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
  /** Metadata provided by the AI regarding the purpose and logic of this view. */
  aiMetadata: AIViewMetadata;
}

type AppView = 'start' | 'create' | 'visualizing' | 'graph';

/** Timeout for dacpac file loading operations. */
const DACPAC_TIMEOUT_MS = 20_000;
/**
 * Timeout for live database connection and extraction operations. It outlasts the host's connect
 * retry window (`CONNECT_RETRY_WINDOW_MS`) plus a sign-in and one login attempt.
 */
const DB_TIMEOUT_MS = 150_000;
/** Minimum time to show the loading spinner to prevent visual flickering. */
const MIN_SPINNER_MS = 1200;
/** Watchdog for the host's `rebuild-config` reply; only that reply clears the rebuild spinner. */
const REBUILD_TIMEOUT_MS = 15_000;

/** Schemas joined to `schema` by an edge, including `schema` itself. */
function computeNeighborSchemas(model: DatabaseModel, schema: string): Set<string> {
  const focusNodeIds = new Set(model.nodes.filter(n => n.schema === schema).map(n => n.id));
  const nodeById = new Map(model.nodes.map(n => [n.id, n]));
  const neighborSchemas = new Set<string>([schema]);
  for (const e of model.edges) {
    if (focusNodeIds.has(e.source)) {
      const target = nodeById.get(e.target);
      if (target) neighborSchemas.add(target.schema);
    }
    if (focusNodeIds.has(e.target)) {
      const source = nodeById.get(e.source);
      if (source) neighborSchemas.add(source.schema);
    }
  }
  return neighborSchemas;
}

/** Position and target of the active context menu. */
interface ObjectContextMenuState {
  kind: 'object';
  /** X-coordinate in pixels. */
  x: number;
  /** Y-coordinate in pixels. */
  y: number;
  nodeId: string;
  nodeName: string;
  schema: string;
  externalType?: 'et' | 'file' | 'db';
  externalUrl?: string;
  fullName?: string;
  objectType: ObjectType;
}

/** State representing the position and target of a right-clicked schema cluster (Schema View). */
interface SchemaContextMenuState {
  kind: 'schema';
  /** X-coordinate in pixels. */
  x: number;
  /** Y-coordinate in pixels. */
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

/** Reconciles a saved view against the loaded model and warns about the references it drops. */
function reconcileWithWarning(profile: FilterProfile, model: DatabaseModel | null, host: HostTransport): FilterProfile {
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
  /** Whether the host supplies chat for this mount; off keeps the dock collapsed. */
  chatEnabled?: boolean;
  /** Why chat is off while `chatEnabled` is false; the dock's pane shows it. */
  chatUnavailableReason?: string;
  helpContent?: HelpContent;
  /** Searches bodies for the active source. Column search always uses the model. */
  searchSqlBodies?: SearchSqlBodies;
}

/** A validated model and settings snapshot. Change revision when replacing the snapshot. */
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
}

/** Mounts one graph revision without starting project discovery or the source wizard. */
export function LoadedWorkbench(props: LoadedWorkbenchProps) {
  const root = useRef<HTMLDivElement>(null);
  const [dockState] = useState<Record<string, unknown>>({});
  return (
    <HostContext.Provider value={props.host}>
      <ShortcutRoot.Provider value={root}>
        <ChatDockStateContext.Provider value={dockState}>
          <div ref={root} tabIndex={-1} className="h-full min-h-0">
            <Application key={JSON.stringify([props.sessionKey, props.sourceId, props.revision])}
              loaded={props} chatEnabled={props.chatEnabled} chatUnavailableReason={props.chatUnavailableReason}
              searchSqlBodies={props.searchSqlBodies} helpContent={props.helpContent} />
          </div>
        </ChatDockStateContext.Provider>
      </ShortcutRoot.Provider>
    </HostContext.Provider>
  );
}

/** Coordinates project navigation and the shared graph. */
export function App(props: AppProps) {
  return <Application {...props} />;
}

function Application({ loaded, chatEnabled, chatUnavailableReason, helpContent, searchSqlBodies }:
  AppProps & { loaded?: LoadedWorkbenchProps }) {
  const host = useHost();
  const { webLog, notifyUser, refuseOverObjectLimit, graphDiagnostics } = useWebviewDiagnostics();
  const embedded = !!loaded;
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const isAutoVisualize = !loaded && document.body.dataset.autoVisualize === 'true';
  const [view, setView] = useState<AppView>(loaded ? 'graph' : isAutoVisualize ? 'visualizing' : 'start');
  const [model, setModel] = useState<DatabaseModel | null>(null);
  const [config, setConfig] = useState<ExtensionConfig>(loaded?.config ?? DEFAULT_CONFIG);
  const [projects, setProjects] = useState<Project[]>([]);
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null);
  const [lastWizardView, setLastWizardView] = useState<'main' | 'projects'>('main');
  const [projectId, setActiveProjectId] = useState<string | null>(null);
  const bookmarksEnabled = !loaded || !!loaded.profiles;
  const activeProjectId = loaded?.profiles ? loaded.sourceId : projectId;
  /** The active saved view as applied (reconciled), the baseline of the modified check. */
  const [activeView, setActiveView] = useState<FilterProfile | null>(null);
  const activeViewId = activeView?.id ?? null;
  const [loadingProjectId, setLoadingProjectId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [loadingPhase, setLoadingPhase] = useState<LoadingPhase>('load');
  const [loadingStats, setLoadingStats] = useState<string | null>(null);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  /** What the visualizing screen is loading: Retry runs it again, Cancel returns to its source. */
  type LastLoad = { kind: 'project'; id: string }
    | { kind: 'create'; name: string; conn: DacpacConnection | null; schemas: Set<string> };
  const [lastLoad, setLastLoad] = useState<LastLoad | null>(null);
  /** Line the create form shows after a cancelled load. */
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [startScreenMessage, setStartScreenMessage] = useState<string | null>(null);

  const [sourceName, setSourceName] = useState<string | null>(loaded?.sourceName ?? (isAutoVisualize ? 'AdventureWorks (demo)' : null));

  const [filter, setFilter] = useState<FilterState>(() => getResetFilter([]));
  const [graphMode, setGraphMode] = useState<GraphMode>('full');
  const [schemaViewSoftDisabled, setSchemaViewSoftDisabled] = useState(false);

  const { flowNodes, flowEdges, graph, metrics, renderLimitHit, filteredCount, renderedSchemas, buildFromModel, refusesBuild } = useGraphology();
  const isBaseRenderLimited = renderLimitHit > 0 || filteredCount > config.renderLimit;
  const { trace, tracedNodes, tracedEdges, traceGraph, startTraceConfig, startTraceImmediate, applyTrace, startPathFinding, applyPath, applyAnalysisSubset, endTrace, useFullModel, toggleUseFullModel, filteredOutCount: traceFilteredOutCount, addTraceNeighbor, pruneTraceNode, pruneTraceLevel, estimateTraceSize, setFocusTargets, exitFocusPaths, isFocusPaths, focusTargetIds, navigatorTrace, resetTraceToStart, addTraceNeighbors, growableTraceNodeIds, traceScopeGraph, fullGraph } =
    useInteractiveTrace(graph, flowNodes, flowEdges, config, model, isBaseRenderLimited);

  /**
   * Updates the extension configuration; keeps the current object when the host resends equal
   * content.
   */
  const applyConfig = useCallback((cfg: ExtensionConfig) => {
    setConfig(prev => (JSON.stringify(prev) === JSON.stringify(cfg) ? prev : cfg));
  }, []);

  const dacpacLoader = useDacpacLoader(applyConfig, !loaded);

  /**
   * Rebuilds the graph from `m` and `f`. Returns the node count (0 for deferred builds), or -1 when
   * the maxNodes admission check refused it; both paths report that synchronously, so no caller
   * arms a camera restore for a change that will not come.
   *
   * @param forceLayout - Build synchronously so the caller can read the node count at once.
   * @param modeOverride - Mode to build for when the caller flips `graphMode` in the same tick; a
   *   caller switching mode must pass it so the right layout path is chosen.
   * @param annotatedNodeIds - Ids with an AI badge or footnote, so Dagre reserves their band;
   *   defaults to those of the shown AI preview or bookmark.
   */
  const rebuild = useCallback(
    (m: DatabaseModel, f: FilterState, cfg?: ExtensionConfig, forceLayout = false, modeOverride?: GraphMode, annotatedNodeIds?: readonly string[]): number => {
      const mode = modeOverride ?? graphMode;
      const skipLayout = mode === 'overview';
      const display = aiPreviewDisplayFilter(f, aiPreviewRef.current !== null, m.schemas.map(s => s.name));
      const shownAiMetadata = aiPreviewRef.current?.aiMetadata ?? activeAdvancedProfileRef.current?.aiMetadata;
      const annotated = annotatedNodeIds ?? (shownAiMetadata ? annotatedNodeIdsFromAiMetadata(shownAiMetadata) : undefined);
      if (forceLayout) {
        return buildFromModel(m, display, cfg || config, skipLayout, annotated);
      }
      if (refusesBuild(m, display, cfg || config)) return -1;
      startTransition(() => { buildFromModel(m, display, cfg || config, skipLayout, annotated); });
      return 0; // Count unavailable for deferred builds; callers requiring count use forceLayout
    },
    [buildFromModel, refusesBuild, config, graphMode]
  );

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

  const initialModel = loaded?.model;
  useEffect(() => {
    if (initialModel && initialModel !== model) installModel(initialModel);
  }, [initialModel, model, installModel]);

  const handleVisualize = useCallback(
    (dacpacModel: DatabaseModel, selectedSchemas: Set<string>) => {
      const trimmed = scopeModelForVisualize(dacpacModel, selectedSchemas, config.excludePatterns, notifyUser);
      const refusal = refuseOverObjectLimit(trimmed, config.maxNodes, 'Bridge');
      if (refusal !== null) {
        setLoadingError(refusal);
        return;
      }
      installModel(trimmed);
      setLoadingPhase('generate');
    },
    [installModel, config, notifyUser, refuseOverObjectLimit]
  );

  useEffect(() => {
    if (!dacpacLoader.model || dacpacLoader.isLoading) return;

    if (dacpacLoader.pendingAutoVisualize) {

      setSourceName(dacpacLoader.fileName || 'Demo');
      setView('visualizing');
      setLoadingPhase('parse');
      handleVisualize(dacpacLoader.model, new Set(dacpacLoader.model.schemas.map(s => s.name)));
      setActiveProjectId(dacpacLoader.projectId);
      dacpacLoader.clearAutoVisualize();
    } else if (dacpacLoader.pendingVisualize) {
      if (view !== 'visualizing') return; // guard: ignore stale responses after cancel
      setLoadingPhase('parse');
      handleVisualize(dacpacLoader.model, dacpacLoader.selectedSchemas);
      setActiveProjectId(dacpacLoader.projectId);
      dacpacLoader.clearPendingVisualize();
    }
  }, [
    view,
    dacpacLoader.pendingAutoVisualize, dacpacLoader.pendingVisualize,
    dacpacLoader.model, dacpacLoader.isLoading, dacpacLoader.selectedSchemas,
    dacpacLoader.fileName,
    handleVisualize, dacpacLoader.clearAutoVisualize, dacpacLoader.clearPendingVisualize,
  ]);

  const visualizingEnteredAt = useRef<number>(0);
  useEffect(() => {
    if (view === 'visualizing') visualizingEnteredAt.current = Date.now();
  }, [view]);

  useEffect(() => {
    if (view !== 'visualizing' || loadingPhase !== 'generate' || flowNodes.length === 0) return;
    const remaining = Math.max(0, MIN_SPINNER_MS - (Date.now() - visualizingEnteredAt.current));
    if (remaining <= 0) { setView('graph'); setLoadingError(null); return; }
    const t = setTimeout(() => { setView('graph'); setLoadingError(null); }, remaining);
    return () => clearTimeout(t);
  }, [view, loadingPhase, flowNodes.length]);

  useEffect(() => {
    if (view !== 'visualizing') return;
    if (dacpacLoader.status?.type === 'error') {
      setLoadingError(dacpacLoader.status.text);
    } else if (dacpacLoader.status?.type === 'success' && dacpacLoader.model) {
      setLoadingStats(dacpacLoader.status.text);
    }
  }, [view, dacpacLoader.status, dacpacLoader.model]);

  const visualizingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (view !== 'visualizing' || loadingError) {
      if (visualizingTimeoutRef.current) {
        clearTimeout(visualizingTimeoutRef.current);
        visualizingTimeoutRef.current = null;
      }
      return;
    }

    if (visualizingTimeoutRef.current) clearTimeout(visualizingTimeoutRef.current);

    const ms = dacpacLoader.loadingContext === 'database' ? DB_TIMEOUT_MS : DACPAC_TIMEOUT_MS;
    visualizingTimeoutRef.current = setTimeout(() => {
      const msg = loadingPhase === 'load'
        ? 'Loading timed out. The file or database did not respond in time.'
        : 'Processing timed out. The model may be too large.';
      setLoadingError(msg);
    }, ms);

    return () => {
      if (visualizingTimeoutRef.current) clearTimeout(visualizingTimeoutRef.current);
    };
  }, [view, loadingPhase, dacpacLoader.status, dacpacLoader.loadingContext, loadingError]);

  /**
   * Rebuilds the graph when settings change. Stands down while a load is pending (the load rebuilds
   * with the new settings); a `rebuild-config` frame marks its config as seen so one change builds
   * once.
   */
  const prevConfigRef = useRef(config);
  const isLoadPending = dacpacLoader.pendingAutoVisualize || dacpacLoader.pendingVisualize;
  useEffect(() => {
    const changed = prevConfigRef.current !== config;
    prevConfigRef.current = config;
    if (changed && !isLoadPending && model && view === 'graph') {
      rebuild(model, filter, config);
    }
  }, [config, isLoadPending, model, view, filter, rebuild]);


  const handleCreateNew = useCallback(() => {
    dacpacLoader.resetToStart();
    setStartScreenMessage(null);
    setLastLoad(null);
    setCreateNotice(null);
    setView('create');
  }, [dacpacLoader.resetToStart]);

  const handleOpenProject = useCallback((id: string) => {
    setLoadingProjectId(id);
    setLoadingPhase('load');
    setLoadingStats(null);
    setLoadingError(null);
    setActiveProjectId(id);
    setLastOpenedId(id);

    const project = projects.find(p => p.id === id);
    if (project) {
      setSourceName(project.name);
    }

    host.post({ type: 'save-wizard-view', view: 'projects' });
    setLastLoad({ kind: 'project', id });
    dacpacLoader.loadProject(id);
    setView('visualizing');
  }, [projects, dacpacLoader.loadProject, host]);

  const handleOpenLatest = useCallback(() => {
    if (!lastOpenedId) return;
    handleOpenProject(lastOpenedId);
  }, [lastOpenedId, handleOpenProject]);

  const handleDeleteProject = useCallback((id: string) => {
    setProjects(prev => prev.filter(p => p.id !== id));
    if (activeProjectId === id) setActiveProjectId(null);
    host.post({ type: 'delete-project', id });
  }, [activeProjectId, host]);

  const handleDeleteAllProjects = useCallback(() => {
    setProjects([]);
    setActiveProjectId(null);
    projects.forEach(p => host.post({ type: 'delete-project', id: p.id }));
  }, [projects, host]);

  const handleDemoClick = useCallback(() => {
    setLoadingPhase('load');
    setLoadingStats(null);
    setLoadingError(null);
    setStartScreenMessage(null);
    setActiveProjectId(null);
    setSourceName('AdventureWorks (demo)');
    setLastLoad(null);
    dacpacLoader.loadDemo();
    setView('visualizing');
  }, [dacpacLoader.loadDemo]);

  /**
   * Re-runs the load behind the current graph so a reload-class setting takes effect; a source with
   * no stored path is warned.
   */
  const reloadSourceRef = useRef<() => void>(() => {});
  const [backRequest, setBackRequest] = useState(0);
  reloadSourceRef.current = () => {
    if (view !== 'graph') return;
    if (loaded) {
      if (!loaded.reloading) loaded.onReload?.();
      return;
    }
    if (!activeProjectId && !dacpacLoader.isDemo) {
      host.post({ type: 'show-warning', text: 'Reopen the .dacpac file to apply the changed setting.' });
      return;
    }
    resetScopedModes();
    if (activeProjectId) handleOpenProject(activeProjectId);
    else handleDemoClick();
  };

  /**
   * Cancels the load. One started from the create form returns to that form with its values (the
   * loader keeps the source and the schema choice; `lastLoad` carries the project name); any other
   * load returns to the start view.
   */
  const handleCancelVisualizing = useCallback(() => {
    const toForm = lastLoad?.kind === 'create';
    dacpacLoader.cancelLoading();
    setCreateNotice(toForm ? 'Connection canceled. Your details are still filled in.' : null);
    setView(toForm ? 'create' : 'start');
    setLoadingProjectId(null);
    setLoadingError(null);
    setActiveProjectId(null);
  }, [dacpacLoader.cancelLoading, lastLoad]);

  /** Returns to start after an error, preserving the error message. */
  const handleBackFromError = useCallback(() => {
    setStartScreenMessage(loadingError);
    dacpacLoader.resetToStart();
    setView('start');
    setLoadingProjectId(null);
    setLoadingError(null);
    setActiveProjectId(null);
  }, [loadingError, dacpacLoader.resetToStart]);

  const handleCreateVisualize = useCallback((projectName: string, conn: DacpacConnection | null, schemas: Set<string>) => {
    setLoadingPhase('load');
    setLoadingStats(null);
    setLoadingError(null);
    setCreateNotice(null);
    setSourceName(projectName);

    if (conn) {
      const project = createProject(projectName, conn);
      setActiveProjectId(project.id);

      host.post({ type: 'save-project', project });
      dacpacLoader.visualize(schemas, projectName, project.id);
    } else {
      dacpacLoader.visualize(schemas, projectName);
    }

    setLastLoad({ kind: 'create', name: projectName, conn, schemas });
    setView('visualizing');
  }, [dacpacLoader.visualize, host]);

  /** Re-runs the failed load; only a saved project or a live database can run again. */
  const retryLoad = useMemo(() => {
    if (lastLoad?.kind === 'project') return () => handleOpenProject(lastLoad.id);
    if (lastLoad?.kind === 'create' && lastLoad.conn === null) {
      return () => handleCreateVisualize(lastLoad.name, null, lastLoad.schemas);
    }
    return null;
  }, [lastLoad, handleOpenProject, handleCreateVisualize]);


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

  /** The currently active advanced bookmark profile (allowlist-based view). */
  const [activeAdvancedProfile, setActiveAdvancedProfile] = useState<FilterProfile | null>(null);
  const activeAdvancedProfileRef = useRef(activeAdvancedProfile);
  activeAdvancedProfileRef.current = activeAdvancedProfile;
  /** Transient AI preview — shown before user decides to save as bookmark. */
  const [aiPreview, setAiPreview] = useState<AiPreview | null>(null);
  const aiPreviewRef = useRef(aiPreview);
  aiPreviewRef.current = aiPreview;
  /**
   * View (filter, mode, expanded schemas, viewport) saved before a locked mode; restored on exit.
   */
  const viewSnapshotRef = useRef<ViewSnapshot | null>(null);
  /** Live viewport reported by the canvas, read back when a locked mode is entered. */
  const currentViewportRef = useRef<{ x: number; y: number; zoom: number } | undefined>(undefined);
  /** Viewport to apply once after the next rebuild, then cleared. */
  const [pendingViewport, setPendingViewport] = useState<{ x: number; y: number; zoom: number } | undefined>(undefined);

  /**
   * Ends every scoped mode and drops the saved view snapshot, so no state built on the old model
   * survives a source change.
   */
  const resetScopedModes = useCallback(() => {
    viewSnapshotRef.current = null;
    aiPreviewRef.current = null;
    setAiPreview(null);
    setActiveAdvancedProfile(null);
    setAnalysisMode(null);
    endTrace();
  }, [endTrace]);

  /** Returns to the start screen and resets exploration state. */
  const handleBack = useCallback(() => {
    dacpacLoader.resetToStart();
    setView('start');
    resetScopedModes();
    setIsDetailOpen(false);
    setLoadingProjectId(null);
    setLoadingError(null);
    setStartScreenMessage(null);
    setActiveProjectId(null);
    setActiveView(null);
    host.post({ type: 'request-projects' });
  }, [dacpacLoader.resetToStart, resetScopedModes, host]);

  /** Names of allowlist node IDs no longer present in the model (stale objects). */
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

  const filterRef = useRef(filter);
  filterRef.current = filter;
  const modelRef = useRef(model);
  modelRef.current = model;
  const configRef = useRef(config);
  configRef.current = config;
  const rebuildRef = useRef(rebuild);
  rebuildRef.current = rebuild;
  const graphModeRef = useRef(graphMode);
  graphModeRef.current = graphMode;
  const expandedSchemaViewRef = useRef(expandedSchemaView);
  expandedSchemaViewRef.current = expandedSchemaView;
  const pendingRefreshReset = useRef(false);
  const prevIsModeLocked = useRef(false);
  /**
   * Makes the canvas skip its fit on the next graph-data change. Arm it only once the change is
   * known to come: a refused rebuild changes no data, so an armed skip would swallow an unrelated
   * later fit.
   */
  const preserveViewportOnNextGraphChange = useCallback(() => {
    setViewportPreserveVersion((version) => version + 1);
  }, []);

  /**
   * Reads the pre-lock view (filter, mode, expanded schemas, focus, viewport) off the live refs.
   */
  const captureViewSnapshot = useCallback((): ViewSnapshot => ({
    filter: filterRef.current,
    graphMode: graphModeRef.current,
    expandedSchemas: expandedSchemaViewRef.current ? Array.from(expandedSchemaViewRef.current.expandedSchemas) : [],
    focusNodeId: expandedSchemaViewRef.current?.focusNodeId ?? null,
    viewport: currentViewportRef.current,
  }), []);

  /** Reports the live viewport so lock entry can capture it in the view snapshot. */
  const handleCameraChange = useCallback((viewport: { x: number; y: number; zoom: number }) => {
    currentViewportRef.current = viewport;
  }, []);

  /**
   * Keeps expanded schemas still in the model, not collapsing all, on settings change or Refresh.
   */
  const reconcileExpandedSchemaView = useCallback((m: DatabaseModel) => {
    const current = expandedSchemaViewRef.current;
    if (!current) return;
    const kept = retainExistingSchemas(current.expandedSchemas, new Set(m.schemas.map((s) => s.name)));
    setExpandedSchemaView(kept ? { focusNodeId: current.focusNodeId, expandedSchemas: kept } : null);
  }, []);

  /**
   * Restores the view (mode, expanded schemas, viewport) saved on entering a locked mode or the AI
   * preview, then clears the snapshot and any AI preview. No-op when none is saved.
   *
   * The saved camera is armed only when the rebuild is admitted; a refused one (maxNodes lowered
   * meanwhile) leaves it pending and it would snap to a stale viewport later.
   *
   * @param selection - Filter to apply; defaults to the one saved in the snapshot.
   */
  const restoreViewSnapshot = useCallback((selection?: FilterState) => {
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
      const outcome = rebuildRef.current(modelRef.current, restored, configRef.current, false, saved.graphMode);
      if (outcome !== -1) {
        preserveViewportOnNextGraphChange();
        if (saved.viewport) setPendingViewport(saved.viewport);
      }
    }
  }, [preserveViewportOnNextGraphChange]);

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

  /** An embedded view already has its settings. The project shell requests the latest ones. */
  const handleRefresh = useCallback(() => {
    setCanvasResetKey((k) => k + 1);
    if (embedded) {
      if (model) refreshView(model, config);
      return;
    }
    pendingRefreshReset.current = true;
    host.post({ type: 'rebuild' });
  }, [embedded, model, config, refreshView, host]);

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

  const rebuildStartRef = useRef(0);
  const rebuildTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Stops the pending rebuild timer: the {@link REBUILD_TIMEOUT_MS} watchdog or the minimum-spinner
   * hold.
   */
  const clearRebuildTimeout = useCallback(() => {
    if (rebuildTimeoutRef.current) {
      clearTimeout(rebuildTimeoutRef.current);
      rebuildTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearRebuildTimeout, [clearRebuildTimeout]);

  /**
   * Rebuilds the graph structure, keeping the current filter. Remounts the canvas
   * ({@link canvasResetKey}) first and arms a watchdog, so a lost reply cannot pin the spinner.
   */
  const handleRebuild = useCallback(() => {
    if (model) {
      setIsRebuilding(true);
      rebuildStartRef.current = Date.now();
      clearRebuildTimeout();
      rebuildTimeoutRef.current = setTimeout(() => {
        rebuildTimeoutRef.current = null;
        pendingRefreshReset.current = false;
        setIsRebuilding(false);
        notifyUser('Refresh timed out waiting for the extension. The view was reset; try again.');
      }, REBUILD_TIMEOUT_MS);
    }
    setCanvasResetKey((k) => k + 1);
    host.post({ type: 'rebuild' });
  }, [host, model, clearRebuildTimeout, notifyUser]);

  const isTraceActive = modeCapabilities.isTraceActive;

  const effectiveGraph = useMemo(
    () => (isTraceActive && traceGraph) ? traceGraph : graph,
    [isTraceActive, traceGraph, graph]
  );

  const effectiveNodes = useMemo(
    () => isTraceActive ? tracedNodes : flowNodes,
    [isTraceActive, tracedNodes, flowNodes]
  );

  useEffect(() => {
    if (highlightedNodeId && effectiveNodes.length > 0 && !effectiveNodes.some(n => n.id === highlightedNodeId)) {
      setHighlightedNodeId(null);
    }
  }, [highlightedNodeId, effectiveNodes]);

  /** Handles a click on a graph node to highlight it and potentially open details. */
  const handleNodeClick = useCallback(
    (nodeId: string, findQuery?: string) => {
      const toggled = highlightedNodeId === nodeId ? null : nodeId;
      setHighlightedNodeId(toggled);
      setInfoBarNodeId(prev => prev !== null ? toggled : null);

      const node = model?.nodes.find(n => n.id === nodeId);
      if (!node) {
        webLog('Bridge', 'warn', 'handleNodeClick: node not in model');
        webLog('Bridge', 'debug', `handleNodeClick: "${nodeId}" not in model (${model?.nodes.length ?? 0} nodes)`);
        return;
      }
      if (isDetailOpen) {
        host.post({ type: 'update-detail', node, findQuery });
      } else if (findQuery) {
        host.post({ type: 'show-detail', node, findQuery });
        setIsDetailOpen(true);
      }
    },
    [model, host, isDetailOpen, highlightedNodeId, webLog]
  );

  /** Drops the node selection without selecting another — the canvas's click-away reset. */
  const handleClearSelection = useCallback(() => {
    setHighlightedNodeId(null);
    setInfoBarNodeId(null);
  }, []);

  const handleSchemaNodeSelect = useCallback(() => {
    setHighlightedNodeId(null);
    setInfoBarNodeId(null);
    if (isDetailOpen) host.post({ type: 'update-detail' });
  }, [isDetailOpen, host]);

  /** Applies a lineage trace from a specific node; the trace opens unselected, so no node dims. */
  const handleTraceApply = useCallback((config: { upstreamLevels: number; downstreamLevels: number }) => {
    handleClearSelection();
    applyTrace(config.upstreamLevels, config.downstreamLevels);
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
          externalType: modelNode?.externalType as ObjectContextMenuState['externalType'],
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
        externalType: data.externalType as ObjectContextMenuState['externalType'],
        externalUrl: data.externalUrl as string | undefined,
        fullName: String(data.fullName),
      });
    },
    [expandedSchemaView]
  );

  const handleViewDdl = useCallback(
    (nodeId: string) => {
      const node = model?.nodes.find(n => n.id === nodeId);
      if (!node) return;
      host.post({ type: 'show-detail', node });
      setIsDetailOpen(true);
    },
    [model, host]
  );

  const handleToggleType = useCallback(
    (type: ObjectType) => {
      const types = new Set(filter.types);
      if (types.has(type)) types.delete(type);
      else types.add(type);
      const next = { ...filter, types };
      setFilter(() => next);
      if (model) rebuild(model, next, config);
    },
    [filter, model, config, rebuild]
  );

  /** Toggles whether isolated (no-edge) nodes should be hidden. */
  const handleToggleIsolated = useCallback(() => {
    const next = { ...filter, hideIsolated: !filter.hideIsolated };
    setFilter(() => next);
    if (model) rebuild(model, next, config);
  }, [filter, model, config, rebuild]);

  /**
   * Refuses a schema selection that would exceed `dataLineageViz.maxNodes`, via the build's
   * admission check (which shows the refusal warning). Every in-canvas schema-filter handler calls
   * it before committing.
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
    options: { toggle?: boolean; forceLayout?: boolean; includeNeighbors?: boolean } = {}
  ): number => {
    const { toggle = false, forceLayout = false, includeNeighbors = true } = options;
    if (!model) return 0;

    if (schema === null || (toggle && filter.focusSchemas.has(schema))) {
      const allSchemas = new Set(model.schemas.map(s => s.name));
      if (!guardSchemaSelection(model, allSchemas)) return 0;
      const next = { ...filter, focusSchemas: new Set<string>(), schemas: allSchemas };
      const count = rebuild(model, next, config, forceLayout);
      setFilter(next);
      return count;
    }

    const schemas = includeNeighbors
      ? computeNeighborSchemas(model, schema)
      : new Set<string>([schema]);
    if (!guardSchemaSelection(model, schemas)) return 0;
    const next = { ...filter, focusSchemas: includeNeighbors ? new Set([schema]) : new Set<string>(), schemas };
    webLog('Filter', 'debug', `applyStarSchema: schema="${schema}", schemas=[${[...schemas].join(',')}], forceLayout=${forceLayout}`);
    const count = rebuild(model, next, config, forceLayout);
    setFilter(next);
    return count;
  }, [host, model, config, rebuild, filter, guardSchemaSelection, webLog]);

  const handleToggleFocusSchema = useCallback(
    (schema: string) => { applyStarSchema(schema, { toggle: true }); },
    [applyStarSchema]
  );


  const handleGraphModeChange = useCallback((mode: GraphMode) => {
    if (mode === graphMode) return;
    setGraphMode(mode);
    if (mode === 'full' && model) {
      rebuild(model, filter, config, true, 'full');
    }
  }, [graphMode, model, filter, config, rebuild]);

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
    const next = { ...filter, showExternalRefs: !filter.showExternalRefs };
    setFilter(() => next);
    if (model) rebuild(model, next, config);
  }, [filter, model, config, rebuild]);

  const handleToggleExternalRefType = useCallback((subType: 'file' | 'db') => {
    const externalRefTypes = new Set(filter.externalRefTypes);
    if (externalRefTypes.has(subType)) externalRefTypes.delete(subType);
    else externalRefTypes.add(subType);
    const next = { ...filter, externalRefTypes };
    setFilter(() => next);
    if (model) rebuild(model, next, config);
  }, [filter, model, config, rebuild]);

  /** Adds a global exclusion regex pattern to filter out specific objects. */
  const handleAddExclusionPattern = useCallback((pattern: string) => {
    const current = filterRef.current;
    if (current.exclusionPatterns.includes(pattern)) return;
    const next = { ...current, exclusionPatterns: [...current.exclusionPatterns, pattern] };
    setFilter(next);
    if (modelRef.current && rebuildRef.current(modelRef.current, next, configRef.current) !== -1) {
      preserveViewportOnNextGraphChange();
    }
  }, [preserveViewportOnNextGraphChange]);

  const handleRemoveExclusionPattern = useCallback((pattern: string) => {
    const next = { ...filter, exclusionPatterns: filter.exclusionPatterns.filter(p => p !== pattern) };
    setFilter(() => next);
    if (model) rebuild(model, next, config);
  }, [filter, model, config, rebuild]);

  /** Returns the next schema filter, or the same `prev` when the maxNodes guard refuses. */
  const commitSchemaSelection = useCallback((prev: FilterState, nextSchemas: Set<string>): FilterState => {
    if (model && !guardSchemaSelection(model, nextSchemas)) return prev;
    return { ...prev, schemas: nextSchemas, focusSchemas: new Set<string>() };
  }, [model, guardSchemaSelection]);

  const handleToggleSchema = useCallback((schema: string) => {
    const prev = filterRef.current;
    const schemas = new Set(prev.schemas);
    if (schemas.has(schema)) schemas.delete(schema);
    else schemas.add(schema);
    const next = commitSchemaSelection(prev, schemas);
    if (next !== prev) setFilter(next);
    if (next !== prev && modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, [commitSchemaSelection]);

  const handleSelectAllSchemas = useCallback((schemas: string[]) => {
    const prev = filterRef.current;
    const next = commitSchemaSelection(prev, new Set([...prev.schemas, ...schemas]));
    if (next !== prev) setFilter(next);
    if (next !== prev && modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, [commitSchemaSelection]);

  const handleSelectNoneSchemas = useCallback((schemas: string[]) => {
    const prev = filterRef.current;
    const nextSchemas = new Set(prev.schemas);
    for (const s of schemas) nextSchemas.delete(s);
    const next = commitSchemaSelection(prev, nextSchemas);
    if (next !== prev) setFilter(next);
    if (next !== prev && modelRef.current) rebuildRef.current(modelRef.current, next, configRef.current);
  }, [commitSchemaSelection]);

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

    if (graph) {
      const result = runAnalysis(graph, type, config.analysis, config.maxNodes);
      const totalNodes = result.groups.reduce((sum, g) => sum + g.nodeIds.length, 0);
      webLog('Filter', 'debug', `Analysis run: type="${type}" → ${result.groups.length} groups, ${totalNodes} total nodes`);
      setAnalysisMode({ type, result, activeGroupId: null });
    }
  }, [host, endTrace, model, graph, graphMode, config, buildFromModel, captureViewSnapshot, webLog]);

  useEffect(() => {
    if (pendingAnalysisRef.current && graph) {
      const type = pendingAnalysisRef.current;
      pendingAnalysisRef.current = null;
      const result = runAnalysis(graph, type, config.analysis, config.maxNodes);
      const totalNodes = result.groups.reduce((sum, g) => sum + g.nodeIds.length, 0);
      webLog('Filter', 'debug', `Analysis pending applied: type="${type}" → ${result.groups.length} groups, ${totalNodes} total nodes`);
      setAnalysisMode({ type, result, activeGroupId: null });
    }
  }, [host, graph, config.analysis, config.maxNodes, webLog]);

  useAppShortcut('excludeHighlightedNode', () => {
    if (!modeCapabilities.canExcludeHighlightedNode) return;
    if (!highlightedNodeId) return;
    const node = effectiveNodes.find((n) => n.id === highlightedNodeId);
    if (!node) return;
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

    webLog('Filter', 'debug', `Group selected: ${groupId} — ${group.nodeIds.length} nodeIds, flowNodes: ${flowNodes.length}`);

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

    const originId = analysisMode.type === 'hubs' ? group.nodeIds[0]
      : analysisMode.type === 'longest-path' ? group.nodeIds[0]
      : undefined;

    applyAnalysisSubset(nodeIdSet, edgeIds, originId, analysisMode.type);
  }, [host, analysisMode, graph, flowNodes.length, applyAnalysisSubset, webLog]);

  const clearAnalysisGroup = useCallback(() => {
    if (!analysisMode) return;
    setAnalysisMode(prev => prev ? { ...prev, activeGroupId: null } : null);
    endTrace();
  }, [analysisMode, endTrace]);

  const handlePendingViewportApplied = useCallback(() => {
    setPendingViewport(undefined);
  }, []);

  /**
   * Discards the AI preview, keeping the current filter selection, and restores the pre-preview
   * mode, expanded schemas and viewport. While a trace or analysis owns the snapshot, the graph is
   * rebuilt from the selection and the saved selection replaced, so that mode's exit restores the
   * rest.
   */
  const handleDiscardAiPreview = useCallback(() => {
    const selection = filterAfterAiPreviewDiscard(filterRef.current);
    if (!isModeLocked) {
      restoreViewSnapshot(selection);
      return;
    }
    aiPreviewRef.current = null;
    setAiPreview(null);
    setFilter(selection);
    if (modelRef.current && rebuildRef.current(modelRef.current, selection, configRef.current) !== -1) {
      preserveViewportOnNextGraphChange();
    }
    if (viewSnapshotRef.current) viewSnapshotRef.current = { ...viewSnapshotRef.current, filter: selection };
  }, [isModeLocked, restoreViewSnapshot, preserveViewportOnNextGraphChange]);

  const discardAiPreviewRef = useRef(handleDiscardAiPreview);
  discardAiPreviewRef.current = handleDiscardAiPreview;

  /** Exits the active advanced bookmark view and restores previous filters. */
  const handleExitAdvancedBookmark = useCallback(() => {
    setActiveAdvancedProfile(null);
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
    setActiveView(profile);
    if (isAdvanced && !viewSnapshotRef.current) viewSnapshotRef.current = captureViewSnapshot();
    const shapeMode: GraphMode | undefined = isAdvanced
      ? 'full'
      : profile.graphMode
        && (profile.graphMode === 'full' || (config.overview.enabled && !schemaViewSoftDisabled))
        ? profile.graphMode
        : undefined;
    if (shapeMode) {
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
      setFilter(restored);
      setActiveAdvancedProfile(profile);
      const annotatedNodeIds = profile.aiMetadata ? annotatedNodeIdsFromAiMetadata(profile.aiMetadata) : undefined;
      if (model) rebuild(model, restored, config, false, targetMode, annotatedNodeIds);
    } else {
      setFilter(restored);
      if (model) rebuild(model, restored, config, false, targetMode);
    }
  }, [model, config, filter, rebuild, graphMode, schemaViewSoftDisabled, guardSchemaSelection, captureViewSnapshot, host]);

  useEffect(() => {
    const handler = (data: unknown) => {
      const frame = validateBridgeFrame(ExtensionToWebviewMsgSchema, data);
      if (!frame.ok) {
        if (frame.reason === 'version') {
          host.post({
            type: 'error',
            error: `[Bridge] Protocol mismatch on "${frame.msgType}": host sent v${String(frame.version)}, webview expects v${BRIDGE_PROTOCOL_VERSION}. Reload the window.`,
          });
        } else {
          for (const line of parseRejectionLogs('Bridge', frame)) host.post(line);
        }
        return;
      }
      const msg = frame.data;
      if (msg.type === 'detail-closed') {
        setIsDetailOpen(false);
      } else if (msg.type === 'projects-list' && !embedded) {
        const updatedProjects: Project[] = msg.projects ?? [];
        setProjects(updatedProjects);
        setLastOpenedId(msg.lastOpenedId ?? null);
        if (msg.lastWizardView) setLastWizardView(msg.lastWizardView);
        setLoadingProjectId(null);
      } else if (msg.type === 'rebuild-config') {
        clearRebuildTimeout();
        if (!msg.config) {
          pendingRefreshReset.current = false;
          setIsRebuilding(false);
        } else {
          const merged: ExtensionConfig = {
            ...DEFAULT_CONFIG,
            ...msg.config,
            layout: { ...DEFAULT_CONFIG.layout, ...msg.config.layout },
            overview: { ...DEFAULT_CONFIG.overview, ...msg.config.overview },
            trace: { ...DEFAULT_CONFIG.trace, ...msg.config.trace },
            analysis: { ...DEFAULT_CONFIG.analysis, ...msg.config.analysis },
          };
          setConfig(merged);
          prevConfigRef.current = merged;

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
        }
      } else if (msg.type === 'reload-source') {
        reloadSourceRef.current();
      } else if (msg.type === 'request-back') {
        setBackRequest((n) => n + 1);
      } else if (msg.type === 'ai-view-clear') {
        const active = aiPreviewRef.current;
        if (active && active.previewId === msg.previewId) discardAiPreviewRef.current();
      } else if (msg.type === 'ai-view-preview') {
        const renderModel = modelRef.current;
        const { previewId, nodeIds } = msg;
        const receipt = (rendered: number, unresolved: string[], status: 'rendered' | 'refused') => {
          host.post({ type: 'view-render-result', previewId, status, rendered, of: nodeIds.length, unresolved });
        };
        if (!renderModel || view !== 'graph' || !modeCapabilities.canAcceptPreview || loaded?.reloading) {
          receipt(0, [], 'refused');
          return;
        }
        const { nodeIds: resolvedIds, unresolved, metadata } = reconcileAiView(nodeIds, msg.aiMetadata, renderModel);
        if (resolvedIds.length !== nodeIds.length || resolvedIds.length > configRef.current.renderLimit) {
          receipt(0, unresolved, 'refused');
          return;
        }
        // Refresh View remounts the canvas while this publication remains active.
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
        setActiveAdvancedProfile(null);
        const allowlist = preview.nodeIds;
        aiPreviewRef.current = preview;
        const next: FilterState = { ...(bookmarkExitSelection ?? filterRef.current), allowlistNodeIds: allowlist };
        filterRef.current = next;
        setFilter(next);
        graphModeRef.current = 'full';
        setGraphMode('full');
        setExpandedSchemaView(null);
        // Commit the preview with its graph so the previous layout cannot acknowledge it.
        rebuildRef.current(renderModel, next, configRef.current, true, 'full', annotatedNodeIdsFromAiMetadata(metadata));
        setAiPreview(preview);
      }
    };
    return host.subscribe(handler);
  }, [host, embedded, modeCapabilities.canAcceptPreview, loaded?.reloading, refreshView, refuseOverObjectLimit, view, clearRebuildTimeout, captureViewSnapshot, reconcileExpandedSchemaView]);


  const activeProject = projects.find(p => p.id === activeProjectId);
  const filterProfiles = loaded?.profiles ?? activeProject?.filterProfiles ?? [];

  const scopedViewShown = !!aiPreview || !!activeAdvancedProfile;
  const filterKeyForHost = useMemo(() => {
    const { searchTerm: _, ...rest } = serializeFilter(userFilterForHost(filter, scopedViewShown, viewSnapshotRef.current));
    return JSON.stringify(rest);
  }, [filter, scopedViewShown]);
  useEffect(() => {
    if (!model) return;
    const { searchTerm: _, ...filterForHost } = serializeFilter(userFilterForHost(filter, scopedViewShown, viewSnapshotRef.current));
    const uiState = {
      filter: filterForHost,
      expandedSchemaView: expandedSchemaView
        ? { focusNodeId: expandedSchemaView.focusNodeId, expandedSchemas: serializeExpandedSchemas(expandedSchemaView.expandedSchemas) }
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
  }, [filterKeyForHost, scopedViewShown, filterProfiles, model, host, expandedSchemaView, trace.mode, trace.selectedNodeId, trace.targetNodeId, trace.upstreamLevels, trace.downstreamLevels, trace.analysisType, trace.autoPromoted, graphMode, filteredCount, renderLimitHit, analysisMode, activeAdvancedProfile, isDetailOpen]);

  const isViewModified = useMemo(
    () => activeView !== null && JSON.stringify(serializeFilter(filter)) !== JSON.stringify(activeView.filter),
    [activeView, filter],
  );

  // Legacy-encoded views are rewritten once per loaded model and persisted as v2.
  useEffect(() => {
    if (!model || !activeProjectId) return;
    const migrated = filterProfiles.flatMap(profile => migrateSavedView(profile, model) ?? []);
    if (!migrated.length) return;
    if (!embedded) setProjects(prev => migrated.reduce(
      (store, profile) => addFilterProfile(store, activeProjectId, profile),
      { schemaVersion: 1 as const, projects: prev, lastOpenedId },
    ).projects);
    for (const profile of migrated) {
      host.post({ type: 'save-view', projectId: activeProjectId, profile });
    }
  }, [embedded, model, activeProjectId, filterProfiles, lastOpenedId, host]);

  const isFilterDirty = useMemo(() => {
    if (!model) return false;
    if (activeViewId && !isViewModified) return false;
    const clean = getResetFilter(model.schemas);
    return JSON.stringify(serializeFilter(filter)) !== JSON.stringify(serializeFilter(clean));
  }, [model, filter, activeViewId, isViewModified]);

  /** Internal helper to persist a filter profile to the store and extension host. */
  const persistFilterProfile = useCallback((
    profile: FilterProfile,
    options?: {
      clearAiPreview?: boolean,
      activateProfile?: boolean
    }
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

    if (!embedded) setProjects(prev => {
      const store = { schemaVersion: 1 as const, projects: prev, lastOpenedId };
      return addFilterProfile(store, activeProjectId, stamped).projects;
    });

    host.post({ type: 'save-view', projectId: activeProjectId, profile: stamped });

    if (options?.clearAiPreview) setAiPreview(null);
    if (options?.activateProfile && stamped.filter.allowlistNodeIds !== undefined) {
      setActiveAdvancedProfile(stamped);
    }
    setActiveView(prev => (options?.activateProfile || prev?.id === stamped.id ? stamped : prev));
  }, [embedded, activeProjectId, lastOpenedId, host, graphMode, showExpandedSchemaClusters, expandedSchemaView]);

  const handleSaveView = useCallback((name: string) => {
    if (!activeProjectId) {
      webLog('Project', 'warn', 'No active project — view not saved');
      return;
    }
    const profile: FilterProfile = {
      id: crypto.randomUUID(),
      name,
      createdAt: new Date().toISOString(),
      filter: serializeFilter(filter),
    };
    persistFilterProfile(profile, { activateProfile: true });
  }, [activeProjectId, filter, persistFilterProfile, host, webLog]);

  const handleUpdateView = useCallback((profileId: string) => {
    if (!activeProjectId) return;
    const existing = filterProfiles.find(p => p.id === profileId);
    if (!existing) return;
    persistFilterProfile({ ...reconcileWithWarning(existing, model, host), filter: serializeFilter(filter) });
  }, [activeProjectId, filter, filterProfiles, persistFilterProfile, model, host]);

  /** Saves a node allowlist (trace, path or analysis result) as a permanent bookmark. */
  const saveAllowlistBookmark = useCallback((name: string, nodeIds: string[], source: 'trace' | 'analysis') => {
    const profile: FilterProfile = {
      id: crypto.randomUUID(),
      name,
      createdAt: new Date().toISOString(),
      source,
      filter: {
        ...serializeFilter(filter),
        allowlistNodeIds: nodeIds,
      },
    };
    persistFilterProfile(profile, { activateProfile: true });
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
    const profile: FilterProfile = {
      id: crypto.randomUUID(),
      name,
      createdAt: new Date().toISOString(),
      source: 'ai',
      filter: {
        ...serializeFilter(display),
        allowlistNodeIds: Array.from(aiPreview.nodeIds),
      },
      aiMetadata: aiPreview.aiMetadata,
    };
    setFilter(display);
    persistFilterProfile(profile, { clearAiPreview: true, activateProfile: true });
  }, [filter, aiPreview, model, persistFilterProfile]);

  const handleDeleteView = useCallback((profileId: string) => {
    if (!activeProjectId) return;
    if (activeViewId === profileId) setActiveView(null);
    if (!embedded) setProjects(prev => {
      const store = { schemaVersion: 1 as const, projects: prev, lastOpenedId };
      return deleteFilterProfile(store, activeProjectId, profileId).projects;
    });
    host.post({ type: 'delete-view', projectId: activeProjectId, profileId });
  }, [embedded, activeProjectId, activeViewId, lastOpenedId, host]);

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
      renderNodes.map((n) => ({ id: n.id, label: (n.data as { schemaName?: string; label?: string })?.schemaName ?? (n.data as { schemaName?: string; label?: string })?.label })),
      renderEdges.map((e) => ({ source: e.source, target: e.target })),
    ),
  }), [activeProjectId, sourceName, displayMode, graphMode, trace.mode, expandedSchemaView, renderNodes, renderEdges, filteredCount, renderLimitHit]);

  const handleWizardViewChange = useCallback((v: 'main' | 'projects') => {
    host.post({ type: 'save-wizard-view', view: v });
  }, [host]);

  if (view === 'start') {
    return (
      <StartScreen
        projects={projects}
        lastOpenedId={lastOpenedId}
        initialShowProjects={lastWizardView === 'projects'}
        loadingProjectId={loadingProjectId}
        startMessage={startScreenMessage}
        onCreateNew={handleCreateNew}
        onOpenProject={handleOpenProject}
        onOpenLatest={handleOpenLatest}
        onDeleteProject={handleDeleteProject}
        onDeleteAllProjects={handleDeleteAllProjects}
        onDemo={handleDemoClick}
        onWizardViewChange={handleWizardViewChange}
      />
    );
  }

  if (view === 'create') {
    return (
      <CreateFlow
        loader={dacpacLoader}
        initialProjectName={lastLoad?.kind === 'create' ? lastLoad.name : ''}
        notice={createNotice}
        maxNodes={config.maxNodes}
        onBack={() => { dacpacLoader.resetToStart(); setView('start'); }}
        onVisualize={handleCreateVisualize}
      />
    );
  }

  if (view === 'visualizing') {
    return (
      <VisualizingScreen
        sourceName={sourceName ?? '…'}
        phase={loadingPhase}
        progressText={dacpacLoader.status?.type === 'info' ? dacpacLoader.status.text : null}
        stats={loadingStats}
        error={loadingError}
        autoRetry={dacpacLoader.status?.type === 'error' && dacpacLoader.status.transient === true}
        onCancel={handleCancelVisualizing}
        onBack={handleBackFromError}
        onRetry={retryLoad}
      />
    );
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
    <div className="absolute inset-0 z-40 flex items-center justify-center" style={{ background: 'color-mix(in srgb, var(--ln-bg) 70%, transparent)' }}>
      <div className="text-center p-8 max-w-md rounded-lg" style={{ ...RENDER_LIMIT_SURFACE_STYLE, color: 'var(--ln-fg)' }}>
        <div style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>Render limit reached</div>
        <div style={{ fontSize: 13, color: 'var(--ln-fg-muted)' }}>{RENDER_LIMIT_NOTICE}</div>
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
        metrics={metrics}
        highlightedNodeId={highlightedNodeId}
        graph={effectiveGraph}
        config={config}
        model={model}
        infoBarNodeId={infoBarNodeId}
        onCloseInfoBar={() => setInfoBarNodeId(null)}
        isDetailSearchOpen={isDetailSearchOpen}
        searchSqlBodies={searchSqlBodies}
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
        sourceName={sourceName ?? dacpacLoader.fileName ?? undefined}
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
        onOpenDdlViewer={() => {
          const node = highlightedNodeId ? model?.nodes.find(candidate => candidate.id === highlightedNodeId) : undefined;
          if (node) {
            handleViewDdl(node.id);
          } else {
            host.post({ type: 'show-detail' });
            setIsDetailOpen(true);
          }
        }}
      />

    </ReactFlowProvider>
  );

  return (
    <>
      <ChatDock enabled={chatEnabled} unavailableReason={chatUnavailableReason}>{graphCanvas}</ChatDock>
      <HelpModal content={helpContent} bookmarksEnabled={bookmarksEnabled}
        isOpen={isHelpOpen} onClose={() => setIsHelpOpen(false)} />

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
          onClose={() => setContextMenu(null)}
          onTrace={(nodeId) => startTraceConfig(nodeId)}
          onFindPath={(nodeId) => startPathFinding(nodeId)}
          onViewDdl={handleViewDdl}
          onShowDetails={(nodeId) => setInfoBarNodeId(nodeId)}
          onExcludeNode={handleAddExclusionPattern}
          onTracePruneNode={pruneTraceNode}
          onCollapseSchema={
            displayMode === 'schemaExpanded' && expandedSchemaView?.expandedSchemas.has(contextMenu.schema)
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
          onClose={() => setContextMenu(null)}
          onExpand={handleExpandExpandedSchemaViewSchema}
          onCollapse={handleCollapseExpandedSchemaViewSchema}
        />
      )}
    </>
  );
}
