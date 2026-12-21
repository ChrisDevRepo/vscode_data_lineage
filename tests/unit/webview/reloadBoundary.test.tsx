// @vitest-environment jsdom
/**
 * A render error reloads the view once per session. A component that throws on every render must
 * not reload again after the reload: the second time the error stays on screen.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReloadBoundary } from '../../../src/components/ReloadBoundary';
import { HostContext } from '../../../src/contexts/HostContext';
import type { HostTransport } from '../../../src/ports';

function Broken(): never {
  throw new Error('render exploded');
}

let state: Record<string, unknown> | undefined;
const post = vi.fn();
const reloads = () => post.mock.calls.filter(([message]) => message.type === 'reload').length;

/** One page load: a fresh transport and root; `state` is what the host keeps across loads. */
async function loadPage(reload = true): Promise<HTMLElement> {
  const transport: HostTransport = {
    actions: { reload },
    post, subscribe: () => () => undefined, getState: () => state, setState: (next) => { state = next; },
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <HostContext.Provider value={transport}>
      <ReloadBoundary recovering={<p>Recovering</p>}><Broken /></ReloadBoundary>
    </HostContext.Provider>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  return host;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state = undefined;
  post.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('reload on a render error', () => {
  it('reloads once after the first error when available and shows the recovery notice meanwhile', async () => {
    const unavailable = await loadPage(false);
    expect(unavailable.textContent).toContain('render exploded');
    expect(reloads()).toBe(0);
    expect(state).toBeUndefined();
    expect(post.mock.calls.filter(([message]) => message.type === 'error')).toHaveLength(1);
    const page = await loadPage();
    expect(reloads()).toBe(1);
    expect(page.textContent).toBe('Recovering');
  });

  it('reloads no second time when the reloaded page throws again, and shows the error', async () => {
    await loadPage();
    const reloaded = await loadPage();
    expect(reloads()).toBe(1);
    expect(reloaded.textContent).toContain('render exploded');
    expect(reloaded.textContent).not.toContain('Recovering');
  });

  it('still reports each error to the host', async () => {
    await loadPage();
    await loadPage();
    expect(post.mock.calls.filter(([message]) => message.type === 'error')).toHaveLength(2);
  });

  it('shows the error when the host leaves the page alive after the reload request', async () => {
    const page = await loadPage();
    expect(page.textContent).toBe('Recovering');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(page.textContent).toContain('render exploded');
    expect(reloads()).toBe(1);
  });
});
