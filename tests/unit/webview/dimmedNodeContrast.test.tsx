// @vitest-environment jsdom
/**
 * Text on a dimmed node or AI label keeps WCAG 1.4.3 / 1.4.11 contrast: no dim rule applies
 * `opacity` to it or the boxes around it, so text keeps its theme colour.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReactFlowProvider } from '@xyflow/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ColumnTraceNode } from '../../../src/components/ColumnTraceNode';
import { ColumnHoverProvider } from '../../../src/contexts/ColumnHoverContext';

const CSS = readFileSync(join(__dirname, '../../../src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const RULES = [...CSS.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector.trim(), body }))
  .filter(({ selector }) => /ln-(has-selection|node-|ai-)/.test(selector) && !selector.includes('::'));

/** Declarations of every node and AI label rule whose selector matches `element`. */
function declarationsFor(element: Element): string {
  return RULES.filter(({ selector }) => element.matches(selector)).map(({ body }) => body).join('');
}

const OPACITY = /(?<![-\w])opacity\s*:/;

/** A column card with one traced row, as static markup in a detached box. */
function renderColumnCard(dimmed: boolean, hoveredPath: Set<string> | null): HTMLElement {
  const view = {
    id: 'source', label: 'Cost', schema: 'dbo', objectType: 'table', isTransformNode: false,
    rows: [{ name: 'Amount' }], width: 0, height: 0, position: { x: 0, y: 0 },
  };
  const aiHighlight = { color: 'red', glow: 'blue', shadow: 'green', label: 'Intake' };
  const hover = { hoveredPath, pinnedRow: null, onColumnHover: () => {}, onColumnSelect: () => {} };
  const box = document.createElement('div');
  box.innerHTML = renderToStaticMarkup(
    <ReactFlowProvider>
      <ColumnHoverProvider value={hover}>
        <ColumnTraceNode id={view.id} data={{ view, schemaColor: 'gray', dimmed, aiHighlight }} />
      </ColumnHoverProvider>
    </ReactFlowProvider>,
  );
  return box;
}

describe('dimmed node readability', () => {
  it.each([
    ['object view card', '<div class="react-flow ln-has-selection"><div class="react-flow__node"><div class="ln-node-card"><span></span></div></div></div>'],
    ['column view card', '<div class="react-flow"><div class="react-flow__node"><div class="ln-node-dimmed"><div class="ln-node-card"><span></span></div></div></div></div>'],
    ['AI label out of focus', '<div class="react-flow__node"><div class="ln-ai-badge ln-ai-badge-dim"><span></span></div></div>'],
  ])('%s never fades its text', (_name, html) => {
    document.body.innerHTML = html;
    const matched: string[] = [];
    for (let el = document.querySelector('span'); el; el = el.parentElement) {
      matched.push(declarationsFor(el));
    }
    expect(matched.join('')).not.toMatch(OPACITY);
    expect(matched.join('')).toContain('border-color');
  });

  it.each([
    ['selection', true, null],
    ['column thread', false, new Set(['other'])],
  ] as const)('marks a column card dimmed by the %s without fading it', (_cause, dimmed, path) => {
    const card = renderColumnCard(dimmed, path && new Set(path)).querySelector<HTMLElement>('.ln-node-dimmed')!;
    expect(card).not.toBeNull();
    expect(card.style.getPropertyValue('--ln-node-dim-ring')).toContain('blue');
    expect(card.outerHTML).not.toMatch(/(?<![-\w])opacity:0/);
  });

  it('marks only the rows off the thread', () => {
    const marks = (path: Set<string> | null) =>
      renderColumnCard(false, path).querySelectorAll('[role="listitem"][data-off-thread]').length;
    expect(marks(new Set(['other']))).toBe(1);
    expect(marks(null)).toBe(0);
  });
});
