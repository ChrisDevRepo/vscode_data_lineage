import { z } from 'zod';
import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';
import type { KeyValueStore } from '../ports';

const SavedPickSchema = z.object({ model: z.string().optional() });

/** What the picker saved: the picked model. */
export type SavedPick = z.infer<typeof SavedPickSchema>;

/**
 * The user's model pick in one store key, like a cookie. A write that fails is reported to
 * `onError`; the next read still sees the value, as the store keeps it in memory. A stored value
 * of the wrong shape is reported to `onError` and read as no pick.
 */
export class ModelPickStore {
  constructor(
    private readonly store: KeyValueStore,
    private readonly key: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  get(): SavedPick {
    const saved = this.store.get(this.key);
    if (saved === undefined) return {};
    const parsed = SavedPickSchema.safeParse(saved);
    if (parsed.success) return parsed.data;
    this.onError(parsed.error);
    return {};
  }

  selectModel(model: string): void {
    this.write({ ...this.get(), model });
  }

  /**
   * Deletes missing saved selections. While `liveUnknown`, the live catalog has not loaded and
   * the live selection stays saved.
   */
  prune(offered: readonly { readonly id: string }[], liveUnknown: boolean): void {
    const { model } = this.get();
    if (model === undefined) return;
    if ((liveUnknown && model.startsWith(LIVE_MODEL_ID_PREFIX)) || offered.some((entry) => entry.id === model)) return;
    this.write({});
  }

  private write(pick: SavedPick): void {
    Promise.resolve(this.store.update(this.key, pick)).catch(this.onError);
  }
}
