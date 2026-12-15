import {
  lazy, Suspense, useCallback, useEffect, useId, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react';
import { useHost } from '../contexts/HostContext';
import { panelBorderBox } from './AiDescriptionOverlay';

const CHAT_DEFAULT_WIDTH = 440;
const CHAT_MIN_WIDTH = 280;
const CHAT_MAX_WIDTH_PERCENT = 75;
const CHAT_KEY_STEP = 24;

/** The widest the pane may be in its container (px, never below the minimum). */
const maxWidth = (containerWidth?: number): number => {
  const hostWidth = containerWidth && containerWidth > 0 ? containerWidth : window.innerWidth;
  return Math.max(Math.round((hostWidth * CHAT_MAX_WIDTH_PERCENT) / 100), CHAT_MIN_WIDTH);
};
/** A width a drag or key writes: whole px between the minimum and the maximum. */
const clampWidth = (px: number, containerWidth?: number): number =>
  Math.min(Math.max(Math.round(px), CHAT_MIN_WIDTH), maxWidth(containerWidth));

// The chat is the largest dependency of the webview: its chunk loads when the pane is first opened.
const ChatPane = lazy(() => import('./chat/ChatPane'));

/** The pane's text while the host's chat switch is off and the host names no reason. */
const CHAT_UNAVAILABLE = 'AI chat is turned off.';

interface DockPreferences {
  chatDockOpen: boolean;
  chatDockWidth: number;
}

const DEFAULT_PREFERENCES: DockPreferences = { chatDockOpen: false, chatDockWidth: CHAT_DEFAULT_WIDTH };

function readPreferences(saved?: Record<string, unknown>, previous = DEFAULT_PREFERENCES): DockPreferences {
  const { chatDockOpen = previous.chatDockOpen, chatDockWidth = previous.chatDockWidth } = saved ?? {};
  return {
    chatDockOpen: chatDockOpen === true,
    chatDockWidth: typeof chatDockWidth === 'number' && chatDockWidth > 0
      ? chatDockWidth : CHAT_DEFAULT_WIDTH,
  };
}

export interface ChatDockProps {
  /** Whether the host supplies chat for this mount. */
  enabled?: boolean;
  /** Why chat is off; the pane shows it while `enabled` is false. */
  unavailableReason?: string;
  /** Reconnects the transcript when the workbench's session, source or graph revision changes. */
  paneKey?: string;
  children: ReactNode;
}

/**
 * Docks the resizable chat beside the graph and persists its width and open state through the host.
 * A collapsed chat stays mounted to receive updates. The unavailable pane skips host state.
 */
export function ChatDock({ enabled, unavailableReason, paneKey, children }: ChatDockProps) {
  const chat = enabled === true;
  const reason = unavailableReason ?? CHAT_UNAVAILABLE;
  const host = useHost();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const paneId = useId();
  const [scope, setScope] = useState({ chat, paneKey });
  const [dock, setDock] = useState(() => chat ? readPreferences(host.getState()) : DEFAULT_PREFERENCES);
  const [paneMounted, setPaneMounted] = useState(dock.chatDockOpen);
  const [draftWidth, setDraftWidth] = useState<number>();
  const [drag, setDrag] = useState<{ startX: number; startWidth: number } | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  if (scope.chat !== chat || scope.paneKey !== paneKey) {
    setScope({ chat, paneKey });
    const next = chat ? readPreferences(host.getState(), dock) : dock;
    setDock(next);
    setPaneMounted(chat && next.chatDockOpen);
    setDraftWidth(undefined);
    setDrag(null);
  }
  const open = chat ? dock.chatDockOpen : paneMounted;
  const width = draftWidth ?? dock.chatDockWidth;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sync = (measured: number) => {
      setContainerWidth(prev => (prev === measured ? prev : measured));
    };
    sync(el.clientWidth);
    // The element's border box: contentRect shrinks by padding-right when the pane opens.
    const observer = new ResizeObserver(([entry]) => { if (entry) sync(panelBorderBox(entry).width); });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const remember = useCallback((update: Partial<DockPreferences>) => {
    setDock(previous => ({ ...previous, ...update }));
    host.setState({ ...host.getState(), ...update });
  }, [host]);

  function toggle(next: boolean): void {
    if (chat) remember({ chatDockOpen: next });
    if (!chat || next) setPaneMounted(next);
  }

  const hostWidth = useCallback(
    () => hostRef.current?.clientWidth || containerWidth,
    [containerWidth],
  );

  const resize = useCallback((next: number, done: boolean) => {
    const clamped = clampWidth(next, hostWidth());
    const save = chat && done;
    setDraftWidth(save ? undefined : clamped);
    if (save) remember({ chatDockWidth: clamped });
  }, [chat, hostWidth, remember]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (e: globalThis.PointerEvent) => resize(drag.startWidth + drag.startX - e.clientX, false);
    const onEnd = (e: globalThis.PointerEvent) => {
      resize(drag.startWidth + drag.startX - e.clientX, true);
      setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [drag, resize]);

  function handleHandlePointerDown(e: PointerEvent<HTMLElement>): void {
    if (e.button !== 0) return;
    e.preventDefault();
    setDrag({ startX: e.clientX, startWidth: clampWidth(width, hostWidth()) });
  }

  function handleHandleKeyDown(e: KeyboardEvent<HTMLElement>): void {
    const delta = e.key === 'ArrowLeft' ? CHAT_KEY_STEP : e.key === 'ArrowRight' ? -CHAT_KEY_STEP : 0;
    if (delta === 0) return;
    e.preventDefault();
    resize(clampWidth(width, hostWidth()) + delta, true);
  }

  function handlePaneKeyDown(e: KeyboardEvent<HTMLElement>): void {
    // React bubbles keys from portals through the pane even when the popup lives outside it.
    if (e.key !== 'Escape' || e.defaultPrevented || !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.stopPropagation();
    toggle(false);
  }

  const railVars = {
    '--ln-chat-width': `${width}px`,
    '--ln-chat-min': `${CHAT_MIN_WIDTH}px`,
    '--ln-chat-max': `${CHAT_MAX_WIDTH_PERCENT}%`,
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className="ln-chat-dock-host"
      data-open={open ? '' : undefined}
      data-resizing={drag ? '' : undefined}
      style={railVars}
    >
      <div className="ln-chat-dock-main">{children}</div>
      <button
        className={open ? 'ln-chat-dock-close' : 'ln-chat-dock-rail'}
        onClick={() => toggle(!open)}
        aria-expanded={open}
        aria-controls={paneId}
        aria-label={open ? 'Collapse chat' : 'Open chat'}
      >
        {open ? '▶' : 'Chat'}
      </button>
      {paneMounted && (
        <aside
          id={paneId}
          className="ln-chat-dock-pane"
          style={{ display: open ? undefined : 'none' }}
          aria-label="Chat"
          onKeyDown={handlePaneKeyDown}
        >
          <div
            className="ln-chat-dock-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat"
            aria-valuenow={clampWidth(width, containerWidth)}
            aria-valuemin={CHAT_MIN_WIDTH}
            aria-valuemax={maxWidth(containerWidth)}
            tabIndex={0}
            onPointerDown={handleHandlePointerDown}
            onKeyDown={handleHandleKeyDown}
          />
          {chat
            ? <Suspense fallback={null}><ChatPane key={paneKey} /></Suspense>
            : <p className="ln-chat-dock-off" role="status">{reason}</p>}
        </aside>
      )}
    </div>
  );
}
