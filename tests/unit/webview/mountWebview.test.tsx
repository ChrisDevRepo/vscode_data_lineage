// @vitest-environment jsdom
/**
 * The shared webview bootstrap: a host supplies its transport and adapter content, core mounts
 * the app (or the detail view), reports failures, and reloads a repeating render error once.
 */
import { act, useContext } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWebview } from '../../../src/webview/mountWebview';
import { HostContext, useHost } from '../../../src/contexts/HostContext';
import { ShortcutContext } from '../../../src/hooks/useKeyboardShortcut';
import type { HostTransport } from '../../../src/ports';
import { DEFAULT_CONFIG } from '../../../src/engine/types';

const seen = vi.hoisted(() => ({ appProps: undefined as Record<string, unknown> | undefined, throwInApp: false, throwInDetail: false }));

vi.mock('../../../src/components/App', () => ({
  App: (props: Record<string, unknown>) => {
    seen.appProps = { ...props, shortcuts: useContext(ShortcutContext) };
    if (seen.throwInApp) throw new Error('app exploded');
    return <p>app</p>;
  },
}));
vi.mock('../../../src/detail/DetailApp', () => ({
  DetailApp: () => {
    if (seen.throwInDetail) throw new Error('private dbo.Payroll SQL text');
    return <p>detail {useHost() ? 'with host' : ''}</p>;
  },
}));

let state: Record<string, unknown> | undefined;
const post = vi.fn();
const posted = (type: string) => post.mock.calls.filter(([message]) => message.type === type);

function transport(): HostTransport {
  return { actions: { reload: true }, post, subscribe: () => () => undefined, getState: () => state, setState: (next) => { state = next; } };
}

async function mount(options: Partial<Parameters<typeof mountWebview>[1]> = {}): Promise<HTMLElement> {
  const root = document.createElement('div');
  document.body.append(root);
  await act(async () => { await mountWebview(root, { host: transport(), ...options }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  return root;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state = undefined;
  seen.appProps = undefined;
  seen.throwInApp = false;
  seen.throwInDetail = false;
  post.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('mountWebview', () => {
  it('gives a directly mounted workbench the shared theme scope', async () => {
    const { LoadedWorkbench } = await import('../../../src/components/LoadedWorkbench');
    const model = { nodes: [], edges: [], schemas: [], neighborIndex: {}, catalog: {} };
    const html = renderToString(<LoadedWorkbench host={transport()} sessionKey="viewer" sourceId="source"
      revision="1" sourceName="Orders" model={model} config={DEFAULT_CONFIG} />);
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.firstElementChild?.classList.contains('ln-root')).toBe(true);
  });

  it('passes host capabilities to the shared app', async () => {
    const helpContent = { branding: <b>brand</b> };
    const capabilities = { chatEnabled: true, logoUri: 'logo.svg', drawioExport: false, reportAction: { label: 'Open report' }, shortcuts: new Set(['fitView'] as const) } as const;
    const root = await mount({ ...capabilities, loadHelpContent: async () => helpContent });
    expect(root.textContent).toBe('app');
    expect(seen.appProps).toMatchObject({ ...capabilities, helpContent });
  });

  it('opens the app on its loading screen from a prop, not from the page', async () => {
    const { App } = await vi.importActual<typeof import('../../../src/components/App')>('../../../src/components/App');
    const render = (autoVisualize: boolean) => renderToString(<HostContext.Provider value={transport()}><App autoVisualize={autoVisualize} /></HostContext.Provider>);
    expect(render(true)).toContain('AdventureWorks (demo)');
    document.body.dataset.autoVisualize = 'true';
    expect(render(false)).not.toContain('AdventureWorks (demo)');
    delete document.body.dataset.autoVisualize;
  });

  it('a component outside any host provider throws instead of reading a global host', () => {
    function Probe() { useHost(); return null; }
    expect(() => renderToString(<Probe />)).toThrow(/HostContext/);
  });

  it('mounts the detail view in detail mode, inside the host transport', async () => {
    const root = await mount({ detail: true });
    expect(root.textContent).toBe('detail with host');
    expect(seen.appProps).toBeUndefined();
  });

  it('reloads once for an app that throws on every render, then shows the error', async () => {
    seen.throwInApp = true;
    await mount();
    const second = await mount();
    expect(posted('reload')).toHaveLength(1);
    expect(second.textContent).toContain('app exploded');
    expect(posted('error').length).toBeGreaterThanOrEqual(2);
  });

  it('forwards an unhandled rejection to the host in app mode', async () => {
    await mount();
    const event = new Event('unhandledrejection') as Event & { reason: unknown };
    event.reason = new Error('late failure');
    window.dispatchEvent(event);
    expect(posted('error').some(([message]) => message.source === 'unhandled-rejection')).toBe(true);
  });

  it.each([true, false])('reports a failed help chunk with reload support %s', async supported => {
    const root = await mount({ host: { ...transport(), actions: { reload: supported } }, loadHelpContent: async () => { throw new Error('chunk missing'); } });
    expect(posted('error')[0][0]).toMatchObject({ source: 'window-error' });
    expect(root.textContent).toContain('could not load');
    expect(root.textContent?.includes('Reload')).toBe(supported);
  });

  it('redacts error message, stack, and componentStack when the detail view throws', async () => {
    seen.throwInDetail = true;
    await mount({ detail: true });
    const [err] = posted('error')[0] ?? [];
    expect(err).toMatchObject({ source: 'error-boundary', error: '[Detail] Render error', stack: undefined, componentStack: undefined });
    expect(JSON.stringify(err)).not.toContain('Payroll');
  });

  it('respects defaultPrevented in useKeyboardShortcut', async () => {
    const { useKeyboardShortcut } = await import('../../../src/hooks/useKeyboardShortcut');
    const { createRoot } = await import('react-dom/client');
    const fired = vi.fn();
    function Probe() { useKeyboardShortcut('k', fired); return null; }
    const el = document.createElement('div');
    document.body.append(el);
    const root = createRoot(el);
    await act(async () => { root.render(<Probe />); });
    const prevented = new KeyboardEvent('keydown', { key: 'k', cancelable: true, bubbles: true });
    prevented.preventDefault();
    document.dispatchEvent(prevented);
    expect(fired).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', cancelable: true, bubbles: true }));
    expect(fired).toHaveBeenCalledOnce();
    await act(async () => { root.unmount(); });
  });

  it('fires onExpire when scheduleGraphFrame exceeds maxDeferredFrames', async () => {
    const { scheduleGraphFrame } = await import('../../../src/components/GraphCanvas');
    const queue: Array<() => void> = [];
    const fire = vi.fn();
    const expire = vi.fn();
    scheduleGraphFrame({ current: 0 }, fire, (run) => { queue.push(run); return queue.length; }, () => {}, () => false, 2, expire);
    while (queue.length) queue.shift()!();
    expect(fire).not.toHaveBeenCalled();
    expect(expire).toHaveBeenCalledOnce();
  });
});
