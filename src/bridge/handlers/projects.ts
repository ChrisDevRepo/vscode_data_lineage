import { Logger } from '../../utils/log';
import type { BridgeHost, HandlerPorts, HandlerState } from '../host';
import { summarizeZodError } from '../host';
import type { MessageHandlers } from '../dispatch';
import {
  addFilterProfile, deleteFilterProfile, deleteProject, updateProject,
  type ProjectStore,
} from '../../engine/projectStore';
import { buildStoredRun, clearStoredRun, writeStoredRun } from '../../ai/session/runStore';
import { ProjectSchema, type MainPanelToExtensionMsg, type Project } from '../../engine/shared/bridgeContract';

/** Key of the project store in the host's global state. */
export const PROJECT_STORE_KEY = 'dataLineageViz.projectStore';

/**
 * Splits a project list into records the webview contract accepts and those it rejects. The send
 * validates the whole frame, so one bad record would cost every project; partitioning keeps the
 * rest and names the rejected one in the log. {@link ProjectSchema} stays strict.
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
export function postProjectsList(host: BridgeHost, store: ProjectStore, logger: Logger): void {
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
  { getSession }: HandlerState,
  { host, channel, store }: HandlerPorts,
): Pick<MessageHandlers<MainPanelToExtensionMsg>, ProjectMessage> {
  const bridgeLogger = Logger.create(channel, 'Bridge');

  /** Clears a filter view's stored AI run record, logging rather than throwing on failure. */
  async function clearStoredRunLogged(profileId: string): Promise<void> {
    try {
      await clearStoredRun(host.getGlobalState(), profileId);
    } catch (err) {
      bridgeLogger.warn('Failed to clear AI run memory for a saved view');
      bridgeLogger.debug(`AI run memory clear failed — ${err instanceof Error ? err.message : String(err)}`);
      bridgeLogger.debug(`AI run memory not cleared for view ${profileId}`);
    }
  }

  return {
    'save-project': async (msg) => {
      bridgeLogger.debug(`Saving project: ${msg.project?.name}`);
      const updated = updateProject(store.load(), msg.project);
      await store.save(updated);
      const sess = getSession();
      sess.currentProjectId = msg.project.id;
      sess.projectName = msg.project.name;
      postProjectsList(host, updated, bridgeLogger);
    },
    'delete-project': async (msg) => {
      bridgeLogger.debug(`Deleting project: ${msg.id}`);
      const current = store.load();
      const profileIds = (current.projects.find(p => p.id === msg.id)?.filterProfiles ?? []).map(fp => fp.id);
      const updated = deleteProject(current, msg.id);
      await store.save(updated);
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
      bridgeLogger.debug(`Saving filter view: "${msg.profile?.name}" (projectId: ${msg.projectId})`);
      const updated = addFilterProfile(store.load(), msg.projectId, msg.profile);
      await store.save(updated);
      bridgeLogger.info('Saved filter view');
      postProjectsList(host, updated, bridgeLogger);
      try {
        const sess = getSession();
        const run = buildStoredRun(msg.profile, sess.presentationArtifact, id => sess.columnStore.getDdl(id));
        if (run) {
          const chars = await writeStoredRun(host.getGlobalState(), msg.profile.id, run);
          bridgeLogger.debug(`AI run memory stored for "${msg.profile?.name}" (${chars} chars).`);
        } else {
          bridgeLogger.debug(`AI run memory kept for "${msg.profile?.name}" — the save resolves to no presented run.`);
        }
      } catch (runErr) {
        bridgeLogger.warn('Failed to store AI run memory for the saved view');
        bridgeLogger.debug(`AI run memory store failed — ${runErr instanceof Error ? runErr.message : String(runErr)}`);
      }
    },
    'save-wizard-view': async (msg) => {
      await store.save({ ...store.load(), lastWizardView: msg.view });
    },
    'delete-view': async (msg) => {
      bridgeLogger.debug(`Deleting filter view: ${msg.profileId}`);
      const updated = deleteFilterProfile(store.load(), msg.projectId, msg.profileId);
      await store.save(updated);
      postProjectsList(host, updated, bridgeLogger);
      await clearStoredRunLogged(msg.profileId);
    },
  };
}
