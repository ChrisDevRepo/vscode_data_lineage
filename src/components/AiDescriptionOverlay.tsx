import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FloatingFocusManager, FloatingPortal, useInteractions, useListNavigation } from '@floating-ui/react';
import 'katex/dist/katex.min.css';
import { Tooltip } from './ui/Tooltip';
import { useDropdown } from '../hooks/useDropdown';
import { useHost } from '../contexts/HostContext';
import { AI_SECTION_ID_PREFIX, renderAiMarkdown } from './markdown/renderAiMarkdown';
import { useMarkdownLinks } from './markdown/useMarkdownLinks';
import { useSqlColorizing } from './markdown/useSqlColorizing';
import { ShortcutContext } from '../hooks/useKeyboardShortcut';
import { SHORTCUT_KEYS, hasShortcutModifier, isTextEntryTarget } from '../ui/keyboardShortcuts';

/** Which edge of the canvas the report column is docked against. */
export type AiDockPosition = 'right' | 'left' | 'bottom';

/**
 * Border-box size in px, padding included. The canvas reserves exactly this space, so a content
 * box would let the graph overlap the panel padding.
 */
export function panelBorderBox(entry: ResizeObserverEntry): { width: number; height: number } {
  const box = entry.borderBoxSize[0];
  return { width: Math.round(box.inlineSize), height: Math.round(box.blockSize) };
}

const DOCK_CHOICES: ReadonlyArray<{ position: AiDockPosition; label: string }> = [
  { position: 'left', label: 'Dock left' },
  { position: 'bottom', label: 'Dock bottom' },
  { position: 'right', label: 'Dock right' },
];

/** Expand glyph of the collapsed rail, pointing the way the panel reopens. */
const RAIL_TOGGLE_GLYPH: Readonly<Record<AiDockPosition, string>> = {
  right: '\u25C0',
  left: '\u25B6',
  bottom: '\u25B2',
};

/** Collapse arrow, pointing toward the edge the panel folds into. */
const COLLAPSE_GLYPH: Readonly<Record<AiDockPosition, string>> = {
  right: '\u25B6',
  left: '\u25C0',
  bottom: '\u25BC',
};

/** Dock icon adapted from the Codicons `layout-panel*` set. */
function DockIcon({ position }: { position: AiDockPosition }) {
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
  description: string;
  /** Whether the report column is expanded — controlled by the canvas so it can reserve width. */
  expanded: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Numbered sections for the navigation chips; absent when no badges were bridged. */
  sections?: readonly AiReportSection[];
  /** Focused section number, or `null` for none; the scroll target. */
  activeSection?: number | null;
  /** Called when a section chip is (de)selected; the canvas highlights that section's nodes. */
  onFocusSection?: (n: number | null) => void;
  /** Called when a `#focus-node:<nodeId>` link is clicked. */
  onFocusNode?: (nodeId: string) => void;
  /** Dock edge, defaults to `'right'`. */
  dockPosition?: AiDockPosition;
  onDockPositionChange?: (position: AiDockPosition) => void;
  /** Called with the panel's content-box size after a resize drag or dock switch. */
  onPanelResize?: (width: number, height: number) => void;
  /** Tooltip and accessible name of the report action; `false` hides it. */
  reportAction?: ReportAction | false;
}

/** A host's report action: it receives the report markdown as an `ai-report` message. */
export interface ReportAction {
  label: string;
}

const DEFAULT_REPORT_ACTION: ReportAction = { label: 'Open in editor' };

/**
 * AI report column docked to one canvas edge. Renders GFM and KaTeX. Collapsed, it shrinks to a
 * rail. Section chips scroll the document and highlight that section's nodes via `onFocusSection`.
 */
