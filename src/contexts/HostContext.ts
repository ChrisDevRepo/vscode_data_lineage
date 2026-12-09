import { createContext, useContext } from 'react';
import type { WebviewToExtensionMsg } from '../engine/shared/bridgeContract';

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

/** Stands in until the bootstrap installs a transport (and in tests): sends and hears nothing. */
let host: HostTransport = {
  post: () => undefined,
  subscribe: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
};

/** The one transport, for code outside React (module scope, class components, logging). */
export const getHost = (): HostTransport => host;

/** Installs the transport; only the bootstrap (`index.tsx`) calls it. */
export const setHost = (transport: HostTransport): void => {
  host = transport;
};

/**
 * Context over the same transport: a provider gives its subtree its own.
 * @internal Test seam: the app itself reads the transport `setHost` installed.
 */
export const HostContext = createContext<HostTransport | null>(null);

/** Reads the transport: the nearest provider's, else the installed one. */
export const useHost = (): HostTransport => useContext(HostContext) ?? host;
