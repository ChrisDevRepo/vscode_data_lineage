import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { StartScreen } from './StartScreen';
import { CreateFlow } from './CreateFlow';
import { VisualizingScreen, type LoadingPhase } from './VisualizingScreen';
import { GraphWorkbench, type AppProps as WorkbenchProps } from './LoadedWorkbench';
import { useModelLoader } from '../hooks/useModelLoader';
import { useHost } from '../contexts/HostContext';
import { useHostDiagnostics } from '../hooks/useHostDiagnostics';
import type { DatabaseModel, ExtensionConfig } from '../engine/types';
import { DEFAULT_CONFIG, mergeConfig } from '../engine/types';
import { scopeModelForVisualize } from '../engine/modelFilters';
import { subscribeMainView } from '../contexts/mainViewFrames';
import type { Project, FilterProfile, DacpacConnection } from '../engine/projectStore';
import {
  createProject,
  addFilterProfileTo,
  deleteFilterProfileFrom,
} from '../engine/projectStore';

/** What a host supplies to the application shell. */
export interface AppProps extends WorkbenchProps {
  /** Opens on the loading screen, for a host that sends the demo model at once. */
  autoVisualize?: boolean;
}

type AppView = 'start' | 'create' | 'visualizing' | 'graph';

/** Timeout for dacpac file loading. */
const DACPAC_TIMEOUT_MS = 20_000;
/**
 * Timeout for live database loads. Must outlast the host connect retry window
 * (`CONNECT_RETRY_WINDOW_MS`) plus a sign-in and one login attempt.
 */
const DB_TIMEOUT_MS = 150_000;
/** Minimum spinner display time, to avoid flicker. */
const MIN_SPINNER_MS = 1200;

/** What the visualizing screen is loading. Retry reruns it; Cancel returns to its source. */
type LastLoad =
  | { kind: 'project'; id: string }
  | { kind: 'create'; name: string; conn: DacpacConnection | null; schemas: Set<string> };

