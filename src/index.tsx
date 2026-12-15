import './index.css';
import './host-vscode/webview/theme.css';
import { z } from 'zod';
import { mountWebview } from './webview/mountWebview';
import { createVsCodeTransport } from './host-vscode/webview/transport';
import { mirrorVsCodeTheme } from './host-vscode/webview/themeAttributes';
import { vscodeSettingName } from './host-vscode/settingName';

z.config({ jitless: true });

// The VS Code adapter: its transport, theme mapping and Help content. Everything else is the
// shared bootstrap.
const host = createVsCodeTransport();
// The webview lives as long as the page, so the mirror is never stopped.
mirrorVsCodeTheme();

const root = document.getElementById('root');
if (!root) {
  throw new Error('Root element not found!');
}

void mountWebview(root, {
  host,
  detail: window.__DETAIL_MODE__ === true,
  chatEnabled: window.AI_CHAT_ENABLED,
  logoUri: window.LOGO_URI,
  settingsName: 'VS Code settings',
  settingName: vscodeSettingName,
  loadHelpContent: async () => (await import('./host-vscode/webview/help'))
    .createHelpContent(host, window.LOGO_URI, window.AI_CHAT_ENABLED === true),
});
