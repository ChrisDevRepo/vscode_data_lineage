import { memo, type ReactNode } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from '@xyflow/react';
import { Tooltip } from './ui/Tooltip';
import { COLUMN_TRANSFORM_DIRECTION, type ColumnTransformClass } from '../engine/shared/bridgeContract';
import { COLUMN_EDGE_DIM_OPACITY, COLUMN_TRANSFORM_CLASS_LABELS } from '../engine/columnTraceView';
import type { ColumnLineState } from '../engine/columnTraceView';

/** Stroke width of a column-view edge lit by hover or selection. */
const LIT_STROKE_WIDTH = 1.6;

/** Stroke width of a column-view edge outside the lit set. */
const DIM_STROKE_WIDTH = 1;

/**
 * Dash pattern for object-level lines, which carry no column value. A combined line of indirect
 * columns is dashed too.
 */
const INDIRECT_DASH_PATTERN = '5 4';

/** Outer size, in px, of the marker chip centred on the edge path. */
const COLUMN_EDGE_CHIP_SIZE = 32;

/** Size, in px, of a glyph drawn inside the chip. */
const CHIP_GLYPH_SIZE = 20;

/** How many class glyphs the chip shows before the remainder collapses into a count. */
const CHIP_MAX_GLYPHS = 2;

/**
 * Edge payload. The index signature satisfies React Flow's edge-data constraint; the canvas
 * resolves `lit`.
 */
export interface ColumnTraceEdgeData extends Record<string, unknown> {
  /** Whether the value changed between the two endpoints. */
  state: ColumnLineState;
  /** Inside the lit set: the hovered column path, or the selected node's edges. */
  lit: boolean;
  /** Lit by a narrowing (hovered or selected column path or node): the chip takes the highlight. */
  focused?: boolean;
  /** Source column name as recorded, for the marker's hover text. */
  sourceColumn: string;
  /** Target column name as recorded, for the marker's hover text. */
  targetColumn: string;
  /** Transform classes the model recorded; absent on an unclassified edge. */
  transforms?: ColumnTransformClass[];
  /** One-clause model note for the edge; absent whenever the model offered none. */
  note?: string;
  /** Object-level dependency, not a column thread; drawn dashed. Chipped only when it combines
  * indirect columns. */
  objectLevel?: boolean;
  /** Indirect columns a combined object-level line stands for, named in its tooltip. */
  columns?: string[];
}

export { COLUMN_TRANSFORM_CLASS_LABELS };

/**
 * Distinct classes an edge marks, one glyph and label each. A value-only edge stays unmarked.
 * `pass_through` is kept only on combined lines and beside a combine or filter class.
 */
function markedTransformClasses(transforms: readonly ColumnTransformClass[] | undefined, combinedLine: boolean): ColumnTransformClass[] {
  const classes = [...new Set(transforms ?? [])];
  const keepIdentity = combinedLine || classes.some(c => COLUMN_TRANSFORM_DIRECTION[c] === 'INDIRECT');
  return keepIdentity ? classes : classes.filter(c => c !== 'pass_through');
}

/**
 * Marker chip tooltip: class names, then the model's note or the structural fallback. A
 * `pass_through`-only column edge renders no chip, so it never reaches here. Exported for tests
 * without hover.
 * @internal
 */
export function describeColumnEdge(data: Pick<ColumnTraceEdgeData, 'sourceColumn' | 'targetColumn' | 'transforms' | 'note' | 'columns'>): string {
  const classes = markedTransformClasses(data.transforms, !!data.columns);
  if (data.columns) {
    const columns = data.columns.join(', ');
    const role = classes.some(c => COLUMN_TRANSFORM_DIRECTION[c] === 'DIRECT') ? 'used here, off the traced path' : 'shapes which rows reach here';
    return `${classes.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]).join(' + ')}:\n${data.note ? `${columns}\n${data.note}` : `${columns} — ${role}.`}`;
  }
  if (classes.length === 0) {
    return data.note ?? `${data.sourceColumn} → ${data.targetColumn} — the value changes here.`;
  }
  const detail = data.note ?? `${data.sourceColumn} → ${data.targetColumn} — the value changes here.`;
  return `${classes.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]).join(' + ')}:\n${detail}`;
}

function GlyphSvg({ transformClass, size, children }: { transformClass: ColumnTransformClass; size: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-transform-class={transformClass}
    >
      {children}
    </svg>
  );
}

/**
 * Inline SVG glyph per transform class: stroked primitives in a shared 24-unit box. Direction is
 * shown by the line's dash, never by the chip.
 */
