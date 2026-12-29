// @vitest-environment jsdom
/**
 * Core reads the theme and reduced motion only from the neutral body attributes `data-ln-theme`
 * (light | dark | contrast-light | contrast-dark) and `data-ln-reduce-motion`; the VS Code adapter
 * under `src/host-vscode/` maps its own attributes to them. A second host sets the neutral
 * attributes and carries no `vscode-*` name.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getMonacoTheme } from '../../../src/detail/monacoTheme';
import { getExternalNodeColor } from '../../../src/utils/schemaColors';
import { isDarkTheme, onThemeKindChange } from '../../../src/utils/themeKind';

const SRC = join(__dirname, '../../../src');
const CSS = readFileSync(join(SRC, 'index.css'), 'utf8');

const NEUTRAL = [
  { theme: 'light', dark: false, monaco: 'vs' },
  { theme: 'dark', dark: true, monaco: 'vs-dark' },
  { theme: 'contrast-light', dark: false, monaco: 'hc-light' },
  { theme: 'contrast-dark', dark: true, monaco: 'hc-black' },
] as const;

afterEach(() => {
  document.body.removeAttribute('data-ln-theme');
  document.body.removeAttribute('data-ln-reduce-motion');
  document.body.className = '';
});

describe('neutral theme attributes read by core', () => {
  it.each(NEUTRAL)('reads $theme through the helpers, the Monaco theme and the schema colors', ({ theme, dark, monaco }) => {
    document.body.setAttribute('data-ln-theme', theme);
    expect(isDarkTheme()).toBe(dark);
    expect(getMonacoTheme()).toBe(monaco);
    expect(getExternalNodeColor()).toBe(dark ? '#94A3B8' : getExternalNodeColor(true));
  });

  it('treats a body with no theme attribute as light', () => {
    expect(isDarkTheme()).toBe(false);
    expect(getMonacoTheme()).toBe('vs');
  });

  it.each(['contrast-dark', 'contrast-light'])('renders %s with only the body attribute', theme => {
    document.body.dataset.lnTheme = theme;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    const rules = Array.from(sheet.cssRules).filter((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.selectorText.startsWith(':where(:root')
        && document.documentElement.matches(rule.selectorText));
    const value = (key: string) => rules.map(r => r.style.getPropertyValue(`--ln-${key}`)).filter(Boolean).at(-1);
    const dark = theme === 'contrast-dark';
    expect([value('bg'), value('fg')]).toEqual(dark ? ['#000000', '#ffffff'] : ['#ffffff', '#000000']);
    expect(value('edge-color-base')).toBe('var(--ln-contrast-border, var(--ln-fg))');
    expect(value('dim-column-opacity')).toBe('var(--ln-dim-edge-opacity)');
    expect(Number(value('dim-edge-opacity'))).toBeGreaterThanOrEqual(0.8);
    expect(Number(value('dim-edge-opacity'))).toBeLessThan(1);
  });

  it('notifies a subscriber when the neutral attribute changes, and not after it stops', async () => {
    let calls = 0;
    const stop = onThemeKindChange(() => { calls += 1; });
    document.body.setAttribute('data-ln-theme', 'dark');
    await Promise.resolve();
    expect(calls).toBe(1);
    stop();
    document.body.setAttribute('data-ln-theme', 'light');
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it.each(NEUTRAL)('the Tailwind dark variant matches under $theme only when it is dark', ({ theme, dark }) => {
    const variant = /@custom-variant dark \(&:is\((.*)\)\);/.exec(CSS)?.[1] ?? '';
    const selectors = variant.split(/,\s*(?=body)/);
    document.body.setAttribute('data-ln-theme', theme);
    const inner = document.createElement('div');
    document.body.append(inner);
    expect(selectors.some((selector) => inner.matches(selector))).toBe(dark);
    inner.remove();
  });

  it('drops transitions under data-ln-reduce-motion and under prefers-reduced-motion', () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    const reduced = (rules: CSSRuleList, element: Element, property = 'transition', value = 'none') =>
      Array.from(rules).some(rule => rule instanceof CSSStyleRule && rule.style.getPropertyValue(property) === value
        && rule.style.getPropertyPriority(property) === 'important' && element.matches(rule.selectorText));
    const root = document.createElement('div'), inner = document.createElement('div'), outside = document.createElement('div');
    const popup = document.createElement('div');
    root.className = 'ln-root';
    root.append(inner);
    popup.dataset.slot = 'model-selector-content';
    document.body.append(root, outside, popup);
    try {
      document.body.setAttribute('data-ln-reduce-motion', '');
      expect(reduced(sheet.cssRules, inner)).toBe(true);
      expect(reduced(sheet.cssRules, outside)).toBe(false);
      expect(reduced(sheet.cssRules, popup)).toBe(true);
      expect(reduced(sheet.cssRules, popup, 'animation-duration', '0.01ms')).toBe(true);
      document.body.removeAttribute('data-ln-reduce-motion');
      expect(reduced(sheet.cssRules, inner)).toBe(false);
      const media = Array.from(sheet.cssRules).filter((rule): rule is CSSMediaRule =>
        rule instanceof CSSMediaRule && rule.conditionText === '(prefers-reduced-motion: reduce)');
      expect(media.some(rule => reduced(rule.cssRules, inner))).toBe(true);
      expect(media.some(rule => reduced(rule.cssRules, outside))).toBe(false);
      expect(media.some(rule => reduced(rule.cssRules, popup))).toBe(true);
      expect(media.some(rule => reduced(rule.cssRules, popup, 'animation-duration', '0.01ms'))).toBe(true);
    } finally {
      root.remove();
      outside.remove();
      popup.remove();
    }
  });

  it.each(['ln-ai-description-overlay', 'react-flow__minimap', 'ln-tooltip', 'ln-popover', 'ln-btn-secondary', 'ln-dropdown'])(
    'core draws a contrast border on .%s under the contrast themes only',
    (cls) => {
      const selectors = [...CSS.matchAll(/^(body\[data-ln-theme\^="contrast-"\][^{]*)\{/gm)]
        .flatMap((rule) => rule[1].split(/,\s*(?=body)/))
        .map((selector) => selector.trim().replace(':hover:not(:disabled)', ''));
      const inner = document.createElement('div');
      inner.className = cls;
      document.body.append(inner);
      const drawn = (theme: string) => {
        document.body.setAttribute('data-ln-theme', theme);
        return selectors.some((selector) => inner.matches(selector));
      };
      expect([drawn('contrast-dark'), drawn('contrast-light'), drawn('dark'), drawn('light')])
        .toEqual([true, true, false, false]);
      inner.remove();
    },
  );

  it('declares every theme token on the root with zero specificity, so a host :root rule wins', () => {
    const tokenRules = [...CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{[^{}]*?(?<![\w(-])--ln-[a-z0-9-]+\s*:/g)]
      .map((rule) => rule[1].trim())
      .filter((selector) => /:root|body|data-ln-theme/.test(selector));
    const themed = NEUTRAL.map(({ theme }) => `:where(:root:has(> body[data-ln-theme="${theme}"]))`);
    const contrast = ':where(:root:has(> body[data-ln-theme^="contrast-"]))';
    expect([...new Set(tokenRules)].sort()).toEqual([':where(:root)', contrast, ...themed].sort());
    const hostCss = readFileSync(join(SRC, 'host-vscode/webview/theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect([...hostCss.matchAll(/([^{};]+)\{[^{}]*?(?<![\w(-])--ln-/g)].map((rule) => rule[1].trim())).toEqual([':root']);
  });

  it('gives every icon the colour of its parent under forced colours', () => {
    const rule = /@media \(forced-colors: active\) \{\s*([^{}]+)\{\s*color: inherit !important;/.exec(CSS)?.[1].trim();
    expect(rule).toBe(':where(.ln-root, [data-floating-ui-portal], body:has(.ln-root) [data-slot$="-content"]) svg');
  });

  it('uses the system canvas text for graph lines and selection under forced colours', () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    const forced = Array.from(sheet.cssRules).filter((rule): rule is CSSMediaRule =>
      rule instanceof CSSMediaRule && rule.conditionText === '(forced-colors: active)');
    const canvas = forced.flatMap(rule => Array.from(rule.cssRules)).find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.selectorText === '.ln-root .react-flow');
    for (const token of ['edge-color-base', 'edge-color', 'focus-border']) {
      expect(canvas?.style.getPropertyValue(`--ln-${token}`)).toBe('CanvasText');
    }
  });

  it('converts the numeric base width to pixels before adding selection and focus widths', () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    const widths = Array.from(sheet.cssRules).filter((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.selectorText.endsWith('.react-flow__edge-path'))
      .map(rule => rule.style.getPropertyValue('stroke-width')).filter(width => width.startsWith('max('));
    expect(widths).toHaveLength(2);
    for (const width of widths) expect(width).toContain('var(--ln-edge-w, 1.2) * 1px');
  });

  it.each(['chat', 'report'])('lets hosts theme %s code independently of input fields', view => {
    const style = document.createElement('style');
    style.textContent = CSS.replace(/^@import .*$/gm, '');
    const sample = document.createElement('div');
    if (view === 'report') sample.className = 'ln-ai-description-body';
    sample.innerHTML = '<div class="ln-ai-description-md"><code>x</code>' +
      '<pre><code class="language-sql">SELECT 1</code></pre></div><input class="ln-input">';
    const fills = () => Array.from(sample.querySelectorAll('code, pre, input'),
      element => getComputedStyle(element).backgroundColor);
    sample.style.setProperty('--ln-input-bg', '#334455');
    document.body.append(style, sample);
    try {
      const input = 'rgb(51, 68, 85)', clear = 'rgba(0, 0, 0, 0)';
      expect(fills()).toEqual([view === 'report' ? clear : input, input, clear, input]);
      style.textContent += ':root { --ln-code-bg: #112233; }';
      expect(fills()).toEqual(['rgb(17, 34, 51)', 'rgb(17, 34, 51)', clear, input]);
    } finally {
      style.remove();
      sample.remove();
    }
  });

  it('keeps every vscode theme attribute and class out of src outside src/host-vscode', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (relative(SRC, path) !== 'host-vscode') walk(path);
        } else if (/data-vscode-theme-kind|vscode-reduce-motion|'vscode-(dark|light|high-contrast)/.test(readFileSync(path, 'utf8'))) {
          offenders.push(relative(SRC, path));
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});
