import * as path from 'path';
import { type AiSession } from '../../ai/session/session';
import { Logger, trunc, LOG_TRUNC_LIST, type LogChannel } from '../../utils/log';
import { createNotices } from '../../utils/notifications';
import type { BridgeHost, HandlerPorts, HandlerState } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList, PROJECT_STORE_KEY } from './projects';
import { type DatabaseModel, type ParseStats, DEFAULT_CONFIG } from '../../engine/types';
import { extractDacpac, extractSchemaPreview, extractDacpacFiltered } from '../../engine/dacpacExtractor';
import { checkObjectLimit, formatObjectLimitMessage } from '../../engine/modelFilters';
import type { DbSession } from '../../engine/db/dbSession';
import { usesMssqlExtension } from '../../engine/db/mssqlRetiring';
import { redactSecrets } from '../../utils/redact';
import { importDatabase, previewDatabase } from '../../engine/databaseImport';
import { createProject, updateProject, type ProjectStore } from '../../engine/projectStore';
import { buildBareGraph } from '../../ai/support/graphUtils';
import { populateColumnStore } from '../../engine/modelBuilder';
import {
  LOAD_RESULT_TYPES,
  type ExtensionToWebviewMsg,
  type MainPanelToExtensionMsg,
  type StoredConnectionInfo,
} from '../../engine/shared/bridgeContract';
import { readDeclaredNumericSetting, type SettingReader } from '../../configCore';

/**
 * Installs a freshly built model as the session's current one, without posting to a webview, so a
 * command-driven load leaves the session as a bridge-driven load does: column store repopulated and
 * source labels set. The lineage store is opened for `project` only, fire-and-forget; the snapshot
 * is taken synchronously because the write runs later on the storage queue, when the session may
 * hold another model.
 *
 * @param store - Consulted for the source label; read only when `project` is set.
 */
export function applyModelToSession(
  sess: AiSession,
  model: DatabaseModel,
  isDb: boolean,
  project?: { id: string; name: string } | null,
  store?: ProjectStore | null,
): void {
  sess.columnStore.clear();
  sess.clearDiscoveryTranscript(); // a new model invalidates prior-turn chat memory
  populateColumnStore(model, sess.columnStore);
  sess.model = model;
  sess.graph = buildBareGraph(model);
  sess.isDbSession = isDb;
  sess.currentProjectId = project?.id ?? null;
  if (project) sess.projectName = project.name;
  const conn = project ? store?.projects.find((p) => p.id === project.id)?.connection : undefined;
  sess.sourceLabel = isDb
    ? (conn?.type === 'database' ? `database (${conn.connectionInfo.server} / ${conn.connectionInfo.database})` : 'database')
    : (conn?.type === 'dacpac' ? `dacpac (${path.basename(conn.path)})` : 'dacpac');
}

const MAX_DACPAC_BYTES = 50 * 1024 * 1024; // 50 MB

/** Notices for a failure the webview already shows inline via `db-error`: they only log. */
const inlineNotices = createNotices({ info: () => {}, warning: () => {}, error: () => {} });

/**
 * Refuses a dacpac over {@link MAX_DACPAC_BYTES}. Like {@link isModelOverLimit}, the refusal is
 * posted as a `db-error`, so the loader shows it inline and leaves its loading state instead of
 * spinning to its timeout.
 */
function isDacpacTooLarge(bytes: number, host: BridgeHost, logger: Logger): boolean {
  if (bytes <= MAX_DACPAC_BYTES) return false;
  const mb = (bytes / 1024 / 1024).toFixed(1);
  const message = `Dacpac too large (${mb} MB). Max supported is ${MAX_DACPAC_BYTES / 1024 / 1024} MB.`;
  inlineNotices.notifyError(
    logger,
    'Validate dacpac size',
    message,
    new Error(`DACPAC size ${bytes} exceeds ${MAX_DACPAC_BYTES}`),
    { bytes, maxBytes: MAX_DACPAC_BYTES },
  );
  host.postMessage({ type: 'db-error', message });
  return true;
}

/**
 * Refuses a built model that exceeds `dataLineageViz.maxNodes`: the shared `checkObjectLimit` gate
 * for every load path. With a webview bridge the refusal is posted as a `db-error`, shown inline,
 * and the loader leaves its loading state at once instead of timing out. Given a `notifyError`
 * instead (the command path, no webview) it is the toast that function raises.
 */
