/** A short message shown to the user; the host's own result is not read. */
export interface Notifier {
  info(message: string): unknown;
  warning(message: string): unknown;
  error(message: string): unknown;
}

/** Persistent key-value storage; a VS Code `Memento` satisfies it. */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}
