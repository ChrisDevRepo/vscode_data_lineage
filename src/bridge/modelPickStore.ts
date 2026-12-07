import { z } from 'zod';
import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';

const SavedPickSchema = z.object({
  model: z.string().optional(),
  efforts: z.record(z.string(), z.string()).optional(),
});

/** What the picker saved: the picked model and the thinking level last set on each model. */
export type SavedPick = z.infer<typeof SavedPickSchema>;

/** The part of `vscode.Memento` the store uses. */
export interface PickMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * The user's model and per-model thinking-level picks in one Memento key, like a cookie. A write
 * that fails is reported to `onError`; the next read still sees the value, as the Memento keeps it
 * in memory. A stored value of the wrong shape is reported to `onError` and read as no pick.
 */
export class ModelPickStore {
  constructor(
    private readonly memento: PickMemento,
    private readonly key: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  get(): SavedPick {
    const saved = this.memento.get(this.key);
    if (saved === undefined) return {};
    const parsed = SavedPickSchema.safeParse(saved);
    if (parsed.success) return parsed.data;
    this.onError(parsed.error);
    return {};
  }

  selectModel(model: string): void {
    this.write({ ...this.get(), model });
  }

  /** The thinking level last set on `modelId`, kept while the model stays offered. */
  effortOf(modelId: string): string | undefined {
    return this.get().efforts?.[modelId];
  }

  selectEffort(modelId: string, effort: string): void {
    this.write({ ...this.get(), efforts: { ...this.get().efforts, [modelId]: effort } });
  }

  /**
   * Deletes the saved model and the levels of models that are no longer offered. While
   * `liveUnknown` (the VS Code model list has not loaded), a live model is kept, as only the
   * offered entries can be judged.
   */
  prune(offered: readonly { readonly id: string }[], liveUnknown: boolean): void {
    const { model, efforts } = this.get();
    const kept = (id: string) => (liveUnknown && id.startsWith(LIVE_MODEL_ID_PREFIX)) || offered.some((entry) => entry.id === id);
    const keptEfforts = Object.fromEntries(Object.entries(efforts ?? {}).filter(([id]) => kept(id)));
    const unchanged = (model === undefined || kept(model)) && Object.keys(keptEfforts).length === Object.keys(efforts ?? {}).length;
    if (unchanged) return;
    this.write({
      ...(model !== undefined && kept(model) ? { model } : {}),
      ...(Object.keys(keptEfforts).length > 0 ? { efforts: keptEfforts } : {}),
    });
  }

  private write(pick: SavedPick): void {
    Promise.resolve(this.memento.update(this.key, pick)).catch(this.onError);
  }
}
