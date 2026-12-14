import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import './index.css';
import './host-vscode/webview/theme.css';
import { getHost, setHost } from './contexts/HostContext';
import { errorMessage } from './utils/errorMessage';
import { webLog } from './utils/webLog';
import { createVsCodeTransport } from './host-vscode/webview/transport';
import { mirrorVsCodeTheme } from './host-vscode/webview/themeAttributes';

z.config({ jitless: true });

// The one place the host transport is chosen; other modules use `getHost` or `useHost`.
setHost(createVsCodeTransport());
// The webview lives as long as the page, so the mirror is never stopped.
mirrorVsCodeTheme();

const root = document.getElementById('root');
if (!root) {
  throw new Error('Root element not found!');
}

/**
 * Reports a failed bootstrap chunk load and leaves a visible message in place of the panel. The
 * dynamic imports carry the ErrorBoundary and, in detail mode, the global `unhandledrejection`
 * listener, so a chunk that fails to load has no other reporter: the panel would be blank and
 * nothing would reach the Output channel; the in-page message stays the visible surface.
 *
 * @param surface - Which webview failed, labelling the Output-channel record.
 * @param mount - Element whose content the failure message replaces.
 * @param error - The rejection value from the import chain.
 */
function reportBootstrapFailure(surface: 'detail' | 'panel', mount: HTMLElement, error: unknown): void {
  const message = errorMessage(error);
  getHost().post({
    type: 'error',
    source: 'window-error',
    error: `${surface} webview failed to load: ${message}`,
    stack: error instanceof Error ? error.stack : undefined,
    timestamp: Date.now(),
  });
  // textContent, never innerHTML: `message` is provider/runtime text and must not be parsed as
  // markup.
  mount.textContent = 'Data Lineage could not load this view. Reload the window; if it persists, reinstall the extension.';
  mount.style.setProperty('padding', '12px');
  mount.style.setProperty('font-size', '12px');
  mount.style.setProperty('color', 'var(--ln-error-text)');
}

if ((window as unknown as { __DETAIL_MODE__?: boolean }).__DETAIL_MODE__) {
  Promise.all([
    import('./detail/DetailApp'),
    import('./components/ErrorBoundary'),
  ]).then(([{ DetailApp }, { ErrorBoundary }]) => {
    createRoot(root).render(
      <ErrorBoundary
        onError={() => {
          // ErrorBoundary.componentDidCatch already posts the `error` message, which the host
          // answers with the one error toast; a second toast here would show the crash twice. The
          // 800 ms delay lets the fallback render before disposal.
          setTimeout(() => getHost().post({ type: 'close-detail' }), 800);
        }}
        fallback={
          <div className="px-4 py-3 text-xs" style={{ color: 'var(--ln-fg-description)' }}>
            Detail panel encountered an error — closing…
          </div>
        }
      >
        <DetailApp captureWindowErrors />
      </ErrorBoundary>
    );
  }).catch(err => reportBootstrapFailure('detail', root, err));
} else {
    // Global error handlers — surface silent failures in Debug Console + outputChannel
    window.addEventListener('unhandledrejection', (event) => {
      const isErr = event.reason instanceof Error;
      const msg = isErr ? event.reason.message : String(event.reason);
      const stack = isErr ? event.reason.stack : undefined;
      getHost().post({
        type: 'error',
        source: 'unhandled-rejection',
        error: msg,
        stack,
        timestamp: Date.now(),
      });
    });

    window.addEventListener('error', (event) => {
      // A browser notice with nothing thrown behind it goes to the log, not a toast the user cannot
      // act on.
      if (!(event.error instanceof Error)) {
        webLog('Bridge', 'debug', `Window notice: ${event.message}`);
        return;
      }
      getHost().post({
        type: 'error',
        source: 'window-error',
        error: event.message,
        stack: event.error.stack,
        timestamp: Date.now(),
      });
    });

    Promise.all([
    import('./components/App'),
    import('./components/ErrorBoundary'),
    import('./host-vscode/webview/help'),
  ]).then(([{ App }, { ErrorBoundary }, { createHelpContent }]) => {
    createRoot(root).render(
      <ErrorBoundary
        onError={() => {
          // ErrorBoundary emits the error toast and Output log; this handler only auto-reopens the
          // panel, after an 800 ms delay so the fallback renders before the panel is recycled.
          setTimeout(() => getHost().post({ type: 'reload' }), 800);
        }}
        fallback={
          <div className="px-4 py-3 text-xs" style={{ color: 'var(--ln-fg-description)' }}>
            App encountered an error — recovering…
          </div>
        }
      >
        <App chatEnabled={window.AI_CHAT_ENABLED} helpContent={createHelpContent(getHost())} />
      </ErrorBoundary>
    );
  }).catch(err => reportBootstrapFailure('panel', root, err));
}
