import { createRoot } from 'react-dom/client';
import { HostContext } from '../contexts/HostContext';
import type { AppProps } from '../components/App';
import type { HelpContent } from '../components/HelpModal';
import { ShortcutContext } from '../hooks/useKeyboardShortcut';
import type { HostTransport } from '../ports';
import { DEFAULT_SHORTCUTS, type AppShortcutId } from '../ui/keyboardShortcuts';
import { errorMessage } from '../utils/errorMessage';
import { listenForPageErrors } from './pageErrors';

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
function reportBootstrapFailure(host: HostTransport, surface: 'detail' | 'panel', mount: HTMLElement, error: unknown): HTMLElement {
  host.post({
    type: 'error',
    source: 'window-error',
    error: surface === 'detail' ? 'detail webview failed to load' : `panel webview failed to load: ${errorMessage(error)}`,
    stack: surface === 'panel' && error instanceof Error ? error.stack : undefined,
    timestamp: Date.now(),
  });
  const notice = mount.ownerDocument.createElement('div');
  notice.textContent = 'Data Lineage could not load this view.' + (host.actions?.reload ? ' Reload the view and try again.' : '');
  notice.style.setProperty('padding', '12px');
  notice.style.setProperty('font-size', '12px');
  notice.style.setProperty('color', 'var(--ln-error-text)');
  mount.replaceChildren(notice);
  return notice;
}

/**
 * Standalone webview bootstrap: marks `root` as `ln-root` (the scope of the stylesheet's global
 * rules) and mounts the lineage application (or the detail view) into it with the host
 * transport, page-level error reporting and crash recovery. Resolves once the first render is
 * scheduled or the bootstrap failure is shown. Cleanup removes the mount and listeners.
 */
export async function mountWebview(root: HTMLElement, options: WebviewOptions): Promise<() => void> {
  const { host, detail, shortcuts = DEFAULT_SHORTCUTS, loadHelpContent, ...appProps } = options;
  const hadRootClass = root.classList.contains('ln-root');
  root.classList.add('ln-root');
  const stop = listenForPageErrors(host, detail, root.ownerDocument.defaultView);
  let mounted: ReturnType<typeof createRoot> | undefined;
  let notice: HTMLElement | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const unmount = () => {
    clearTimeout(closeTimer);
    stop();
    notice?.remove();
    mounted?.unmount();
    mounted = undefined;
    if (!hadRootClass) root.classList.remove('ln-root');
  };

  if (detail) {
    try {
      const [{ DetailApp }, { ErrorBoundary }] = await Promise.all([
        import('../detail/DetailApp'),
        import('../components/ErrorBoundary'),
      ]);
      mounted = createRoot(root);
      mounted.render(
        <HostContext.Provider value={host}>
          <ErrorBoundary
            redactDetails
            onError={() => {
              // ErrorBoundary already posts the error and the host shows one toast; a second toast
              // would show the crash twice. The delay lets the fallback render before disposal.
              closeTimer = setTimeout(() => host.post({ type: 'close-detail' }), 800);
            }}
            fallback={
              <div className="px-4 py-3 text-xs" style={{ color: 'var(--ln-fg-description)' }}>
                Detail panel encountered an error — closing…
              </div>
            }
          >
            <DetailApp />
          </ErrorBoundary>
        </HostContext.Provider>,
      );
    } catch (error) {
      notice = reportBootstrapFailure(host, 'detail', root, error);
    }
    return unmount;
  }

  try {
    const [{ App }, { ReloadBoundary }, helpContent] = await Promise.all([
      import('../components/App'),
      import('../components/ReloadBoundary'),
      loadHelpContent?.(),
    ]);
    mounted = createRoot(root);
    mounted.render(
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
    notice = reportBootstrapFailure(host, 'panel', root, error);
  }
  return unmount;
}
