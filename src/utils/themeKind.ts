/** Body attribute the host sets to the active theme (`light`, `dark`, `contrast-*`). */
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

/** Calls `callback` whenever the theme changes; returns the stop function. */
export function onThemeKindChange(callback: () => void): () => void {
  const observer = new MutationObserver(callback);
  observer.observe(document.body, { attributes: true, attributeFilter: [THEME_ATTRIBUTE] });
  return () => observer.disconnect();
}
