import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';

/** What the picker saved: the picked model. */
export interface SavedPick {
  readonly model?: string;
}

/** The part of `vscode.Memento` the store uses. */
export interface PickMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * The user's model pick in one Memento key, like a cookie. A write that fails is reported to
 * `onError`; the next read still sees the value, as the Memento keeps it in memory.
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
    this.write({ model });
  }

  /**
   * Deletes the saved model when it is no longer offered. While `liveUnknown` (the VS Code model
   * list has not loaded), a live model is kept, as only the offered entries can be judged.
   */
  prune(offered: readonly { readonly id: string }[], liveUnknown: boolean): void {
    const { model } = this.get();
    if (model === undefined || (liveUnknown && model.startsWith(LIVE_MODEL_ID_PREFIX)) || offered.some((entry) => entry.id === model)) return;
    this.write({});
  }

  private write(pick: SavedPick): void {
    Promise.resolve(this.memento.update(this.key, pick)).catch(this.onError);
  }
}
