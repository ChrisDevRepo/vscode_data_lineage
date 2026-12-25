import { Logger, trunc, LOG_TRUNC_LIST } from '../../utils/log';
import { createNotices } from '../../utils/notifications';
import {
  mutateStore, requireCapability, safeBaseName, type BridgeHost, type DacpacFile,
  type HandlerState, type PortsFor,
} from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from './projects';
import { type DatabaseModel, DEFAULT_CONFIG } from '../../engine/types';
import { extractDacpac, extractSchemaPreview, extractDacpacFiltered } from '../../engine/dacpacExtractor';
import { checkObjectLimit, formatObjectLimitMessage } from '../../engine/modelFilters';
import type { DbSession } from '../../engine/db/dbSession';
import { redactSecrets } from '../../utils/redact';
import { errorMessage } from '../../utils/errorMessage';
import { assertPermittedCatalogSql } from '../../engine/catalogQueryGuard';
import type { DmvQuery } from '../../engine/connectionManager';
import { importDatabase, previewDatabase } from '../../engine/databaseImport';
import type { CompiledParseRules } from '../../engine/sqlBodyParser';
import { createProject, updateProject } from '../../engine/projectStore';
import { bindModelToSession } from '../bindModel';
import {
  LOAD_RESULT_TYPES,
  type HostToUiMsg,
  type UiToHostMsg,
  type StoredConnectionInfo,
} from '../../engine/shared/bridgeContract';
import { buildExtensionConfig, readDeclaredNumericSetting } from '../../configCore';

const MAX_DACPAC_BYTES = 50 * 1024 * 1024;

