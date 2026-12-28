import { wrap, type Remote } from 'comlink';
import type { LayoutInput } from '../engine/graphBuilder';
import type { LayoutWorkerApi } from './layout.worker';

type LayoutPositions = Map<string, { x: number; y: number }>;

/** Lazily started layout worker that reports its own failure instead of hanging a caller. */
export interface LayoutWorkerClient {
  /** Rejects when no worker starts or it dies mid-job, so the caller falls back to main thread. */
  runDagre(input: LayoutInput): Promise<LayoutPositions>;
}

/**
 * Owns the worker lifecycle. A worker that fails to load fires `error`, not a rejection, so a bare
 * Comlink proxy would leave pending calls unsettled. On that event this client terminates the
 * worker, rejects in-flight calls and rebuilds on the next call.
 *
 * @param spawn - Constructs the raw worker; called on first use and again after a failure.
 */
export function createLayoutWorkerClient(spawn: () => Worker): LayoutWorkerClient {
  let worker: Worker | undefined;
  let api: Remote<LayoutWorkerApi> | undefined;
  const inFlight = new Set<(error: Error) => void>();

  const drop = (reason: string): void => {
    worker?.terminate();
    worker = undefined;
    api = undefined;
    const error = new Error(reason);
    for (const reject of inFlight) reject(error);
    inFlight.clear();
  };

  const acquire = (): Remote<LayoutWorkerApi> => {
    if (api) return api;
    const spawned = spawn();
    spawned.addEventListener('error', (event) => {
      if (worker === spawned) drop(event.message || 'layout worker failed');
    });
    worker = spawned;
    api = wrap<LayoutWorkerApi>(spawned);
    return api;
  };

  return {
    runDagre(input) {
      return new Promise<LayoutPositions>((resolve, reject) => {
        const remote = acquire();
        inFlight.add(reject);
        remote.runDagre(input).then(resolve, reject).finally(() => inFlight.delete(reject));
      });
    },
  };
}
