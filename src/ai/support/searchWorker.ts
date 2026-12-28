import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import type { RegexSearchJob, SearchWorkerEvents } from './regexSearchJob';

/** Node ships a worker beside the extension bundle. */
export const HAS_ADJACENT_SEARCH_WORKER = true;

/** Start one isolated Node worker and return its termination callback. */
export function startSearchWorker(
  job: RegexSearchJob, url: URL | undefined, events: SearchWorkerEvents,
): () => void {
  const worker = new Worker(url ?? join(__dirname, 'regexSearch.worker.js'), {
    workerData: job,
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  worker.once('online', events.online);
  worker.once('message', events.result);
  worker.once('error', error => events.failed(error.message));
  worker.once('exit', code => events.failed(`Search worker exited before producing a result (code ${code}).`));
  return () => { void worker.terminate(); };
}
