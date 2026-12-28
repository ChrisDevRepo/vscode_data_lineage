import { useEffect } from 'react';
import { useHost } from '../contexts/HostContext';
import type { UiOrDetailToHostMsg } from '../engine/shared/bridgeContract';

/**
 * Posts the graph's `render-state` message. Mount it inside the error boundary guarding the graph:
 * it mounts only when that subtree rendered, so the host can read the message as proof of health.
 */
export function RenderStateReporter({ message }: { message: Extract<UiOrDetailToHostMsg, { type: 'render-state' }> | null }) {
  const host = useHost();
  useEffect(() => {
    if (message) host.post(message);
  }, [message, host]);
  return null;
}