export const AiDescriptionOverlay = memo(function AiDescriptionOverlay({
  viewName,
  description,
  expanded,
  onExpandedChange,
  sections,
  activeSection,
  onFocusSection,
  onFocusNode,
  dockPosition = 'right',
  onDockPositionChange,
  onPanelResize,
  reportAction = DEFAULT_REPORT_ACTION,
}: AiDescriptionOverlayProps) {
  const host = useHost();
  const [maximized, setMaximized] = useState(false);
  const [fontScale, setFontScale] = useState<0 | 1 | 2>(0);
  const dockMenu = useDropdown();
  const dockMenuItemsRef = useRef<Array<HTMLElement | null>>([]);
  const [dockMenuActiveIndex, setDockMenuActiveIndex] = useState<number | null>(null);
  const dockMenuListNav = useListNavigation(dockMenu.context, {
    listRef: dockMenuItemsRef,
    activeIndex: dockMenuActiveIndex,
    onNavigate: setDockMenuActiveIndex,
    loop: true,
  });
  const dockMenuNav = useInteractions([dockMenuListNav]);

  const anchorRef = useRef<HTMLDivElement | null>(null);
  /** Observes the panel while expanded; re-runs on dock switch to report the new edge's size. */
  useEffect(() => {
    if (!expanded || !onPanelResize) return;
    const el = anchorRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = panelBorderBox(entry);
      onPanelResize(width, height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, onPanelResize, dockPosition]);

  const litSections = activeSection != null ? [activeSection] : [];

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);
  useEffect(() => {
    if (expanded && bodyRef.current) bodyRef.current.scrollTop = savedScrollTop.current;
  }, [expanded]);

  useEffect(() => {
    if (activeSection == null) return;
    bodyRef.current?.querySelector(`#${AI_SECTION_ID_PREFIX}${activeSection}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [activeSection]);

  const shortcuts = React.useContext(ShortcutContext);
  function handlePaneKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || hasShortcutModifier(e) || isTextEntryTarget(e.target) ||
        !(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (dockMenu.isOpen) dockMenu.close();
      else handleCollapse();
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

  function handleCollapse() {
    setMaximized(false);
    onExpandedChange?.(false);
  }

  function handleReport() {
    host.post({ type: 'ai-report', markdown: description });
  }

  function handleSectionChip(n: number) {
    onFocusSection?.(activeSection === n ? null : n);
  }

  const openExternal = !!host.actions?.openExternal;
  const html = useMemo(() => renderAiMarkdown(description, { openExternal }), [description, openExternal]);
  const mdRef = useRef<HTMLDivElement | null>(null);
  // The body mounts only while expanded, so expanding re-runs the colorizing for the new body.
  useSqlColorizing(mdRef, html, expanded);
  const railName = viewName || 'AI Report';
  const overlayClassName = [
    'ln-ai-description-overlay',
    maximized ? 'ln-ai-description-overlay-maximized' : '',
    `ln-ai-description-font-${fontScale}`,
  ].filter(Boolean).join(' ');
  const anchorClassName = [
    'ln-ai-description-anchor',
    dockPosition !== 'right' ? `ln-ai-description-anchor-${dockPosition}` : '',
    maximized ? 'ln-ai-description-anchor-maximized' : '',
  ].filter(Boolean).join(' ');
  const railwrapClassName = [
    'ln-ai-description-railwrap',
    dockPosition !== 'right' ? `ln-ai-description-railwrap--${dockPosition}` : '',
  ].filter(Boolean).join(' ');

  if (!expanded) {
    return (
      <div className={railwrapClassName}>
        <button
          className="ln-ai-description-rail"
          onClick={() => onExpandedChange?.(true)}
          aria-expanded={false}
          aria-label="Expand AI report"
        >
          <span className="ln-ai-description-rail-name">{railName}</span>
          <span className="ln-ai-description-rail-toggle">{RAIL_TOGGLE_GLYPH[dockPosition]}</span>
        </button>
      </div>
    );
  }

  return (
    <div className={anchorClassName} ref={anchorRef}>
      <div className={overlayClassName} onKeyDown={handlePaneKeyDown}>
        <div className="ln-ai-description-header">
          <span className="ln-ai-description-title text-[10px] font-semibold ln-text-muted uppercase tracking-wide">
            {railName}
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
            <button
              className="ln-ai-description-close"
              onClick={handleCollapse}
              aria-label="Collapse description"
            >
              {COLLAPSE_GLYPH[dockPosition]}
            </button>
          </div>
        </div>
        {sections && sections.length > 0 && (
          <div className="ln-ai-section-chips" role="navigation" aria-label="Report sections">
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
    </div>
  );
});
