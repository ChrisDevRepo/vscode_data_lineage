import { createRoot } from 'react-dom/client';
import { HostContext, setHost } from '../contexts/HostContext';
import type { AppProps } from '../components/App';
import type { HelpContent } from '../components/HelpModal';
import { ShortcutContext } from '../hooks/useKeyboardShortcut';
import type { HostTransport } from '../ports';
import { DEFAULT_SHORTCUTS, type AppShortcutId } from '../ui/keyboardShortcuts';
import { errorMessage } from '../utils/errorMessage';
import { webLog } from '../utils/webLog';

/** What a host supplies to the shared webview bootstrap; the rest is core. */
export interface WebviewOptions extends Omit<AppProps, 'helpContent'> {
  /** The transport to the host; every component and the error reporters use it. */
  host: HostTransport;
  /** Mount the object detail view instead of the lineage application. */
  detail?: boolean;
  /** The graph and report bindings the host enables. Omission enables the shared defaults. */
  shortcuts?: ReadonlySet<AppShortcutId>;
  /** Loads the host's Help content for the lineage application. */
  loadHelpContent?: () => Promise<HelpContent>;
}

/**
 * Reports a failed chunk load, which has no other reporter, and leaves a visible message in place.
 *
 * @param host - Transport that receives the error report.
 * @param surface - Which webview failed, labelling the report.
 * @param mount - Element whose content the failure message replaces.
 * @param error - The rejection value from the import chain.
 */
function reportBootstrapFailure(host: HostTransport, surface: 'detail' | 'panel', mount: HTMLElement, error: unknown): void {
  host.post({
    type: 'error',
    source: 'window-error',
    error: `${surface} webview failed to load: ${errorMessage(error)}`,
    stack: error instanceof Error ? error.stack : undefined,
    timestamp: Date.now(),
  });
  // textContent, never innerHTML: the message is provider/runtime text and must not be parsed as
  // markup.
  mount.textContent = 'Data Lineage could not load this view. Reload the window; if it persists, reinstall the extension.';
  mount.style.setProperty('padding', '12px');
  mount.style.setProperty('font-size', '12px');
  mount.style.setProperty('color', 'var(--ln-error-text)');
}

/** Forwards otherwise silent page failures to the host. */
function listenForPageErrors(host: HostTransport): void {
  window.addEventListener('unhandledrejection', (event) => {
    const isErr = event.reason instanceof Error;
    host.post({
      type: 'error',
      source: 'unhandled-rejection',
      error: isErr ? event.reason.message : String(event.reason),
      stack: isErr ? event.reason.stack : undefined,
      timestamp: Date.now(),
    });
  });

  window.addEventListener('error', (event) => {
    // A browser notice with nothing thrown behind it goes to the log, not a toast the user cannot
    // act on.
    if (!(event.error instanceof Error)) {
      webLog('Bridge', 'debug', `Window notice: ${event.message}`, host);
      return;
    }
    host.post({
      type: 'error',
      source: 'window-error',
      error: event.message,
      stack: event.error.stack,
      timestamp: Date.now(),
    });
  });
}

/**
 * The shared webview bootstrap: installs the host transport, mounts the lineage application (or
 * the detail view) in `root` and wires the page-level error reporting and crash recovery. A host
 * calls it once with its own transport and adapter content.
 *
 * @param root - Element to render into.
 * @param options - What the host supplies.
 * @returns Resolves once the first render is committed or the bootstrap failure is shown.
 */
export async function mountWebview(root: HTMLElement, options: WebviewOptions): Promise<void> {
  const { host, detail, shortcuts = DEFAULT_SHORTCUTS, loadHelpContent, ...appProps } = options;
  setHost(host);

  if (detail) {
    try {
      const [{ DetailApp }, { ErrorBoundary }] = await Promise.all([
        import('../detail/DetailApp'),
        import('../components/ErrorBoundary'),
      ]);
      createRoot(root).render(
        <HostContext.Provider value={host}>
          <ErrorBoundary
            onError={() => {
              // ErrorBoundary.componentDidCatch already posts the `error` message, which the host
              // answers with the one error toast; a second toast here would show the crash twice.
              // The 800 ms delay lets the fallback render before disposal.
              setTimeout(() => host.post({ type: 'close-detail' }), 800);
            }}
            fallback={
              <div className="px-4 py-3 text-xs" style={{ color: 'var(--ln-fg-description)' }}>
                Detail panel encountered an error — closing…
              </div>
            }
          >
            <DetailApp captureWindowErrors />
          </ErrorBoundary>
        </HostContext.Provider>,
      );
    } catch (error) {
      reportBootstrapFailure(host, 'detail', root, error);
    }
    return;
  }

  listenForPageErrors(host);
  try {
    const [{ App }, { ReloadBoundary }, helpContent] = await Promise.all([
      import('../components/App'),
      import('../components/ReloadBoundary'),
      loadHelpContent?.(),
    ]);
    createRoot(root).render(
      <HostContext.Provider value={host}>
        <ReloadBoundary
          recovering={
            <div className="px-4 py-3 text-xs" style={{ color: 'var(--ln-fg-description)' }}>
              App encountered an error — recovering…
            </div>
          }
        >
          <ShortcutContext.Provider value={shortcuts}>
            <App {...appProps} helpContent={helpContent} />
          </ShortcutContext.Provider>
        </ReloadBoundary>
      </HostContext.Provider>,
    );
  } catch (error) {
    reportBootstrapFailure(host, 'panel', root, error);
  }
}
