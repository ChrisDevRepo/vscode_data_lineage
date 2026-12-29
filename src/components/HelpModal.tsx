import { memo, useContext, useState, type ReactNode } from 'react';
import { FloatingFocusManager, useFloating } from '@floating-ui/react';
import { DEFAULT_SHORTCUTS, SHORTCUT_KEYS, SHORTCUT_DESCRIPTIONS, ESC_PRIORITY, shortcutCaption } from '../ui/keyboardShortcuts';
import { ShortcutContext, useKeyboardShortcut } from '../hooks/useKeyboardShortcut';
import { ALL_ANALYSIS_TYPES, ANALYSIS_TYPE_INFO } from '../utils/analysisInfo';
import { CloseIcon } from './ui/CloseIcon';
import { Tooltip } from './ui/Tooltip';
import { TRACE_ICON } from './ui/TraceIcon';

/** Trusted host UI. Hosts own link destinations, authorization and settings actions. */
export interface HelpContent {
  branding?: ReactNode;
  sources?: { label: string; body: ReactNode };
  ai?: ReactNode;
  analysisSettings?: ReactNode;
  openSettings?: () => void;
  shortcutLink?: ReactNode;
  documentation?: ReactNode;
  links?: ReactNode;
}

interface HelpModalProps {
  content?: HelpContent;
  bookmarksEnabled?: boolean;
  drawioExport?: boolean;
  detailEnabled?: boolean;
  isOpen: boolean;
  onClose: () => void;
}

type HelpTab = 'overview' | 'analysis' | 'sources' | 'ai';

const ICON_SIZE: Record<number, string> = { 3: 'w-3 h-3', 4: 'w-4 h-4' };

