import { z } from 'zod';
import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';
import type { LiveLane } from '../ai/providers/modelLanes';
import type { KeyValueStore } from '../ports';

const SavedPickSchema = z.object({ model: z.string().optional() });

/** The saved model pick. */
export type SavedPick = z.infer<typeof SavedPickSchema>;

type Persistence = [store: KeyValueStore, key: string, onError: (error: unknown) => void];

/**
 * The user's model pick, optionally persisted under one store key. Pending and failed writes stay
 * visible in memory; failed writes and invalid saved values are reported to `onError`.
 */
export class ModelPickStore {
  private local?: { pick: SavedPick; failedAgainst?: SavedPick };
  private writes = Promise.resolve();

  private readonly persistence: Persistence | [];

  constructor(...persistence: Persistence | []) {
    this.persistence = persistence;
  }

  get(): SavedPick {
    const local = this.local;
    if (local && !local.failedAgainst) return local.pick;
    const saved = this.read();
    // A changed backing selection supersedes a failed local write.
    if (local && local.failedAgainst?.model === saved.model) return local.pick;
    this.local = undefined;
    return saved;
  }

  private read(): SavedPick {
    if (!this.persistence.length) return {};
    const [store, key, onError] = this.persistence;
    const saved = store.get(key);
    if (saved === undefined) return {};
    const parsed = SavedPickSchema.safeParse(saved);
    if (parsed.success) return parsed.data;
    onError(parsed.error);
    return {};
  }

  selectModel(model: string): void {
    this.write({ model });
  }

  /** The saved model of the provider mode in use: the live catalog or the configured entries. */
  modelFor(live: boolean): string | undefined {
    const { model } = this.get();
    return model?.startsWith(LIVE_MODEL_ID_PREFIX) === live ? model : undefined;
  }

  /**
   * Deletes a saved selection that its catalog no longer offers. A pick of the other provider mode
   * stays, and so does a live pick whose vendor lists no model: it may be starting or have failed.
   */
  prune(offered: readonly { readonly id: string }[], live: LiveLane | undefined): void {
    const model = this.modelFor(live !== undefined);
    if (model === undefined || offered.some((entry) => entry.id === model)) return;
    if (live) {
      const vendor = live.vendorOf?.(model);
      if (!live.catalog()?.some((entry) => entry.vendor === vendor)) return;
    }
    this.write({});
  }

  private write(pick: SavedPick): void {
    const local = { pick };
    this.local = local;
    if (!this.persistence.length) return;
    const [store, key, onError] = this.persistence;
    this.writes = this.writes.then(async () => {
      try {
        await store.update(key, pick);
        if (this.local === local) this.local = undefined;
      } catch (error) {
        if (this.local === local) this.local = { pick, failedAgainst: this.read() };
        onError(error);
      }
    });
  }
}
