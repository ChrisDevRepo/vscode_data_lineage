/** What a host needs around its source connectors: the first load, saved projects and cancel. */
import { Logger } from '../../utils/log';
import { mutateStore, requireCapability, type HandlerState, type PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from '../handlers/projects';
import { updateProject } from '../../engine/projectStore';
import type { UiToHostMsg } from '../../engine/shared/bridgeContract';
import { buildExtensionConfig } from '../../configCore';
import type { createDacpacConnector } from './dacpac';
import type { createDatabaseConnector } from './database';
import type { LoadHost, LoadLifecycle, SavedProject } from './lifecycle';

/** The connectors a host composes; a project of a missing one is refused when it is opened. */
interface Connectors {
  readonly dacpac?: ReturnType<typeof createDacpacConnector>;
  readonly database?: ReturnType<typeof createDatabaseConnector>;
}

/** The load messages of the project shell, over the connectors the host has. */
export function createProjectLoadHandlers(
  state: HandlerState,
  ports: PortsFor<'channel' | 'store' | 'lifetime' | 'loadDemo' | 'migrate', keyof LoadHost>,
  lifecycle: LoadLifecycle,
  connectors: Connectors,
): Pick<MessageHandlers<UiToHostMsg>, 'ready' | 'load-project' | 'cancel-load'> {
  const { host, channel, store, lifetime } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  /** What the demo start left in the session; `undefined` before it. */
  let demoModel: ReturnType<typeof getSession>['model'] | undefined;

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
    'ready': async () => {
      bridgeLogger.info('Webview ready');
      // A webview reload sends `ready` again; a project opened after the demo stays.
      if (ports.loadDemo && (demoModel === undefined || getSession().model === demoModel)) {
        await requireCapability(connectors.dacpac, 'DACPAC files').handlers['load-demo']({ type: 'load-demo' });
        demoModel = getSession().model;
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
      const { dacpac, database } = connectors;
      const refuse = (source: string) => { host.postMessage({ type: 'load-error', message: `This host does not support ${source}.` }); };
      if (connection.type === 'dacpac') await (dacpac ? dacpac.openProject(host, live, connection, saved) : refuse('DACPAC files'));
      else await (database ? database.openProject(host, connection, saved) : refuse('database access'));
    }),
    'cancel-load': (msg) => {
      bridgeLogger.debug('Load cancel requested');
      if (state.current?.id === msg.loadId) state.current.cancel();
    },
  };
}
