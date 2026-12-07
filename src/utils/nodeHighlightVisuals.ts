/** Highlight/dim/glow styling shared by every node card renderer, so the color rule lives once. */
interface NodeHighlightStyle {
  /** True when either click-selection or an AI highlight applies. */
  isHighlighted: boolean;
  /** Border/left-accent color to substitute for the node's normal border/schema color. */
  highlightColor: string;
  /** Glow ring: yellow click, AI color, blue selection, or the plain (dimmed) card shadow. */
  boxShadow: string;
  /** Fade applied when another node is selected and this one is outside its neighbourhood. */
  opacity: number;
  /** Scale lift that makes a highlighted card stand off its neighbours. */
  transform: string;
  /** Stacking order raised for a highlighted card so its glow is not clipped by siblings. */
  zIndex: number;
}

/**
 * Resolves the highlight/dim/glow visuals every node card applies on top of its own size,
 * background and left-accent color.
 *
 * @param highlighted - Click-selection state; `'yellow'` is the plain click highlight.
 * @param aiHighlight - AI-authored highlight color/glow, when the model marked this node.
 * @param dimmed - Another node is selected and this one is out of scope. Omitted when the caller
 *   expresses the dim in CSS (see `LIT_CLASS_NAME` in `src/engine/nodeDecoration.ts`).
 */
export function resolveNodeHighlightStyle(
  highlighted: boolean | 'yellow' | undefined,
  aiHighlight: { color: string; glow: string; shadow: string } | undefined,
  dimmed?: boolean,
): NodeHighlightStyle {
  const isHighlighted = highlighted === true || highlighted === 'yellow';
  const isYellow = highlighted === 'yellow';
  const highlightColor = aiHighlight
    ? aiHighlight.color
    : isYellow ? 'var(--ln-highlight-yellow)' : 'var(--ln-highlight-blue)';
  const boxShadow = isYellow
    ? '0 0 0 4px var(--ln-highlight-yellow-glow), 0 8px 20px var(--ln-highlight-yellow-shadow)'
    : aiHighlight
      ? `0 0 0 5px ${aiHighlight.glow}, 0 8px 20px ${aiHighlight.shadow}`
      : isHighlighted
        ? '0 0 0 4px var(--ln-highlight-blue-glow), 0 8px 20px var(--ln-highlight-blue-shadow)'
        : dimmed
          ? 'var(--ln-node-shadow-dimmed)'
          : 'var(--ln-node-shadow)';
  return {
    isHighlighted,
    highlightColor,
    boxShadow,
    opacity: dimmed ? 0.25 : 1,
    transform: isHighlighted ? 'scale(1.05)' : 'scale(1)',
    zIndex: isHighlighted ? 1000 : 1,
  };
}

/**
 * Border, left accent and fill of a node card: a highlight colour replaces both borders, else the
 * schema colour marks the left edge.
 */
export function cardHighlightStyle(highlighted: boolean, highlightColor: string, schemaColor: string) {
  return {
    borderColor: highlighted ? highlightColor : 'var(--ln-node-border)',
    borderLeftColor: highlighted ? highlightColor : schemaColor,
    borderLeftWidth: 6,
    backgroundColor: 'var(--ln-node-bg)',
  };
}
