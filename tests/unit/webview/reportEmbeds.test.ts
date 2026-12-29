// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { withoutEmbeds } from '../../../src/components/markdown/renderAiMarkdown';
import { AI_REPORT_MARKDOWN_MAX_CHARS } from '../../../src/engine/shared/bridgeContract';

describe('withoutEmbeds', () => {
  it.each([
    ['an image', 'a ![x](https://h/p.png?d=1) b', 'a &#33;[x](https://h/p.png?d=1) b'],
    ['a reference image', '![x][r]\n\n[r]: https://h/p.png', '&#33;[x][r]\n\n[r]: https://h/p.png'],
    ['an image in a table', '| a |\n|---|\n| ![x](https://h/p.png) |', '| a |\n|---|\n| &#33;[x](https://h/p.png) |'],
    ['an inline tag', 'a <img src="https://h/p.png"> b', 'a &lt;img src="https://h/p.png"> b'],
    ['a block with a nested tag', '<div>\n<img src="https://h/p.png">\n</div>', '&lt;div>\n&lt;img src="https://h/p.png">\n&lt;/div>'],
    ['an image in a list', '- ![x](https://h/p.png)\n- b', '- &#33;[x](https://h/p.png)\n- b'],
    ['a tag in a quote', '> <img src="https://h/p.png">\n> b', '> &lt;img src="https://h/p.png">\n> b'],
    ['a tag behind an escaped backtick', '\\`<img src=https://h/p.png>`', '\\`&lt;img src=https://h/p.png>`'],
  ])('makes %s plain text', (_name, markdown, expected) => {
    expect(withoutEmbeds(markdown)).toBe(expected);
  });

  it('keeps links, object lines and code', () => {
    const markdown = '<small>Objects: [T](#focus-node:x)</small>\n\n[docs](https://h/)\n\n```sql\nSELECT a FROM t WHERE a <b -- <img>\n```\n\na < b';
    expect(withoutEmbeds(markdown)).toBe(markdown);
  });

  it('folds the CT preface for the editor and keeps the following article outside it', () => {
    const table = '| Output | Source | Role |\n| --- | --- | --- |\n| `T.a` | `S.b` | `compute` |\n|  | `S.c` | `compute` |';
    const article = '## 1 How the amount is calculated\n\nBody.';
    const markdown = ['# Result', 'Answer.', '## Column Chain', table, article].join('\n\n');
    expect(withoutEmbeds(markdown)).toBe([
      '# Result', 'Answer.', '<details><summary>Column evidence: 1 output, 2 links</summary>',
      table, '</details>', article,
    ].join('\n\n'));
  });

  it('leaves ordinary headings and tables intact and never promotes authored HTML to a disclosure', () => {
    const markdown = '## Column Chain\n\n| Input | Meaning |\n| --- | --- |\n| Units | Ordered |\n\n<details open><summary>Read</summary>\n\n![x](https://h/p.png)\n\n</details>';
    expect(withoutEmbeds(markdown)).toBe(markdown.replaceAll('<', '&lt;').replace('![', '&#33;['));
  });

  it('neutralizes embeds and stray closing tags even inside the evidence table', () => {
    const markdown = '## Column Chain\n\n| Output | Source | Role |\n| --- | --- | --- |\n| T | </details><img src=x> | ![x](https://h/p.png) |';
    const exported = withoutEmbeds(markdown);
    expect(exported).toContain('| T | &lt;/details>&lt;img src=x> | &#33;[x](https://h/p.png) |');
    expect(exported.match(/<\/details>/g)).toHaveLength(1);
  });

  it('keeps an exportable report intact when a disclosure would exceed the host limit', () => {
    const markdown = '## Column Chain\n\n| Output | Source | Role |\n| --- | --- | --- |\n| T | S | |\n\n## 1 Result\n\n'.padEnd(AI_REPORT_MARKDOWN_MAX_CHARS, 'x');
    expect(withoutEmbeds(markdown)).toBe(markdown);
  });
});
