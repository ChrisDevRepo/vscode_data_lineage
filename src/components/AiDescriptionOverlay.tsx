import type { ReportAction } from '../ports';
import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FloatingFocusManager, FloatingPortal } from '@floating-ui/react';
import 'katex/dist/katex.min.css';
import { Tooltip } from './ui/Tooltip';
import { useMenuDropdown } from '../hooks/useDropdown';
import { useHost } from '../contexts/HostContext';
import { AI_SECTION_ID_PREFIX, renderAiMarkdown, withoutEmbeds } from './markdown/renderAiMarkdown';
import { useMarkdownLinks } from './markdown/useMarkdownLinks';
import { useSqlColorizing } from './markdown/useSqlColorizing';
import { ShortcutContext } from '../hooks/useKeyboardShortcut';
import { SHORTCUT_KEYS, hasShortcutModifier, isTextEntryTarget } from '../ui/keyboardShortcuts';
import type { ReportPosition } from '../ui/paneLayout';

const DOCK_CHOICES: ReadonlyArray<{ position: ReportPosition; label: string }> = [
  { position: 'left', label: 'Dock left' },
  { position: 'bottom', label: 'Dock bottom' },
  { position: 'right', label: 'Dock right' },
];

/** Dock icon adapted from the Codicons `layout-panel*` set. */
function DockIcon({ position }: { position: ReportPosition }) {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" />
      {position === 'left' && <rect x="2.5" y="3.5" width="3.5" height="9" rx="0.5" fill="currentColor" />}
      {position === 'right' && <rect x="10" y="3.5" width="3.5" height="9" rx="0.5" fill="currentColor" />}
      {position === 'bottom' && <rect x="2.5" y="9" width="11" height="3.5" rx="0.5" fill="currentColor" />}
    </svg>
  );
}

/** One numbered report section, derived client-side from the bridged badge chips (`"N label"`). */
export interface AiReportSection {
  /** The engine-assigned section number, matching the `## N` heading in the description. */
  n: number;
  /** The section label as the engine wrote it onto the badges. */
  label: string;
  /** Node ids badged with this section number; the highlight set when focused. */
  nodeIds: string[];
}

interface AiDescriptionOverlayProps {
  viewName: string;
  reportId?: string;
  description: string;
  /** Whether the report pane is open. Collapsed, the report keeps its scroll position. */
  expanded: boolean;
  onCollapse?: () => void;
  /** Numbered sections for the navigation chips; absent when no badges were bridged. */
  sections?: readonly AiReportSection[];
  /** Focused section number, or `null` for none; the scroll target. */
  activeSection?: number | null;
  /** Called when a section chip is (de)selected; the canvas highlights that section's nodes. */
  onFocusSection?: (n: number | null) => void;
  /** Called when a `#focus-node:<nodeId>` link is clicked. */
  onFocusNode?: (nodeId: string) => void;
  /** Dock edge, defaults to `'right'`. */
  dockPosition?: ReportPosition;
  onDockPositionChange?: (position: ReportPosition) => void;
  /** Tooltip and accessible name of the report action; absent: no action. */
  reportAction?: ReportAction;
}

/**
 * Content of the report pane. Renders GFM and KaTeX. Section chips scroll the document and
 * highlight that section's nodes via `onFocusSection`.
 */
