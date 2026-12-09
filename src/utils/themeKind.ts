/** Body attribute the host sets to the active theme kind (`vscode-dark`, `vscode-light`, ...). */
const THEME_KIND_ATTRIBUTE = 'data-vscode-theme-kind';

/** The host's current theme kind, or `''` when it sets none. */
export function getThemeKind(): string {
  return document.body.getAttribute(THEME_KIND_ATTRIBUTE) ?? '';
}

/** Calls `callback` whenever the theme kind changes; returns the stop function. */
export function onThemeKindChange(callback: () => void): () => void {
  const observer = new MutationObserver(callback);
  observer.observe(document.body, { attributes: true, attributeFilter: [THEME_KIND_ATTRIBUTE] });
  return () => observer.disconnect();
}
