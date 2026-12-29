// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderAiMarkdown } from '../../../src/components/markdown/renderAiMarkdown';

const sql = '```sql\nSELECT 1;\n```';
const fact = '`SUM` combines **quantities** by date: $Q = S$.';
const warning = '⚠️ Age cutoff uses the original `@MaxAge`.';

function render(markdown: string, chat = false) {
  const view = document.createElement('article');
  view.innerHTML = renderAiMarkdown(markdown, { sectionIds: !chat });
  return view;
}

describe('the simple fact and callout after a report SQL excerpt', () => {
  it.each([false, true])('preserves both findings and their order in a loose or tight pair (%s)', loose => {
    const items = loose ? [warning, fact] : [fact, warning];
    const list = items.map(s => '  - ' + s).join(loose ? '\n\n' : '\n');
    const view = render([sql, list, sql].join('\n\n'));
    expect([...view.children].map(e => e.tagName)).toEqual(['PRE', 'P', 'P', 'PRE']);
    expect([...view.querySelectorAll(':scope > p')].map(e => e.classList.contains('ln-ai-report-warning'))).toEqual(items.map(s => s === warning));
    expect(view.querySelector('p:not(.ln-ai-report-warning) strong')?.textContent).toBe('quantities');
    expect(view.querySelector('p:not(.ln-ai-report-warning) [data-latex]')?.getAttribute('data-latex')).toBe('Q = S');
    expect(view.querySelector('.ln-ai-report-warning code')?.textContent).toBe('@MaxAge');
    expect([...view.querySelectorAll('pre code')].map(e => e.textContent)).toEqual(['SELECT 1;', 'SELECT 1;']);
  });

  it.each([
    ['parallel findings', '- First choice\n- Second choice\n- ' + warning],
    ['nested list', '- First choice\n  - Supporting rule\n- ' + warning],
    ['task', '- [ ] Check age\n- ' + warning],
    ['two paragraphs', '- First paragraph\n\n  Second paragraph\n- ' + warning],
    ['ordered list', '1. First choice\n2. ' + warning],
  ])('keeps the original %s structure', (_name, text) => {
    const view = render(sql + '\n\n' + text);
    expect(view.lastElementChild?.matches('ul, ol')).toBe(true);
  });

  it('keeps an ordinary list outside this SQL context and in chat', () => {
    const list = '- ' + fact + '\n- ' + warning;
    expect(render(list).firstElementChild?.tagName).toBe('UL');
    expect(render(sql + '\n\n' + list, true).lastElementChild?.tagName).toBe('UL');
  });
});
