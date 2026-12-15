import * as path from 'path';
import { Logger, trunc, LOG_TRUNC_LIST } from '../../utils/log';
import { createNotices } from '../../utils/notifications';
import { requireCapability, type BridgeHost, type DacpacFile, type HandlerPorts, type HandlerState } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from './projects';
import { type DatabaseModel, DEFAULT_CONFIG } from '../../engine/types';
import { extractDacpac, extractSchemaPreview, extractDacpacFiltered } from '../../engine/dacpacExtractor';
import { checkObjectLimit, formatObjectLimitMessage } from '../../engine/modelFilters';
import type { DbSession } from '../../engine/db/dbSession';
import { redactSecrets } from '../../utils/redact';
import { errorMessage } from '../../utils/errorMessage';
import { importDatabase, previewDatabase } from '../../engine/databaseImport';
import { createProject, updateProject } from '../../engine/projectStore';
import { bindModelToSession } from '../bindModel';
import {
  LOAD_RESULT_TYPES,
  type HostToUiMsg,
  type UiToHostMsg,
  type StoredConnectionInfo,
} from '../../engine/shared/bridgeContract';
import { buildExtensionConfig, readDeclaredNumericSetting } from '../../configCore';

const MAX_DACPAC_BYTES = 50 * 1024 * 1024; // 50 MB

/** Notices for a failure the webview already shows inline via `db-error`: they only log. */
const inlineNotices = createNotices({ info: () => {}, warning: () => {}, error: () => {} });

type ReportLoadError = (
  operation: string, message: string, error: Error, context: Record<string, unknown>,
) => void;

const throwLoadError: ReportLoadError = (_operation, message, cause) => {
  throw new Error(message, { cause });
};


function isDacpacTooLarge(bytes: number, report: ReportLoadError): boolean {
  if (bytes <= MAX_DACPAC_BYTES) return false;
  const mb = (bytes / 1024 / 1024).toFixed(1);
  const message = `Dacpac too large (${mb} MB). Max supported is ${MAX_DACPAC_BYTES / 1024 / 1024} MB.`;
  report(
    'Validate dacpac size',
    message,
    new Error(`DACPAC size ${bytes} exceeds ${MAX_DACPAC_BYTES}`),
    { bytes, maxBytes: MAX_DACPAC_BYTES },
  );
  return true;
}

async function readDacpac(
  read: () => PromiseLike<Uint8Array>, report: ReportLoadError, signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const data = await read();
  if (!signal?.aborted && !isDacpacTooLarge(data.byteLength, report)) return data;
}

function isModelOverLimit(
  model: DatabaseModel,
  maxNodes: number,
  report: ReportLoadError,
  settingName?: (key: string) => string,
): boolean {
  const check = checkObjectLimit(model, maxNodes);
  if (check.ok) return false;
  const message = formatObjectLimitMessage(check.count, check.limit, settingName);
  report(
    'Validate object count',
    message,
    new Error(`Model object count ${check.count} exceeds maxNodes ${check.limit}`),
    { count: check.count, limit: check.limit },
  );
  return true;
}

interface DacpacLoadOptions {
  readonly externalRefsEnabled?: boolean;
  readonly maxNodes?: number;
  readonly logger?: Logger;
  readonly report?: ReportLoadError;
  readonly settingName?: (key: string) => string;
  readonly signal?: AbortSignal;
}

/** Reads and validates a full DACPAC load, throwing limit errors when no sink is supplied. */
export function loadDacpacModel(read: () => PromiseLike<Uint8Array>): Promise<DatabaseModel>;
export function loadDacpacModel(
  read: () => PromiseLike<Uint8Array>, options: DacpacLoadOptions,
): Promise<DatabaseModel | undefined>;
export async function loadDacpacModel(
  read: () => PromiseLike<Uint8Array>,
  options: DacpacLoadOptions = {},
): Promise<DatabaseModel | undefined> {
  const { externalRefsEnabled, maxNodes, logger, report = throwLoadError, settingName, signal } = options;
  const data = await readDacpac(read, report, signal);
  if (!data || signal?.aborted) return;
  const model = await extractDacpac(data, logger, { externalRefsEnabled });
  if (signal?.aborted || (maxNodes !== undefined
    && isModelOverLimit(model, maxNodes, report, settingName))) return;
  return model;
}

