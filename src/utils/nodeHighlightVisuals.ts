/** Highlight/glow styling shared by every node card renderer, so the color rule lives once. */
interface NodeHighlightStyle {
  /** True when either click-selection or an AI highlight applies. */
  isHighlighted: boolean;
  /** Border/left-accent color to substitute for the node's normal border/schema color. */
  highlightColor: string;
  /** Glow ring: yellow click, AI color, blue selection, or the plain card shadow. */
  boxShadow: string;
  /** Scale lift that makes a highlighted card stand off its neighbours. */
  transform: string;
  /** Stacking order raised for a highlighted card so its glow is not clipped by siblings. */
  zIndex: number;
}

/**
 * Resolves the highlight/glow visuals every node card applies on top of its own size, background
 * and left-accent color. The selection dim is CSS (`src/index.css`), not part of this style.
 *
 * @param highlighted - Click-selection state; `'yellow'` is the plain click highlight.
 * @param aiHighlight - AI-authored highlight color/glow, when the model marked this node.
 */
export function resolveNodeHighlightStyle(
  highlighted: boolean | 'yellow' | undefined,
  aiHighlight: { color: string; glow: string; shadow: string } | undefined,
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
        : 'var(--ln-node-shadow)';
  return {
    isHighlighted,
    highlightColor,
    boxShadow,
    transform: isHighlighted ? 'scale(1.05)' : 'scale(1)',
    zIndex: isHighlighted ? 1000 : 1,
  };
}

/** A highlight colour replaces both borders; otherwise the schema colour marks the left edge. */
export function cardHighlightStyle(highlighted: boolean, highlightColor: string, schemaColor: string) {
  return {
    borderColor: highlighted ? highlightColor : 'var(--ln-node-border)',
    borderLeftColor: highlighted ? highlightColor : schemaColor,
    borderLeftWidth: 6,
    backgroundColor: 'var(--ln-node-bg)',
    /** Read by the dim rules in `src/index.css`, which fade the accent. */
    '--ln-node-accent': schemaColor,
  };
}