export const AiDescriptionOverlay = memo(function AiDescriptionOverlay({
  viewName,
  reportId = viewName,
  description,
  expanded,
  onCollapse,
  sections,
  activeSection,
  onFocusSection,
  onFocusNode,
  dockPosition = 'right',
  onDockPositionChange,
  reportAction,
}: AiDescriptionOverlayProps) {
  const host = useHost();
  const [maximized, setMaximized] = useState(false);
  if (!expanded && maximized) setMaximized(false);
  const [fontScale, setFontScale] = useState<0 | 1 | 2>(0);
  const { dropdown: dockMenu, items: dockMenuItemsRef, activeIndex: dockMenuActiveIndex, nav: dockMenuNav } = useMenuDropdown();

  const litSections = activeSection != null ? [activeSection] : [];

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);
  useEffect(() => {
    savedScrollTop.current = 0;
  }, [description, reportId]);

  useEffect(() => {
    if (expanded && bodyRef.current) bodyRef.current.scrollTop = savedScrollTop.current;
  }, [description, expanded, reportId]);

  useEffect(() => {
    if (activeSection == null) return;
    const reducedMotion = document.body.hasAttribute('data-ln-reduce-motion')
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    bodyRef.current?.querySelector(`#${AI_SECTION_ID_PREFIX}${activeSection}`)
      ?.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
  }, [activeSection]);

  const shortcuts = React.useContext(ShortcutContext);
  function handlePaneKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || hasShortcutModifier(e) || isTextEntryTarget(e.target) ||
        !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (dockMenu.isOpen) dockMenu.close();
      else onCollapse?.();
      return;
    }
    if ((e.key !== SHORTCUT_KEYS.aiSectionPrevious && e.key !== SHORTCUT_KEYS.aiSectionNext) || !sections?.length) return;
    const forward = e.key === SHORTCUT_KEYS.aiSectionNext;
    if (!shortcuts.has(forward ? 'aiSectionNext' : 'aiSectionPrevious')) return;
    e.preventDefault();
    const idx = activeSection == null ? -1 : sections.findIndex(s => s.n === activeSection);
    const nextIdx = forward ? Math.min(idx + 1, sections.length - 1) : Math.max(idx - 1, 0);
    onFocusSection?.(sections[nextIdx].n);
  }

  const markdownLinks = useMarkdownLinks(onFocusNode);

  function handleReport() {
    host.post({ type: 'ai-report', markdown: withoutEmbeds(description) });
  }

  function handleSectionChip(n: number) {
    onFocusSection?.(activeSection === n ? null : n);
  }

  const openExternal = !!host.actions?.openExternal;
  const html = useMemo(() => renderAiMarkdown(description, { openExternal }), [description, openExternal]);
  const mdRef = useRef<HTMLDivElement | null>(null);
  // The body mounts only while expanded, so expanding re-runs the colorizing for the new body.
  useSqlColorizing(mdRef, html, expanded);
  const overlayClassName = [
    'ln-ai-description-overlay',
    maximized ? 'ln-ai-description-overlay-maximized' : '',
    `ln-ai-description-font-${fontScale}`,
  ].filter(Boolean).join(' ');
  if (!expanded) return null;

  return (
    <div className={overlayClassName} onKeyDown={handlePaneKeyDown}>
      <div className="ln-ai-description-header">
        <span className="ln-ai-description-title text-[10px] font-semibold ln-text-muted uppercase tracking-wide">
          {viewName}
        </span>
        <div className="ln-ai-description-actions">
          <Tooltip content="Dock report panel">
            <button
              ref={dockMenu.refs.setReference}
              {...dockMenuNav.getReferenceProps({ onClick: dockMenu.toggle })}
              className="ln-ai-description-action ln-ai-dock-trigger"
              aria-label="Report panel dock position"
              aria-haspopup="menu"
              aria-expanded={dockMenu.isOpen}
            >
              <DockIcon position={dockPosition} />
              <svg className="ln-ai-dock-chevron" width="8" height="8" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M3 6l5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </Tooltip>
          <FloatingPortal>
            {dockMenu.isOpen && (
              <FloatingFocusManager context={dockMenu.context} modal={false}>
                <div
                  ref={dockMenu.refs.setFloating}
                  style={{ ...dockMenu.floatingStyles, boxShadow: 'var(--ln-dropdown-shadow)' }}
                  className="ln-dropdown rounded-md z-50 p-1"
                  role="menu"
                  aria-label="Report panel dock position"
                  {...dockMenu.getFloatingProps(dockMenuNav.getFloatingProps())}
                >
                  {DOCK_CHOICES.map((choice, index) => (
                    <button
                      key={choice.position}
                      className="ln-ai-dock-menu-item"
                      role="menuitemradio"
                      tabIndex={dockMenuActiveIndex === index ? 0 : -1}
                      aria-checked={dockPosition === choice.position}
                      {...dockMenuNav.getItemProps({
                        ref: (node: HTMLButtonElement | null) => { dockMenuItemsRef.current[index] = node; },
                        onClick: () => {
                          onDockPositionChange?.(choice.position);
                          dockMenu.close();
                        },
                      })}
                    >
                      <span className="ln-ai-dock-menu-check" aria-hidden="true">
                        {dockPosition === choice.position ? '✓' : ''}
                      </span>
                      <DockIcon position={choice.position} />
                      {choice.label}
                    </button>
                  ))}
                </div>
              </FloatingFocusManager>
            )}
          </FloatingPortal>
          {reportAction && <Tooltip content={reportAction.label}>
            <button
              className="ln-ai-description-action"
              onClick={handleReport}
              aria-label={reportAction.label}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M13.75 7a.75.75 0 0 1 .75.75v5.5A1.75 1.75 0 0 1 12.75 15h-9.5A1.75 1.75 0 0 1 1.5 13.25v-9.5A1.75 1.75 0 0 1 3.25 2h5.5a.75.75 0 0 1 0 1.5h-5.5a.25.25 0 0 0-.25.25v9.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25v-5.5a.75.75 0 0 1 .75-.75Z"/><path d="M14.5 1.5h-4a.75.75 0 0 0 0 1.5h2.19L6.22 9.47a.75.75 0 1 0 1.06 1.06L13.75 4V6.5a.75.75 0 0 0 1.5 0v-4a.75.75 0 0 0-.75-.75Z"/></svg>
            </button>
          </Tooltip>}
          <Tooltip content="Decrease text size">
            <button
              className="ln-ai-description-action ln-ai-description-text-action"
              onClick={() => setFontScale(v => (v > 0 ? (v - 1) as 0 | 1 : v))}
              aria-label="Decrease description text size"
              disabled={fontScale === 0}
            >
              A-
            </button>
          </Tooltip>
          <Tooltip content="Increase text size">
            <button
              className="ln-ai-description-action ln-ai-description-text-action"
              onClick={() => setFontScale(v => (v < 2 ? (v + 1) as 1 | 2 : v))}
              aria-label="Increase description text size"
              disabled={fontScale === 2}
            >
              A+
            </button>
          </Tooltip>
          <Tooltip content={maximized ? 'Restore original size' : 'Maximize description'}>
            <button
              className="ln-ai-description-action"
              onClick={() => setMaximized(v => !v)}
              aria-label={maximized ? 'Restore original description size' : 'Maximize description'}
            >
              {maximized ? (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M6.75 1a.75.75 0 0 1 .75.75v5a.75.75 0 0 1-.75.75h-5a.75.75 0 0 1 0-1.5h3.19L.72 1.78A.75.75 0 0 1 1.78.72L6 4.94V1.75A.75.75 0 0 1 6.75 1ZM9.25 15a.75.75 0 0 1-.75-.75v-5a.75.75 0 0 1 .75-.75h5a.75.75 0 0 1 0 1.5h-3.19l4.22 4.22a.75.75 0 1 1-1.06 1.06L10 11.06v3.19a.75.75 0 0 1-.75.75Z"/></svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M1.75 1a.75.75 0 0 0 0 1.5h3.19L.72 6.72a.75.75 0 0 0 1.06 1.06L6 3.56v3.19a.75.75 0 0 0 1.5 0v-5A.75.75 0 0 0 6.75 1h-5ZM14.25 15a.75.75 0 0 0 0-1.5h-3.19l4.22-4.22a.75.75 0 1 0-1.06-1.06L10 12.44V9.25a.75.75 0 0 0-1.5 0v5c0 .414.336.75.75.75h5Z"/></svg>
              )}
            </button>
          </Tooltip>
          <Tooltip content="Collapse description">
            <button
              type="button"
              className="ln-ai-description-close"
              onClick={onCollapse}
              aria-label="Collapse description"
            >
              {'\u25B6'}
            </button>
          </Tooltip>
        </div>
      </div>
      {sections && sections.length > 0 && (
        <div className="ln-ai-section-chips" role="navigation" aria-label="Report sections">
          {sections.length > 3 && (
            <select
              className="ln-ai-section-select"
              aria-label="Jump to report chapter"
              value={activeSection ?? ''}
              onChange={event => onFocusSection?.(event.target.value === '' ? null : Number(event.target.value))}
            >
              <option value="">All {sections.length} chapters</option>
              {sections.map(section => (
                <option key={section.n} value={section.n}>{section.n} {section.label}</option>
              ))}
            </select>
          )}
          {sections.map(section => (
            <button
              key={section.n}
              className={`ln-ai-section-chip${litSections.includes(section.n) ? ' ln-active' : ''}`}
              onClick={() => handleSectionChip(section.n)}
              aria-pressed={litSections.includes(section.n)}
              title={`${section.n} ${section.label}`}
            >
              {section.n} {section.label}
            </button>
          ))}
        </div>
      )}
      <div
        ref={bodyRef}
        className="ln-ai-description-body"
        onScroll={(e) => { savedScrollTop.current = e.currentTarget.scrollTop; }}
      >
        <div
          ref={mdRef}
          className="ln-ai-description-md"
          onClick={markdownLinks.onClick}
          onAuxClick={markdownLinks.onAuxClick}
          onKeyDown={markdownLinks.onKeyDown}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    </div>
  );
});
