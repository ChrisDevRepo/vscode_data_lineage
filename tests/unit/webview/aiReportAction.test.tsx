// @vitest-environment jsdom
/**
 * The AI Preview report action: "Open in editor" by default, renamed by a host, or omitted
 * (`reportAction: false`) so a host with no report handler shows no dead control and posts nothing.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiDescriptionOverlay } from '../../../src/components/AiDescriptionOverlay';
import { HostContext } from '../../../src/contexts/HostContext';
import type { HostTransport } from '../../../src/ports';

type OverlayProps = Parameters<typeof AiDescriptionOverlay>[0];

let host: HTMLElement;
let root: Root;
const post = vi.fn();
const transport: HostTransport = { post, subscribe: () => () => undefined, getState: () => undefined, setState: () => undefined };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  post.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function mount(reportAction?: OverlayProps['reportAction']): Promise<void> {
  await act(async () => root.render(
    <HostContext.Provider value={transport}>
      <AiDescriptionOverlay viewName="View" description="# Report" expanded reportAction={reportAction} />
    </HostContext.Provider>,
  ));
}

const buttonNamed = (name: string) => host.querySelectorAll(`button[aria-label="${name}"]`);

/** The tooltip text a focused button shows: the visible label of an icon-only control. */
async function tooltipOf(button: HTMLElement): Promise<string> {
  await act(async () => button.focus());
  return document.querySelector('[role="tooltip"]')?.textContent ?? '';
}

describe('AI report action', () => {
  it('offers "Open in editor" by default, named as it is labelled, and posts ai-report', async () => {
    await mount();
    expect(buttonNamed('Open in editor')).toHaveLength(1);
    const button = buttonNamed('Open in editor')[0] as HTMLElement;
    expect(await tooltipOf(button)).toBe('Open in editor');
    await act(async () => button.click());
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'ai-report', markdown: '# Report' });
  });

  it('shows the host label as the accessible name and as the visible label', async () => {
    await mount({ label: 'Open in notebook' });
    expect(buttonNamed('Open in editor')).toHaveLength(0);
    const button = buttonNamed('Open in notebook')[0] as HTMLElement;
    expect(button).toBeDefined();
    expect(await tooltipOf(button)).toBe('Open in notebook');
    await act(async () => button.click());
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'ai-report', markdown: '# Report' });
  });

  it('renders no button and posts nothing when the host passes false, and keeps the other panel actions', async () => {
    await mount(false);
    expect(buttonNamed('Open in editor')).toHaveLength(0);
    expect(buttonNamed('Open description in editor')).toHaveLength(0);
    expect(buttonNamed('Collapse description')).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
  });
});
