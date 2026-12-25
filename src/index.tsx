import './index.css';
import './host-vscode/webview/theme.css';
import { z } from 'zod';
import { mountWebview } from './webview/mountWebview';
import { createVsCodeTransport } from './host-vscode/webview/transport';
import { mirrorVsCodeTheme } from './host-vscode/webview/themeAttributes';
import { vscodeSettingName } from './host-vscode/settingName';

z.config({ jitless: true });

// VS Code adapter wiring. The mountWebview call below is the shared bootstrap.
const host = createVsCodeTransport();
// Never stopped: the webview lives as long as the page.
mirrorVsCodeTheme();

const root = document.getElementById('root');
if (!root) {
  throw new Error('Root element not found!');
}

void mountWebview(root, {
  host,
  detail: window.__DETAIL_MODE__ === true,
  chatEnabled: window.AI_CHAT_ENABLED,
  autoVisualize: document.body.dataset.autoVisualize === 'true',
  logoUri: window.LOGO_URI,
  settingsName: 'VS Code settings',
  settingName: vscodeSettingName,
  reportAction: { label: 'Open in editor' },
  loadHelpContent: async () => (await import('./host-vscode/webview/help'))
    .createHelpContent(host, window.LOGO_URI, window.AI_CHAT_ENABLED === true),
});
