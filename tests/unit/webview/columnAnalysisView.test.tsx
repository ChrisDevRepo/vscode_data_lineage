// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadedWorkbench } from '../../../src/components/LoadedWorkbench';
import { BRIDGE_PROTOCOL_VERSION, type ColumnAspectEdge } from '../../../src/engine/shared/bridgeContract';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import type { HostTransport } from '../../../src/ports';
import { modelOf } from '../helpers/testUtils';

const id = (name: string) => `[dbo].[${name}]`;
const node = (name: string, type: 'table' | 'view') => ({ id: id(name), name, schema: 'dbo', fullName: id(name), type });
const model = modelOf({
  nodes: [node('Price', 'table'), node('Region', 'table'), node('List', 'view'), node('Note', 'table')],
  edges: ['Price', 'Region'].map(name => ({ source: id(name), target: id('List'), type: 'body' as const })),
});
const edge = (from: string, fromCol: string, transforms: ColumnAspectEdge['transforms']): ColumnAspectEdge =>
  ({ hopNode: id('List'), fromNode: id(from), fromCol, toNode: id('List'), toCol: 'UnitPrice', transforms });
const edges = [
  edge('Price', 'Amount', ['pass_through']), edge('Price', 'RegionCode', ['combine']), edge('Region', 'Code', ['combine']),
];

// jsdom measures no canvas, and the minimap loops on the viewport that follows from it.
const config = { ...DEFAULT_CONFIG, layout: { ...DEFAULT_CONFIG.layout, minimapEnabled: false } };

let root: ReturnType<typeof createRoot>;
const listeners = new Set<(data: unknown) => void>();
const host: HostTransport = {
  post: vi.fn(),
  subscribe(handler) {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  },
};

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(
    <LoadedWorkbench host={host} sessionKey="session" sourceId="project" revision="1" sourceName="Project"
      model={model} config={config} profiles={[]} />,
  ));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function preview(columns: boolean) {
  await act(async () => {
    for (const listener of listeners) {
      listener({
        type: 'ai-view-preview', protocolVersion: BRIDGE_PROTOCOL_VERSION, previewId: 'preview', name: 'Prices',
        nodeIds: model.nodes.map(({ id: nodeId }) => nodeId),
        aiMetadata: {
          createdAt: '2026-01-01T00:00:00Z', modelName: 'model', highlightGroups: [], badges: [],
          ...(columns ? { columnAspect: { edges } } : {}),
        },
      });
    }
  });
  await vi.waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4));
}

const quietObjects = () => [...document.querySelectorAll('.ln-node-indirect')].map(el => el.closest('.react-flow__node')!.getAttribute('data-id'));
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="listitem"][aria-label*=" column "]')];
const rowNames = (off: boolean) => rows().filter(row => row.hasAttribute('data-off-thread') === off)
  .map(row => row.getAttribute('aria-label')!.split(',')[0]);
const showDetail = () => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Detail')!.click());

describe('graph of a column analysis', () => {
  it('sets the same objects apart in both views, and explains it in the legend', async () => {
    await preview(true);
    for (const show of [async () => {}, showDetail]) {
      await show();
      expect(quietObjects()).toEqual([id('Region')]);
      expect(document.querySelector('.ln-legend')!.textContent).toContain('Only joins or filters');
    }
  });

  it('leaves an object analysis even', async () => {
    await preview(false);
    expect(quietObjects()).toEqual([]);
    expect(document.querySelector('.ln-legend')!.textContent).not.toContain('Only joins or filters');
  });

  it('opens the detail with the direct lineage lit, until a click replaces it or the canvas clears it', async () => {
    await preview(true);
    await showDetail();
    expect(rowNames(false)).toEqual(['dbo.Price column Amount', 'dbo.List column UnitPrice']);
    expect(rowNames(true)).toEqual(['dbo.Price column RegionCode', 'dbo.Region column Code']);

    const code = () => rows().find(row => row.textContent === 'Code')!;
    await act(async () => code().dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(rowNames(false)).toEqual(['dbo.Region column Code']);
    await act(async () => code().dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    expect(rowNames(false)).toHaveLength(2);

    await act(async () => code().click());
    expect(rowNames(false)).toEqual(['dbo.Region column Code']);

    await act(async () => document.querySelector<HTMLElement>('.react-flow__pane')!.click());
    expect(rowNames(true)).toEqual([]);

    await showDetail();
    expect(rowNames(false)).toHaveLength(2);
  });
});
