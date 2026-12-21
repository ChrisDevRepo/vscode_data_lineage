import { useState, useCallback, useEffect, useRef } from 'react';
import { useHost } from '../contexts/HostContext';
import { mergeConfig, type DatabaseModel, type SchemaInfo, type SchemaPreview, type ExtensionConfig } from '../engine/types';
import { subscribeMainView } from '../contexts/mainViewFrames';

/** Status notification shown during project loading or processing. */
type StatusMessage = {
  /** The descriptive text of the status message. */
  text: string;
  /** The semantic type of the message, affecting UI styling (color, icons). */
  type: 'info' | 'success' | 'warning' | 'error';
  /** Set when the host classifies the error as transient (server may still be starting). */
  transient?: boolean;
};

/** The source context currently being loaded. */
type LoadingContext = 'dacpac' | 'database' | null;

/** State and actions of the project loader, bridging the webview and host for extraction and
* lifecycle events. */
export interface DacpacLoaderState {
  /** The fully extracted database model. */
  model: DatabaseModel | null;
  /** The lightweight schema preview, available before extraction. */
  schemaPreview: SchemaPreview | null;
  selectedSchemas: Set<string>;
  /** Whether an extraction or connection process is active. */
  isLoading: boolean;
  /** The current loading source (dacpac file or live database). */
  loadingContext: LoadingContext;
  /** The display name of the current file or database. */
  fileName: string | null;
  /** The absolute path to the project file on disk. */
  filePath: string | null;
  /** The current status message to show in the UI. */
  status: StatusMessage | null;
  /** Whether the project should immediately visualize upon load (e.g., demo or restore). */
  pendingAutoVisualize: boolean;
  /** Whether the UI should transition to the graph view. */
  pendingVisualize: boolean;
  /** Whether the currently loaded model is the AdventureWorks demo. */
  isDemo: boolean;
  /** The saved project the last `dacpac-model` named as its source; null when it named none. */
  projectId: string | null;
  /** Opens the host's file picker for a .dacpac. */
  openFile: () => void;
  /** Resets the internal loader state to the starting screen. */
  resetToStart: () => void;
  loadProject: (id: string) => void;
  /** Loads the built-in demo project. */
  loadDemo: () => void;
  connectToDatabase: () => void;
  /** Aborts the current load: tells the host to stop and drops any result it still posts. */
  cancelLoading: () => void;
  clearAutoVisualize: () => void;
  clearPendingVisualize: () => void;
  /** Starts the extraction for the selected schemas. */
  visualize: (selectedSchemas: Set<string>, projectName?: string, projectId?: string) => void;
}

/**
 * Orchestrates the project load lifecycle through `postMessage` with the host. Extraction is
 * two-phase for DACPACs and live databases: a schema selector, then the full DDL parse and graph
 * build.
 */
