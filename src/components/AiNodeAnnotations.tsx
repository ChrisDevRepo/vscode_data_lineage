import type { CSSProperties, ReactElement } from 'react';
import { Tooltip } from './ui/Tooltip';
import type { AiBadge, AiHighlight } from '../engine/types';

/**
 * Gap in CSS px between the node box and its AI badge or footnote. `AI_BADGE_BAND` and
 * `AI_NOTE_BAND` in `src/engine/graphBuilder.ts` reserve layout space for this offset; change both
 * together. The gap is in the node's zoom-scaled space because the annotations are children of
 * the node box, not portals.
 * @internal
 */
export const AI_ANNOTATION_NODE_GAP = 6;

const badgeStyle: CSSProperties = {
  position: 'absolute',
  bottom: `calc(100% + ${AI_ANNOTATION_NODE_GAP}px)`,
  left: '50%',
  transform: 'translateX(-50%)',
};

const noteStyle: CSSProperties = {
  position: 'absolute',
  top: `calc(100% + ${AI_ANNOTATION_NODE_GAP}px)`,
  left: '50%',
  transform: 'translateX(-50%)',
};

/** Splits an AI section badge `"N label"` into number and label; null for other text. */
export function parseSectionBadge(text: string): { n: number; label: string } | null {
  const match = /^(\d+)\s+(.+)$/.exec(text);
  return match ? { n: Number(match[1]), label: match[2] } : null;
}

/**
 * Top-of-node AI badge for object and column views. Labels wider than 180px truncate with an
 * ellipsis; the tooltip and accessible name carry the full text. `emphasis` dims the badges of
 * sections that are not focused.
 */
export function AiBadgeToolbar({ text, emphasis }: AiBadge) {
  const className = `ln-ai-badge${emphasis ? ` ln-ai-badge-${emphasis}` : ''}`;
  return (
    <div style={badgeStyle}>
      <Tooltip content={text} placement="top">
        <div className={className} role="note" aria-label={text}>{text}</div>
      </Tooltip>
    </div>
  );
}

/** Bottom-of-node AI footnote for object and column views; first line only, full text on hover. */
export function AiNoteToolbar({ text }: { text: string }) {
  return (
    <div style={noteStyle}>
      <Tooltip content={text} placement="bottom" multiline maxWidth={400} delay={300}>
        <div className="ln-ai-note-label">{text.split('\n')[0]}</div>
      </Tooltip>
    </div>
  );
}

/** Group role and accessible name for a highlighted node; empty without an AI highlight. */
export function aiHighlightGroupProps(highlight: AiHighlight | undefined) {
  return highlight ? { role: 'group', 'aria-label': highlight.label } : {};
}

/** Wraps a highlighted node's title with its group label as tooltip; passthrough without one. */
export function AiHighlightTooltip({ highlight, children }: { highlight: AiHighlight | undefined; children: ReactElement }) {
  return highlight ? <Tooltip content={highlight.label} placement="top" asChild>{children}</Tooltip> : children;
}
