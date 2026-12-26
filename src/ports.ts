import type {
  SaveViewResultMsg,
  UiOrDetailToHostMsg,
  ViewPersistenceScope,
} from './engine/shared/bridgeContract';

export type { SaveViewResultMsg, ViewPersistenceScope };

/**
 * Stated by the host; the core never probes for it. `browser` has no Node async context for native
 * `interrupt()`, so a gate waits inside the graph, and inference goes only through a
 * host-authorized transport, never a stored key. Omitted: `node`.
 */
export type HostEnvironment = 'node' | 'browser';

/** A short message shown to the user; the host's own result is not read. */
export interface Notifier {
  info(message: string): unknown;
  warning(message: string): unknown;
  error(message: string): unknown;
}

/** Persistent key-value storage. */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Secret storage for credentials. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/**
 * The view's one channel to its host. `subscribe` delivers later host frames only (no replay) and
 * returns the unsubscribe; `getState` / `setState` persist view state across reloads.
 */
export interface HostTransport {
  /** Optional actions advertised by the host for this view. Omitted actions are unavailable. */
  readonly actions?: {
    readonly detail?: boolean;
    readonly openExternal?: boolean;
    readonly openSettings?: boolean;
    readonly reload?: boolean;
  };
  post(message: UiOrDetailToHostMsg): void;
  subscribe(handler: (data: unknown) => void): () => void;
  getState?(): Record<string, unknown> | undefined;
  setState?(state: Record<string, unknown>): void;
}

/** A host's report action: it receives the report markdown as an `ai-report` message. */
export interface ReportAction {
  label: string;
}
