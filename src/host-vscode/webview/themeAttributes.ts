/** VS Code's `data-vscode-theme-kind` values and the neutral `data-ln-theme` each one means. */
const NEUTRAL_THEME: Record<string, string> = {
  'vscode-light': 'light',
  'vscode-dark': 'dark',
  'vscode-high-contrast-light': 'contrast-light',
  'vscode-high-contrast': 'contrast-dark',
};

/**
 * Mirrors the VS Code webview body (`data-vscode-theme-kind`, class `vscode-reduce-motion`) to
 * the neutral attributes core reads (`data-ln-theme`, `data-ln-reduce-motion`). Applies once
 * before it returns, so the first render sees the theme, then follows every change; returns the
 * stop function.
 */
export function mirrorVsCodeTheme(body: HTMLElement = document.body): () => void {
  const apply = (): void => {
    const theme = NEUTRAL_THEME[body.getAttribute('data-vscode-theme-kind') ?? ''];
    if (!theme) body.removeAttribute('data-ln-theme');
    else if (body.getAttribute('data-ln-theme') !== theme) body.setAttribute('data-ln-theme', theme);
    body.toggleAttribute('data-ln-reduce-motion', body.classList.contains('vscode-reduce-motion'));
  };
  apply();
  const observer = new MutationObserver(apply);
  observer.observe(body, { attributes: true, attributeFilter: ['data-vscode-theme-kind', 'class'] });
  return () => observer.disconnect();
}