/** Notices for a failure the webview already shows inline via `db-error`: they only log. */
const inlineNotices = createNotices();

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
export function loadDacpacModel(parseRules: CompiledParseRules, read: () => PromiseLike<Uint8Array>): Promise<DatabaseModel>;
export function loadDacpacModel(
  parseRules: CompiledParseRules, read: () => PromiseLike<Uint8Array>, options: DacpacLoadOptions,
): Promise<DatabaseModel | undefined>;
export async function loadDacpacModel(
  parseRules: CompiledParseRules,
  read: () => PromiseLike<Uint8Array>,
  options: DacpacLoadOptions = {},
): Promise<DatabaseModel | undefined> {
  const { externalRefsEnabled, maxNodes, logger, report = throwLoadError, settingName, signal } = options;
  const data = await readDacpac(read, report, signal);
  if (!data || signal?.aborted) return;
  const model = await extractDacpac(parseRules, data, logger, { externalRefsEnabled });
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

/** The host as a load sees it: `withProgress` runs the task with or without progress UI. */
type LoadHost = Pick<BridgeHost, 'postMessage' | 'getConfiguration'>
  & Required<Pick<BridgeHost, 'withProgress'>>;

/** The handlers that load a model: from a DACPAC, a saved project, the demo or a live database. */
export function createLoadHandlers(
  state: HandlerState,
  ports: PortsFor<
    'channel' | 'store' | 'lifetime' | 'db' | 'dacpacs' | 'parseRules' | 'notifier' | 'settingName' | 'panel' | 'loadDemo' | 'migrate',
    keyof LoadHost
  >,
): Pick<MessageHandlers<UiToHostMsg>, LoadMessage> {
  const { host, channel, store, lifetime } = ports;
  // A request needing an omitted group is refused on arrival, not when the handlers are built.
  const db = () => requireCapability(ports.db, 'database access');
  const dacpacs = () => requireCapability(ports.dacpacs, 'DACPAC files');
  const parseRules = () => requireCapability(ports.parseRules, 'SQL parsing')();
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const dacpacLogger = Logger.create(channel, 'Dacpac');
  const notices = createNotices(ports.notifier);
  const inlineError = (host: LoadHost, logger: Logger): ReportLoadError => (operation, message, error, context) => {
    inlineNotices.notifyError(logger, operation, message, error, context);
    host.postMessage({ type: 'db-error', message });
  };

  async function previewDacpac(file: DacpacFile, host: LoadHost, signal: AbortSignal) {
    const data = await readDacpac(() => file.read(), inlineError(host, dacpacLogger), signal);
    if (data && !signal.aborted) return extractSchemaPreview(data);
  }

  type DacpacPreview = NonNullable<HandlerState['cachedDacpac']>;
  /**
   * Builds the selected schemas of a parsed dacpac and installs the model, unless it is over the
   * object limit.
   */
  function installFilteredDacpac(
    host: LoadHost,
    dacpac: DacpacPreview,
    schemas: readonly string[],
    config: ReturnType<typeof buildExtensionConfig>,
    project: { id: string; name: string } | null,
    sourceName: string,
  ): void {
    const logger = Logger.create(channel, 'Parse');
    const model = extractDacpacFiltered(parseRules(), dacpac.elements, new Set(schemas), dacpac.dspName, logger, {
      externalRefsEnabled: config.externalRefs.enabled,
      identifierCaseSensitive: dacpac.identifierCaseSensitive,
      databaseName: dacpac.databaseName,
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
      : conn?.type === 'dacpac' ? `dacpac (${safeBaseName(conn.path) || 'dacpac'})` : 'dacpac';
    bindModelToSession(sess, model, {
      isDb: Boolean(connectionInfo), sourceLabel, projectId: project?.id, connectionInfo,
    }, Logger.create(channel, 'Parse'));
    if (project) sess.projectName = project.name;
    ports.panel?.setModelLoaded?.(true);
    if (!connectionInfo) state.previewConnectionInfo = undefined;
    state.lastDetailNode = null;
    state.lastDetailFindQuery = undefined;
    if (state.detailPanel) {
      state.detailPanel.setTitle('Detail');
      void state.detailPanel.post({ type: 'detail-clear' }, bridgeLogger);
    }
  }

  /**
   * Wraps a load-starting handler so the webview can cancel the load by its `loadId`. A request
   * without one runs unstamped and cannot be cancelled. The host's progress signal also aborts on
   * cancel. `live()` returns the current abort signal; a retry replaces it, so read it at each
   * check.
   *
   * Starting a load cancels the previous one: the webview drops that load's results, and a load
   * that finished last must not set the session model or write the project store behind the screen.
   *
   * A retry from the connection-error toast, after its load ended, opens a new progress
   * notification through the same host. It gets a fresh abort controller while the load is current,
   * and is refused when a newer load replaced this one or another retry runs, so the live
   * controller gates every post.
   */
  function loadHandler<M extends { loadId?: string }>(
    body: (host: LoadHost, live: () => AbortSignal, msg: M) => Promise<void> | void,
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
      const scoped: LoadHost = {
        ...host,
        postMessage: (out: HostToUiMsg) => {
          if (signal.aborted) return Promise.resolve(false);
          if (!loadId || !(LOAD_RESULT_TYPES as readonly string[]).includes(out.type)) return host.postMessage(out);
          return host.postMessage({ ...out, loadId } as HostToUiMsg);
        },
        withProgress: (title: string, task: (signal: AbortSignal) => PromiseLike<void>) => {
          const isRetry = ended;
          if (isRetry) {
            if (signal.aborted || retrying) {
              bridgeLogger.info('Retry skipped — the load ended or a retry is running');
              return Promise.resolve();
            }
            retrying = true;
            source = new AbortController();
            signal = withLifetime();
          }
          const mySignal = signal;
          const run = async (progressSignal: AbortSignal) => {
            try {
              return await task(AbortSignal.any([progressSignal, mySignal]));
            } finally {
              if (isRetry) retrying = false;
            }
          };
          return host.withProgress ? host.withProgress(title, run) : run(mySignal);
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
      const model = await loadDacpacModel(parseRules(), () => demo.read(), {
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

  type DmvInputs = { queries: DmvQuery[]; timeoutMs: number };

  /** Loads and validates the DMV queries and reads the per-query budget in ms before connecting. */
  async function dmvInputs(host: LoadHost): Promise<DmvInputs> {
    const queries = await db().loadQueries();
    assertPermittedCatalogSql(queries);
    const seconds = readDeclaredNumericSetting(host.getConfiguration(), 'dmvQueryTimeout', DEFAULT_CONFIG.dmvQueryTimeout);
    return { queries, timeoutMs: seconds * 1000 };
  }

  async function runDbPhase1Host(host: LoadHost, session: DbSession, inputs: DmvInputs, signal: AbortSignal) {
    if (signal.aborted) return;
    const preview = await previewDatabase(session, { ...inputs, signal }, channel);
    if (signal.aborted) return;
    state.previewConnectionInfo = session.connectionInfo;
    const config = buildExtensionConfig(host.getConfiguration());
    host.postMessage({ type: 'db-schema-preview', preview, config, sourceName: `${session.connectionInfo.server} / ${session.connectionInfo.database}` });
  }

  async function runDbPhase2Host(host: LoadHost, session: DbSession, inputs: DmvInputs, signal: AbortSignal, schemas: string[], sourceName: string, onModelBuilt: (model: DatabaseModel) => void, projectId?: string) {
    if (signal.aborted) return false;
    const { queries, timeoutMs } = inputs;
    const config = buildExtensionConfig(host.getConfiguration());
    const model = await importDatabase(
      session,
      { parseRules: parseRules(), schemas, queries, timeoutMs, externalRefs: config.externalRefs.enabled, signal },
      channel,
      (step, total, label) => { host.postMessage({ type: 'db-progress', step, total, label }); },
    );
    const logger = Logger.create(channel, 'Parse');
    if (signal.aborted || isModelOverLimit(model, config.maxNodes, inlineError(host, logger), ports.settingName)) return false;

    onModelBuilt(model);
    host.postMessage({ type: 'db-model', model, config, sourceName, projectId });
    return true;
  }

  async function withDbProgressHost(
    host: LoadHost,
    title: string,
    connectFn: (
      patch: Partial<StoredConnectionInfo> | undefined,
      signal: AbortSignal,
      onConnecting: (label: string) => void,
    ) => Promise<DbSession | undefined>,
    phaseFn: (session: DbSession, inputs: DmvInputs, signal: AbortSignal) => Promise<void>,
  ) {
    const onConnecting = (label: string) => { void host.postMessage({ type: 'db-progress', label }); };
    const dbLogger = Logger.create(channel, 'DB');
    await host.withProgress(title, async (signal) => {
      let session: DbSession | undefined;
      try {
        const inputs = await dmvInputs(host);
        if (signal.aborted) {
          dbLogger.info(`${title} cancelled before connecting`);
          host.postMessage({ type: 'db-cancelled' });
          return;
        }
        session = await connectFn(undefined, signal, onConnecting);
        if (session && !signal.aborted) {
          await phaseFn(session, inputs, signal);
          if (!signal.aborted) return;
        }
        dbLogger.info(`${title} cancelled or failed to connect`);
        host.postMessage({ type: 'db-cancelled' });
      } catch (err) {
        if (lifetime?.aborted) return;
        if (signal.aborted && err === signal.reason) {
          dbLogger.info(`${title} cancelled`);
          host.postMessage({ type: 'db-cancelled' });
          return;
        }
        const failure = db().failure(err, session);
        if (failure) {
          const retry = (patch?: Partial<StoredConnectionInfo>) => withDbProgressHost(host, title, (_patch, signal, onConnecting) => connectFn(patch, signal, onConnecting), phaseFn);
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
      // Every `ready` re-syncs the session model, covering a load installed before the webview
      // could receive it or a post lost across a reload.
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
          sourceName: safeBaseName(filePath, '.dacpac') || 'dacpac',
          filePath,
        });
        dacpacLogger.info(`Schema preview — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
      } catch (err) {
        if (live().aborted) return;
        const reason = redactSecrets(errorMessage(err));
        const name = (filePath && safeBaseName(filePath)) || 'DACPAC picker';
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

      // Preserve catalog edits made while the project metadata was loading.
      const currentProject = (snapshot = store.load()) => {
        const latest = snapshot.projects.find(p => p.id === project.id);
        if (!latest) throw new Error('The saved project was removed during loading.');
        return latest;
      };

      if (project.connection.type === 'dacpac') {
        try {
          const file = dacpacs().file(project.connection.path);
          bridgeLogger.debug(`Reading dacpac file: ${file.path}`);
          const extracted = await previewDacpac(file, host, live());
          if (!extracted || live().aborted) return;

          await mutateStore(store, (snapshot) => {
            const refreshed = { ...currentProject(snapshot), updatedAt: new Date().toISOString() };
            const next = updateProject(snapshot, refreshed);
            return { next, result: next };
          });
          if (live().aborted) return;
          const latestStore = store.load();
          const latest = currentProject(latestStore);
          postProjectsList(host, latestStore, bridgeLogger);

          const config = buildExtensionConfig(host.getConfiguration());
          const schemas = project.connection.schemas;

          if (schemas && schemas.length > 0) {
            bridgeLogger.debug(`Extracting filtered dacpac for schemas: ${trunc(schemas, LOG_TRUNC_LIST)}`);
            installFilteredDacpac(host, extracted, schemas, config, latest, latest.name);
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
          await mutateStore(store, (snapshot) => {
            const next = updateProject(snapshot, {
              ...currentProject(snapshot),
              connection: { ...dbConn, connectionInfo: session.connectionInfo },
              updatedAt: new Date().toISOString(),
            });
            return { next, result: next };
          });
          if (!signal.aborted) postProjectsList(host, store.load(), bridgeLogger);
        };
        await withDbProgressHost(host, 'Loading project', (patch, signal, onConnecting) => db().connect({ ...dbConn.connectionInfo, ...patch }, signal, onConnecting), async (session, inputs, signal) => {
          const schemas = dbConn.schemas;
          if (!schemas || schemas.length === 0) {
            await runDbPhase1Host(host, session, inputs, signal);
            // A reconnect that opened a different record than saved (a host migrating a retired
            // connection) is stored, so the next load reconnects directly.
            if (!sameConnection(dbConn.connectionInfo, session.connectionInfo)) await storeReconnected(session, signal);
          } else {
            const installed = await runDbPhase2Host(host, session, inputs, signal, schemas, dbConn.sourceName, (m) => {
              setCurrentModel(m, currentProject(), session.connectionInfo);
            }, project.id);
            if (installed) await storeReconnected(session, signal);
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
      }, async (conn, inputs, signal) => {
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

        const installed = await runDbPhase2Host(host, conn, inputs, signal, msg.schemas, sourceName, (m) => {
          if (pendingProject) {
            setCurrentModel(m, { id: pendingProject.id, name: pendingProject.name }, conn.connectionInfo);
          } else {
            setCurrentModel(m, null, conn.connectionInfo);
            getSession().projectName = sourceName;
          }
        }, pendingProject?.id);

        if (installed && pendingProject && !signal.aborted) {
          const updated = await mutateStore(store, (current) => {
            const next = updateProject(current, pendingProject);
            return { next, result: next };
          });
          if (!signal.aborted) postProjectsList(host, updated, bridgeLogger);
        }
      });
    }),
    'db-connect': loadHandler((host) => {
      return withDbProgressHost(host, 'Connecting', (_patch, signal, onConnecting) => db().connect(undefined, signal, onConnecting),
        (conn, inputs, signal) => runDbPhase1Host(host, conn, inputs, signal));
    }),
    'cancel-load': (msg) => {
      bridgeLogger.debug('Load cancel requested');
      if (state.current?.id === msg.loadId) state.current.cancel();
    },
  };
}
