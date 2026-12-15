import { memo, useContext, useState, type ReactNode } from 'react';
import { FloatingFocusManager, useFloating } from '@floating-ui/react';
import { SHORTCUT_KEYS, SHORTCUT_DESCRIPTIONS, ESC_PRIORITY, type AppShortcutId } from '../ui/keyboardShortcuts';
import { ShortcutContext, useKeyboardShortcut } from '../hooks/useKeyboardShortcut';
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
  isOpen: boolean;
  onClose: () => void;
}

type HelpTab = 'overview' | 'analysis' | 'database' | 'ai';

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

function ShortcutRow({ keys, label }: { keys: string[]; label: string }) {
  return (
    <div className="grid grid-cols-[minmax(7.5rem,auto)_1fr] items-center gap-3">
      <span className="flex items-center gap-1.5">
        {keys.map(key => (
          <kbd key={key} className="px-1.5 py-0.5 text-xs font-mono rounded-sm border ln-kbd">{key}</kbd>
        ))}
      </span>
      <span className="min-w-0 text-xs ln-text-muted">{label}</span>
    </div>
  );
}

/** Shorter labels for keys whose `KeyboardEvent.key` name reads poorly on a keycap. */
const KEY_CAPTIONS: Partial<Record<AppShortcutId, string>> = { exitMode: 'Esc' };

const shortcutIds = Object.keys(SHORTCUT_DESCRIPTIONS) as AppShortcutId[];