/** Coordinates desktop project navigation and delegates graph rendering to `GraphWorkbench`. */
export function App({
  chatEnabled,
  chatUnavailableReason,
  helpContent,
  logoUri,
  settingsName,
  settingName,
  searchSqlBodies,
  reportAction,
  drawioExport,
  autoVisualize = false,
}: AppProps) {
  const host = useHost();
  const { notifyUser, refuseOverObjectLimit } = useHostDiagnostics(settingName);
  const [view, setView] = useState<AppView>(autoVisualize ? 'visualizing' : 'start');
  const [model, setModel] = useState<DatabaseModel | null>(null);
  const [graphReadyModel, setGraphReadyModel] = useState<DatabaseModel | null>(null);
  const [config, setConfig] = useState<ExtensionConfig>(DEFAULT_CONFIG);
  const [projects, setProjects] = useState<Project[]>([]);
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null);
  const [lastWizardView, setLastWizardView] = useState<'main' | 'projects'>('main');
  const [projectId, setActiveProjectId] = useState<string | null>(null);
  const [loadingProjectId, setLoadingProjectId] = useState<string | null>(null);
  const [loadingPhase, setLoadingPhase] = useState<LoadingPhase>('load');
  const [loadingStats, setLoadingStats] = useState<string | null>(null);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  const [lastLoad, setLastLoad] = useState<LastLoad | null>(null);
  /** Line the create form shows after a cancelled load. */
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [startScreenMessage, setStartScreenMessage] = useState<string | null>(null);
  const [sourceName, setSourceName] = useState<string | null>(
    autoVisualize ? 'AdventureWorks (demo)' : null,
  );

  /** Applies host config. Keeps the current object when the content is unchanged. */
  const applyConfig = useCallback((cfg: ExtensionConfig) => {
    setConfig(prev => (JSON.stringify(prev) === JSON.stringify(cfg) ? prev : cfg));
  }, []);

  const workbenchMounted =
    view === 'graph' || (view === 'visualizing' && loadingPhase === 'generate' && model !== null);
  const workbenchMountedRef = useRef(workbenchMounted);
  workbenchMountedRef.current = workbenchMounted;

  useEffect(() => subscribeMainView(host, msg => {
    if (msg.type === 'projects-list') {
      setProjects(msg.projects);
      setLastOpenedId(msg.lastOpenedId);
      if (msg.lastWizardView) setLastWizardView(msg.lastWizardView);
      setLoadingProjectId(null);
    } else if (msg.type === 'rebuild-config' && !workbenchMountedRef.current) {
      applyConfig(mergeConfig(msg.config));
    }
  }), [host, applyConfig]);

  /** A load the host cancelled ends as Cancel does; stable, so the loader subscribes once. */
  const hostCancelRef = useRef(() => {});
  const handleHostCancel = useCallback(() => hostCancelRef.current(), []);
  const loader = useModelLoader(applyConfig, handleHostCancel);

  const handleVisualize = useCallback(
    (loadedModel: DatabaseModel, selectedSchemas: Set<string>) => {
      const trimmed = scopeModelForVisualize(loadedModel, selectedSchemas, config.excludePatterns, notifyUser);
      const refusal = refuseOverObjectLimit(trimmed, config.maxNodes, 'Bridge');
      if (refusal !== null) {
        setLoadingError(refusal);
        return;
      }
      setModel(trimmed);
      setGraphReadyModel(null);
      setLoadingPhase('generate');
    },
    [config, notifyUser, refuseOverObjectLimit],
  );

  useEffect(() => {
    if (!loader.model || loader.isLoading) return;

    if (loader.pendingAutoVisualize) {
      setSourceName(loader.fileName);
      setView('visualizing');
      setLoadingPhase('parse');
      handleVisualize(loader.model, new Set(loader.model.schemas.map(s => s.name)));
      setActiveProjectId(loader.projectId);
      loader.clearAutoVisualize();
    } else if (loader.pendingVisualize) {
      if (view !== 'visualizing') return;
      setLoadingPhase('parse');
      handleVisualize(loader.model, loader.selectedSchemas);
      setActiveProjectId(loader.projectId);
      loader.clearPendingVisualize();
    }
  }, [
    view,
    loader.pendingAutoVisualize,
    loader.pendingVisualize,
    loader.model,
    loader.isLoading,
    loader.selectedSchemas,
    loader.fileName,
    loader.projectId,
    handleVisualize,
    loader.clearAutoVisualize,
    loader.clearPendingVisualize,
  ]);

  const visualizingEnteredAt = useRef<number>(0);
  useEffect(() => {
    if (view === 'visualizing') visualizingEnteredAt.current = Date.now();
  }, [view]);

  useEffect(() => {
    if (
      view !== 'visualizing'
      || loadingPhase !== 'generate'
      || !model
      || graphReadyModel !== model
    ) {
      return;
    }
    const remaining = Math.max(0, MIN_SPINNER_MS - (Date.now() - visualizingEnteredAt.current));
    if (remaining <= 0) {
      setView('graph');
      setLoadingError(null);
      return;
    }
    const t = setTimeout(() => {
      setView('graph');
      setLoadingError(null);
    }, remaining);
    return () => clearTimeout(t);
  }, [view, loadingPhase, model, graphReadyModel]);

  useEffect(() => {
    if (view !== 'visualizing') return;
    if (loader.status?.type === 'error') {
      setLoadingError(loader.status.text);
    } else if (loader.status?.type === 'success' && loader.model) {
      setLoadingStats(loader.status.text);
    }
  }, [view, loader.status, loader.model]);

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

    const ms = loader.loadingContext === 'database' ? DB_TIMEOUT_MS : DACPAC_TIMEOUT_MS;
    visualizingTimeoutRef.current = setTimeout(() => {
      const msg = loadingPhase === 'load'
        ? 'Loading timed out. The file or database did not respond in time.'
        : 'Processing timed out. The model may be too large.';
      setLoadingError(msg);
    }, ms);

    return () => {
      if (visualizingTimeoutRef.current) clearTimeout(visualizingTimeoutRef.current);
    };
  }, [view, loadingPhase, loader.status, loader.loadingContext, loadingError]);

  const handleCreateNew = useCallback(() => {
    loader.resetToStart();
    setStartScreenMessage(null);
    setLastLoad(null);
    setCreateNotice(null);
    setView('create');
  }, [loader.resetToStart]);

  const handleOpenProject = useCallback((id: string) => {
    setLoadingProjectId(id);
    setLoadingPhase('load');
    setLoadingStats(null);
    setLoadingError(null);
    setActiveProjectId(id);
    setLastOpenedId(id);
    setModel(null);
    setGraphReadyModel(null);

    const project = projects.find(p => p.id === id);
    if (project) {
      setSourceName(project.name);
    }

    host.post({ type: 'save-wizard-view', view: 'projects' });
    setLastLoad({ kind: 'project', id });
    loader.loadProject(id, project?.connection.type ?? null);
    setView('visualizing');
  }, [projects, loader.loadProject, host]);

  const handleOpenLatest = useCallback(() => {
    if (!lastOpenedId) return;
    handleOpenProject(lastOpenedId);
  }, [lastOpenedId, handleOpenProject]);

  const handleDeleteProject = useCallback((id: string) => {
    setProjects(prev => prev.filter(p => p.id !== id));
    if (projectId === id) setActiveProjectId(null);
    host.post({ type: 'delete-project', id });
  }, [projectId, host]);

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
    setModel(null);
    setGraphReadyModel(null);
    setSourceName('AdventureWorks (demo)');
    setLastLoad(null);
    loader.loadDemo();
    setView('visualizing');
  }, [loader.loadDemo]);

  const handleReloadSource = useCallback(() => {
    if (!projectId && !loader.isDemo) {
      host.post({
        type: 'show-warning',
        text: model?.source === 'database'
          ? 'Reconnect to the database to apply the changed setting.'
          : 'Reopen the .dacpac file to apply the changed setting.',
      });
      return;
    }
    if (projectId) handleOpenProject(projectId);
    else handleDemoClick();
  }, [projectId, loader.isDemo, model?.source, host, handleOpenProject, handleDemoClick]);

  /** Cancels a load. A load started from the create form returns to that form; others return to
  * start. */
  const handleCancelVisualizing = useCallback(() => {
    const toForm = lastLoad?.kind === 'create';
    loader.cancelLoading();
    setCreateNotice(toForm ? 'Loading canceled. Your details are still filled in.' : null);
    setView(toForm ? 'create' : 'start');
    setModel(null);
    setGraphReadyModel(null);
    setLoadingProjectId(null);
    setLoadingError(null);
    // Back on the create form the project id stays, so the next Visualize updates that project.
    if (!toForm) setActiveProjectId(null);
  }, [loader.cancelLoading, lastLoad]);
  // The create form's own picker and connect also report a cancel; only the loading screen leaves.
  hostCancelRef.current = () => { if (view === 'visualizing') handleCancelVisualizing(); };

  /** Returns to start after an error, preserving the error message. */
  const handleBackFromError = useCallback(() => {
    setStartScreenMessage(loadingError);
    loader.resetToStart();
    setView('start');
    setModel(null);
    setGraphReadyModel(null);
    setLoadingProjectId(null);
    setLoadingError(null);
    setActiveProjectId(null);
  }, [loadingError, loader.resetToStart]);

  const handleCreateVisualize = useCallback(
    (projectName: string, conn: DacpacConnection | null, schemas: Set<string>) => {
      setLoadingPhase('load');
      setLoadingStats(null);
      setLoadingError(null);
      setCreateNotice(null);
      setModel(null);
      setGraphReadyModel(null);
      setSourceName(projectName);

      const cancelledId = lastLoad?.kind === 'create' ? projectId : null;
      if (conn) {
        const created = createProject(projectName, conn);
        const project = cancelledId ? { ...created, id: cancelledId } : created;
        setActiveProjectId(project.id);
        host.post({ type: 'save-project', project });
        loader.visualize(schemas, projectName, project.id);
      } else {
        setActiveProjectId(null);
        loader.visualize(schemas, projectName);
      }

      setLastLoad({ kind: 'create', name: projectName, conn, schemas });
      setView('visualizing');
    },
    [loader.visualize, host, lastLoad, projectId],
  );

  /** Re-runs the failed load; only a saved project or a live database can run again. */
  const retryLoad = useMemo(() => {
    if (lastLoad?.kind === 'project') return () => handleOpenProject(lastLoad.id);
    if (lastLoad?.kind === 'create' && lastLoad.conn === null) {
      return () => handleCreateVisualize(lastLoad.name, null, lastLoad.schemas);
    }
    return null;
  }, [lastLoad, handleOpenProject, handleCreateVisualize]);

  const handleBack = useCallback(() => {
    loader.resetToStart();
    setView('start');
    setModel(null);
    setGraphReadyModel(null);
    setLoadingProjectId(null);
    setLoadingError(null);
    setStartScreenMessage(null);
    setActiveProjectId(null);
    host.post({ type: 'request-projects' });
  }, [loader.resetToStart, host]);

  const handleWizardViewChange = useCallback((v: 'main' | 'projects') => {
    host.post({ type: 'save-wizard-view', view: v });
  }, [host]);

  const handleSaveProfiles = useCallback((pid: string, saved: FilterProfile[]) => {
    setProjects(prev => saved.reduce(
      (acc, profile) => addFilterProfileTo(acc, pid, profile),
      prev,
    ));
  }, []);

  const handleDeleteProfile = useCallback((pid: string, profileId: string) => {
    setProjects(prev => deleteFilterProfileFrom(prev, pid, profileId));
  }, []);

  const activeProject = projects.find(p => p.id === projectId);
  const filterProfiles = useMemo(
    () => activeProject?.filterProfiles ?? [],
    [activeProject?.filterProfiles],
  );
  const isLoadPending = loader.pendingAutoVisualize || loader.pendingVisualize;

  const desktopProps = useMemo(() => (model ? {
    model,
    config,
    sourceName: sourceName ?? loader.fileName ?? undefined,
    projectId,
    filterProfiles,
    isLoadPending,
    active: view === 'graph',
    hidden: view !== 'graph',
    onInitialGraphReady: setGraphReadyModel,
    onConfigChange: setConfig,
    onSaveProfiles: handleSaveProfiles,
    onDeleteProfile: handleDeleteProfile,
    onBack: handleBack,
    onReloadSource: handleReloadSource,
  } : undefined), [
    model,
    config,
    sourceName,
    loader.fileName,
    projectId,
    filterProfiles,
    isLoadPending,
    view,
    handleSaveProfiles,
    handleDeleteProfile,
    handleBack,
    handleReloadSource,
  ]);

  return (
    <>
      {view === 'start' && (
        <StartScreen
          logoUri={logoUri}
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
      )}

      {view === 'create' && (
        <CreateFlow
          logoUri={logoUri}
          loader={loader}
          initialProjectName={lastLoad?.kind === 'create' ? lastLoad.name : ''}
          notice={createNotice}
          maxNodes={config.maxNodes}
          settingName={settingName}
          onBack={() => { loader.resetToStart(); setView('start'); }}
          onVisualize={handleCreateVisualize}
        />
      )}

      {view === 'visualizing' && (
        <VisualizingScreen
          sourceName={sourceName ?? '…'}
          phase={loadingPhase}
          progressText={loader.status?.type === 'info' ? loader.status.text : null}
          stats={loadingStats}
          error={loadingError}
          autoRetry={loader.status?.type === 'error' && loader.status.transient === true}
          onCancel={handleCancelVisualizing}
          onBack={handleBackFromError}
          onRetry={retryLoad}
        />
      )}

      {workbenchMounted && desktopProps && (
        <GraphWorkbench
          desktop={desktopProps}
          chatEnabled={chatEnabled}
          chatUnavailableReason={chatUnavailableReason}
          helpContent={helpContent}
          settingsName={settingsName}
          settingName={settingName}
          searchSqlBodies={searchSqlBodies}
          reportAction={reportAction}
          drawioExport={drawioExport}
        />
      )}
    </>
  );
}
