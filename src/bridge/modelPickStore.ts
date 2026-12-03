import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';

/** What the picker saved: the picked model and, per model, the thinking level the user set on it. */
export interface SavedPick {
  readonly model?: string;
  readonly efforts: Readonly<Record<string, string>>;
}

/** The part of `vscode.Memento` the store uses. */
export interface PickMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** A picker entry as far as the store checks it against what is offered. */
export interface OfferedModel {
  readonly id: string;
  readonly supportsReasoningEffort?: readonly string[];
}

/**
 * The user's model and thinking-level picks in one Memento key, like a cookie. A write that
 * fails is reported to `onError`; the next read still sees the value, as the Memento keeps it in memory.
 */
export class ModelPickStore {
  constructor(
    private readonly memento: PickMemento,
    private readonly key: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  get(): SavedPick {
    const saved = this.memento.get(this.key);
    if (typeof saved === 'string') return { model: saved, efforts: {} }; // the pick of a release that kept the model id alone
    return (saved as SavedPick | undefined) ?? { efforts: {} };
  }

  selectModel(model: string): void {
    this.write({ ...this.get(), model });
  }

  selectEffort(model: string, effort: string): void {
    this.write({ model, efforts: { ...this.get().efforts, [model]: effort } });
  }

  /**
   * Deletes what is no longer offered: the saved model, and every effort whose model is gone or no
   * longer offers it. While `liveUnknown` (the VS Code model list has not loaded), a live model and
   * its efforts are kept, as only the offered entries can be judged.
   */
  prune(offered: readonly OfferedModel[], liveUnknown: boolean): void {
    const { model, efforts } = this.get();
    const unjudged = (id: string) => liveUnknown && id.startsWith(LIVE_MODEL_ID_PREFIX);
    const keptEfforts = Object.fromEntries(Object.entries(efforts).filter(([id, effort]) => (
      unjudged(id) || offered.find((entry) => entry.id === id)?.supportsReasoningEffort?.includes(effort)
    )));
    const keptModel = model !== undefined && (unjudged(model) || offered.some((entry) => entry.id === model)) ? model : undefined;
    if (keptModel !== model || Object.keys(keptEfforts).length !== Object.keys(efforts).length) {
      this.write({ ...(keptModel === undefined ? {} : { model: keptModel }), efforts: keptEfforts });
    }
  }

  private write(pick: SavedPick): void {
    Promise.resolve(this.memento.update(this.key, pick)).catch(this.onError);
  }
}
