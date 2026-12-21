import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AiBadgeToolbar, AiNoteToolbar, parseSectionBadge } from '../../../src/components/AiNodeAnnotations';
import { readFileSync } from 'node:fs';

describe('AI node annotations', () => {
  it('renders the section number and label text visibly in the badge, with the full label as accessible name', () => {
    const html = renderToStaticMarkup(<AiBadgeToolbar text="2 Revenue sources" />);
    expect(html).toContain('>2 Revenue sources</div>');
    expect(html).toContain('aria-label="2 Revenue sources"');
  });

  it('keeps the full label in the accessible name and truncates a long label by CSS only', () => {
    const label = `3 ${'Very long section label '.repeat(8).trim()}`;
    const html = renderToStaticMarkup(<AiBadgeToolbar text={label} />);
    expect(html).toContain(`>${label}</div>`);
    expect(html).toContain(`aria-label="${label}"`);
    const css = readFileSync('src/index.css', 'utf8');
    const rule = /\.ln-ai-badge \{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(rule).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule).toMatch(/overflow:\s*hidden/);
    expect(rule).toMatch(/white-space:\s*nowrap/);
  });

  it('shows a badge text that is not "N label" unchanged', () => {
    expect(parseSectionBadge('Orphan')).toBeNull();
    expect(renderToStaticMarkup(<AiBadgeToolbar text="Orphan" />)).toContain('>Orphan</div>');
  });

  it('keeps the focus emphasis class on the badge', () => {
    expect(renderToStaticMarkup(<AiBadgeToolbar text="1 Intake" emphasis="dim" />)).toContain('ln-ai-badge ln-ai-badge-dim');
  });

  it('renders the first line of the note below the node', () => {
    const html = renderToStaticMarkup(<AiNoteToolbar text={'Loads daily\nsecond line'} />);
    expect(html).toContain('>Loads daily</div>');
    expect(html).not.toContain('second line');
  });
});
