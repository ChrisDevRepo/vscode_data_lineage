import { lazy, Suspense, useState, type ReactNode } from 'react';
import { PaneDockContext, PaneFramesContext, type HostPane } from '../contexts/PaneDockContext';
import { useBorderBox } from '../hooks/useBorderBox';
import { usePaneDockState } from '../hooks/usePaneDockState';
import { DockPane } from './DockPane';
import { PaneStrip, type PaneTab } from './PaneStrip';
import { Tooltip } from './ui/Tooltip';

// The chat is the largest dependency of the webview: its chunk loads when the pane is first opened.
const ChatPane = lazy(() => import('./chat/ChatPane'));

/** The pane's text while the host's chat switch is off and the host names no reason. */
const CHAT_UNAVAILABLE = 'AI chat is turned off.';

export interface ChatDockProps {
  /** Whether chat works for this mount. Omitted: the host has no chat, and there is no tab. */
  enabled?: boolean;
  /** Why chat is off; the pane shows it while `enabled` is false. */
  unavailableReason?: string;
  /** Reconnects the transcript when the workbench's session, source or graph revision changes. */
  paneKey?: string;
  /** The host's own pane; its tab shows while this is set. */
  hostPane?: HostPane;
  children: ReactNode;
}

/**
 * The graph with its panes. The chat stands beside the whole workbench; the report, the host's pane
 * and the tabs of all panes stand in its `PaneRegion`. The chat stays mounted while
 * collapsed to receive updates.
 */
export function ChatDock({ enabled, unavailableReason, paneKey, hostPane, children }: ChatDockProps) {
  const chat = enabled === true;
  const { dock, frames, reportTitle, tabRef, setWidth } = usePaneDockState(chat, paneKey, hostPane);
  const { boxes, elementId } = frames;
  const chatOpen = !!boxes.chat;
  const ref = useBorderBox(({ width }) => setWidth(width));

  /** The transcript that was opened in this scope and stays mounted. */
  const scope = chat ? `on:${paneKey}` : 'off';
  const [openedScope, setOpenedScope] = useState<string>();
  if (chatOpen && openedScope !== scope) setOpenedScope(scope);
  const chatMounted = chatOpen || (chat && openedScope === scope);

  const reportOpen = !!boxes.report;
  const hostOpen = !!boxes.host;
  const chatLabel = chatOpen ? 'Collapse chat' : 'Open chat';
  const tabs: PaneTab[] = [];
  if (enabled !== undefined) {
    tabs.push({
      pane: 'chat', text: 'Chat', label: chatLabel, tip: chatLabel, open: chatOpen,
      controls: chatMounted ? elementId('chat') : undefined,
    });
  }
  if (reportTitle !== undefined) {
    tabs.push({
      pane: 'report', text: reportTitle, label: reportOpen ? 'Collapse AI report' : 'Expand AI report',
      tip: reportTitle, open: reportOpen, controls: elementId('report'),
    });
  }
  if (hostPane) {
    const { name } = hostPane;
    tabs.push({
      pane: 'host', text: name, label: `${hostOpen ? 'Collapse' : 'Open'} ${name}`,
      tip: name, open: hostOpen, controls: elementId('host'),
    });
  }

  const strip = tabs.length > 0 && <PaneStrip tabs={tabs} onToggle={dock.setPaneOpen} tabRef={tabRef} />;
  return (
    <PaneDockContext.Provider value={dock}>
      <PaneFramesContext.Provider value={{ ...frames, tabs: strip }}>
        <div ref={ref} className="ln-chat-dock-host">
          <div className="ln-chat-dock-main">{children}</div>
          {chatMounted && (
            <DockPane pane="chat" label="Chat" resizeLabel="Resize chat" className="ln-chat-dock-pane">
              {chat
                ? <Suspense fallback={null}><ChatPane key={paneKey} onCollapse={() => dock.collapsePane('chat')} /></Suspense>
                : (
                  <div className="flex h-full min-h-0 flex-col">
                    <div className="ln-ai-description-header">
                      <span className="ln-ai-description-title text-[10px] font-semibold ln-text-muted uppercase tracking-wide">
                        Chat
                      </span>
                      <div className="ln-ai-description-actions">
                        <Tooltip content="Hide chat">
                          <button
                            type="button"
                            className="ln-ai-description-close"
                            onClick={() => dock.collapsePane('chat')}
                            aria-label="Hide chat"
                          >
                            {'\u25B6'}
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                    <p className="ln-chat-dock-off" role="status">{unavailableReason ?? CHAT_UNAVAILABLE}</p>
                  </div>
                )}
            </DockPane>
          )}
        </div>
      </PaneFramesContext.Provider>
    </PaneDockContext.Provider>
  );
}
