// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColumnTraceNode } from '../../../src/components/ColumnTraceNode';
import { ColumnHoverProvider } from '../../../src/contexts/ColumnHoverContext';
import { buildColumnTraceView, COLUMN_NODE_HEADER_HEIGHT, COLUMN_ROW_HEIGHT, type ColumnTraceRelation } from '../../../src/engine/columnTraceView';
import { columnUses } from '../../../src/engine/nodeDecoration';
import type { ColumnTransformClass } from '../../../src/engine/shared/bridgeContract';
import { DEFAULT_CONFIG } from '../../../src/engine/types';

let root: ReturnType<typeof createRoot>;
let mount: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const relation = (
  fromNode: string, fromCol: string, transforms: ColumnTransformClass[], extra: Partial<ColumnTraceRelation> = {},
): ColumnTraceRelation => ({ hopNode: 'list', fromNode, fromCol, toNode: 'list', toCol: 'Price', transforms, ...extra });

const relations = [
  relation('master', 'Price', ['pass_through', 'filter'], { note: 'only positive prices' }),
  relation('master', 'Product', ['pass_through']),
  relation('master', 'RegionCode', ['combine'], { note: 'matches the region' }),
  relation('master', 'RegionCode', ['pass_through'], { indirect: true, hopNode: 'load', note: 'copied' }),
  relation('master', 'OrderDate', ['filter', 'combine']),
  relation('master', 'Batch', ['compute'], { indirect: true }),
  relation('region', 'Code', ['combine']),
];
const types = new Map([['regioncode', 'varchar(10)'], ['price', 'money']]);
const view = buildColumnTraceView({
  config: DEFAULT_CONFIG,
  relations,
  objects: new Map(['master', 'list', 'region'].map(id => [id, {
    id, label: id, schema: 'dbo', objectType: 'table', ...(id === 'master' ? { columnTypes: types } : {}),
  }])),
});
const uses = columnUses(relations, id => id);

async function render(id: string) {
  const card = view.nodes.find(node => node.id === id)!;
  const rowUses = Object.fromEntries(card.rows.map(row => [row.name, uses.get(JSON.stringify([id, row.name.toLowerCase()]))]));
  await act(async () => root.render(
    <ReactFlowProvider>
      <ColumnHoverProvider value={{ hoveredPath: null, onColumnHover: () => {}, onColumnSelect: () => {}, pinnedRow: null }}>
        <ColumnTraceNode id={id} data={{ view: card, rowUses }} />
      </ColumnHoverProvider>
    </ReactFlowProvider>,
  ));
  return card;
}

const row = (name: string) => [...mount.querySelectorAll<HTMLElement>('[role="listitem"]')]
  .find(element => element.getAttribute('aria-label')!.includes(`column ${name}`))!;
const symbols = (name: string) => [...row(name).querySelectorAll('[data-transform-class]')]
  .map(element => element.getAttribute('data-transform-class'));
const heading = () => [...mount.querySelectorAll<HTMLElement>('[role="list"] > [aria-hidden]')];

describe('column rows of a trace card', () => {
  it('shows symbols, the name and the type, without the relation words', async () => {
    await render('master');
    expect(row('RegionCode').textContent).toBe('RegionCodevarchar(10)');
    expect(row('RegionCode').getAttribute('aria-label')).toContain('Combine');
  });

  it('puts the join before the filter and names a value class only without either', async () => {
    await render('master');
    expect(['Price', 'Product', 'RegionCode', 'OrderDate', 'Batch'].map(symbols))
      .toEqual([['filter'], [], ['combine'], ['combine', 'filter'], ['compute']]);
  });

  it('keeps the same room for symbols in every row, so all names start on one line', async () => {
    await render('master');
    const rooms = ['Price', 'Product', 'OrderDate'].map(name => (row(name).firstElementChild as HTMLElement).style);
    expect(new Set(rooms.map(style => `${style.width}/${style.flexShrink}`))).toEqual(new Set(['26px/0']));
  });

  it('separates the indirect columns by a solid line and a heading, and sets their names in italics', async () => {
    const card = await render('master');
    expect(heading().map(element => element.textContent)).toEqual(['Indirect']);
    expect(heading()[0].style.borderTop).toContain('solid');
    expect(heading()[0].nextElementSibling).toBe(row('RegionCode'));
    const italic = (name: string) => (row(name).children[1] as HTMLElement).style.fontStyle;
    expect(['Price', 'RegionCode'].map(italic)).toEqual(['', 'italic']);
    const handleTop = (name: string) => parseFloat(mount.querySelector<HTMLElement>(`[data-handleid="source:${name.toLowerCase()}"]`)!.style.top);
    expect(handleTop('Product')).toBe(COLUMN_NODE_HEADER_HEIGHT + 1.5 * COLUMN_ROW_HEIGHT);
    expect(handleTop('RegionCode')).toBe(COLUMN_NODE_HEADER_HEIGHT + 2.5 * COLUMN_ROW_HEIGHT + parseFloat(heading()[0].style.height));
    expect(card.height).toBeGreaterThanOrEqual(handleTop('Batch') + COLUMN_ROW_HEIGHT / 2);
  });

  it('heads a card of indirect columns only, and no card without one', async () => {
    await render('region');
    expect(heading().map(element => [element.textContent, element.style.borderTop])).toEqual([['Indirect', '']]);
    await render('list');
    expect(heading()).toEqual([]);
  });

  it('sets a card of indirect columns only apart, in looks and in words', async () => {
    const card = () => mount.querySelector<HTMLElement>('.ln-node-card')!;
    await render('region');
    expect(card().style.borderStyle).toContain('dashed');
    expect(card().style.backgroundColor).toBe('var(--ln-node-indirect-bg)');
    expect(card().parentElement!.getAttribute('aria-label')).toBe('dbo.region, indirect only');
    for (const id of ['master', 'list']) {
      await render(id);
      expect(card().style.borderStyle).not.toContain('dashed');
      expect(card().style.backgroundColor).toBe('var(--ln-node-bg)');
      expect(card().parentElement!.hasAttribute('aria-label')).toBe(false);
    }
  });

  it('shows everything about the column on hover: relations, steps and notes', async () => {
    await render('master');
    const hover = async (name: string) => {
      await act(async () => row(name).focus());
      return document.querySelector('[role="tooltip"]')?.textContent;
    };
    const region = 'RegionCode · varchar(10)\nIndirect: Pass through · Combine\nlist: matches the region\nload: copied';
    expect(await hover('RegionCode')).toBe(region);
    expect(row('RegionCode').getAttribute('aria-description')).toBe(region);
    expect(await hover('Price')).toBe('Price · money\nDirect: Pass through\nIndirect: Filter\nlist: only positive prices');
    expect(await hover('OrderDate')).toBe('OrderDate\nIndirect: Combine · Filter\nlist: Combine · Filter');
  });
});
