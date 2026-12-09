// @vitest-environment jsdom
/**
 * The webview transport behaves as the raw `message` listeners it replaces: frames arrive in
 * order, a listener sees only frames sent after it subscribed, and `post` / state calls reach the
 * host handle unchanged.
 */
import { describe, expect, it, vi } from 'vitest';
import { createVsCodeTransport } from '../../../src/host-vscode/webview/transport';

const send = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));

function fakeApi() {
  return { postMessage: vi.fn(), getState: vi.fn(() => ({ k: 1 })), setState: vi.fn() };
}

describe('webview host transport', () => {
  it('delivers frames in order and does not replay frames sent before subscribe', () => {
    const transport = createVsCodeTransport(fakeApi());
    send('early');
    const seen: unknown[] = [];
    const unsubscribe = transport.subscribe((data) => seen.push(data));
    send('a');
    send('b');
    send('c');
    expect(seen).toEqual(['a', 'b', 'c']);
    unsubscribe();
    send('d');
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('delivers a reply to a ready post made right after subscribe', () => {
    const api = fakeApi();
    const transport = createVsCodeTransport(api);
    const seen: unknown[] = [];
    transport.subscribe((data) => seen.push(data));
    api.postMessage.mockImplementation(() => send('config'));
    transport.post({ type: 'ready' });
    expect(api.postMessage).toHaveBeenCalledWith({ type: 'ready' });
    expect(seen).toEqual(['config']);
  });

  it('passes state calls through to the host handle', () => {
    const api = fakeApi();
    const transport = createVsCodeTransport(api);
    expect(transport.getState()).toEqual({ k: 1 });
    transport.setState({ k: 2 });
    expect(api.setState).toHaveBeenCalledWith({ k: 2 });
  });
});