/** Whether two stored connection records hold the same fields. */
function sameConnection(a: StoredConnectionInfo, b: StoredConnectionInfo): boolean {
  return (Object.keys({ ...a, ...b }) as (keyof StoredConnectionInfo)[]).every((key) => a[key] === b[key]);
}

type LoadMessage =
  'ready' | 'open-dacpac' | 'load-project' | 'load-demo' | 'dacpac-visualize' | 'db-visualize' | 'db-connect' | 'cancel-load';

/** The handlers that load a model: from a DACPAC, a saved project, the demo or a live database. */
export function createLoadHandlers(
  state: HandlerState,
  ports: HandlerPorts,
): Pick<MessageHandlers<UiToHostMsg>, LoadMessage> {
  const { host, channel, store, lifetime } = ports;
  // A request needing an omitted group is refused on arrival, not when the handlers are built.
  const db = () => requireCapability(ports.db, 'database access');
  const dacpacs = () => requireCapability(ports.dacpacs, 'DACPAC files');
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const dacpacLogger = Logger.create(channel, 'Dacpac');
  const notices = createNotices(ports.notifier);
  const inlineError = (host: BridgeHost, logger: Logger): ReportLoadError => (operation, message, error, context) => {
    inlineNotices.notifyError(logger, operation, message, error, context);
    host.postMessage({ type: 'db-error', message });
  };

  async function previewDacpac(file: DacpacFile, host: BridgeHost, signal: AbortSignal) {
    const data = await readDacpac(() => file.read(), inlineError(host, dacpacLogger), signal);
    if (data && !signal.aborted) return extractSchemaPreview(data);
  }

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
    if (isModelOverLimit(model, config.maxNodes, inlineError(host, logger), ports.settingName)) return;
    logger.info(`Dacpac filtered — ${model.nodes.length} nodes, ${model.edges.length} edges`);
    setCurrentModel(model, project);
    host.postMessage({ type: 'dacpac-model', model, config, sourceName, projectId: project?.id });
  }

  /** Binds the new model and clears any detail or connection state it supersedes. */
  function setCurrentModel(
    model: DatabaseModel,
    project?: { id: string; name: string } | null,
    connectionInfo?: StoredConnectionInfo,
  ): void {
    const sess = getSession();
    const conn = project && store.load()?.projects.find(p => p.id === project.id)?.connection;
    const sourceLabel = connectionInfo
      ? `database (${connectionInfo.server} / ${connectionInfo.database})`
      : conn?.type === 'dacpac' ? `dacpac (${path.basename(conn.path)})` : 'dacpac';
    bindModelToSession(sess, model, {
      isDb: Boolean(connectionInfo), sourceLabel, projectId: project?.id, connectionInfo,
    }, Logger.create(channel, 'Parse'));
    if (project) sess.projectName = project.name;
    ports.panel?.setModelLoaded(true);
    if (!connectionInfo) state.previewConnectionInfo = undefined;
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
      if (lifetime?.aborted) return;
      const { loadId } = msg;
      let source = new AbortController();
      const withLifetime = () => lifetime ? AbortSignal.any([source.signal, lifetime]) : source.signal;
      let signal = withLifetime();
      let ended = false;
      let retrying = false;
      const mine = { id: loadId, cancel: () => source.abort() };
      state.current?.cancel();
      state.current = mine;
      const scoped: BridgeHost = {
        ...host,
        postMessage: (out: HostToUiMsg) => {
          if (signal.aborted) return Promise.resolve(false);
          if (!loadId || !(LOAD_RESULT_TYPES as readonly string[]).includes(out.type)) return host.postMessage(out);
          return host.postMessage({ ...out, loadId } as HostToUiMsg);
        },
        withProgress: <R,>(title: string, task: (signal: AbortSignal) => PromiseLike<R>) => {
          const isRetry = ended;
          if (isRetry) {
            if (signal.aborted || retrying) {
              bridgeLogger.info('Retry skipped — the load ended or a retry is running');
              return Promise.resolve(undefined as R);
            }
            retrying = true;
            source = new AbortController();
            signal = withLifetime();
          }
          const mySignal = signal;
          // `call` drops the method's generic, so the result is typed back to `R`.
          return requireCapability(host.withProgress, 'progress notifications').call(host, title, async (progressSignal) => {
            try {
              return await task(AbortSignal.any([progressSignal, mySignal]));
            } finally {
              if (isRetry) retrying = false;
            }
          }) as PromiseLike<R>;
        },
      };
      try {
        await body(scoped, () => signal, msg);
      } finally {
        ended = true;
      }
    };
  }

  const loadDemo = loadHandler(async (host, live) => {
    const config = buildExtensionConfig(host.getConfiguration());
    try {
      const demo = dacpacs().demo();
      dacpacLogger.debug(`Loading demo dacpac from: ${demo.path}`);
      const logger = Logger.create(channel, 'Parse');
      const model = await loadDacpacModel(() => demo.read(), {
        externalRefsEnabled: config.externalRefs.enabled,
        maxNodes: config.maxNodes,
        logger,
        report: inlineError(host, logger),
        settingName: ports.settingName,
        signal: live(),
      });
      if (!model || live().aborted) return;
      setCurrentModel(model);
      getSession().projectName = 'Demo';
      dacpacLogger.info(`Demo loaded: ${model.nodes.length} nodes`);
      host.postMessage({ type: 'dacpac-model', model, config, sourceName: 'AdventureWorks (Demo)', autoVisualize: true, isDemo: true });
    } catch (err) {
      if (live().aborted) return;
      const msg = redactSecrets(errorMessage(err));
      inlineNotices.notifyError(
        dacpacLogger,
        'Load demo',
        `Data Lineage: Failed to load demo — ${msg}`,
        err,
        { asset: 'assets/demo.dacpac' },
      );
      host.postMessage({ type: 'db-error', message: `Failed to load demo — ${msg}` });
    }
  });

  /** Loads the DMV queries and reads the per-query budget in ms; the first step of both phases. */
  async function dmvInputs(host: BridgeHost) {
    const queries = await db().loadQueries();
    const seconds = readDeclaredNumericSetting(host.getConfiguration(), 'dmvQueryTimeout', DEFAULT_CONFIG.dmvQueryTimeout);
    return { queries, timeoutMs: seconds * 1000 };
  }

  async function runDbPhase1Host(host: BridgeHost, session: DbSession, signal: AbortSignal) {
    const inputs = await dmvInputs(host);
    if (signal.aborted) return;
    const preview = await previewDatabase(session, inputs, channel);
    if (signal.aborted) return;
    state.previewConnectionInfo = session.connectionInfo;
    const config = buildExtensionConfig(host.getConfiguration());
    host.postMessage({ type: 'db-schema-preview', preview, config, sourceName: `${session.connectionInfo.server} / ${session.connectionInfo.database}` });
  }

  async function runDbPhase2Host(host: BridgeHost, session: DbSession, signal: AbortSignal, schemas: string[], sourceName: string, onModelBuilt: (model: DatabaseModel) => void, projectId?: string) {
    const { queries, timeoutMs } = await dmvInputs(host);
    if (signal.aborted) return;
    const config = buildExtensionConfig(host.getConfiguration());
    const model = await importDatabase(
      session,
      { schemas, queries, timeoutMs, externalRefs: config.externalRefs.enabled, database: session.connectionInfo.database },
      channel,
      (step, total, label) => { host.postMessage({ type: 'db-progress', step, total, label }); },
    );
    const logger = Logger.create(channel, 'Parse');
    if (signal.aborted || isModelOverLimit(model, config.maxNodes, inlineError(host, logger), ports.settingName)) return;

    onModelBuilt(model);
    host.postMessage({ type: 'db-model', model, config, sourceName, projectId });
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
    await requireCapability(host.withProgress, 'progress notifications').call(host, title, async (signal) => {
      let session: DbSession | undefined;
      try {
        session = await connectFn(undefined, signal, onConnecting);
        if (session && !signal.aborted) {
          await phaseFn(session, signal);
          if (!signal.aborted) return;
        }
        dbLogger.info(`${title} cancelled or failed to connect`);
        host.postMessage({ type: 'db-cancelled' });
      } catch (err) {
        if (lifetime?.aborted) return;
        const failure = db().failure(err, session);
        if (failure) {
          const { target } = failure;
          // A retry reconnects the connection that failed, so a record stored by the retired mssql
          // extension is not asked to reconnect twice.
          const failed: Partial<StoredConnectionInfo> | undefined = target.connectionId ? { provider: 'builtIn', connectionId: target.connectionId } : undefined;
          const retry = (patch?: Partial<StoredConnectionInfo>) => withDbProgressHost(host, title, (_patch, signal, onConnecting) => connectFn({ ...failed, ...patch }, signal, onConnecting), phaseFn);
          const reported = db().report(failure, dbLogger, { retry: signal.aborted ? undefined : retry });
          host.postMessage({ type: 'db-error', message: reported.message, transient: reported.transient });
        } else {
          const message = redactSecrets(errorMessage(err));
          dbLogger.error(title, err);
          host.postMessage({ type: 'db-error', message });
        }
      } finally {
        if (session) {
          await session.dispose().catch((err: unknown) => {
            dbLogger.warn('Disconnect failed');
            dbLogger.debug(`Disconnect failed — ${errorMessage(err)}`);
          });
        }
      }
    });
  }

  return {
    'ready': async () => {
      bridgeLogger.info('Webview ready');
      if (ports.loadDemo) {
        await loadDemo({});
        return;
      }
      const current = state.current;
      await ports.migrate?.();
      if (lifetime?.aborted) return;
      const config = buildExtensionConfig(host.getConfiguration());
      const projects = store.load();
      const sess = getSession();
      postProjectsList(host, projects, bridgeLogger);
      // Every `ready` (first, or after a webview reload) re-syncs the session's model: a load a
      // command installed before the webview could receive it, or a post lost across a reload, is
      // delivered here.
      if (sess.model && state.current === current) {
        bridgeLogger.info('Restoring the session model');
        bridgeLogger.debug(`Restoring session for project: ${sess.projectName}`);
        host.postMessage({ type: 'dacpac-model', model: sess.model, config, sourceName: sess.projectName ?? 'Project', autoVisualize: true, projectId: sess.currentProjectId ?? undefined });
      }
    },
    'open-dacpac': loadHandler(async (host, live) => {
      let filePath: string | undefined;
      try {
        const file = await dacpacs().pick();
        if (live().aborted) return;
        if (!file) {
          bridgeLogger.info('Dacpac picker cancelled');
          host.postMessage({ type: 'db-cancelled' });
          return;
        }
        filePath = file.path;
        bridgeLogger.info('Dacpac selected');
        bridgeLogger.debug(`Selected dacpac: ${filePath}`);
        const config = buildExtensionConfig(host.getConfiguration());
        const extracted = await previewDacpac(file, host, live());
        if (!extracted || live().aborted) return;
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
        const reason = redactSecrets(errorMessage(err));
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
          const file = dacpacs().file(project.connection.path);
          bridgeLogger.debug(`Reading dacpac file: ${file.path}`);
          const extracted = await previewDacpac(file, host, live());
          if (!extracted || live().aborted) return;

          const refreshed = { ...project, updatedAt: new Date().toISOString() };
          const updatedStore = updateProject(store.load(), refreshed);
          await store.save(updatedStore);
          if (live().aborted) return;
          postProjectsList(host, updatedStore, bridgeLogger);

          const config = buildExtensionConfig(host.getConfiguration());
          const schemas = project.connection.schemas;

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
          if (live().aborted) return;
          if (dacpacs().isNotFound(err)) {
            bridgeLogger.warn('Dacpac file not found');
            bridgeLogger.debug(`Dacpac file not found: ${project.connection.path}`);
            host.postMessage({ type: 'last-dacpac-gone' });
          } else {
            const reason = redactSecrets(errorMessage(err));
            bridgeLogger.error('Load project', err);
            bridgeLogger.debug(`Load project failed: ${project.connection.path}`);
            host.postMessage({ type: 'db-error', message: `Could not load ${project.connection.displayName}: ${reason}` });
          }
        }
      } else if (project.connection.type === 'database') {
        const dbConn = project.connection;
        const storeReconnected = async (session: DbSession, signal: AbortSignal) => {
          if (signal.aborted) return;
          const updatedStore = updateProject(store.load(), {
            ...project,
            connection: { ...dbConn, connectionInfo: session.connectionInfo },
            updatedAt: new Date().toISOString(),
          });
          await store.save(updatedStore);
          if (!signal.aborted) postProjectsList(host, updatedStore, bridgeLogger);
        };
        await withDbProgressHost(host, 'Loading project', (patch, signal, onConnecting) => db().connect({ ...dbConn.connectionInfo, ...patch }, signal, onConnecting), async (session, signal) => {
          const schemas = dbConn.schemas;
          if (!schemas || schemas.length === 0) {
            await runDbPhase1Host(host, session, signal);
            // A reconnect that opened a different record than the saved one (a host that migrates a
            // retired connection) is stored, so the next load reconnects directly.
            if (!sameConnection(dbConn.connectionInfo, session.connectionInfo)) await storeReconnected(session, signal);
          } else {
            await runDbPhase2Host(host, session, signal, schemas, dbConn.sourceName, (m) => {
              setCurrentModel(m, { id: project.id, name: project.name }, session.connectionInfo);
            }, project.id);
            await storeReconnected(session, signal);
          }
        });
      }
    }),
    'load-demo': loadDemo,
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
        const reason = redactSecrets(errorMessage(err));
        dacpacLogger.error('Dacpac visualize', err);
        host.postMessage({ type: 'db-error', message: `Could not build the lineage model: ${reason}` });
      }
    }),
    'db-visualize': loadHandler(async (host, _live, msg) => {
      const { previewConnectionInfo } = state;
      return withDbProgressHost(host, 'Loading selected schemas', async (patch, signal, onConnecting) => {
        if (!previewConnectionInfo) {
          bridgeLogger.error('Database visualize', { code: 'no-connection-info' });
          host.postMessage({ type: 'db-error', message: 'No stored connection info. Please reconnect.' });
          return undefined;
        }
        return db().connect({ ...previewConnectionInfo, ...patch }, signal, onConnecting);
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

        await runDbPhase2Host(host, conn, signal, msg.schemas, sourceName, (m) => {
          if (pendingProject) {
            setCurrentModel(m, { id: pendingProject.id, name: pendingProject.name }, conn.connectionInfo);
          } else {
            setCurrentModel(m, null, conn.connectionInfo);
            getSession().projectName = sourceName;
          }
        }, pendingProject?.id);

        if (pendingProject && !signal.aborted) {
          const updated = updateProject(store.load(), pendingProject);
          await store.save(updated);
          if (!signal.aborted) postProjectsList(host, updated, bridgeLogger);
        }
      });
    }),
    'db-connect': loadHandler((host) => {
      return withDbProgressHost(host, 'Connecting', (_patch, signal, onConnecting) => db().connect(undefined, signal, onConnecting),
        (conn, signal) => runDbPhase1Host(host, conn, signal));
    }),
    'cancel-load': (msg) => {
      bridgeLogger.debug('Load cancel requested');
      if (state.current?.id === msg.loadId) state.current.cancel();
    },
  };
}
