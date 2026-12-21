import type { HostTransport } from '../ports';
import { reportFrameRejection } from './bridgeRejection';
import {
  HostToUiMsgSchema, validateBridgeFrame,
  type HostToUiMsg,
} from '../engine/shared/bridgeContract';

type Listener = (message: HostToUiMsg) => void;
const subscriptions = new WeakMap<HostTransport, { listeners: Set<Listener>; stop: () => void }>();

/** Shares one validated delivery and its rejection report across a main view's subscribers. */
export function subscribeMainView(host: HostTransport, listener: Listener): () => void {
  let subscription = subscriptions.get(host);
  if (!subscription) {
    const listeners = new Set([listener]);
    const stop = host.subscribe(raw => {
      const frame = validateBridgeFrame(HostToUiMsgSchema, raw);
      if (frame.ok) {
        for (const receive of [...listeners]) {
          try {
            receive(frame.data);
          } catch (error) {
            reportError(error);
          }
        }
      } else {
        reportFrameRejection(host, 'Bridge', frame);
      }
    });
    subscription = { listeners, stop };
    subscriptions.set(host, subscription);
  }
  const { listeners, stop } = subscription;
  listeners.add(listener);
  return () => {
    if (listeners.delete(listener) && listeners.size === 0) {
      stop();
      subscriptions.delete(host);
    }
  };
}
