import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary';
import { useHost } from '../contexts/HostContext';
import type { HostTransport } from '../ports';

/** Delay before the reload request, so the fallback renders and the error report posts first. */
const RELOAD_DELAY_MS = 800;
/** How long after the request a surviving page counts as refused: the reload did not come. */
const RELOAD_STALL_MS = 3000;
/** Host-state key that remembers the session already asked for its one reload. */
const RELOAD_REQUESTED_KEY = 'reloadRequested';
/** Transports that asked, for a host whose state does not outlive the page. */
const askedThisPage = new WeakSet<HostTransport>();

function reloadSpent(host: HostTransport): boolean {
  return askedThisPage.has(host) || host.getState?.()?.[RELOAD_REQUESTED_KEY] === true;
}

/** Schedules the reload request; returns the timer handle, or `undefined` if already spent. */
function reloadOnce(host: HostTransport): ReturnType<typeof setTimeout> | undefined {
  if (!host.actions?.reload || reloadSpent(host)) return undefined;
  // Spent only when the request is sent: an unmount before that cancels the timer.
  return setTimeout(() => {
    if (reloadSpent(host)) return;
    askedThisPage.add(host);
    host.setState?.({ ...(host.getState?.() ?? {}), [RELOAD_REQUESTED_KEY]: true });
    host.post({ type: 'reload' });
  }, RELOAD_DELAY_MS);
}

interface ReloadBoundaryProps {
  children: ReactNode;
  /** Shown while the one reload is on its way. */
  recovering: ReactNode;
  /** Stays on the area while the error is shown, such as the tabs that open the panes. */
  overlay?: ReactNode;
  resetKey?: string;
  context?: Record<string, unknown>;
}

function withOverlay(notice: ReactNode, overlay: ReactNode): ReactNode {
  return overlay ? <div className="relative flex-1 min-h-0 flex flex-col">{notice}{overlay}</div> : notice;
}

/**
 * Recovers a render error with one reload per session. The reload keeps host state, so a repeat
 * error stays on screen with its message instead of looping. The error always reaches the host
 * through the ErrorBoundary report.
 */
export function ReloadBoundary({ children, recovering, overlay, resetKey, context }: ReloadBoundaryProps) {
  const host = useHost();
  const scheduled = useRef(false);
  const scheduledForKey = useRef<string | undefined>(undefined);
  const [stalled, setStalled] = useState(false);
  const reloadTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stallTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const clearTimers = () => {
    clearTimeout(reloadTimer.current);
    clearTimeout(stallTimer.current);
    scheduled.current = false;
    scheduledForKey.current = undefined;
  };
  useEffect(() => {
    if (scheduled.current && scheduledForKey.current !== resetKey) {
      clearTimers();
      setStalled(false);
    }
  }, [resetKey]);
  useEffect(() => () => {
    clearTimeout(reloadTimer.current);
    clearTimeout(stallTimer.current);
  }, []);
  return (
    <ErrorBoundary
      resetKey={resetKey}
      context={context}
      onError={() => {
        if (scheduled.current && scheduledForKey.current === resetKey) return;
        clearTimers();
        setStalled(false);
        const timer = reloadOnce(host);
        if (timer === undefined) return;
        reloadTimer.current = timer;
        scheduled.current = true;
        scheduledForKey.current = resetKey;
        // A refused reload leaves this page alive; the error then replaces the notice.
        stallTimer.current = setTimeout(() => setStalled(true), RELOAD_DELAY_MS + RELOAD_STALL_MS);
      }}
      fallback={({ error }) => withOverlay(host.actions?.reload && !stalled && (scheduled.current || !reloadSpent(host)) ? recovering : (
        <div className="px-4 py-3 text-xs" role="alert" style={{ color: 'var(--ln-fg-description)' }}>
          The view hit an error it could not recover from: {error?.message ?? 'unknown error'}
        </div>
      ), overlay)}
    >
      {children}
    </ErrorBoundary>
  );
}
