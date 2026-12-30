import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useHost } from '../contexts/HostContext';
import type { HostPane, PaneDock, PaneFrames } from '../contexts/PaneDockContext';
import {
  PANE_SIZE_KEYS, closePane, layoutPanes, openPane, resizePane, touchPane,
  type DockState, type PaneId, type PaneSizes,
} from '../ui/paneLayout';

/** Host state keys beside the sizes, which are kept under their own names. */
const CHAT_OPEN_KEY = 'chatDockOpen';
const REPORT_POSITION_KEY = 'aiDockPosition';

/**
 * `state` with what the host kept; a value the host does not hold stays as it is. The kept open
 * flag counts only while chat works; without it `chatOpen` decides.
 */
function restore(
  state: DockState, saved: Record<string, unknown> | undefined, chat: boolean, chatOpen: boolean,
): DockState {
  const sizes: PaneSizes = { ...state.sizes };
  for (const key of PANE_SIZE_KEYS) {
    const size = saved?.[key];
    if (typeof size === 'number' && size > 0) sizes[key] = size;
  }
  const position = saved?.[REPORT_POSITION_KEY];
  const next: DockState = {
    ...state,
    sizes,
    position: position === 'left' || position === 'bottom' || position === 'right' ? position : state.position,
  };
  const kept = chat ? saved?.[CHAT_OPEN_KEY] : undefined;
  if ((kept ?? chatOpen) !== true) return closePane(next, 'chat');
  return next.open.includes('chat') ? next : openPane(next, 'chat');
}

const emptyDock = (): DockState => ({
  width: window.innerWidth, height: window.innerHeight, position: 'right', sizes: {}, open: [],
});

/**
 * State of the dock: applies {@link layoutPanes} and keeps sizes, report position and the open
 * chat in the host's view state.
 *
 * @param chat - Whether chat works; while it is off, its pane saves nothing.
 * @param scope - A new value reads the kept state again.
 */
export function usePaneDockState(chat: boolean, scope: string | undefined, hostPane: HostPane | undefined) {
  const host = useHost();
  const baseId = useId();
  const [state, setState] = useState(() => restore(emptyDock(), host.getState?.(), chat, false));
  const [reportTitle, setTitle] = useState<string>();
  const [seen, setSeen] = useState({
    chat, scope, hostOpen: undefined as boolean | undefined, chatWasOpen: false,
  });

  // Adjusted while rendering, so no frame shows the state of the previous scope or host pane.
  let current = state;
  const hostOpen = hostPane?.open;
  // Chat that comes back on opens as it was, also with a host that keeps no view state.
  const chatIsOpen = state.open.includes('chat');
  const chatWasOpen = seen.chat ? chatIsOpen : seen.chatWasOpen;
  const scopeChanged = seen.chat !== chat || seen.scope !== scope;
  // Switching chat off closes its pane; the reason opened afterwards stays when the scope changes.
  if (scopeChanged) current = restore(current, host.getState?.(), chat, chat ? chatWasOpen : chatIsOpen && !seen.chat);
  if (seen.hostOpen !== hostOpen) {
    if (hostOpen === undefined) current = closePane(current, 'host');
    else if (hostOpen !== !!layoutPanes(current).host) current = (hostOpen ? openPane : closePane)(current, 'host');
  }
  if (scopeChanged || seen.hostOpen !== hostOpen) setSeen({ chat, scope, hostOpen, chatWasOpen });
  if (current !== state) setState(current);
  const latest = useRef(current);
  latest.current = current;

  const change = useCallback((next: DockState, save: boolean) => {
    if (next === latest.current) return;
    latest.current = next;
    setState(next);
    if (!save) return;
    const { chatDockWidth, ...sizes } = next.sizes;
    host.setState?.({
      ...host.getState?.(),
      ...sizes,
      ...(chat ? { chatDockWidth, [CHAT_OPEN_KEY]: next.open.includes('chat') } : {}),
      [REPORT_POSITION_KEY]: next.position,
    });
  }, [host, chat]);

  const boxes = useMemo(() => layoutPanes(current), [current]);
  const hostShown = !!boxes.host;
  const hostPaneRef = useRef(hostPane);
  hostPaneRef.current = hostPane;
  useEffect(() => {
    const pane = hostPaneRef.current;
    if (pane && pane.open !== hostShown) pane.onOpenChange(hostShown);
  }, [hostShown]);

  const tabs = useRef(new Map<PaneId, HTMLElement | null>());
  const tabRef = useCallback((pane: PaneId, element: HTMLElement | null) => { tabs.current.set(pane, element); }, []);

  const actions = useMemo(() => {
    const saves = (pane: PaneId) => chat || pane !== 'chat';
    const setPaneOpen = (pane: PaneId, open: boolean) =>
      change((open ? openPane : closePane)(latest.current, pane), saves(pane));
    return {
      setPaneOpen,
      collapsePane: (pane: PaneId) => {
        setPaneOpen(pane, false);
        tabs.current.get(pane)?.focus();
      },
      setReportTitle: (title: string | undefined) => {
        setTitle(title);
        if (title === undefined) change(closePane(latest.current, 'report'), false);
      },
      setReportPosition: (position: DockState['position']) => change({ ...latest.current, position }, true),
      touchPane: (pane: PaneId) => change(touchPane(latest.current, pane), false),
      resizePane: (pane: PaneId, size: number, done: boolean) =>
        change(resizePane(latest.current, pane, size), done && saves(pane)),
      setWidth: (width: number) => {
        if (width !== latest.current.width) change({ ...latest.current, width }, false);
      },
      setRegionHeight: (height: number) => {
        if (height !== latest.current.height) change({ ...latest.current, height }, false);
      },
    };
  }, [chat, change]);

  const reportOpen = !!boxes.report;
  const dock = useMemo((): PaneDock => ({
    reportOpen,
    reportPosition: current.position,
    setReportTitle: actions.setReportTitle,
    setReportPosition: actions.setReportPosition,
    setPaneOpen: actions.setPaneOpen,
    collapsePane: actions.collapsePane,
  }), [reportOpen, current.position, actions]);
  const elementId = useCallback((pane: PaneId) => `${baseId}-${pane}`, [baseId]);
  const frames = useMemo((): PaneFrames => ({
    boxes,
    hostPane,
    elementId,
    touchPane: actions.touchPane,
    resizePane: actions.resizePane,
    setRegionHeight: actions.setRegionHeight,
  }), [boxes, hostPane, elementId, actions]);

  return { dock, frames, reportTitle, tabRef, setWidth: actions.setWidth };
}
