import { createContext, useContext } from 'react';
import type { HostTransport } from '../ports';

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
