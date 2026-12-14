/**
 * Body attribute a host sets to the active theme: `light`, `dark`, `contrast-light` or
 * `contrast-dark`. Core reads the theme only through this file; the VS Code adapter in
 * `src/host-vscode/webview/themeAttributes.ts` maps its attributes to it, and another host sets it
 * directly.
 */
const THEME_ATTRIBUTE = 'data-ln-theme';

/** The host's current theme, or `''` when it sets none (read as light). */
export function getThemeKind(): string {
  if (typeof document === 'undefined' || !document.body) return '';
  return document.body.getAttribute(THEME_ATTRIBUTE) ?? '';
}

/** True for a dark or high-contrast dark theme. */
export function isDarkTheme(): boolean {
  const kind = getThemeKind();
  return kind === 'dark' || kind === 'contrast-dark';
}

/** True for a high-contrast theme, light or dark. */
export function isHighContrastTheme(): boolean {
  return getThemeKind().startsWith('contrast-');
}

/** Calls `callback` whenever the theme changes; returns the stop function. */
export function onThemeKindChange(callback: () => void): () => void {
  const observer = new MutationObserver(callback);
  observer.observe(document.body, { attributes: true, attributeFilter: [THEME_ATTRIBUTE] });
  return () => observer.disconnect();
}
