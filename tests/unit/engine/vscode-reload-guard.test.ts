/**
 * A VS Code reload replaces the webview, which loses its page memory. A render error that recurs
 * after the reload must therefore be stopped by the host: one replace, then none until a graph
 * renders; and the error toast must not promise a reload that is refused.
 */
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { createSettingsHandlers } from '../../../src/bridge/handlers/settings';
import type { HandlerPorts, HandlerState } from '../../../src/bridge/host';
import type { ExtensionToWebviewMsg } from '../../../src/engine/shared/bridgeContract';
import type { SettingReader } from '../../../src/configCore';
import { createReloadGuard, withReloadGuard } from '../../../src/host-vscode/reloadGuard';
import type { LogChannel } from '../../../src/utils/log';

const channel: LogChannel = { info() {}, debug() {}, warn() {}, error() {}, show() {} };
const renderState = {
  type: 'render-state', renderState: { highlightedNode: null, traceScope: null },
} as never;

/** The core settings handlers on the ports the VS Code adapter builds from one guard. */
function adapter() {
  const guard = createReloadGuard();
  const replaces = vi.fn();
  const toasts: string[] = [];
  const ports = {
    host: {
      postMessage: (_msg: ExtensionToWebviewMsg) => Promise.resolve(true),
      getConfiguration: () => ({ get: ((_key: string, fallback?: unknown) => fallback) as SettingReader['get'] }),
      getGlobalState: () => ({ get: () => undefined, update: () => Promise.resolve() }),
    },
    channel,
    notifier: { info() {}, warning() {}, error: (message: string) => { toasts.push(message); } },
    store: { load: () => ({ version: 1, projects: [] }) as never, save: () => Promise.resolve() },
    migrate: () => Promise.resolve(),
    loadDemo: false,
    panel: {
      openSettings() {},
      reload: () => guard.reload(replaces),
      canReload: () => guard.available(),
      setModelLoaded() {},
    },
  } satisfies HandlerPorts;
  const session = new AiSession();
  const state: HandlerState = {
    current: undefined, cachedDacpac: null, lastConnectionInfo: undefined, detailPanel: undefined,
    lastDetailNode: null, getSession: () => session,
  };
  const handlers = withReloadGuard(createSettingsHandlers(state, ports), guard);
  /**
   * A webview that throws on a render: it reports the error, then asks to reload. It sends no
   * render-state, as its graph never mounted (the page order is driven in graphCanvasReload.test).
   */
  const crash = async () => {
    await handlers.error({ type: 'error', error: 'boom', source: 'error-boundary' });
    await handlers.reload({ type: 'reload' });
  };
  return { handlers, replaces, toasts, crash };
}

describe('webview reload after a render error (VS Code host)', () => {
  it('replaces the panel once for a webview that errors on every render, then keeps the error', async () => {
    const { replaces, toasts, crash } = adapter();
    await crash();
    await crash();
    await crash();
    expect(replaces).toHaveBeenCalledTimes(1);
    expect(toasts).toEqual([
      'Data Lineage hit an error and is reloading the view.',
      'Data Lineage encountered an unexpected error.',
    ]);
  });

  it('tells the user the error stays when the reload is refused', async () => {
    const { handlers, toasts, crash } = adapter();
    await crash();
    await handlers.error({ type: 'error', error: 'boom again', source: 'error-boundary' });
    expect(toasts.at(-1)).toBe('Data Lineage encountered an unexpected error.');
  });

  it('allows a new replace once the graph renders', async () => {
    const { handlers, replaces, crash } = adapter();
    await crash();
    await handlers['render-state'](renderState);
    await crash();
    expect(replaces).toHaveBeenCalledTimes(2);
  });
});