/** Draws a help icon in the shared style. */
export function IconPath({ d, size = 4 }: { d: string; size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className={`${ICON_SIZE[size] ?? 'w-4 h-4'} shrink-0 ln-text-muted`}>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

/** Labels a help section. */
export function SectionHeader({ icon, title }: { icon: React.ReactNode; title: string }) {
  return (
    <div className="flex items-center gap-2 mb-3">
      {icon}
      <h3 className="text-sm font-semibold ln-text">{title}</h3>
    </div>
  );
}

/** Describes one feature in a help tab. */
export function FeatureCard({ icon, title, desc }: { icon: string; title: string; desc: string }) {
  return (
    <div className="rounded-lg p-3 ln-help-analysis-card">
      <div className="flex items-center gap-2 mb-1">
        <IconPath d={icon} />
        <span className="text-sm font-semibold ln-text">{title}</span>
      </div>
      <p className="text-xs ln-text-muted">{desc}</p>
    </div>
  );
}

function ShortcutRow({ caption, label }: { caption: string; label: string }) {
  return (
    <div className="grid grid-cols-[minmax(7.5rem,auto)_1fr] items-center gap-3">
      <kbd className="justify-self-start px-1.5 py-0.5 text-xs font-mono rounded-sm border ln-kbd">{caption}</kbd>
      <span className="min-w-0 text-xs ln-text-muted">{label}</span>
    </div>
  );
}

function TabOverview({ content, bookmarksEnabled, drawioExport, detailEnabled }: {
  content: HelpContent;
  bookmarksEnabled: boolean;
  drawioExport: boolean;
  detailEnabled: boolean;
}) {
  const supported = useContext(ShortcutContext);
  const shortcutIds = Array.from(DEFAULT_SHORTCUTS).filter(id => supported.has(id));
  return (
    <div className="space-y-5">
      {(shortcutIds.length > 0 || content.shortcutLink) && <section>
        <SectionHeader
          icon={<IconPath d="M12 3a1.5 1.5 0 0 0-1.5 1.5v1.5H9a1.5 1.5 0 0 0 0 3h1.5V12a1.5 1.5 0 0 0 3 0V9H15a1.5 1.5 0 0 0 0-3h-1.5V4.5A1.5 1.5 0 0 0 12 3ZM3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0Z" />}
          title="Shortcuts"
        />
        <div className="space-y-3">
          {shortcutIds.length > 0 && <div className="grid grid-cols-2 gap-x-8 gap-y-2">
            {shortcutIds.map(id => (
              <ShortcutRow key={id} caption={shortcutCaption(id)} label={SHORTCUT_DESCRIPTIONS[id]} />
            ))}
          </div>}
          <p className="text-xs ln-text-muted mt-2">
            {shortcutIds.length > 0 && <>Graph and report shortcuts pause during text entry and
              with Ctrl, Cmd, or Alt held.{' '}</>}
            {supported.has('exitMode') && <>{shortcutCaption('exitMode')} can step back from an
              empty field. Focused controls and open panels may handle it first.{' '}</>}
            {content.shortcutLink}
          </p>
        </div>
      </section>}

      <section>
        <SectionHeader
          icon={<IconPath d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6Zm9.75 0A2.25 2.25 0 0 1 15.75 3.75H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25Zm9.75 0a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25a2.25 2.25 0 0 1-2.25-2.25v-2.25Z" />}
          title="Core Workflow"
        />
        <div className="grid grid-cols-2 gap-2">
          <FeatureCard
            icon="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5m.75-9 3-3 2.148 2.148A12.061 12.061 0 0 1 16.5 7.605"
            title="Object and Schema Views"
            desc="The object count sets the initial view. Use the Schema View toggle when available. Double-click a schema cluster to expand it. The render limit still applies."
          />
          <FeatureCard
            icon="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 0 1-.659 1.591l-5.432 5.432a2.25 2.25 0 0 0-.659 1.591v2.927a2.25 2.25 0 0 1-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 0 0-.659-1.591L3.659 7.409A2.25 2.25 0 0 1 3 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0 1 12 3Z"
            title={bookmarksEnabled ? 'Filters & Bookmarks' : 'Filters'}
            desc={'Filter by schema or object type, hide isolated objects, or exclude names by pattern.' +
              (bookmarksEnabled ? ' Save filter states as named bookmarks.' : '')}
          />
          <FeatureCard
            icon={TRACE_ICON}
            title="Trace & Path"
            desc="Trace upstream or downstream dependencies, or find the shortest path between two objects."
          />
          <FeatureCard
            icon="M21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"
            title="Detail Search"
            desc="Use Quick Jump to find objects by name and press Enter to select a suggestion. Use Detail Search for column names and available SQL bodies."
          />
          <FeatureCard
            icon="m11.25 11.25.041-.02a.75.75 0 0 1 1.063.852l-.708 2.836a.75.75 0 0 0 1.063.853l.041-.021M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-3.75h.008v.008H12V8.25Z"
            title="Node Details"
            desc={"Right-click an object and choose Show Details for connections and unresolved references." +
              (detailEnabled ? " Use Show DDL or Show Table Details to inspect available SQL or columns. Press Ctrl+F (⌘F on a Mac) in the SQL to search in it." : "")}
          />
          {drawioExport && (
            <FeatureCard
              icon="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3"
              title="Export"
              desc="Export the current graph to diagrams.net (Draw.io) with its nodes, edges, and schema legend."
            />
          )}
        </div>
      </section>

      {content.documentation && <p className="text-xs ln-text-muted text-center">
        {content.documentation}
      </p>}
    </div>
  );
}


function TabAnalysis({ settings }: { settings: ReactNode }) {
  return (
    <div className="space-y-3">
      {ALL_ANALYSIS_TYPES.map(type => {
        const { icon, title, description } = ANALYSIS_TYPE_INFO[type];
        return <FeatureCard key={type} icon={icon} title={title} desc={description} />;
      })}
      <p className="text-xs ln-text-muted pt-2">
        Graph Analysis uses the filtered graph. Orphan Nodes also includes objects hidden by
        Hide Isolated Nodes. Select a group in the analysis sidebar to show that subset. Hubs
        include their direct neighbors. Select the group again or choose Show all to clear it.
      </p>
      {settings && <p className="text-xs ln-text-muted mt-1">{settings}</p>}
    </div>
  );
}

/** Combines shared graph help and shortcuts with host-supplied content. */
export const HelpModal = memo(function HelpModal({
  isOpen, onClose, content = {}, bookmarksEnabled = true, drawioExport = true, detailEnabled = true,
}: HelpModalProps) {
  const [tab, setTab] = useState<HelpTab>('overview');

  const { refs, context } = useFloating({ open: isOpen, onOpenChange: (open) => { if (!open) onClose(); } });

  useKeyboardShortcut(SHORTCUT_KEYS.exitMode, onClose, false, { priority: ESC_PRIORITY.help, active: isOpen });

  if (!isOpen) return null;

  const tabs = new Map<HelpTab, { label: string; body: ReactNode }>([
    ['overview', {
      label: 'Overview',
      body: <TabOverview
        content={content} bookmarksEnabled={bookmarksEnabled} drawioExport={drawioExport}
        detailEnabled={detailEnabled}
      />,
    }],
    ['analysis', { label: 'Analysis', body: <TabAnalysis settings={content.analysisSettings} /> }],
  ]);
  if (content.sources) tabs.set('sources', content.sources);
  if (content.ai) tabs.set('ai', { label: 'AI', body: content.ai });
  const active = tabs.has(tab) ? tab : 'overview';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 ln-modal-overlay" onClick={onClose}>
      <FloatingFocusManager context={context} initialFocus={refs.floating}>
      <div
        ref={refs.setFloating}
        role="dialog"
        aria-modal="true"
        aria-label="Data Lineage help"
        tabIndex={-1}
        className="rounded-xl shadow-2xl w-full max-w-3xl flex flex-col ln-modal max-h-[85vh] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 shrink-0 ln-help-sep-bottom">
          <div className="flex items-center gap-2">
            {content.branding}
          </div>
          <Tooltip content="Close">
            <button onClick={onClose} aria-label="Close help" className="w-7 h-7 flex items-center justify-center rounded-sm transition-colors ln-list-item ln-text">
            <CloseIcon className="w-4 h-4" />
          </button>
          </Tooltip>
        </div>

        <div className="flex items-center gap-0.5 px-4 py-2 shrink-0 ln-help-sep-bottom">
          {Array.from(tabs, ([id, { label }]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              aria-pressed={active === id}
              className={`px-3 py-1.5 text-xs rounded-sm transition-colors ${active === id ? 'ln-btn-primary font-medium' : 'ln-text-muted ln-list-item'}`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {tabs.get(active)?.body}
        </div>

        {(content.openSettings || content.links) && <div className="flex items-center justify-between px-5 py-2.5 shrink-0 ln-help-sep-top">
          {content.openSettings && <button
            onClick={content.openSettings}
            className="flex items-center gap-1.5 text-xs ln-text-muted hover:underline cursor-pointer"
          >
            <IconPath d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 0 1 0 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 0 1 0-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" size={3} />
            Settings
          </button>}
          <div className="flex items-center gap-3 text-xs">
            {content.links}
          </div>
        </div>}
      </div>
      </FloatingFocusManager>
    </div>
  );
});
