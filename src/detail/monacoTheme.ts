import { getThemeKind } from '../utils/themeKind';

/** Maps the host theme of the webview body to a built-in Monaco theme. */
export function getMonacoTheme(): string {
  const kind = getThemeKind();
  if (kind === 'contrast-dark') return 'hc-black';
  if (kind === 'contrast-light') return 'hc-light';
  if (kind === 'dark') return 'vs-dark';
  return 'vs';
}
