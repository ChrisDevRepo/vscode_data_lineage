import type { HostTransport } from '../ports';
import {
  BRIDGE_PROTOCOL_VERSION,
  parseRejectionLogs,
  type HostToDetailMsgSchema,
  type HostToUiMsgSchema,
  type ValidatedBridgeFrame,
} from '../engine/shared/bridgeContract';

type RejectedHostFrame =
  | Extract<ValidatedBridgeFrame<typeof HostToUiMsgSchema>, { ok: false }>
  | Extract<ValidatedBridgeFrame<typeof HostToDetailMsgSchema>, { ok: false }>;

/** Reports a rejected main or detail frame through the host's diagnostic channel. */
export function reportFrameRejection(
  host: HostTransport,
  category: 'Bridge' | 'Detail',
  frame: RejectedHostFrame,
): void {
  if (frame.reason === 'version') {
    const prefix = category === 'Detail' ? '[Detail] Bridge protocol mismatch' : '[Bridge] Protocol mismatch';
    const recovery = host.actions?.reload ? ' Reload the view.' : '';
    host.post({ type: 'error', error: `${prefix} on "${frame.msgType}": the host sent v${String(frame.version)}, the view expects v${BRIDGE_PROTOCOL_VERSION}.${recovery}` });
  } else {
    for (const line of parseRejectionLogs(category, frame)) host.post(line);
  }
}
