// @vitest-environment jsdom
/**
 * A detail webview whose bootstrap chunk fails to load has no other reporter: the bootstrap posts
 * the one `error` frame to the host and leaves the in-page notice.
 */
import { expect, it, vi } from 'vitest';

vi.mock('../../../src/detail/DetailApp', () => {
  throw new Error('chunk load failed');
});

it('posts one window-error frame to the host when the detail chunk fails to load', async () => {
  const postMessage = vi.fn();
  (globalThis as Record<string, unknown>).acquireVsCodeApi = () => ({ postMessage });
  (window as unknown as Record<string, unknown>).__DETAIL_MODE__ = true;
  document.body.innerHTML = '<div id="root"></div>';

  await import('../../../src/index');

  await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
  const errors = postMessage.mock.calls.map(([m]) => m as { type: string }).filter((m) => m.type === 'error');
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ type: 'error', source: 'window-error', error: expect.stringMatching(/^detail webview failed to load: /) });
  expect(document.getElementById('root')?.textContent).toContain('could not load this view');
});
