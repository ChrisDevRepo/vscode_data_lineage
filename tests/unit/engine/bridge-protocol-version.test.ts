/**
 * Bridge protocol-envelope contract.
 *
 * Proves the two halves of the version tripwire independently: the host's single send choke point
 * stamps every outgoing frame, and a receive site rejects a frame whose version disagrees. The
 * mounted view tests exercise delivery and rejection at the UI boundary.
 */
import { describe, expect, it, vi } from 'vitest';

import { postToDetail, postToWebview } from '../../../src/host-vscode/bridgeHost';
import {
  BRIDGE_PROTOCOL_VERSION,
  HostToDetailMsgSchema,
  HostToUiMsgSchema,
  type BridgeEnvelope,
  validateBridgeFrame,
} from '../../../src/engine/shared/bridgeContract';
import { subscribeMainView } from '../../../src/contexts/mainViewFrames';
import type { HostTransport } from '../../../src/ports';
import { Logger } from '../../../src/utils/log';

/** Minimal panel double capturing whatever reaches `webview.postMessage`. */
function fakePanel() {
  const sent: unknown[] = [];
  return {
    sent,
    panel: { webview: { postMessage: (m: unknown) => { sent.push(m); return Promise.resolve(true); } } },
  };
}

const silentLogger = Logger.create(
  { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} } as never,
  'Bridge',
);

describe('bridge protocol envelope', () => {
  it('stamps the protocol version on every host→webview frame', async () => {
    const { sent, panel } = fakePanel();

    await postToWebview(panel as never, { type: 'detail-closed' }, silentLogger);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ type: 'detail-closed', protocolVersion: BRIDGE_PROTOCOL_VERSION });
  });

  it('stamps the protocol version on every host→detail frame', async () => {
    const { sent, panel } = fakePanel();

    await postToDetail(panel as never, { type: 'detail-clear' }, silentLogger);

    expect(sent[0]).toEqual({ type: 'detail-clear', protocolVersion: BRIDGE_PROTOCOL_VERSION });
  });

  it('round-trips: a stamped frame still parses as its unmodified payload union', async () => {
    const { sent, panel } = fakePanel();
    await postToWebview(panel as never, { type: 'last-dacpac-gone' }, silentLogger);
    const frame = sent[0];

    const parsed = HostToUiMsgSchema.safeParse(frame);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual({ type: 'last-dacpac-gone' });
    expect((frame as BridgeEnvelope).protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);
  });

  it('stamps detail frames without disturbing their payload fields', async () => {
    const { sent, panel } = fakePanel();
    await postToDetail(panel as never, { type: 'table-stats-error', objectRef: { schema: 'dbo', objectName: 'a' }, message: 'boom' }, silentLogger);

    const parsed = HostToDetailMsgSchema.safeParse(sent[0]);
    expect(parsed.success && parsed.data).toEqual({ type: 'table-stats-error', objectRef: { schema: 'dbo', objectName: 'a' }, message: 'boom' });
  });

  it.each([true, false])('delivers valid frames once per subscriber and reports mismatches with reload support %s', async supported => {
    const { sent, panel } = fakePanel();
    await postToWebview(panel as never, { type: 'detail-closed' }, silentLogger);
    let deliver!: (raw: unknown) => void;
    const stop = vi.fn();
    const host: HostTransport = {
      actions: { reload: supported }, post: vi.fn(),
      subscribe: vi.fn(handler => { deliver = handler; return stop; }),
      getState: () => undefined, setState() {},
    };
    const error = new Error('listener failure');
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);
    const parse = vi.spyOn(HostToUiMsgSchema, 'safeParse');
    const first = subscribeMainView(host, () => { throw error; });
    const receive = vi.fn();
    const second = subscribeMainView(host, receive);
    try {
      expect(host.subscribe).toHaveBeenCalledOnce();
      deliver(sent[0]);
      deliver(sent[0]);
      expect(receive).toHaveBeenCalledTimes(2);
      expect(reportError.mock.calls).toEqual([[error], [error]]);
      expect(parse).toHaveBeenCalledTimes(2);
      deliver({ type: 'detail-closed', protocolVersion: BRIDGE_PROTOCOL_VERSION + 1 });
      deliver({ type: 'detail-closed' });
      expect(receive).toHaveBeenCalledTimes(2);
      expect(parse).toHaveBeenCalledTimes(3);
      expect(host.post).toHaveBeenCalledTimes(2);
      expect(host.post).toHaveBeenCalledWith({ type: 'error', error: `[Bridge] Protocol mismatch on "detail-closed": the host sent v${BRIDGE_PROTOCOL_VERSION + 1}, the view expects v${BRIDGE_PROTOCOL_VERSION}.${supported ? ' Reload the view.' : ''}` });
      first();
      expect(stop).not.toHaveBeenCalled();
      second();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      first();
      second();
      parse.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the protocol version a positive integer so comparisons stay exact', () => {
    expect(Number.isInteger(BRIDGE_PROTOCOL_VERSION)).toBe(true);
    expect(BRIDGE_PROTOCOL_VERSION).toBeGreaterThan(0);
  });

  it('validateBridgeFrame accepts a stamped frame and names the reason for a rejected one', () => {
    const ok = validateBridgeFrame(HostToUiMsgSchema, { type: 'detail-closed', protocolVersion: BRIDGE_PROTOCOL_VERSION });
    expect(ok.ok).toBe(true);
    const skew = validateBridgeFrame(HostToUiMsgSchema, { type: 'detail-closed', protocolVersion: BRIDGE_PROTOCOL_VERSION + 1 });
    expect(skew).toMatchObject({ ok: false, reason: 'version', msgType: 'detail-closed' });
    const breakingSkew = validateBridgeFrame(HostToUiMsgSchema, {
      type: 'future-frame',
      payload: { incompatible: true },
      protocolVersion: BRIDGE_PROTOCOL_VERSION + 1,
    });
    expect(breakingSkew).toMatchObject({
      ok: false,
      reason: 'version',
      msgType: 'future-frame',
      version: BRIDGE_PROTOCOL_VERSION + 1,
    });
    const missingVersion = validateBridgeFrame(HostToUiMsgSchema, { type: 'detail-closed' });
    expect(missingVersion).toMatchObject({ ok: false, reason: 'version', msgType: 'detail-closed' });
    expect(validateBridgeFrame(HostToUiMsgSchema, { type: 'not-a-message' })).toMatchObject({ ok: false, reason: 'parse' });
  });

  it('accepts a focus-object request only with an object ID', () => {
    const frame = { type: 'focus-object', nodeId: '[Remote].[Sales].[Customer]', protocolVersion: BRIDGE_PROTOCOL_VERSION };
    expect(validateBridgeFrame(HostToUiMsgSchema, frame)).toMatchObject({ ok: true, data: { type: 'focus-object', nodeId: '[Remote].[Sales].[Customer]' } });
    expect(validateBridgeFrame(HostToUiMsgSchema, { ...frame, nodeId: undefined })).toMatchObject({ ok: false, reason: 'parse' });
  });

  it('accepts a payload-free reload-source request', () => {
    expect(validateBridgeFrame(HostToUiMsgSchema, { type: 'reload-source', protocolVersion: BRIDGE_PROTOCOL_VERSION })).toMatchObject({ ok: true, data: { type: 'reload-source' } });
  });

});