export function useDacpacLoader(onConfigReceived: (config: ExtensionConfig) => void): DacpacLoaderState {
  const host = useHost();
  const [model, setModel] = useState<DatabaseModel | null>(null);
  const [schemaPreview, setSchemaPreview] = useState<SchemaPreview | null>(null);
  const [selectedSchemas, setSelectedSchemas] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [loadingContext, setLoadingContext] = useState<LoadingContext>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [pendingAutoVisualize, setPendingAutoVisualize] = useState(false);
  const [pendingVisualize, setPendingVisualize] = useState(false);
  const isDemoRef = useRef(false);
  /**
   * True once a live database offers its schemas. `loadingContext` clears on error or cancel, so
   * `visualize` reads this to keep a failed or cancelled database load on the database path.
   */
  const isDatabaseSourceRef = useRef(false);
  const projectIdRef = useRef<string | null>(null);
  /**
   * The last load sent and whether the user cancelled it. Results naming another or the cancelled
   * load are dropped; with no load sent, or a result naming none, every result applies.
   */
  const loadRef = useRef<{ id: string | null; cancelled: boolean }>({ id: null, cancelled: false });
  /** Starts a load and returns its id; the id travels on the request and comes back on its results.
   */
  const beginLoad = useCallback((): string => {
    const id = crypto.randomUUID();
    loadRef.current = { id, cancelled: false };
    return id;
  }, []);
  /** Info messages clear 6 s after loading ends; success, warning and error messages stay until
  * replaced. */
  useEffect(() => {
    if (status && status.type === 'info' && !isLoading) {
      const timer = setTimeout(() => setStatus(null), 6000);
      return () => clearTimeout(timer);
    }
  }, [status, isLoading]);

  const applySchemaPreview = useCallback((preview: SchemaPreview, name: string) => {
    setSchemaPreview(preview);
    setSelectedSchemas(new Set(preview.schemas.map((s: SchemaInfo) => s.name)));
    setFileName(name);

    if (preview.warnings && preview.warnings.length > 0) {
      setStatus({ text: preview.warnings[0], type: 'warning' });
    } else {
      const s = preview.schemas.length !== 1 ? 's' : '';
      setStatus({ text: `Found ${preview.totalObjects} objects across ${preview.schemas.length} schema${s}`, type: 'success' });
    }
  }, []);

  const applyModel = useCallback((result: DatabaseModel, name: string) => {
    setModel(result);
    setSelectedSchemas(new Set(result.schemas.map((s: SchemaInfo) => s.name)));
    setFileName(name);

    if (result.warnings && result.warnings.length > 0) {
      setStatus({ text: result.warnings[0], type: 'warning' });
    } else if (result.nodes.length === 0) {
      setStatus({ text: 'No tables, views, or stored procedures found.', type: 'warning' });
    } else {
      const s = result.schemas.length !== 1 ? 's' : '';
      setStatus({ text: `${result.nodes.length} nodes · ${result.edges.length} edges · ${result.schemas.length} schema${s}`, type: 'success' });
    }

  }, []);

  useEffect(() => {
    const unsubscribe = subscribeMainView(host, msg => {

      const { id: sentId, cancelled } = loadRef.current;
      if ('loadId' in msg && msg.loadId !== undefined && sentId !== null && (msg.loadId !== sentId || cancelled)) return;

      if (msg.type === 'last-dacpac-gone') {
        setIsLoading(false);
        setLoadingContext(null);
        setStatus({ text: 'Project file is no longer available.', type: 'error' });
        return;
      }

      if (msg.type === 'db-progress') {
        setStatus({ text: msg.step !== undefined && msg.total !== undefined ? `${msg.label} (${msg.step}/${msg.total})` : msg.label, type: 'info' });
        setLoadingContext('database');
        return;
      }

      if (msg.type === 'db-cancelled') {
        setIsLoading(false);
        setLoadingContext(null);
        setStatus(null);
        return;
      }

      if (msg.type === 'dacpac-schema-preview') {
        onConfigReceived(mergeConfig(msg.config));
        const name = msg.sourceName || 'dacpac';
        isDatabaseSourceRef.current = false;
        setModel(null); // a stale model would route visualize() to the wrong path
        setFilePath(msg.filePath ?? null);
        applySchemaPreview(msg.preview, name);
        setIsLoading(false);
        setLoadingContext(null);
        return;
      }

      if (msg.type === 'dacpac-model') {
        isDemoRef.current = msg.isDemo === true;
        projectIdRef.current = msg.projectId ?? null;
        onConfigReceived(mergeConfig(msg.config));
        const name = msg.sourceName || 'dacpac';
        setSchemaPreview(null); // the extracted model supersedes the preview
        applyModel(msg.model, name);
        setIsLoading(false);
        setLoadingContext(null);
        if (msg.autoVisualize) {
          setPendingAutoVisualize(true);
        } else {
          setPendingVisualize(true);
        }
        return;
      }

      if (msg.type === 'db-schema-preview') {
        onConfigReceived(mergeConfig(msg.config));
        const name = msg.sourceName || 'Database';
        setModel(null);
        setFilePath(null);
        applySchemaPreview(msg.preview, name);
        isDatabaseSourceRef.current = true;
        setIsLoading(false);
        setLoadingContext('database');
        return;
      }

      if (msg.type === 'db-model') {
        isDemoRef.current = false;
        projectIdRef.current = msg.projectId ?? null;
        onConfigReceived(mergeConfig(msg.config));
        const name = msg.sourceName || 'Database';
        setSchemaPreview(null);
        applyModel(msg.model, name);
        setIsLoading(false);
        setLoadingContext(null);
        setPendingVisualize(true);
        return;
      }

      if (msg.type === 'db-error') {
        setStatus({ text: msg.message, type: 'error', transient: msg.transient });
        setIsLoading(false);
        setLoadingContext(null);
      }
    });
    host.post({ type: 'ready' });
    return unsubscribe;
  }, [onConfigReceived, applyModel, applySchemaPreview, host]);

  const visualize = useCallback((schemas: Set<string>, projectName?: string, projectId?: string) => {
    setSelectedSchemas(schemas);
    const named = projectName ? { projectName } : {};
    if (schemaPreview !== null && model === null && !isDatabaseSourceRef.current) {
      host.post({ type: 'dacpac-visualize', schemas: Array.from(schemas), ...named, ...(projectId ? { projectId } : {}), loadId: beginLoad() });
      setIsLoading(true);
      setLoadingContext('dacpac');
      return;
    }

    host.post({ type: 'db-visualize', schemas: Array.from(schemas), ...named, loadId: beginLoad() });
    setIsLoading(true);
    setLoadingContext('database');
    setStatus({ text: 'Loading selected schemas from database...', type: 'info' });
  }, [host, beginLoad, schemaPreview, model]);

  const openFile = useCallback(() => {
    isDemoRef.current = false;
    setIsLoading(true);
    setLoadingContext('dacpac');
    setStatus(null);
    host.post({ type: 'open-dacpac', loadId: beginLoad() });
  }, [host, beginLoad]);

  const cancelLoading = useCallback(() => {
    const { id, cancelled } = loadRef.current;
    if (id && !cancelled) {
      loadRef.current = { id, cancelled: true };
      host.post({ type: 'cancel-load', loadId: id });
    }
    setIsLoading(false);
    setLoadingContext(null);
    setStatus(null);
  }, [host]);

  const resetToStart = useCallback(() => {
    cancelLoading();
    isDemoRef.current = false;
    projectIdRef.current = null;
    isDatabaseSourceRef.current = false;
    setModel(null);
    setSchemaPreview(null);
    setSelectedSchemas(new Set());
    setFileName(null);
    setFilePath(null);
    setPendingAutoVisualize(false);
    setPendingVisualize(false);
  }, [cancelLoading]);

  const loadProject = useCallback((id: string) => {
    isDemoRef.current = false;
    setIsLoading(true);
    setStatus(null);
    setLoadingContext(null); // set when response message type is known
    host.post({ type: 'load-project', id, loadId: beginLoad() });
  }, [host, beginLoad]);

  const loadDemo = useCallback(() => {
    isDemoRef.current = true;
    setIsLoading(true);
    setLoadingContext('dacpac');
    setStatus(null);
    host.post({ type: 'load-demo', loadId: beginLoad() });
  }, [host, beginLoad]);

  const connectToDatabase = useCallback(() => {
    isDemoRef.current = false;
    setIsLoading(true);
    setLoadingContext('database');
    setStatus({ text: 'Connecting to database...', type: 'info' });
    host.post({ type: 'db-connect', loadId: beginLoad() });
  }, [host, beginLoad]);

  const clearAutoVisualize = useCallback(() => {
    setPendingAutoVisualize(false);
  }, []);

  const clearPendingVisualize = useCallback(() => {
    setPendingVisualize(false);
  }, []);

  return {
    model, schemaPreview, selectedSchemas, isLoading, loadingContext, fileName, filePath, status,
    pendingAutoVisualize, pendingVisualize, isDemo: isDemoRef.current, projectId: projectIdRef.current,
    openFile, resetToStart, loadProject, loadDemo, connectToDatabase, cancelLoading,
    clearAutoVisualize, clearPendingVisualize, visualize,
  };
}
