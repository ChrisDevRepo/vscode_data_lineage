import type { editor } from 'monaco-editor';
import { getThemeKind } from '../utils/themeKind';

/** Monaco's built-in SQL operators have insufficient contrast on light editor backgrounds. */
function sqlTheme(base: editor.BuiltinTheme, foreground: string): editor.IStandaloneThemeData {
  return { base, inherit: true, colors: {}, rules: [{ token: 'operator.sql', foreground }] };
}

export const sqlThemes = {
  vs: sqlTheme('vs', '455970'),
  'vs-dark': sqlTheme('vs-dark', 'B9D2EA'),
  'hc-light': sqlTheme('hc-light', '000000'),
  'hc-black': sqlTheme('hc-black', 'FFFFFF'),
};

/** Selects the editor base that matches the host theme. */
export function getMonacoTheme(): editor.BuiltinTheme {
  const kind = getThemeKind();
  if (kind === 'contrast-dark') return 'hc-black';
  if (kind === 'contrast-light') return 'hc-light';
  if (kind === 'dark') return 'vs-dark';
  return 'vs';
}