function TabOverview({ content, bookmarksEnabled, drawioExport }: {
  content: HelpContent;
  bookmarksEnabled: boolean;
  drawioExport: boolean;
}) {
  const supported = useContext(ShortcutContext);
  return (
    <div className="space-y-5">
      <section>
        <SectionHeader
          icon={<IconPath d="M12 3a1.5 1.5 0 0 0-1.5 1.5v1.5H9a1.5 1.5 0 0 0 0 3h1.5V12a1.5 1.5 0 0 0 3 0V9H15a1.5 1.5 0 0 0 0-3h-1.5V4.5A1.5 1.5 0 0 0 12 3ZM3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0Z" />}
          title="Shortcuts"
        />
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-x-8 gap-y-2">
            {shortcutIds.filter(id => supported.has(id)).map(id => (
              <ShortcutRow key={id} keys={[KEY_CAPTIONS[id] ?? [SHORTCUT_KEYS[id]].flat().join(' / ')]}
                label={SHORTCUT_DESCRIPTIONS[id]} />
            ))}
            <ShortcutRow keys={['Enter']} label="Select a suggestion or apply the focused action" />
          </div>
          <p className="text-xs ln-text-muted mt-2">
            Bare-key shortcuts are ignored while typing in inputs, textareas, or editable text, and
            never fire with a Ctrl, Cmd, or Alt modifier. <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">Esc</code> first
            closes the active input, dropdown, or this panel, then exits the current graph mode.{' '}
            {content.shortcutLink}
          </p>
        </div>
      </section>

      <section>
        <SectionHeader
          icon={<IconPath d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6Zm9.75 0A2.25 2.25 0 0 1 15.75 3.75H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25Zm9.75 0a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25a2.25 2.25 0 0 1-2.25-2.25v-2.25Z" />}
          title="Core Workflow"
        />
        <div className="grid grid-cols-2 gap-2">
          <FeatureCard
            icon="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5m.75-9 3-3 2.148 2.148A12.061 12.061 0 0 1 16.5 7.605"
            title="Stable View Modes"
            desc="The threshold is checked only on load or Refresh View. After that, the toolbar toggle owns the view; filters and deletes do not auto-switch it. Render limit remains the safety gate."
          />
          <FeatureCard
            icon="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 0 1-.659 1.591l-5.432 5.432a2.25 2.25 0 0 0-.659 1.591v2.927a2.25 2.25 0 0 1-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 0 0-.659-1.591L3.659 7.409A2.25 2.25 0 0 1 3 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0 1 12 3Z"
            title={bookmarksEnabled ? 'Filters & Bookmarks' : 'Filters'}
            desc={'Filter by schema, object type, or exclusion patterns.' +
              (bookmarksEnabled ? ' Save filter states as named bookmarks.' : '')}
          />
          <FeatureCard
            icon={TRACE_ICON}
            title="Trace & Path"
            desc="Trace upstream/downstream dependencies or find the shortest path between two nodes."
          />
          <FeatureCard
            icon="M21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"
            title="Detail Search"
            desc="Full-text search inside SQL bodies and columns — distinct from Quick Jump."
          />
          <FeatureCard
            icon="m11.25 11.25.041-.02a.75.75 0 0 1 1.063.852l-.708 2.836a.75.75 0 0 0 1.063.853l.041-.021M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-3.75h.008v.008H12V8.25Z"
            title="Node Details"
            desc="Right-click any node to inspect connections, DDL, unresolved references, and column metadata."
          />
          {drawioExport && (
            <FeatureCard
              icon="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3"
              title="Export"
              desc="Export to diagrams.net (Draw.io) with colored nodes, edges, and schema legend."
            />
          )}
        </div>
      </section>

      <p className="text-xs ln-text-muted text-center">
        {content.documentation}
      </p>
    </div>
  );
}


function TabAnalysis({ settings }: { settings: ReactNode }) {
  const analyses = [
    {
      icon: 'M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5',
      title: 'Islands',
      desc: 'Disconnected subgraphs — groups of objects with no edges connecting them to the rest of the graph.',
      tip: 'Spot orphaned schemas or isolated modules after migrations or refactoring.',
    },
    {
      icon: 'M12 3v2.25m6.364.386-1.591 1.591M21 12h-2.25m-.386 6.364-1.591-1.591M12 18.75V21m-4.773-4.227-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0Z',
      title: 'Hubs',
      desc: 'Objects with many connections (in + out); the threshold is a setting.',
      tip: 'High-degree SPs and views are change-risk hotspots — modifying them ripples widely.',
    },
    {
      icon: 'M18.364 18.364A9 9 0 0 0 5.636 5.636m12.728 12.728A9 9 0 0 1 5.636 5.636m12.728 12.728L5.636 5.636',
      title: 'Orphan Nodes',
      desc: 'Objects with zero connections — no edges in or out.',
      tip: 'Candidates for dead-code review; may be safe to archive or remove.',
    },
    {
      icon: 'M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3',
      title: 'Longest Path',
      desc: 'The deepest dependency chains from source (no inputs) to sink (no outputs).',
      tip: 'The longest chain = maximum blast radius. Changes at the source affect everything below.',
    },
    {
      icon: 'M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182',
      title: 'Cycles',
      desc: 'Circular dependencies where data flows back to its own origin.',
      tip: 'Mutually dependent objects are hard to reason about and to deploy in order.',
    },
    {
      icon: 'M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25',
      title: 'External Refs',
      desc: 'File sources (OPENROWSET, COPY INTO) and cross-database references — virtual nodes with no local metadata.',
      tip: 'Virtual nodes show integration points to external systems, files, and other databases.',
    },
  ];

  return (
    <div className="space-y-3">
      {analyses.map(({ icon, title, desc, tip }) => (
        <div key={title} className="rounded-lg p-3 ln-help-analysis-card">
          <div className="flex items-center gap-2 mb-1.5">
            <IconPath d={icon} />
            <span className="text-sm font-semibold ln-text">{title}</span>
          </div>
          <p className="text-xs ln-text-muted">{desc}</p>
          <p className="text-xs ln-text-muted mt-1"><span className="font-medium ln-text">Tip:</span> {tip}</p>
        </div>
      ))}
      <p className="text-xs ln-text-muted pt-2">
        Click any group in the sidebar to zoom into that subset.
      </p>
      <p className="text-xs ln-text-muted mt-1">
        {settings}
      </p>
    </div>
  );
}


/** Combines shared graph help and shortcuts with host-supplied content. */
export const HelpModal = memo(function HelpModal({
  isOpen, onClose, content = {}, bookmarksEnabled = true, drawioExport = true,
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
      />,
    }],
    ['analysis', { label: 'Analysis', body: <TabAnalysis settings={content.analysisSettings} /> }],
  ]);
  if (content.sources) tabs.set('database', content.sources);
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
