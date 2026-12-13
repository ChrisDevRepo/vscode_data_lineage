import type { WebviewToExtensionMsg } from './engine/shared/bridgeContract';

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

/** Secret storage for credentials and sign-in bindings; `vscode.SecretStorage` satisfies it. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/**
 * The webview's one channel to its host: `post` sends the bridge's outbound union, `subscribe`
 * delivers every later host frame (no replay) and returns the unsubscribe, `getState` / `setState`
 * persist view state across reloads. The host adapter implements it; core never names the host.
 */
export interface HostTransport {
  post(message: WebviewToExtensionMsg): void;
  subscribe(handler: (data: unknown) => void): () => void;
  getState(): Record<string, unknown> | undefined;
  setState(state: Record<string, unknown>): void;
}
