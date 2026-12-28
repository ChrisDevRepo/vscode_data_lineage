import { randomBytes } from 'crypto';
import { Uri, type Webview } from 'vscode';
import { buildWebviewCsp } from './cspBuilder';

/**
 * Root HTML of a webview: container, strict CSP and a bootloader fallback that shows if React has
 * not mounted and cleared the root element within 3 seconds.
 *
 * @param title - The document title.
 * @param failTitle - Heading of the bootloader fallback.
 * @param bodyAttrs - Extra attributes for `<body>`, with a leading space.
 * @param globals - Script statements run before the bundle loads.
 */
export function webviewHtml(
  webview: Webview,
  extensionUri: Uri,
  { title, failTitle, bodyAttrs, globals }: { title: string; failTitle: string; bodyAttrs: string; globals: string },
): string {
  const stylesUri = webview.asWebviewUri(Uri.joinPath(extensionUri, 'dist', 'assets', 'index.css'));
  const scriptUri = webview.asWebviewUri(Uri.joinPath(extensionUri, 'dist', 'assets', 'index.js'));
  // A fresh 128-bit nonce per page lets only the extension's own scripts run under the CSP.
  const nonce = randomBytes(16).toString('hex');
  const csp = buildWebviewCsp({ nonce, cspSource: webview.cspSource });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" type="text/css" href="${stylesUri}">
  <title>${title}</title>
</head>
<body class="vscode-body"${bodyAttrs}>
  <div id="root">
    <div id="bootloader-fallback" style="display: none; padding: 2rem; color: var(--vscode-errorForeground); font-family: var(--vscode-font-family);">
      <h2>${failTitle}</h2>
      <p>The extension's user interface encountered a fatal error during initialization.</p>
      <p>Please open the <b>Developer: Toggle Developer Tools</b> command from the Command Palette to view the exact error.</p>
    </div>
  </div>
  <script nonce="${nonce}">
    ${globals}
    setTimeout(() => {
      const fallback = document.getElementById('bootloader-fallback');
      if (fallback) fallback.style.display = 'block';
    }, 3000);
  </script>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
