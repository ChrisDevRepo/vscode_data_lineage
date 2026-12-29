// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderAiMarkdown } from '../../../src/components/markdown/renderAiMarkdown';

describe('report warning blocks', () => {
  it('marks a standalone warning and a warning list item while preserving their text and inline content', () => {
    const report = document.createElement('div');
    report.innerHTML = renderAiMarkdown([
      '⚠️ **Unmatched rows drop.**',
      '- **⚠️** Repeating `INSERT` adds a second row.\n- Keep an ordinary mention of ⚠️ in prose.',
      '`⚠️` is part of this example.',
      '```sql\n-- ⚠️ Check the predicate\n```',
    ].join('\n\n'));
    const warnings = [...report.querySelectorAll('.ln-ai-report-warning')];
    expect(warnings.map(warning => [warning.tagName, warning.textContent])).toEqual([
      ['P', '⚠️ Unmatched rows drop.'], ['LI', '⚠️ Repeating INSERT adds a second row.'],
    ]);
    expect(warnings[0]?.querySelector('strong')?.textContent).toBe('Unmatched rows drop.');
    expect(warnings[1]?.querySelector('code')?.textContent).toBe('INSERT');
    expect(report.querySelector('pre code')?.textContent).toBe('-- ⚠️ Check the predicate');
  });
  it('keeps task checkboxes and nested lists from the standard list renderer', () => {
    const report = document.createElement('div');
    report.innerHTML = renderAiMarkdown('- [x] ⚠️ Checked task\n- ⚠️ Parent warning\n  - Supporting detail');
    const [task, warning] = report.querySelectorAll('ul > li');
    expect(task?.matches('.ln-ai-report-warning')).toBe(false);
    expect(task?.querySelector('input:checked:disabled')).not.toBeNull();
    expect(warning?.matches('.ln-ai-report-warning')).toBe(true);
    expect(warning?.querySelector('ul > li')?.textContent).toBe('Supporting detail');
  });

});