export function isModelOverLimit(
  model: DatabaseModel,
  maxNodes: number,
  logger: Logger,
  via: BridgeHost | typeof inlineNotices.notifyError,
): boolean {
  const check = checkObjectLimit(model, maxNodes);
  if (check.ok) return false;
  const message = formatObjectLimitMessage(check.count, check.limit);
  const [notifyError, host] = typeof via === 'function' ? [via, undefined] : [inlineNotices.notifyError, via];
  notifyError(
    logger,
    'Validate object count',
    message,
    new Error(`Model object count ${check.count} exceeds maxNodes ${check.limit}`),
    { count: check.count, limit: check.limit },
  );
  host?.postMessage({ type: 'db-error', message });
  return true;
}

/** Logs a summary of the SQL parsing results and stores it in the session. */
function handleParseStats(stats: ParseStats, channel: LogChannel, getSession: () => AiSession, objectCount?: number, edgeCount?: number, schemaCount?: number) {
  const logger = Logger.create(channel, 'Parse');
  const sess = getSession();
  sess.parseStats = {
    resolvedEdges: stats.resolvedEdges,
    parsedRefs: stats.parsedRefs,
    droppedRefs: stats.droppedRefs.length,
  };
  const spCount = stats.spDetails?.length ?? 0;
  if (objectCount !== undefined) {
    logger.info(`Phase 2 Result: Construction Complete — ${objectCount} objects, ${edgeCount} edges, ${schemaCount} schemas`);
    logger.info(`Phase 2 Result: Parsing Complete — ${spCount} objects scripted, ${stats.parsedRefs} refs found, ${stats.resolvedEdges} refs resolved`);
    if (stats.droppedRefs.length > 0) {
      logger.info(`Phase 2 Result: Dropped — ${stats.droppedRefs.length} refs unrelated (aliases/built-ins)`);
    }
  }

  if (stats.unreadableDefinitions?.length) {
    logger.warn(`Definition not readable (encrypted or no VIEW DEFINITION permission) — ${stats.unreadableDefinitions.length} object(s) loaded without edges`);
    logger.debug(`Definitions not readable: ${stats.unreadableDefinitions.join(', ')}`);
  }

  for (const [label, names] of Object.entries(stats.unsupported ?? {})) {
    if (!names.length) continue;
    const text = `${label} not fully supported — loaded with the references the parser captures`;
    logger.warn(`${text}: ${names.length} module(s), named in the debug log`);
    logger.debug(`${text}: ${trunc(names, LOG_TRUNC_LIST)}`);
  }

  if (spCount === 0) {
    logger.debug('No scripted objects (procedures/views) with valid definitions found for parsing.');
  }

  for (const sp of stats.spDetails) {
    const inRefs = sp.inRefs?.length ? ` In:[${sp.inRefs.join(', ')}]` : '';
    const outRefs = sp.outRefs?.length ? ` Out:[${sp.outRefs.join(', ')}]` : '';
    logger.debug(`Parsed ${sp.name} — ${sp.inCount + sp.outCount} refs${inRefs}${outRefs}`);
    if (sp.unrelated && sp.unrelated.length > 0) {
      logger.debug(`  Unrelated: ${sp.unrelated.join(', ')}`);
    }
  }
}

/**
 * Reads display and behaviour settings from a workspace configuration into the serialisable
 * snapshot sent to the webview (same shape as {@link ExtensionConfigSchema}). Numeric settings are
 * clamped to their declared manifest range.
 *
 * @param cfg - Workspace configuration scoped to `dataLineageViz`.
 */
