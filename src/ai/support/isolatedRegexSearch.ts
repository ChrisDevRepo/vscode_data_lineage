import { startSearchWorker } from './searchWorker';
import type { RegexSearchJob, RegexSearchReply } from './regexSearchJob';

/** Failure of actual isolated execution, distinct from a syntax or result-admission refusal. */
export class RegexSearchExecutionError extends Error {
  constructor(public readonly reason: 'deadline' | 'cancelled' | 'worker', message: string) {
    super(message);
    this.name = reason === 'cancelled' ? 'AbortError' : 'RegexSearchExecutionError';
  }
}

/** Actual-execution watchdog; no synthetic samples or timing-based pattern classification. */
const SEARCH_EXECUTION_DEADLINE_MS = 1000;

/** Startup watchdog: a worker that never reports `online` is terminated instead of hanging. */
const SEARCH_WORKER_STARTUP_TIMEOUT_MS = 5000;

function completeReply(reply: RegexSearchReply): boolean {
  if (reply?.ok === false) return typeof reply.error === 'string';
  if (reply?.ok !== true || !Array.isArray(reply.scan?.matches) || !Array.isArray(reply.scan.oversized)) return false;
  const { matches, total, objects } = reply.scan;
  if (matches.length !== total) return false;
  const ids = new Set<string>();
  for (const match of matches) {
    if (!match?.node?.id) return false;
    ids.add(match.node.id);
  }
  return ids.size === objects;
}

/**
 * Execute a native-regexp search in isolation. Startup and execution have separate deadlines.
 * Cancellation, timeout and worker failure terminate the job without partial results.
 *
 * @param workerUrl - Trusted module URL built from `regexSearch.worker.browser.ts` in a browser.
 *   Node uses its adjacent worker or the output of `scripts/build-search-worker.mjs`.
 *   Never accept a worker URL from a request, workspace or model.
 */
export function executeIsolatedRegexSearch(job: RegexSearchJob, signal?: AbortSignal, workerUrl?: URL): Promise<RegexSearchReply> {
  if (signal?.aborted) return Promise.reject(new RegexSearchExecutionError('cancelled', 'Search cancelled.'));
  return new Promise((resolve, reject) => {
    let terminate: (() => void) | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startupTimer = setTimeout(() => finish(new RegexSearchExecutionError('worker', 'Search worker did not start in time.')), SEARCH_WORKER_STARTUP_TIMEOUT_MS);
    const finish = (error?: RegexSearchExecutionError, reply?: RegexSearchReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      terminate?.();
      if (error) reject(error); else resolve(reply!);
    };
    const abort = (): void => finish(new RegexSearchExecutionError('cancelled', 'Search cancelled.'));
    const failed = (message: string) => finish(new RegexSearchExecutionError('worker', message));
    try {
      terminate = startSearchWorker(job, workerUrl, {
        online() {
          clearTimeout(startupTimer);
          if (settled) return;
          timer = setTimeout(() => finish(new RegexSearchExecutionError('deadline',
            'Regular expression search exceeded its execution deadline.')), SEARCH_EXECUTION_DEADLINE_MS);
        },
        result(reply) {
          if (completeReply(reply)) finish(undefined, reply);
          else failed('Incomplete search worker result.');
        },
        failed,
      });
    } catch (error) {
      failed(error instanceof Error ? error.message : 'Search worker could not start.');
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