export function TransformClassGlyph({ transformClass, size = CHIP_GLYPH_SIZE }: { transformClass: ColumnTransformClass; size?: number }) {
  switch (transformClass) {
    case 'pass_through':
      return (
        <GlyphSvg transformClass={transformClass} size={size}>
          <path d="M4 12h14" />
          <path d="M14 8l4 4-4 4" />
        </GlyphSvg>
      );
    case 'compute':
      return (
        <GlyphSvg transformClass={transformClass} size={size}>
          <text
            x="12"
            y="12"
            textAnchor="middle"
            dominantBaseline="central"
            fill="currentColor"
            stroke="none"
            fontSize="15"
            fontStyle="italic"
            fontWeight="600"
            fontFamily="var(--ln-font-family)"
          >
            fx
          </text>
        </GlyphSvg>
      );
    case 'aggregate':
      return (
        <GlyphSvg transformClass={transformClass} size={size}>
          <path d="M18 5H6l7 7-7 7h12" />
        </GlyphSvg>
      );
    case 'combine':
      return (
        <GlyphSvg transformClass={transformClass} size={size}>
          <circle cx="9" cy="12" r="6" />
          <circle cx="15" cy="12" r="6" />
        </GlyphSvg>
      );
    case 'filter':
      return (
        <GlyphSvg transformClass={transformClass} size={size}>
          <path d="M4 5h16l-6.5 7.2V19l-3-2.4v-4.4L4 5Z" />
        </GlyphSvg>
      );
  }
}

/**
 * Open ring for an unclassified chip. It has no orientation and stays unfilled, since a filled
 * dot means a view in the legend. r=7 in the 24-unit box renders as ~5.8px in the 20px glyph box.
 * @internal
 */
export function ColumnTransformGlyph() {
  return (
    <svg
      width={CHIP_GLYPH_SIZE}
      height={CHIP_GLYPH_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.6}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="7" />
    </svg>
  );
}

/**
 * Column-view edge with its marker chip when the trace recorded a transform. A custom edge rather
 * than React Flow's `label`, which has no pointer callback; the chip is the hover trigger.
 * Classified edges show one glyph per class (capped, the rest as a count); unclassified edges show
 * the neutral ring.
 */
export const ColumnTraceEdge = memo(function ColumnTraceEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
}: EdgeProps) {
  const { state, lit, focused, sourceColumn, targetColumn, transforms, note, columns, objectLevel } = (data ?? {}) as ColumnTraceEdgeData;
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const opacity = lit ? 1 : `var(--ln-dim-column-opacity, ${COLUMN_EDGE_DIM_OPACITY})`;
  const classes = markedTransformClasses(transforms, !!columns);
  const identityOnly = (transforms?.length ?? 0) > 0 && classes.length === 0;
  const showChip = objectLevel ? classes.length > 0 : !identityOnly && (state === 'transformation' || classes.length > 0);
  const shown = classes.slice(0, CHIP_MAX_GLYPHS);
  const overflow = classes.length - shown.length;
  const stroke = lit ? 'var(--ln-focus-border)' : 'var(--ln-edge-color)';
  const description = showChip ? describeColumnEdge({ sourceColumn, targetColumn, transforms, note, columns }) : '';

  return (
    <>
      <BaseEdge
        path={edgePath}
        markerEnd={markerEnd}
        style={{
          stroke,
          strokeWidth: lit ? LIT_STROKE_WIDTH : DIM_STROKE_WIDTH,
          opacity,
          ...(objectLevel ? { strokeDasharray: INDIRECT_DASH_PATTERN } : {}),
        }}
      />
      {showChip && (
        <EdgeLabelRenderer>
          <Tooltip
            content={description}
            placement="top"
            delay={200}
            multiline
            asChild
          >
            <div
              className="nodrag nopan ln-column-edge-chip"
              tabIndex={0}
              aria-label={description}
              data-focused={focused ? 'true' : undefined}
              style={{
                position: 'absolute',
                transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
                minWidth: COLUMN_EDGE_CHIP_SIZE,
                height: COLUMN_EDGE_CHIP_SIZE,
                padding: shown.length > 1 ? '0 5px' : 0,
                gap: shown.length > 1 ? 1 : 0,
                opacity,
                pointerEvents: 'all',
              }}
            >
              {shown.length > 0
                ? shown.map(c => <TransformClassGlyph key={c} transformClass={c} />)
                : <ColumnTransformGlyph />}
              {overflow > 0 && (
                <span aria-hidden="true" style={{ fontSize: 10, fontWeight: 700, lineHeight: 1 }}>
                  +{overflow}
                </span>
              )}
            </div>
          </Tooltip>
        </EdgeLabelRenderer>
      )}
    </>
  );
});
