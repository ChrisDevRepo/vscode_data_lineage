import { Logger } from '../../utils/log';
import type { BridgeHost, HandlerState, PortsFor } from '../host';
import { mutateStore, summarizeZodError } from '../host';
import type { MessageHandlers } from '../dispatch';
import {
  addFilterProfileTo, deleteFilterProfileFrom, deleteProject, updateProject,
  type ProjectStore,
} from '../../engine/projectStore';
import { buildStoredRun, clearStoredRun, writeStoredRun } from '../../ai/session/runStore';
import { ProjectSchema, type UiToHostMsg, type Project } from '../../engine/shared/bridgeContract';
import { errorMessage } from '../../utils/errorMessage';

/**
 * Splits projects into those the webview contract accepts and those it rejects. One bad record
 * would fail the whole frame, so the rest are sent and the rejected ones are logged.
 * {@link ProjectSchema} stays strict.
 * @internal
 */
export function partitionSendableProjects(
  projects: readonly Project[],
): { sendable: Project[]; rejected: Array<{ id: string; issues: string }> } {
  const sendable: Project[] = [];
  const rejected: Array<{ id: string; issues: string }> = [];
  for (const project of projects) {
    const parsed = ProjectSchema.safeParse(project);
    if (parsed.success) sendable.push(parsed.data);
    else rejected.push({ id: project?.id ?? '(no id)', issues: summarizeZodError(parsed.error) });
  }
  return { sendable, rejected };
}

/** Sends the project list to the webview, leaving out a record the contract rejects. */
export function postProjectsList(host: Pick<BridgeHost, 'postMessage'>, store: ProjectStore, logger: Logger): void {
  const { sendable, rejected } = partitionSendableProjects(store.projects);
  for (const record of rejected) {
    logger.warn('A saved project failed validation and was not sent to the view');
    logger.debug(`Project "${record.id}" was not sent to the view — ${record.issues}`);
  }
  void host.postMessage({
    type: 'projects-list',
    projects: sendable,
    lastOpenedId: store.lastOpenedId,
    lastWizardView: store.lastWizardView,
  });
}

type ProjectMessage = 'save-project' | 'delete-project' | 'request-projects' | 'save-view' | 'save-wizard-view' | 'delete-view';

/** The handlers of the project store: projects, saved filter views and the wizard's last view. */
export function createProjectHandlers(
  { getSession }: Pick<HandlerState, 'getSession'>,
  { host, channel, store }: PortsFor<'channel' | 'store', 'postMessage' | 'getGlobalState'>,
): Pick<MessageHandlers<UiToHostMsg>, ProjectMessage> {
  const bridgeLogger = Logger.create(channel, 'Bridge');

  /** Clears a filter view's stored AI run record, logging rather than throwing on failure. */
  async function clearStoredRunLogged(profileId: string): Promise<void> {
    try {
      const runs = host.getGlobalState?.();
      if (runs) await clearStoredRun(runs, profileId);
    } catch (err) {
      bridgeLogger.warn('Failed to clear AI run memory for a saved view');
      bridgeLogger.debug(`AI run memory clear failed — ${errorMessage(err)}`);
      bridgeLogger.debug(`AI run memory not cleared for view ${profileId}`);
    }
  }

  return {
    'save-project': async (msg) => {
      bridgeLogger.debug(`Saving project: ${msg.project.name}`);
      const { updated, rejected } = await mutateStore(store, (current) => {
        const existing = current.projects.find(p => p.id === msg.project.id);
        if (existing?.connection.type === 'database') {
          return { next: current, result: { updated: current, rejected: true } };
        }
        const next = updateProject(current, msg.project);
        return { next, result: { updated: next, rejected: false } };
      });
      if (rejected) {
        bridgeLogger.warn('Refused save-project targeting an existing database project');
        return;
      }
      const sess = getSession();
      sess.currentProjectId = msg.project.id;
      sess.projectName = msg.project.name;
      postProjectsList(host, updated, bridgeLogger);
    },
    'delete-project': async (msg) => {
      bridgeLogger.debug(`Deleting project: ${msg.id}`);
      const { updated, profileIds } = await mutateStore(store, (current) => {
        const ids = (current.projects.find(p => p.id === msg.id)?.filterProfiles ?? []).map(fp => fp.id);
        const next = deleteProject(current, msg.id);
        return { next, result: { updated: next, profileIds: ids } };
      });
      const sess = getSession();
      if (sess.currentProjectId === msg.id) sess.currentProjectId = null;
      postProjectsList(host, updated, bridgeLogger);
      for (const profileId of profileIds) {
        await clearStoredRunLogged(profileId);
      }
    },
    'request-projects': () => {
      postProjectsList(host, store.load(), bridgeLogger);
    },
    'save-view': async (msg) => {
      bridgeLogger.debug(`Saving filter view: "${msg.profile.name}" (projectId: ${msg.projectId})`);
      const { updated, changed } = await mutateStore(store, (current) => {
        if (!current.projects.some(p => p.id === msg.projectId)) {
          return { next: current, result: { updated: current, changed: false } };
        }
        const next = { ...current, projects: addFilterProfileTo(current.projects, msg.projectId, msg.profile) };
        return { next, result: { updated: next, changed: true } };
      });
      if (!changed) {
        bridgeLogger.warn('Ignored save-view for an unknown project');
        return;
      }
      bridgeLogger.info('Saved filter view');
      postProjectsList(host, updated, bridgeLogger);
      try {
        const runs = host.getGlobalState?.();
        if (!runs) return;
        const sess = getSession();
        const run = buildStoredRun(msg.profile, sess.presentationArtifact, id => sess.columnStore.getDdl(id));
        if (run) {
          await writeStoredRun(runs, msg.profile.id, run);
          bridgeLogger.debug(`AI run memory stored for "${msg.profile.name}".`);
        } else {
          bridgeLogger.debug(`AI run memory kept for "${msg.profile.name}" — the save resolves to no presented run.`);
        }
      } catch (runErr) {
        bridgeLogger.warn('Failed to store AI run memory for the saved view');
        bridgeLogger.debug(`AI run memory store failed — ${errorMessage(runErr)}`);
      }
    },
    'save-wizard-view': async (msg) => {
      await mutateStore(store, (current) => {
        const next = { ...current, lastWizardView: msg.view };
        return { next, result: next };
      });
    },
    'delete-view': async (msg) => {
      bridgeLogger.debug(`Deleting filter view: ${msg.profileId}`);
      const { updated, changed } = await mutateStore(store, (current) => {
        const target = current.projects.find(p => p.id === msg.projectId);
        if (!target?.filterProfiles?.some(fp => fp.id === msg.profileId)) {
          return { next: current, result: { updated: current, changed: false } };
        }
        const next = { ...current, projects: deleteFilterProfileFrom(current.projects, msg.projectId, msg.profileId) };
        return { next, result: { updated: next, changed: true } };
      });
      if (!changed) return;
      postProjectsList(host, updated, bridgeLogger);
      await clearStoredRunLogged(msg.profileId);
    },
  };
}
