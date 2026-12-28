// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { withoutEmbeds } from '../../../src/components/markdown/renderAiMarkdown';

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
});