export function buildExtensionConfig(cfg: SettingReader): Record<string, any> {
  const num = (key: string) => readDeclaredNumericSetting(cfg, key);
  return {
    excludePatterns: cfg.get<string[]>('excludePatterns'),
    maxNodes: num('maxNodes'),
    layout: {
      direction: cfg.get<string>('layout.direction'),
      rankSeparation: num('layout.rankSeparation'),
      nodeSeparation: num('layout.nodeSeparation'),
      edgeAnimation: cfg.get<boolean>('layout.edgeAnimation'),
      highlightAnimation: cfg.get<boolean>('layout.highlightAnimation'),
      minimapEnabled: cfg.get<boolean>('layout.minimapEnabled'),
      edgeStyle: cfg.get<string>('layout.edgeStyle'),
    },
    externalRefs: { enabled: cfg.get<boolean>('externalRefs.enabled') },
    overview: {
      enabled: cfg.get<boolean>('overview.enabled'),
      threshold: num('overview.threshold'),
      schemaDoubleClickBehavior: cfg.get<string>('overview.schemaDoubleClickBehavior'),
    },
    renderLimit: num('renderLimit'),
    trace: {
      defaultUpstreamLevels: num('trace.defaultUpstreamLevels'),
      defaultDownstreamLevels: num('trace.defaultDownstreamLevels'),
    },
    analysis: {
      hubMinDegree: num('analysis.hubMinDegree'),
      islandMaxSize: num('analysis.islandMaxSize'),
      longestPathMinNodes: num('analysis.longestPathMinNodes'),
    },
  };
}

type LoadMessage =
  'ready' | 'open-dacpac' | 'load-project' | 'load-demo' | 'dacpac-visualize' | 'db-visualize' | 'db-connect' | 'cancel-load';

