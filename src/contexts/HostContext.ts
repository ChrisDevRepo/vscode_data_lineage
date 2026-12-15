import { createContext, useContext } from 'react';
import type { HostTransport } from '../ports';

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
