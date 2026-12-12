import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import type { RegexSearchJob, RegexSearchReply } from './regexSearch.worker';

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
 * Executes one complete native-regexp search outside the extension host thread. Cancellation,
 * deadline and worker failure terminate the isolated job and reject without partial results. The
 * worker asset is adjacent in extension bundles and in the compiled harness. The execution watchdog
 * starts when the worker is online, excluding startup from matching time; a separate startup
 * watchdog rejects with reason `worker` if it never comes online.
 *
 * @param workerUrl - Trusted build output from `scripts/build-search-worker.mjs` for single-file
 *   modules. Never accept a worker URL from a request, workspace or model.
 */
export function executeIsolatedRegexSearch(job: RegexSearchJob, signal?: AbortSignal, workerUrl?: URL): Promise<RegexSearchReply> {
  if (signal?.aborted) return Promise.reject(new RegexSearchExecutionError('cancelled', 'Search cancelled.'));
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl ?? join(__dirname, 'regexSearch.worker.js'), { workerData: job, env: {} });
    } catch (error: unknown) {
      reject(new RegexSearchExecutionError('worker', error instanceof Error ? error.message : 'Search worker could not start.'));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startupTimer = setTimeout(() => finish(new RegexSearchExecutionError('worker', 'Search worker did not start in time.')), SEARCH_WORKER_STARTUP_TIMEOUT_MS);
    const finish = (error?: RegexSearchExecutionError, reply?: RegexSearchReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate().catch(() => {});
      if (error) reject(error); else resolve(reply!);
    };
    const abort = (): void => finish(new RegexSearchExecutionError('cancelled', 'Search cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    worker.once('online', () => {
      clearTimeout(startupTimer);
      if (settled) return;
      timer = setTimeout(() => finish(new RegexSearchExecutionError('deadline', 'Regular expression search exceeded its execution deadline.')), SEARCH_EXECUTION_DEADLINE_MS);
    });
    worker.once('message', (reply: RegexSearchReply) => {
      if (completeReply(reply)) finish(undefined, reply);
      else finish(new RegexSearchExecutionError('worker', 'Incomplete search worker result.'));
    });
    worker.once('error', error => finish(new RegexSearchExecutionError('worker', error.message)));
    worker.once('exit', code => finish(new RegexSearchExecutionError('worker', `Search worker exited before producing a result (code ${code}).`)));
  });
}
