// @vitest-environment jsdom
/**
 * The VS Code webview adapter mirrors `data-vscode-theme-kind` and `body.vscode-reduce-motion` to
 * the neutral attributes core reads.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mirrorVsCodeTheme } from '../../../src/host-vscode/webview/themeAttributes';

const VSCODE_KINDS: Record<string, string> = {
  'vscode-light': 'light',
  'vscode-dark': 'dark',
  'vscode-high-contrast-light': 'contrast-light',
  'vscode-high-contrast': 'contrast-dark',
};

afterEach(() => {
  for (const name of ['data-ln-theme', 'data-ln-reduce-motion', 'data-vscode-theme-kind']) document.body.removeAttribute(name);
  document.body.className = '';
});

describe('VS Code theme adapter', () => {
  it.each(Object.entries(VSCODE_KINDS))('maps %s to data-ln-theme %s before it returns, and follows a live change', async (kind, theme) => {
    document.body.setAttribute('data-vscode-theme-kind', 'vscode-light');
    const stop = mirrorVsCodeTheme();
    expect(document.body.getAttribute('data-ln-theme')).toBe('light');
    document.body.setAttribute('data-vscode-theme-kind', kind);
    await Promise.resolve();
    expect(document.body.getAttribute('data-ln-theme')).toBe(theme);
    stop();
    document.body.setAttribute('data-vscode-theme-kind', 'vscode-light');
    await Promise.resolve();
    expect(document.body.getAttribute('data-ln-theme')).toBe(theme);
  });

  it('mirrors the vscode-reduce-motion class to data-ln-reduce-motion, live', async () => {
    document.body.classList.add('vscode-reduce-motion');
    const stop = mirrorVsCodeTheme();
    expect(document.body.hasAttribute('data-ln-reduce-motion')).toBe(true);
    document.body.classList.remove('vscode-reduce-motion');
    await Promise.resolve();
    expect(document.body.hasAttribute('data-ln-reduce-motion')).toBe(false);
    stop();
  });

  it('leaves the neutral attribute unset when VS Code names no theme kind', () => {
    const stop = mirrorVsCodeTheme();
    expect(document.body.hasAttribute('data-ln-theme')).toBe(false);
    stop();
  });

  it('writes data-ln-theme only when its value changes, so a body class change does not refire theme readers', async () => {
    document.body.setAttribute('data-vscode-theme-kind', 'vscode-dark');
    const stop = mirrorVsCodeTheme();
    const write = vi.spyOn(document.body, 'setAttribute');
    document.body.classList.add('unrelated');
    await Promise.resolve();
    expect(write).not.toHaveBeenCalledWith('data-ln-theme', expect.anything());
    write.mockRestore();
    stop();
  });
});