/** The handlers that load a model: from a DACPAC, a saved project, the demo or a live database. */
export function createLoadHandlers(
  state: HandlerState,
  ports: HandlerPorts,
): Pick<MessageHandlers<MainPanelToExtensionMsg>, LoadMessage> {
  const { host, channel, db, dacpacs, store } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const dacpacLogger = Logger.create(channel, 'Dacpac');
  const notices = createNotices(ports.notifier);

  type DacpacPreview = NonNullable<HandlerState['cachedDacpac']>;
  /**
   * Builds the selected schemas of a parsed dacpac and installs the model, unless it is over the
   * object limit.
   */
  function installFilteredDacpac(
    host: BridgeHost,
    dacpac: DacpacPreview,
    schemas: readonly string[],
    config: ReturnType<typeof buildExtensionConfig>,
    project: { id: string; name: string } | null,
    sourceName: string,
  ): void {
    const logger = Logger.create(channel, 'Parse');
    const model = extractDacpacFiltered(dacpac.elements, new Set(schemas), dacpac.dspName, logger, {
      externalRefsEnabled: config.externalRefs.enabled,
      identifierCaseSensitive: dacpac.identifierCaseSensitive,
    });
    if (isModelOverLimit(model, config.maxNodes, logger, host)) return;
    logger.info(`Dacpac filtered — ${model.nodes.length} nodes, ${model.edges.length} edges`);
    setCurrentModel(model, false, project);
    if (model.parseStats) handleParseStats(model.parseStats, channel, getSession, model.nodes.length, model.edges.length, model.schemas.length);
    host.postMessage({ type: 'dacpac-model', model, config, sourceName, projectId: project?.id });
  }

  /**
   * Installs a newly loaded model. The detail panel shows a node of the old model, so it is
   * cleared; a DACPAC model drops the previous database connection, so table statistics cannot
   * reach the database it came from.
   */
  function setCurrentModel(m: DatabaseModel, isDb: boolean, project?: { id: string; name: string } | null): void {
    applyModelToSession(getSession(), m, isDb, project, project ? store.load() : null);
    ports.setModelLoaded(true);
    if (!isDb) state.lastConnectionInfo = undefined;
    state.lastDetailNode = null;
    if (state.detailPanel) {
      state.detailPanel.setTitle('Detail');
      void state.detailPanel.post({ type: 'detail-clear' }, bridgeLogger);
    }
  }

  /**
   * Wraps a load-starting handler so the load the webview named can be cancelled by its id.
   *
   * `msg.loadId` is the webview's id for the load; a request without one runs unstamped and cannot
   * be cancelled by id. `body` gets a host that stamps load-result messages with the id and drops
   * them once the load is cancelled; this closure is the only place the id is applied. The host's
   * progress signal also aborts on cancel, stopping the connection and query steps that watch it.
   * `live()` is the load's current abort signal; a retry replaces it, so read it at each check.
   *
   * The latest intent wins: starting a load cancels the previous one, because the webview drops its
   * results and a load that finished last must not set the session model or write the project store
   * behind the screen.
   *
   * A retry started by the connection-error toast after its load ended opens a new progress
   * notification through the same host. While the load is current the retry gets a fresh abort
   * controller, so `cancel-load` still reaches it and its results are stamped. It is refused when a
   * newer load replaced this one (the webview would drop its results) and while another retry runs,
   * so one load never has two live controllers and the live one gates every post.
   */
  function loadHandler<M extends { loadId?: string }>(
    body: (host: BridgeHost, live: () => AbortSignal, msg: M) => Promise<void> | void,
  ): (msg: M) => Promise<void> {
    return async (msg) => {
      const { loadId } = msg;
      let source = new AbortController();
      let ended = false;
      let retrying = false;
      const mine = { id: loadId, cancel: () => source.abort() };
      state.current?.cancel();
      state.current = mine;
      const scoped: BridgeHost = {
        ...host,
        postMessage: (out: ExtensionToWebviewMsg) => {
          if (!loadId || !(LOAD_RESULT_TYPES as readonly string[]).includes(out.type)) return host.postMessage(out);
          return source.signal.aborted ? Promise.resolve(false) : host.postMessage({ ...out, loadId } as ExtensionToWebviewMsg);
        },
        withProgress: <R,>(title: string, task: (signal: AbortSignal) => PromiseLike<R>) => {
          const isRetry = ended;
          if (isRetry) {
            if (state.current !== mine || retrying) {
              bridgeLogger.info('Retry skipped — a newer load replaced this one or a retry is running');
              return Promise.resolve(undefined as R);
            }
            retrying = true;
            source = new AbortController();
          }
          const mySignal = source.signal;
          return host.withProgress(title, async (progressSignal) => {
            try {
              return await task(AbortSignal.any([progressSignal, mySignal]));
            } finally {
              if (isRetry) retrying = false;
            }
          });
        },
      };
      try {
        await body(scoped, () => source.signal, msg);
      } finally {
        ended = true;
      }
    };
  }

  /** Runs `fn` only while the load is live, so a cancelled load leaves no model in the session. */
  const unlessCancelled = (live: () => AbortSignal, fn: (model: DatabaseModel) => void) =>
    (model: DatabaseModel): void => { if (!live().aborted) fn(model); };

  async function handleLoadDemo(host: BridgeHost, onModelBuilt?: (model: DatabaseModel) => void) {
    const config = buildExtensionConfig(host.getConfiguration());
    try {
      const demo = dacpacs.demo();
      dacpacLogger.debug(`Loading demo dacpac from: ${demo.path}`);
      const data = await demo.read();
      if (isDacpacTooLarge(data.byteLength, host, dacpacLogger)) return;
      const logger = Logger.create(channel, 'Parse');
      const model = await extractDacpac(data, logger, {
        externalRefsEnabled: config.externalRefs.enabled,
      });
      if (isModelOverLimit(model, config.maxNodes, logger, host)) return;
      onModelBuilt?.(model);
      if (model.parseStats) handleParseStats(model.parseStats, channel, getSession, model.nodes.length, model.edges.length, model.schemas.length);
      dacpacLogger.info(`Demo loaded: ${model.nodes.length} nodes`);
      host.postMessage({ type: 'dacpac-model', model, config, sourceName: 'AdventureWorks (Demo)', autoVisualize: true, isDemo: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      inlineNotices.notifyError(
        dacpacLogger,
        'Load demo',
        `Data Lineage: Failed to load demo — ${msg}`,
        err,
        { asset: 'assets/demo.dacpac' },
      );
      host.postMessage({ type: 'db-error', message: `Failed to load demo — ${msg}` });
    }
  }

  /** Loads the DMV queries and reads the per-query budget in ms; the first step of both phases. */
  async function dmvInputs(host: BridgeHost) {
    const queries = await db.loadQueries();
    const seconds = readDeclaredNumericSetting(host.getConfiguration(), 'dmvQueryTimeout', DEFAULT_CONFIG.dmvQueryTimeout);
    return { queries, timeoutMs: seconds * 1000 };
  }

  async function runDbPhase1Host(host: BridgeHost, session: DbSession) {
    const preview = await previewDatabase(session, await dmvInputs(host), channel);
    const config = buildExtensionConfig(host.getConfiguration());
    host.postMessage({ type: 'db-schema-preview', preview, config, sourceName: `${session.connectionInfo.server} / ${session.connectionInfo.database}` });
  }

  async function runDbPhase2Host(host: BridgeHost, session: DbSession, schemas: string[], currentDatabase?: string, sourceName?: string, onModelBuilt?: (model: DatabaseModel) => void, projectId?: string) {
    const { queries, timeoutMs } = await dmvInputs(host);
    const config = buildExtensionConfig(host.getConfiguration());
    const model = await importDatabase(
      session,
      { schemas, queries, timeoutMs, externalRefs: config.externalRefs.enabled, database: currentDatabase },
      channel,
      (step, total, label) => { host.postMessage({ type: 'db-progress', step, total, label }); },
    );
    const logger = Logger.create(channel, 'Parse');
    if (isModelOverLimit(model, config.maxNodes, logger, host)) return;

    onModelBuilt?.(model);
    if (model.parseStats) handleParseStats(model.parseStats, channel, getSession, model.nodes.length, model.edges.length, model.schemas.length);
    host.postMessage({ type: 'db-model', model, config, sourceName: sourceName ?? 'Database', projectId });
  }

  async function withDbProgressHost(
    host: BridgeHost,
    title: string,
    connectFn: (
      patch: Partial<StoredConnectionInfo> | undefined,
      signal: AbortSignal,
      onConnecting: (label: string) => void,
    ) => Promise<DbSession | undefined>,
    phaseFn: (session: DbSession, signal: AbortSignal) => Promise<void>,
  ) {
    const onConnecting = (label: string) => { void host.postMessage({ type: 'db-progress', label }); };
    const dbLogger = Logger.create(channel, 'DB');
    await host.withProgress(title, async (signal) => {
      let session: DbSession | undefined;
      try {
        session = await connectFn(undefined, signal, onConnecting);
        if (session && !signal.aborted) {
          await phaseFn(session, signal);
        } else {
          dbLogger.info(`${title} cancelled or failed to connect`);
          host.postMessage({ type: 'db-cancelled' });
        }
      } catch (err) {
        const failure = db.failure(err, session);
        if (failure) {
          const { target } = failure;
          // A retry reconnects the connection that failed, so a record stored by the retired mssql
          // extension is not asked to reconnect twice.
          const failed: Partial<StoredConnectionInfo> | undefined = target.connectionId ? { provider: 'builtIn', connectionId: target.connectionId } : undefined;
          const retry = (patch?: Partial<StoredConnectionInfo>) => withDbProgressHost(host, title, (_patch, signal, onConnecting) => connectFn({ ...failed, ...patch }, signal, onConnecting), phaseFn);
          const reported = db.report(failure, dbLogger, { retry: signal.aborted ? undefined : retry });
          host.postMessage({ type: 'db-error', message: reported.message, transient: reported.transient });
        } else {
          const message = redactSecrets(err instanceof Error ? err.message : String(err));
          dbLogger.error(title, err);
          host.postMessage({ type: 'db-error', message });
        }
      } finally {
        if (session) {
          await session.dispose().catch((err: unknown) => {
            dbLogger.warn('Disconnect failed');
            dbLogger.debug(`Disconnect failed — ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }
    });
  }

  return {
    'ready': async () => {
      bridgeLogger.info('Webview ready');
      if (ports.loadDemo) {
        await handleLoadDemo(host, (m) => {
          setCurrentModel(m, false, null);
          getSession().projectName = 'Demo';
        });
        return;
      }
      if (host.getGlobalState().get(PROJECT_STORE_KEY) === undefined) {
        bridgeLogger.info('No project store found, triggering migration');
        await ports.migrate();
      }
      const config = buildExtensionConfig(host.getConfiguration());
      const projects = store.load();
      const sess = getSession();
      postProjectsList(host, projects, bridgeLogger);
      // Every `ready` (first, or after a webview reload) re-syncs the session's model: a load a
      // command installed before the webview could receive it, or a post lost across a reload, is
      // delivered here.
      if (sess.model) {
        bridgeLogger.info('Restoring the session model');
        bridgeLogger.debug(`Restoring session for project: ${sess.projectName}`);
        host.postMessage({ type: 'dacpac-model', model: sess.model, config, sourceName: sess.projectName ?? 'Project', autoVisualize: true, projectId: sess.currentProjectId ?? undefined });
      }
    },
    'open-dacpac': loadHandler(async (host, live) => {
      let filePath: string | undefined;
      try {
        const file = await dacpacs.pick();
        if (live().aborted) return;
        if (!file) {
          bridgeLogger.info('Dacpac picker cancelled');
          host.postMessage({ type: 'db-cancelled' });
          return;
        }
        filePath = file.path;
        bridgeLogger.info('Dacpac selected');
        bridgeLogger.debug(`Selected dacpac: ${filePath}`);
        const data = await file.read();
        if (live().aborted || isDacpacTooLarge(data.byteLength, host, dacpacLogger)) return;
        const config = buildExtensionConfig(host.getConfiguration());
        const extracted = await extractSchemaPreview(data);
        if (live().aborted) return;
        const { preview } = extracted;
        state.cachedDacpac = extracted;
        host.postMessage({
          type: 'dacpac-schema-preview',
          preview,
          config,
          sourceName: path.basename(filePath, '.dacpac'),
          filePath,
        });
        dacpacLogger.info(`Schema preview — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
      } catch (err) {
        if (live().aborted) return;
        const reason = redactSecrets(err instanceof Error ? err.message : String(err));
        const name = filePath ? path.basename(filePath) : 'DACPAC picker';
        dacpacLogger.error('Open dacpac', err);
        if (filePath) dacpacLogger.debug(`Open dacpac failed: ${filePath}`);
        host.postMessage({ type: 'db-error', message: `Could not open ${name}: ${reason}` });
      }
    }),
    'load-project': loadHandler(async (host, live, msg) => {
      bridgeLogger.debug(`Loading project: ${msg.id}`);
      const projects = store.load();
      const project = projects.projects.find(p => p.id === msg.id);
      if (!project) {
        bridgeLogger.error('Load project', { code: 'project-not-found' });
        bridgeLogger.debug(`Project not found: ${msg.id}`);
        host.postMessage({ type: 'db-error', message: `Project not found: ${msg.id}` });
        return;
      }

      if (project.connection.type === 'dacpac') {
        try {
          const file = dacpacs.file(project.connection.path);
          bridgeLogger.debug(`Reading dacpac file: ${file.path}`);
          const data = await file.read();
          if (live().aborted || isDacpacTooLarge(data.byteLength, host, dacpacLogger)) return;

          const refreshed = { ...project, updatedAt: new Date().toISOString() };
          const updatedStore = updateProject(projects, refreshed);
          await store.save(updatedStore);
          postProjectsList(host, updatedStore, bridgeLogger);

          const config = buildExtensionConfig(host.getConfiguration());
          const schemas = project.connection.schemas;

          const extracted = await extractSchemaPreview(data);
          if (live().aborted) return;
          if (schemas && schemas.length > 0) {
            bridgeLogger.debug(`Extracting filtered dacpac for schemas: ${trunc(schemas, LOG_TRUNC_LIST)}`);
            const name = project.connection.displayName;
            installFilteredDacpac(host, extracted, schemas, config, { id: project.id, name }, name);
          } else {
            bridgeLogger.debug('No schemas in project, showing preview');
            const { preview } = extracted;
            state.cachedDacpac = extracted;
            host.postMessage({ type: 'dacpac-schema-preview', preview, config, sourceName: project.connection.displayName });
            dacpacLogger.info(`Schema preview — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
          }
        } catch (err) {
          if (dacpacs.isNotFound(err)) {
            bridgeLogger.warn('Dacpac file not found');
            bridgeLogger.debug(`Dacpac file not found: ${project.connection.path}`);
            host.postMessage({ type: 'last-dacpac-gone' });
          } else {
            const reason = err instanceof Error ? err.message : String(err);
            bridgeLogger.error('Load project', err);
            bridgeLogger.debug(`Load project failed: ${project.connection.path}`);
            host.postMessage({ type: 'db-error', message: `Could not load ${project.connection.displayName}: ${reason}` });
          }
        }
      } else if (project.connection.type === 'database') {
        const dbConn = project.connection;
        const wasLegacy = usesMssqlExtension(dbConn.connectionInfo);
        const storeReconnected = async (session: DbSession) => {
          if (live().aborted) return;
          const updatedStore = updateProject(projects, {
            ...project,
            connection: { ...dbConn, connectionInfo: session.connectionInfo },
            updatedAt: new Date().toISOString(),
          });
          await store.save(updatedStore);
          postProjectsList(host, updatedStore, bridgeLogger);
        };
        await withDbProgressHost(host, 'Loading project', (patch, signal, onConnecting) => db.connect({ ...dbConn.connectionInfo, ...patch }, signal, onConnecting), async (session) => {
          state.lastConnectionInfo = session.connectionInfo;
          const schemas = dbConn.schemas;
          if (!schemas || schemas.length === 0) {
            await runDbPhase1Host(host, session);
            if (wasLegacy) await storeReconnected(session);
          } else {
            await runDbPhase2Host(host, session, schemas, session.connectionInfo.database, dbConn.sourceName, unlessCancelled(live, (m) => {
              setCurrentModel(m, true, { id: project.id, name: project.name });
            }), project.id);
            await storeReconnected(session);
          }
        });
      }
    }),
    'load-demo': loadHandler(async (host, live) => {
      await handleLoadDemo(host, unlessCancelled(live, (m) => {
        setCurrentModel(m, false, null);
        getSession().projectName = 'Demo';
      }));
    }),
    'dacpac-visualize': loadHandler(async (host, _live, msg) => {
      if (!state.cachedDacpac) {
        bridgeLogger.error('Dacpac visualize', { code: 'session-expired' });
        host.postMessage({ type: 'db-error', message: 'Session expired. Please reopen the file.' });
        return;
      }
      const config = buildExtensionConfig(host.getConfiguration());
      const sess = getSession();
      const projectName = msg.projectName ?? sess.projectName ?? 'dacpac';
      try {
        installFilteredDacpac(host, state.cachedDacpac, msg.schemas, config, msg.projectId ? { id: msg.projectId, name: projectName } : null, projectName);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        dacpacLogger.error('Dacpac visualize', err);
        host.postMessage({ type: 'db-error', message: `Could not build the lineage model: ${reason}` });
      }
    }),
    'db-visualize': loadHandler(async (host, live, msg) => {
      return withDbProgressHost(host, 'Loading selected schemas', async (patch, signal, onConnecting) => {
        if (!state.lastConnectionInfo) {
          bridgeLogger.error('Database visualize', { code: 'no-connection-info' });
          host.postMessage({ type: 'db-error', message: 'No stored connection info. Please reconnect.' });
          return undefined;
        }
        return db.connect({ ...state.lastConnectionInfo, ...patch }, signal, onConnecting);
      }, async (conn, signal) => {
        const sourceName = `${conn.connectionInfo.server} / ${conn.connectionInfo.database}`;
        let pendingProject: ReturnType<typeof createProject> | null = null;
        if (msg.projectName) {
          try {
            pendingProject = createProject(msg.projectName, {
              type: 'database',
              connectionInfo: conn.connectionInfo,
              sourceName,
              schemas: msg.schemas,
            });
          } catch (err) {
            const dbLogger = Logger.create(channel, 'DB');
            notices.notifyWarning(
              dbLogger,
              'Persist database project',
              `Data Lineage: the project "${msg.projectName}" could not be saved — the connection info failed validation. The graph still loads.`,
              { error: err },
            );
            dbLogger.debug(`Unsaved project source: ${sourceName}`);
          }
        }

        await runDbPhase2Host(host, conn, msg.schemas, conn.connectionInfo.database, sourceName, unlessCancelled(live, (m) => {
          if (pendingProject) {
            setCurrentModel(m, true, { id: pendingProject.id, name: pendingProject.name });
          } else {
            setCurrentModel(m, true, null);
            getSession().projectName = sourceName;
          }
        }), pendingProject?.id);

        if (pendingProject && !signal.aborted) {
          const updated = updateProject(store.load(), pendingProject);
          await store.save(updated);
          postProjectsList(host, updated, bridgeLogger);
        }
      });
    }),
    'db-connect': loadHandler((host) => {
      return withDbProgressHost(host, 'Connecting', (_patch, signal, onConnecting) => db.connect(undefined, signal, onConnecting), (conn) => {
        state.lastConnectionInfo = conn.connectionInfo;
        return runDbPhase1Host(host, conn);
      });
    }),
    'cancel-load': (msg) => {
      bridgeLogger.debug('Load cancel requested');
      if (state.current?.id === msg.loadId) state.current.cancel();
    },
  };
}
