/** The database connector: reads the metadata of a live database for the shared parser. */
import { Logger } from '../../utils/log';
import { createNotices } from '../../utils/notifications';
import { mutateStore, requireCapability, type HandlerState, type PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from '../handlers/projects';
import { type DatabaseModel, DEFAULT_CONFIG } from '../../engine/types';
import { disposeSession, type DbSession } from '../../engine/db/dbSession';
import { redactSecrets } from '../../utils/redact';
import { errorMessage } from '../../utils/errorMessage';
import { assertPermittedCatalogSql } from '../../engine/catalogQueryGuard';
import type { DmvQuery } from '../../engine/connectionManager';
import { importDatabase, previewDatabase } from '../../engine/databaseImport';
import { createProject, updateProject, type DatabaseConnection, type Project } from '../../engine/projectStore';
import type { StoredConnectionInfo, UiToHostMsg } from '../../engine/shared/bridgeContract';
import { buildExtensionConfig, readDeclaredNumericSetting } from '../../configCore';
import { isModelOverLimit, type LoadHost, type LoadLifecycle, type SavedProject } from './lifecycle';

/** Whether two stored connection records hold the same fields. */
function sameConnection(a: StoredConnectionInfo, b: StoredConnectionInfo): boolean {
  return (Object.keys({ ...a, ...b }) as (keyof StoredConnectionInfo)[]).every((key) => a[key] === b[key]);
}

type DatabaseMessage = 'db-connect' | 'db-visualize';

/** Loads a model from a live database or a saved database project. */
export function createDatabaseConnector(
  state: HandlerState,
  ports: PortsFor<'channel' | 'store' | 'lifetime' | 'db' | 'notifier' | 'settingName', keyof LoadHost>,
  { parseRules, inlineError, installModel, loadHandler }: LoadLifecycle,
) {
  const { channel, store, lifetime } = ports;
  const { getSession } = state;
  // A request needing an omitted group is refused on arrival, not when the handlers are built.
  const db = () => requireCapability(ports.db, 'database access');
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const notices = createNotices(ports.notifier);

  type DatabaseLoad = { model: DatabaseModel; config: ReturnType<typeof buildExtensionConfig> };

  function publishModel(
    host: LoadHost, { model, config }: DatabaseLoad, connectionInfo: StoredConnectionInfo,
    sourceName: string, project?: Project,
  ): void {
    installModel(model, { sourceLabel: `database (${connectionInfo.server} / ${connectionInfo.database})`, project, connectionInfo });
    if (!project) getSession().projectName = sourceName;
    host.postMessage({ type: 'model-loaded', model, config, sourceName, projectId: project?.id });
  }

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

  async function loadDbModel(
    host: LoadHost, session: DbSession, inputs: DmvInputs, signal: AbortSignal, schemas: string[],
  ): Promise<DatabaseLoad | undefined> {
    if (signal.aborted) return;
    const { queries, timeoutMs } = inputs;
    const config = buildExtensionConfig(host.getConfiguration());
    const model = await importDatabase(
      session,
      { parseRules: parseRules(), schemas, queries, timeoutMs, externalRefs: config.externalRefs.enabled, signal },
      channel,
      (step, total, label) => { host.postMessage({ type: 'db-progress', step, total, label }); },
    );
    const logger = Logger.create(channel, 'Parse');
    if (signal.aborted || isModelOverLimit(model, config.maxNodes, inlineError(host, logger), ports.settingName)) return;
    return { model, config };
  }

  async function persistNewProject(name: string, connection: DatabaseConnection, signal: AbortSignal) {
    try {
      const project = createProject(name, connection);
      return await mutateStore(store, current => {
        // The serialized write can start after this load has been cancelled.
        if (signal.aborted) return { next: current, result: undefined };
        const next = updateProject(current, project);
        return { next, result: { project, projects: next } };
      });
    } catch (error) {
      if (!signal.aborted) {
        notices.notifyWarning(bridgeLogger, 'Persist database project',
          `Could not save project "${name}". The graph will open without saved bookmarks.`, { error });
      }
    }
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
    const dbLogger = Logger.create(channel, 'DB');
    await host.withProgress(title, async (signal, report) => {
      const onConnecting = (label: string) => {
        report?.(label);
        void host.postMessage({ type: 'db-progress', label });
      };
      let session: DbSession | undefined;
      try {
        const inputs = await dmvInputs(host);
        if (signal.aborted) {
          dbLogger.info(`${title} cancelled before connecting`);
          host.postMessage({ type: 'load-cancelled' });
          return;
        }
        session = await connectFn(undefined, signal, onConnecting);
        if (session && !signal.aborted) {
          report?.('Reading the database metadata.');
          await phaseFn(session, inputs, signal);
          if (!signal.aborted) return;
        }
        dbLogger.info(`${title} cancelled`);
        host.postMessage({ type: 'load-cancelled' });
      } catch (err) {
        if (lifetime?.aborted) return;
        if (signal.aborted && err === signal.reason) {
          dbLogger.info(`${title} cancelled`);
          host.postMessage({ type: 'load-cancelled' });
          return;
        }
        const retry = (patch?: Partial<StoredConnectionInfo>) => withDbProgressHost(host, title, (next, signal, onConnecting) => (
          connectFn({ ...patch, ...next }, signal, onConnecting)), phaseFn);
        const reported = db().report?.(err, session, dbLogger, { retry: signal.aborted ? undefined : retry });
        if (reported) {
          host.postMessage({ type: 'load-error', message: reported.message, transient: reported.transient });
        } else {
          const message = redactSecrets(errorMessage(err));
          dbLogger.error(title, err);
          host.postMessage({ type: 'load-error', message });
        }
      } finally {
        await disposeSession(session, dbLogger);
      }
    });
  }

  /** Reopens a saved database project: its stored schemas, or the schema selection without any. */
  async function openProject(host: LoadHost, connection: DatabaseConnection, saved: SavedProject): Promise<void> {
    const storeReconnected = async (session: DbSession, signal: AbortSignal) => {
      if (signal.aborted) return;
      await saved.update({ connection: { ...connection, connectionInfo: session.connectionInfo } });
      if (!signal.aborted) postProjectsList(host, store.load(), bridgeLogger);
    };
    await withDbProgressHost(host, 'Loading project', (patch, signal, onConnecting) => db().connect({ ...connection.connectionInfo, ...patch }, signal, onConnecting), async (session, inputs, signal) => {
      const schemas = connection.schemas;
      if (!schemas || schemas.length === 0) {
        await runDbPhase1Host(host, session, inputs, signal);
        // A reconnect that opened a different record than saved (a host migrating a retired
        // connection) is stored, so the next load reconnects directly.
        if (!sameConnection(connection.connectionInfo, session.connectionInfo)) await storeReconnected(session, signal);
      } else {
        const loaded = await loadDbModel(host, session, inputs, signal, schemas);
        if (!loaded || signal.aborted) return;
        publishModel(host, loaded, session.connectionInfo, connection.sourceName, saved.current());
        try {
          await storeReconnected(session, signal);
        } catch (err) {
          bridgeLogger.warn('Skipped post-load project update after reconnect');
          bridgeLogger.debug(`Post-load project update skipped: ${errorMessage(err)}`);
        }
      }
    });
  }

  const handlers: Pick<MessageHandlers<UiToHostMsg>, DatabaseMessage> = {
    'db-visualize': loadHandler(async (host, _live, msg) => {
      const { previewConnectionInfo } = state;
      if (!previewConnectionInfo) {
        bridgeLogger.error('Database visualize', { code: 'no-connection-info' });
        host.postMessage({ type: 'load-error', message: 'No stored connection info. Please reconnect.' });
        return;
      }
      return withDbProgressHost(host, 'Loading selected schemas', async (patch, signal, onConnecting) => {
        return db().connect({ ...previewConnectionInfo, ...patch }, signal, onConnecting);
      }, async (conn, inputs, signal) => {
        const loaded = await loadDbModel(host, conn, inputs, signal, msg.schemas);
        if (!loaded || signal.aborted) return;
        const sourceName = `${conn.connectionInfo.server} / ${conn.connectionInfo.database}`;
        const saved = msg.projectName ? await persistNewProject(msg.projectName, {
          type: 'database', connectionInfo: conn.connectionInfo, sourceName, schemas: msg.schemas,
        }, signal) : undefined;
        if (signal.aborted) return;
        publishModel(host, loaded, conn.connectionInfo, sourceName, saved?.project);
        if (saved) postProjectsList(host, saved.projects, bridgeLogger);
      });
    }),
    'db-connect': loadHandler((host) => {
      // A retry names the connection that failed; only the first attempt asks for one.
      return withDbProgressHost(host, 'Connecting', (patch, signal, onConnecting) => (
        db().connect(patch?.server ? { database: '', ...patch, server: patch.server } : undefined, signal, onConnecting)),
        (conn, inputs, signal) => runDbPhase1Host(host, conn, inputs, signal));
    }),
  };
  return { handlers, openProject };
}
