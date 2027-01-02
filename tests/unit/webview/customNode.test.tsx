// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomNode } from '../../../src/components/CustomNode';
import type { CustomNodeData } from '../../../src/engine/types';

let root: ReturnType<typeof createRoot>;
let mount: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function renderTooltip(unsupported: string[]): Promise<string> {
  const data: CustomNodeData = {
    label: 'Build',
    fullName: '[dbo].[Build]',
    schema: 'dbo',
    objectType: 'procedure',
    inDegree: 2,
    outDegree: 0,
    unsupported,
  };
  await act(async () => root.render(
    <ReactFlowProvider>
      <CustomNode id="[dbo].[build]" data={data} />
    </ReactFlowProvider>,
  ));
  const card = mount.querySelector('.ln-node-card') as HTMLElement;
  expect(card.textContent).toContain('⚠');
  await act(async () => {
    card.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await Promise.resolve();
  });
  return document.body.querySelector('[role="tooltip"]')?.textContent ?? '';
}

describe('CustomNode unsupported warning tooltip', () => {
  it('renders the Write target warning line in the tooltip', async () => {
    const tooltip = await renderTooltip(['Write target']);
    expect(tooltip).toContain('⚠ Write target: not clearly identified, the link is missing');
  });

  it('keeps distinct warning lines for Cursor and Dynamic SQL alongside Write target', async () => {
    const tooltip = await renderTooltip(['Cursor', 'Dynamic SQL', 'Write target']);
    expect(tooltip).toContain('⚠ Cursor: links may be incomplete');
    expect(tooltip).toContain('⚠ Dynamic SQL: not read, links may be missing');
    expect(tooltip).toContain('⚠ Write target: not clearly identified, the link is missing');
  });
});
