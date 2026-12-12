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
 * A provider scopes a graph or detail subtree to its own host transport.
 */
export const HostContext = createContext<HostTransport | null>(null);

/** Reads the transport: the nearest provider's, else the installed one. */
export const useHost = (): HostTransport => useContext(HostContext) ?? host;
