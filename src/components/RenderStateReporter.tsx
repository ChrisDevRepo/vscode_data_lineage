import { useEffect } from 'react';
import { useHost } from '../contexts/HostContext';
import type { WebviewToExtensionMsg } from '../engine/shared/bridgeContract';

/**
 * Posts the `render-state` message of the graph. Render it inside the error boundary that guards
 * the graph: it mounts only when that subtree rendered, so the host takes the message as proof the
 * graph is healthy, and a fallback never sends it.
 */
export function RenderStateReporter({ message }: { message: Extract<WebviewToExtensionMsg, { type: 'render-state' }> | null }) {
  const host = useHost();
  useEffect(() => {
    if (message) host.post(message);
  }, [message, host]);
  return null;
}
