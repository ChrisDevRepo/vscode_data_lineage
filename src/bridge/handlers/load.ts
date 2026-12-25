import { Logger } from '../../utils/log';
import { mutateStore, type HandlerState, type PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from './projects';
import { updateProject } from '../../engine/projectStore';
import type { UiToHostMsg } from '../../engine/shared/bridgeContract';
import { buildExtensionConfig } from '../../configCore';
import { createDacpacConnector } from '../connectors/dacpac';
import { createDatabaseConnector } from '../connectors/database';
import { createLoadLifecycle, type LoadHost, type SavedProject } from '../connectors/lifecycle';

type LoadMessage =
  'ready' | 'open-dacpac' | 'load-project' | 'load-demo' | 'dacpac-visualize' | 'db-visualize' | 'db-connect' | 'cancel-load';

/**
 * The handlers that load a model, over both source connectors. A host with one source composes
 * {@link createLoadLifecycle} and that connector itself and bundles nothing of the other.
 */
export function createLoadHandlers(
  state: HandlerState,
  ports: PortsFor<
    'channel' | 'store' | 'lifetime' | 'db' | 'dacpacs' | 'parseRules' | 'notifier' | 'settingName' | 'panel' | 'loadDemo' | 'migrate',
    keyof LoadHost
  >,
): Pick<MessageHandlers<UiToHostMsg>, LoadMessage> {
  const { host, channel, store, lifetime } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const lifecycle = createLoadLifecycle(state, ports);
  const dacpac = createDacpacConnector(state, ports, lifecycle);
  const database = createDatabaseConnector(state, ports, lifecycle);

  function savedProject(id: string): SavedProject {
    const current = (snapshot = store.load()) => {
      const latest = snapshot.projects.find(p => p.id === id);
      if (!latest) throw new Error('The saved project was removed during loading.');
      return latest;
    };
    return {
      current: () => current(),
      update: async (patch) => {
        await mutateStore(store, (snapshot) => {
          const next = updateProject(snapshot, { ...current(snapshot), ...patch, updatedAt: new Date().toISOString() });
          return { next, result: next };
        });
      },
    };
  }

  return {
    ...dacpac.handlers,
    ...database.handlers,
    'ready': async () => {
      bridgeLogger.info('Webview ready');
      if (ports.loadDemo) {
        await dacpac.handlers['load-demo']({ type: 'load-demo' });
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
        host.postMessage({ type: 'model-loaded', model: sess.model, config, sourceName: sess.projectName ?? 'Project', autoVisualize: true, projectId: sess.currentProjectId ?? undefined });
      }
    },
    'load-project': lifecycle.loadHandler(async (host, live, msg) => {
      bridgeLogger.debug(`Loading project: ${msg.id}`);
      const project = store.load().projects.find(p => p.id === msg.id);
      if (!project) {
        bridgeLogger.error('Load project', { code: 'project-not-found' });
        bridgeLogger.debug(`Project not found: ${msg.id}`);
        host.postMessage({ type: 'load-error', message: `Project not found: ${msg.id}` });
        return;
      }
      const { connection } = project;
      const saved = savedProject(project.id);
      if (connection.type === 'dacpac') await dacpac.openProject(host, live, connection, saved);
      else await database.openProject(host, connection, project.id, saved);
    }),
    'cancel-load': (msg) => {
      bridgeLogger.debug('Load cancel requested');
      if (state.current?.id === msg.loadId) state.current.cancel();
    },
  };
}
