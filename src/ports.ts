import type { HostedModelEntry } from './ai/providers/modelEntries';
import type { HostToChatMsg } from './engine/shared/chatContract';
import type {
  SaveViewResultMsg,
  StoredConnectionInfo,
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

/**
 * The host sends the one request the core built (method, URL, headers, body and cancellation are
 * in the standard `Request`) and returns the provider's `Response` unchanged. It authorizes the
 * viewer and model and adds the credentials and endpoint; the core passes only the entry's provider
 * routes (`hostRoutes`). It must not follow redirects or retry, takes the origin from its own
 * record of the entry and uses only the path of `request.url`. When it cannot return a response,
 * reject with `new ModelPortError('provider_error', message)`; return HTTP errors as responses.
 */
export type HostFetch = (entry: HostedModelEntry, request: Request) => Promise<Response>;

/** The chat surface: the docked pane of the graph webview. */
export interface ChatView {
  /** Sends a frame to the view's webview. */
  post(msg: HostToChatMsg): void;
}

/** What a host knows about the model it binds; the session cannot derive it from the model. */
export interface ModelBinding {
  /** True when the model came from a live database, which enables table statistics. */
  isDb: boolean;
  /** Connection to rebuild a database model from, when the host supports reconnecting. */
  connectionInfo?: StoredConnectionInfo;
  /** Human-readable origin of the model: a file name or server/database. */
  sourceLabel: string;
  /** Persistent id of the project the model belongs to; absent for a model outside any project. */
  projectId?: string;
}
