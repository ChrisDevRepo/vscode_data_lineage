import { useState } from 'react';
import { Composite, CompositeItem } from '@floating-ui/react';
import { STRIP_WIDTH, type PaneId } from '../ui/paneLayout';
import { Tooltip } from './ui/Tooltip';

export interface PaneTab {
  pane: PaneId;
  text: string;
  /** Accessible name: what a click does now. */
  label: string;
  /** Full text shown on hover. */
  tip: string;
  open: boolean;
  /** Id of the pane; absent while the pane is not mounted. */
  controls?: string;
}

interface PaneStripProps {
  tabs: readonly PaneTab[];
  onToggle: (pane: PaneId, open: boolean) => void;
  tabRef: (pane: PaneId, element: HTMLElement | null) => void;
}

/** The tabs at the right edge: one tab stop, arrow keys between tabs, Enter opens or collapses. */
export function PaneStrip({ tabs, onToggle, tabRef }: PaneStripProps) {
  const [active, setActive] = useState(0);
  return (
    <Composite
      className="ln-pane-strip"
      style={{ width: STRIP_WIDTH }}
      role="toolbar"
      aria-label="Panes"
      orientation="vertical"
      activeIndex={Math.min(active, tabs.length - 1)}
      onNavigate={setActive}
    >
      {tabs.map(({ pane, text, label, tip, open, controls }) => (
        <Tooltip key={pane} content={tip} placement="left" asChild>
          <CompositeItem
            ref={(element: HTMLElement | null) => tabRef(pane, element)}
            render={(
              <button
                className="ln-pane-tab"
                data-pane={pane}
                aria-expanded={open}
                aria-controls={controls}
                aria-label={label}
                aria-description={tip === label ? undefined : tip}
                onClick={() => onToggle(pane, !open)}
              >
                <span className="ln-pane-tab-text">{text}</span>
              </button>
            )}
          />
        </Tooltip>
      ))}
    </Composite>
  );
}
