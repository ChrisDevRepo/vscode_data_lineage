import { Logger } from '../../utils/log';
import { createNotices } from '../../utils/notifications';
import { requireCapability, type BridgeHost, type HandlerState, type PortsFor } from '../host';
import type { DatabaseModel } from '../../engine/types';
import type { Project } from '../../engine/projectStore';
import { checkObjectLimit, formatObjectLimitMessage } from '../../engine/modelFilters';
import { bindModelToSession } from '../bindModel';
import {
  LOAD_RESULT_TYPES,
  type HostToUiMsg,
  type StoredConnectionInfo,
} from '../../engine/shared/bridgeContract';

/** Notices for a failure the webview already shows inline via `load-error`: they only log. */
const inlineNotices = createNotices();

export type ReportLoadError = (
  operation: string, message: string, error: Error, context: Record<string, unknown>,
) => void;

/** Reports a model over the object limit and returns true, so the connector installs nothing. */
export function isModelOverLimit(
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

/** The host as a load sees it: `withProgress` runs the task with or without progress UI. */
export type LoadHost = Pick<BridgeHost, 'postMessage' | 'getConfiguration'>
  & Required<Pick<BridgeHost, 'withProgress'>>;

/** A saved project as a connector reopens it. */
export interface SavedProject {
  /** The project now, so edits made while its source was loading survive. Throws once deleted. */
  current(): Project;
  /** Writes `patch` and a new update time over the current record. */
  update(patch?: Partial<Project>): Promise<void>;
}

/** Where an installed model comes from. */
interface InstalledSource {
  readonly sourceLabel: string;
  readonly project?: { id: string; name: string } | null;
  /** Set by a live source only. */
  readonly connectionInfo?: StoredConnectionInfo;
}

/** What every source connector shares; it knows no source. */
export type LoadLifecycle = ReturnType<typeof createLoadLifecycle>;

/**
 * Runs one cancellable load at a time and installs its model. A connector reads its source and
 * hands the metadata to the shared parser; everything after that is here.
 */
export function createLoadLifecycle(
  state: HandlerState,
  ports: PortsFor<'channel' | 'lifetime' | 'parseRules' | 'settingName' | 'panel', keyof LoadHost>,
) {
  const { host, channel, lifetime } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  // A request needing an omitted group is refused on arrival, not when the handlers are built.
  const parseRules = () => requireCapability(ports.parseRules, 'SQL parsing')();
  const inlineError = (host: Pick<LoadHost, 'postMessage'>, logger: Logger): ReportLoadError => (operation, message, error, context) => {
    inlineNotices.notifyError(logger, operation, message, error, context);
    host.postMessage({ type: 'load-error', message });
  };

  /** Binds the new model and clears any detail or connection state it supersedes. */
  function installModel(model: DatabaseModel, { sourceLabel, project, connectionInfo }: InstalledSource): void {
    const sess = getSession();
    bindModelToSession(sess, model, {
      isDb: Boolean(connectionInfo), sourceLabel, projectId: project?.id, connectionInfo,
    }, Logger.create(channel, 'Parse'));
    if (project) sess.projectName = project.name;
    ports.panel?.setModelLoaded?.(true);
    state.cachedDacpac = null;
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
        withProgress: (title: string, task: (signal: AbortSignal, report?: (message: string) => void) => PromiseLike<void>) => {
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
          const run = async (progressSignal: AbortSignal, report?: (message: string) => void) => {
            try {
              return await task(AbortSignal.any([progressSignal, mySignal]), report);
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

  return { parseRules, inlineError, installModel, loadHandler };
}
