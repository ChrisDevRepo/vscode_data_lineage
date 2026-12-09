import { getThemeKind } from '../utils/themeKind';

/** Maps the host theme kind of the webview body to a built-in Monaco theme. */
export function getMonacoTheme(): string {
  const kind = getThemeKind();
  if (kind === 'vscode-high-contrast') return 'hc-black';
  if (kind === 'vscode-high-contrast-light') return 'hc-light';
  if (kind === 'vscode-dark') return 'vs-dark';
  return 'vs';
}
