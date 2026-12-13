import {
  createContext, lazy, Suspense, useCallback, useContext, useEffect, useId, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react';
import { useHost } from '../contexts/HostContext';

/** Host state keys holding the chat pane's width and open flag, beside other keys. */
const CHAT_WIDTH_STATE_KEY = 'chatDockWidth';
const CHAT_OPEN_STATE_KEY = 'chatDockOpen';
/** Width of the pane before the user resizes it. */
const CHAT_DEFAULT_WIDTH = 440;
/** The pane stays at least this wide (px) and at most this share of its container (percent). */
const CHAT_MIN_WIDTH = 280;
const CHAT_MAX_WIDTH_PERCENT = 75;
/** Px an arrow key moves the pane's left edge. */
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

/**
 * The pane's state keys for one mounted workbench. A graph revision remounts below the workbench;
 * the pane's state stays here, so it survives a source switch or refresh without host storage. A
 * host's own state still wins where it holds a key.
 */
export const ChatDockStateContext = createContext<Record<string, unknown> | undefined>(undefined);

export interface ChatDockProps {
  /** Whether the host supplies chat for this mount. */
  enabled?: boolean;
  /** Why chat is off; the pane shows it while `enabled` is false. */
  unavailableReason?: string;
  children: ReactNode;
}

/**
 * The graph with the chat pane docked on its right edge. A handle on the pane's left edge widens
 * and narrows it (pointer drag or arrow keys; the pane sits on the window's right edge, so the
 * native `resize` grip could only shrink it), and its width and open state persist in the webview
 * state for this panel. The width is one CSS variable; the stylesheet
 * turns it into the rail the graph column leaves free and the pane fills (`--ln-chat-rail`). Once
 * opened the pane stays mounted while collapsed, so a running turn keeps streaming into it.
 *
 * With the host's switch off the rail stays and the pane opens on `unavailableReason`: no chat
 * code loads, nothing is sent, and no host state is read or written, so the saved pane is as it
 * was when the switch comes back on.
 */
export function ChatDock({ enabled, unavailableReason, children }: ChatDockProps) {
  const chat = enabled === true;
  return (
    <DockedChat chat={chat} reason={unavailableReason ?? CHAT_UNAVAILABLE}>
      {children}
    </DockedChat>
  );
}

function DockedChat({ chat, reason, children }: { chat: boolean; reason: string; children: ReactNode }) {
  const host = useHost();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const dock = useContext(ChatDockStateContext);
  const paneId = useId();
  // An off pane reads and writes no host state: the saved chat pane stays as it was.
  const saved = chat ? { ...dock, ...host.getState() } : dock;
  const [prevChat, setPrevChat] = useState(chat);
  const [open, setOpen] = useState(() => chat && saved?.[CHAT_OPEN_STATE_KEY] === true);
  const [everOpened, setEverOpened] = useState(open);
  const [width, setWidth] = useState(() => {
    const value = saved?.[CHAT_WIDTH_STATE_KEY];
    return typeof value === 'number' && value > 0 ? value : CHAT_DEFAULT_WIDTH;
  });
  const [drag, setDrag] = useState<{ startX: number; startWidth: number } | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  if (prevChat !== chat) {
    setPrevChat(chat);
    const nextOpen = chat && saved?.[CHAT_OPEN_STATE_KEY] === true;
    setOpen(nextOpen);
    setEverOpened(nextOpen);
    setDrag(null);
    if (chat) {
      const value = saved?.[CHAT_WIDTH_STATE_KEY];
      setWidth(typeof value === 'number' && value > 0 ? value : CHAT_DEFAULT_WIDTH);
    }
  }

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sync = (entry?: ResizeObserverEntry) => {
      // Prefer the element's border box: contentRect shrinks by padding-right when the pane opens.
      const measured = entry
        ? (entry.borderBoxSize?.[0]?.inlineSize || entry.contentRect?.width || el.clientWidth)
        : el.clientWidth;
      setContainerWidth(prev => (prev === measured ? prev : measured));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { sync(entry); });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const remember = useCallback((key: string, value: number | boolean) => {
    if (!chat) return;
    if (dock) dock[key] = value;
    host.setState({ ...(host.getState() ?? {}), [key]: value });
  }, [chat, dock, host]);

  const toggle = useCallback((next: boolean) => {
    setOpen(next);
    if (next) setEverOpened(true);
    remember(CHAT_OPEN_STATE_KEY, next);
  }, [remember]);

  const hostWidth = useCallback(
    () => hostRef.current?.clientWidth || containerWidth,
    [containerWidth],
  );

  const resize = useCallback((next: number) => {
    const clamped = clampWidth(next, hostWidth());
    setWidth(clamped);
    return clamped;
  }, [hostWidth]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (e: globalThis.PointerEvent) => { resize(drag.startWidth + drag.startX - e.clientX); };
    const onEnd = (e: globalThis.PointerEvent) => {
      remember(CHAT_WIDTH_STATE_KEY, resize(drag.startWidth + drag.startX - e.clientX));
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
  }, [drag, remember, resize]);

  function handleHandlePointerDown(e: PointerEvent<HTMLElement>): void {
    if (e.button !== 0) return;
    e.preventDefault();
    setDrag({ startX: e.clientX, startWidth: clampWidth(width, hostWidth()) });
  }

  function handleHandleKeyDown(e: KeyboardEvent<HTMLElement>): void {
    const delta = e.key === 'ArrowLeft' ? CHAT_KEY_STEP : e.key === 'ArrowRight' ? -CHAT_KEY_STEP : 0;
    if (delta === 0) return;
    e.preventDefault();
    remember(CHAT_WIDTH_STATE_KEY, resize(clampWidth(width, hostWidth()) + delta));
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
      {(chat ? everOpened : open) && (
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
            ? <Suspense fallback={null}><ChatPane /></Suspense>
            : <p className="ln-chat-dock-off" role="status">{reason}</p>}
        </aside>
      )}
    </div>
  );
}
