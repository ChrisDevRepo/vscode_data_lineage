import { createContext, useContext } from 'react';
import type { HostTransport } from '../ports';

/** Stands in until the bootstrap installs a transport (code outside React): sends nothing. */
let host: HostTransport = {
  post: () => undefined,
  subscribe: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
};

/** The one transport, for code outside React (module scope, logging). */
export const getHost = (): HostTransport => host;

/** Installs the transport for code outside React; only the shared bootstrap calls it. */
export const setHost = (transport: HostTransport): void => {
  host = transport;
};

/**
 * A provider scopes a graph or detail subtree to its own host transport.
 */
export const HostContext = createContext<HostTransport | null>(null);

/** Reads the nearest provider's transport; a tree mounted without one is a bug and throws. */
export function useHost(): HostTransport {
  const provided = useContext(HostContext);
  if (!provided) throw new Error('useHost needs a HostContext provider above it');
  return provided;
}
