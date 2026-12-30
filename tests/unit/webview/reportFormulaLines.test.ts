// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { renderAiMarkdown } from '../../../src/components/markdown/renderAiMarkdown';

function render(source: string, sectionIds = true): HTMLElement {
  const view = document.createElement('article');
  view.innerHTML = renderAiMarkdown(source, { sectionIds });
  return view;
}

it.each([
  String.raw`$\mathrm{OrderQty} = \mathrm{COALESCE}(r.\mathrm{RawQty},\,0)$`,
  '`OrderQty = COALESCE(r.RawQty, 0)`',
])('separates the trailing assignment from the words introducing it in a list', formula => {
  const source = '- `LATEST` (default) and `FIRST` keep one survivor per (`RegionCode`, `OrderDate`, `RawQty`) — the newest or oldest `ImportedAt` — and create ' + formula + '.';
  const report = render(source);
  const line = report.querySelector('li > .ln-report-formula-line');
  expect(line?.previousSibling?.textContent).toContain('and create');
  expect(line?.lastChild?.textContent).toBe('.');
  expect(line?.querySelector('code, math')).not.toBeNull();
  expect(report.textContent).toBe(render(source, false).textContent);
  expect(render(source, false).querySelector('.ln-report-formula-line')).toBeNull();
});

it('keeps joined equations, punctuation and continuation in reading order', () => {
  const source = 'Both strategies derive $Q = f(x)$ and $A = f(y)$, and keep the chosen date.';
  const report = render(source);
  const lines = report.querySelectorAll('p > .ln-report-formula-line');
  expect(lines).toHaveLength(2);
  expect(lines[1]?.firstChild?.textContent).toBe(' and ');
  expect(lines[1]?.lastChild?.textContent).toBe(',');
  expect(lines[1]?.nextSibling?.textContent).toContain('and keep the chosen date.');
  expect(report.textContent).toBe(render(source, false).textContent);
});

it('leaves identifiers, comparisons, conditions, standalone math, tables and SQL in their own formats', () => {
  const source = [
    'Creates `CustomerId`. Check `Q = COALESCE(x, 0)` if $Q = f(x)$. The flag sets `Q >= 0`. Exclude rows when: $Q = 0$. Rows are retained when: $Q = f(x)$. Reject when: `Q = COALESCE(x, 0)`.',
    '| Condition | Result |\n|---|---|\n| source | creates $Q = f(x)$ |',
    'Creates\n\n$$\nQ = f(x)\n$$',
    '```sql\nSELECT Q = COALESCE(x, 0)\n```',
  ].join('\n\n');
  expect(render(source).querySelector('.ln-report-formula-line')).toBeNull();
  expect(render(source).querySelector('table math')).not.toBeNull();
  expect(render(source).querySelector('pre code')?.textContent).toBe('SELECT Q = COALESCE(x, 0)');
});

it.each(['do not set `IsValid = 0` here', 'sets `UnitPrice = 0` and a warning', "sets $Status = 'closed'$ at the end", 'sets `Rate = -0.5`.', 'sets `Name = NULL`.'])('keeps a constant in its sentence: %s', words => {
  expect(render(`The step ${words}`).querySelector('.ln-report-formula-line')).toBeNull();
});

it('sets the aggregated result on a separate line after the grouping key', () => {
  const view = render('- `SUM` adds all rows of a (`RegionCode`, `OrderDate`) pair: $Q = \\sum_i q_i$.\n- ⚠️ The age guard is evaluated first.');
  expect(view.querySelector('.ln-report-formula-line math')).not.toBeNull();
  expect(view.querySelector('.ln-report-formula-line')?.lastChild?.textContent).toBe('.');
  expect(view.querySelector('.ln-ai-report-warning')?.textContent).toContain('age guard');
});
