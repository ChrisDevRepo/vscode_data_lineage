import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * DEF-1244: the collapsed chat tab lies over the right edge of the graph column (the collapsed chat
 * takes no room, FT-932), where the AI report panel docks, so it lay over the panel's controls (its
 * header buttons and its collapsed rail) and the panel could not be expanded or collapsed there; the
 * maximized report was a fixed layer over the tab. jsdom has no layout, so the contract is read from
 * the stylesheet: the host names the strip the tab covers (`--ln-chat-cover`, 0 while the pane is
 * open), the docked report and its rail end at that strip, and no per-panel compensation is needed.
 * The real layout is checked by the GUI host test 37 (tools/gui-chat-host.mjs).
 */
const css = readFileSync('src/index.css', 'utf8');

/** The declaration block of the rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'mu').exec(css)?.[1] ?? '';
}

describe('chat dock layout', () => {
  it('names the strip the collapsed tab covers, and none while the pane is open', () => {
    expect(rule('.ln-chat-dock-host')).toMatch(/--ln-chat-cover:\s*var\(--ln-chat-tab\)/u);
    expect(rule('.ln-chat-dock-host[data-open]')).toMatch(/--ln-chat-cover:\s*0px/u);
  });

  it('gives the collapsed tab the width of that strip', () => {
    expect(rule('.ln-chat-dock-rail')).toMatch(/width:\s*var\(--ln-chat-tab\)/u);
  });

  it('ends the docked report, its rail and the maximized report at the strip', () => {
    expect(rule('.ln-ai-description-anchor')).toMatch(/padding:\s*8px var\(--ln-chat-cover\) 8px 0/u);
    expect(rule('.ln-ai-description-railwrap')).toMatch(/right:\s*var\(--ln-chat-cover\)/u);
    expect(rule('.ln-ai-description-overlay-maximized')).toMatch(/inset:\s*12px calc\(var\(--ln-chat-cover\) \+ 12px\) 12px 12px/u);
  });

  it('keeps the strip on the bottom dock (it inherits the padding) and frees it only on the left dock', () => {
    expect(rule('.ln-ai-description-anchor-bottom')).not.toMatch(/padding/u);
    expect(rule('.ln-ai-description-anchor-left')).toMatch(/padding-right:\s*0/u);
  });

  it('keeps no per-panel compensation for the tab', () => {
    expect(css).not.toMatch(/\.ln-chat-dock-host:not\(\[data-open\]\)\s+\.ln-ai-description/u);
  });
});
