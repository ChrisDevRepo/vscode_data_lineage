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
import { createProject, updateProject, type DatabaseConnection } from '../../engine/projectStore';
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

  function install(model: DatabaseModel, connectionInfo: StoredConnectionInfo, project?: { id: string; name: string }): void {
    installModel(model, { sourceLabel: `database (${connectionInfo.server} / ${connectionInfo.database})`, project, connectionInfo });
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
    host.postMessage({ type: 'model-loaded', model, config, sourceName, projectId });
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
          host.postMessage({ type: 'load-cancelled' });
          return;
        }
        session = await connectFn(undefined, signal, onConnecting);
        if (session && !signal.aborted) {
          await phaseFn(session, inputs, signal);
          if (!signal.aborted) return;
        }
        dbLogger.info(`${title} cancelled or failed to connect`);
        host.postMessage({ type: 'load-cancelled' });
      } catch (err) {
        if (lifetime?.aborted) return;
        if (signal.aborted && err === signal.reason) {
          dbLogger.info(`${title} cancelled`);
          host.postMessage({ type: 'load-cancelled' });
          return;
        }
        const retry = (patch?: Partial<StoredConnectionInfo>) => withDbProgressHost(host, title, (_patch, signal, onConnecting) => connectFn(patch, signal, onConnecting), phaseFn);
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
  async function openProject(host: LoadHost, connection: DatabaseConnection, projectId: string, saved: SavedProject): Promise<void> {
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
        const installed = await runDbPhase2Host(host, session, inputs, signal, schemas, connection.sourceName, (m) => {
          install(m, session.connectionInfo, saved.current());
        }, projectId);
        if (installed) {
          try {
            await storeReconnected(session, signal);
          } catch (err) {
            bridgeLogger.warn('Skipped post-load project update after reconnect');
            bridgeLogger.debug(`Post-load project update skipped: ${errorMessage(err)}`);
          }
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
            install(m, conn.connectionInfo, pendingProject);
          } else {
            install(m, conn.connectionInfo);
            getSession().projectName = sourceName;
          }
        }, pendingProject?.id);

        if (installed && pendingProject && !signal.aborted) {
          try {
            const updated = await mutateStore(store, (current) => {
              const next = updateProject(current, pendingProject!);
              return { next, result: next };
            });
            if (!signal.aborted) postProjectsList(host, updated, bridgeLogger);
          } catch (err) {
            bridgeLogger.warn('Failed to persist database project after loading');
            bridgeLogger.debug(`Persist database project failed: ${errorMessage(err)}`);
          }
        }
      });
    }),
    'db-connect': loadHandler((host) => {
      return withDbProgressHost(host, 'Connecting', (_patch, signal, onConnecting) => db().connect(undefined, signal, onConnecting),
        (conn, inputs, signal) => runDbPhase1Host(host, conn, inputs, signal));
    }),
  };
  return { handlers, openProject };
}
