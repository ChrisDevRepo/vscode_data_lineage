import type { RegexSearchJob, SearchWorkerEvents } from './regexSearchJob';

/** Browser hosts supply their own trusted module URL. */
export const HAS_ADJACENT_SEARCH_WORKER = false;

/** Start a dedicated module worker from the trusted asset supplied by the browser host. */
export function startSearchWorker(
  job: RegexSearchJob, url: URL | undefined, events: SearchWorkerEvents,
): () => void {
  if (!url) throw new Error('A search worker URL is required.');
  const worker = new Worker(url, { type: 'module' });
  worker.onerror = event => events.failed(event.message || 'Search worker failed.');
  worker.onmessageerror = () => events.failed('Unreadable search worker result.');
  worker.onmessage = ({ data }) => {
    if (data !== 'ready') {
      events.failed('Search worker did not start.');
      return;
    }
    worker.onmessage = event => events.result(event.data);
    events.online();
    try {
      worker.postMessage(job);
    } catch {
      events.failed('Unable to send the search request.');
    }
  };
  return () => worker.terminate();
}
