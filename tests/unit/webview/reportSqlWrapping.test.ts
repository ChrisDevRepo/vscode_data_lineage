// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderAiMarkdown } from '../../../src/components/markdown/renderAiMarkdown';

it('wraps SQL at normal break points only in narrow reports', () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync(join(__dirname, '../../../src/index.css'), 'utf8'));
  const container = [...sheet.cssRules].find((rule): rule is CSSContainerRule =>
    rule instanceof CSSContainerRule && rule.conditionText === 'ln-report (max-width: 600px)');
  const wraps = (element: Element) => [...(container?.cssRules ?? [])].some(rule =>
    rule instanceof CSSStyleRule && element.matches(rule.selectorText)
    && rule.style.whiteSpace === 'pre-wrap' && rule.style.overflowWrap === 'normal');

  const markdown = document.createElement('div');
  markdown.className = 'ln-ai-description-md';
  markdown.innerHTML = renderAiMarkdown('```sql\nSELECT 1;\n```\n\n```text\nKeep this layout.\n```');
  const [sql, plain] = markdown.querySelectorAll('pre');
  expect(wraps(sql!)).toBe(false); // The shared chat renderer.
  const report = document.createElement('div');
  report.className = 'ln-ai-description-body';
  report.append(markdown);
  expect(wraps(sql!)).toBe(true);
  expect(wraps(plain!)).toBe(false);
});

it('sizes the whole report column together and keeps overflow local to its contents', () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync(join(__dirname, '../../../src/index.css'), 'utf8'));
  const container = [...sheet.cssRules].find((rule): rule is CSSContainerRule =>
    rule instanceof CSSContainerRule && rule.conditionText === 'ln-report (min-width: 800px)');
  const report = document.createElement('div');
  report.className = 'ln-ai-description-body';
  report.innerHTML = '<div class="ln-ai-description-md"><p><code>id</code></p><pre></pre>' +
    '<details></details><div class="ln-ai-table-scroll"><table><tr><td>name</td></tr></table></div>' +
    '<p><span class="katex-display"></span></p></div>';
  const column = report.firstElementChild!;
  const sizes = [...(container?.cssRules ?? [])].filter((rule): rule is CSSStyleRule =>
    rule instanceof CSSStyleRule && !!rule.style.getPropertyValue('max-inline-size'));
  expect(sizes.map(rule => column.matches(rule.selectorText))).toEqual([true]);
  expect(sizes[0].style.getPropertyValue('max-inline-size')).toContain('--ln-report-line-length');
  const styles = [...sheet.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
  const css = (selector: string, key: string) => styles.filter(rule => report.querySelector(selector)!.matches(rule.selectorText))
    .map(rule => rule.style.getPropertyValue(key)).filter(Boolean).at(-1);
  expect(css('td', 'overflow-wrap')).toBe('anywhere');
  expect(css('pre', 'overflow-x')).toBe('auto');
  expect(css('.katex-display', 'overflow-x')).toBe('auto');
  expect(parseFloat(css('p code', 'padding-inline')!)).toBeGreaterThan(0);
});
