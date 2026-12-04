import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';

/** What the picker saved: the picked model and the thinking level last set on each model. */
export interface SavedPick {
  readonly model?: string;
  readonly efforts?: Readonly<Record<string, string>>;
}

/** The part of `vscode.Memento` the store uses. */
export interface PickMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * The user's model and per-model thinking-level picks in one Memento key, like a cookie. A write
 * that fails is reported to `onError`; the next read still sees the value, as the Memento keeps it
 * in memory.
 */
export class ModelPickStore {
  constructor(
    private readonly memento: PickMemento,
    private readonly key: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  get(): SavedPick {
    const saved = this.memento.get(this.key);
    if (typeof saved === 'string') return { model: saved }; // the pick of a release that kept the model id alone
    return (saved as SavedPick | undefined) ?? {};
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
