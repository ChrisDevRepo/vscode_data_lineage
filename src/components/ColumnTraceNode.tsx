import { memo, useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Handle, Position, useReactFlowStoreApi } from '@xyflow/react';
import {
  columnHandleId,
  columnRowKey,
  COLUMN_NODE_WIDTH,
  COLUMN_NODE_HEADER_HEIGHT,
  COLUMN_NODE_BORDER_WIDTH,
  COLUMN_ROW_HEIGHT,
  COLUMN_FACT_LINE_HEIGHT,
  COLUMN_TRANSFORM_NODE_WIDTH,
  COLUMN_TRANSFORM_CIRCLE_DIAMETER,
  COLUMN_TRANSFORM_NAME_STRIP_HEIGHT,
  COLUMN_TRANSFORM_NODE_HEIGHT,
  COLUMN_TRANSFORM_PORT_SPREAD,
  type ColumnTraceRow,
  type ColumnTraceStepFact,
  type ColumnLineState,
} from '../engine/columnTraceView';
import { useColumnHover } from '../contexts/ColumnHoverContext';
import { TYPE_COLORS, SHORT_TYPE_LABELS, getSchemaColor } from '../utils/schemaColors';
import { cardHighlightStyle, resolveNodeHighlightStyle } from '../utils/nodeHighlightVisuals';
import { Tooltip } from './ui/Tooltip';
import { COLUMN_TRANSFORM_CLASS_LABELS } from './ColumnTraceEdge';
import { AiBadgeToolbar, AiNoteToolbar, AiHighlightTooltip, aiHighlightGroupProps } from './AiNodeAnnotations';
import { TraceControlsRail, TraceNeighborPickerToolbar } from './CustomNode';
import { useTraceNeighborPicker } from '../hooks/useTraceNeighborPicker';
import { COLUMN_TRANSFORM_CLASSES } from '../engine/shared/bridgeContract';
import type { ColumnTraceNodeData, ObjectType } from '../engine/types';

function lineStateColor(state: ColumnLineState | undefined): string {
  if (state === 'transformation') return 'var(--ln-ai-bu)';
  if (state === 'passthrough') return 'var(--ln-fg-muted)';
  return 'var(--ln-fg-dim)';
}

/**
 * Row hover and focus transition. `index.css` handles both host and OS reduced-motion preferences.
 */
const ROW_TRANSITION = 'background-color 120ms ease';

/** Tint of a row on the active column thread — the lit-edge colour, softened behind the text. */
const THREAD_ROW_BACKGROUND = 'color-mix(in srgb, var(--ln-focus-border) 18%, transparent)';

function rowCenter(index: number): number {
  return COLUMN_NODE_HEADER_HEIGHT + index * COLUMN_ROW_HEIGHT + COLUMN_ROW_HEIGHT / 2;
}

/**
 * Handle geometry for a transform node. The circle is the whole body at a fixed size; ports fan
 * across its arc ({@link COLUMN_TRANSFORM_PORT_SPREAD} apart, closer with more ports) so edges meet
 * the visible stroke.
 */
function transformPortGeometry(portCount: number, width: number, height: number) {
  const cx = width / 2;
  const cy = (height - COLUMN_TRANSFORM_NAME_STRIP_HEIGHT) / 2;
  const radius = COLUMN_TRANSFORM_CIRCLE_DIAMETER / 2;
  const arcSpan = radius * 0.86;
  const spread = portCount > 1 ? Math.min(COLUMN_TRANSFORM_PORT_SPREAD, (2 * arcSpan) / (portCount - 1)) : 0;
  const first = cy - ((portCount - 1) * spread) / 2;
  return { cx, cy, radius, portY: (index: number) => first + index * spread };
}

/** Half the rendered handle box (`w-2 h-2`), subtracted so the anchor point sits at its centre. */
const HANDLE_HALF = 4;

/**
 * Offset of one row's invisible edge handle. Transform ports sit on the circle arc; table card
 * ports sit on the row centre.
 */
function portHandleStyle(view: ColumnTraceNodeData['view'], index: number, side: 'source' | 'target'): CSSProperties {
  if (!view.isTransformNode) return { top: rowCenter(index) };
  const width = view.width || COLUMN_TRANSFORM_NODE_WIDTH;
  const height = view.height || COLUMN_TRANSFORM_NODE_HEIGHT;
  const { cx, cy, radius, portY } = transformPortGeometry(view.rows.length, width, height - (view.localFacts ? COLUMN_FACT_LINE_HEIGHT : 0));
  const y = portY(index);
  const dx = Math.sqrt(Math.max(radius * radius - (y - cy) ** 2, 0));
  return { top: y - HANDLE_HALF, left: (side === 'source' ? cx + dx : cx - dx) - HANDLE_HALF };
}

/**
 * One muted, ellipsized line of class counts (`combine 2 · filter 1`); the tooltip lists each fact.
 */
function FactSummary({ facts, style }: { facts: readonly ColumnTraceStepFact[]; style?: CSSProperties }) {
  const text = COLUMN_TRANSFORM_CLASSES
    .map(c => ({ c, count: facts.filter(f => f.classes.includes(c)).length }))
    .filter(({ count }) => count > 0)
    .map(({ c, count }) => `${c} ${count}`)
    .join(' · ');
  const full = facts.map(f => `${f.node}.${f.column} — ${f.classes.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]).join(' + ')}`).join('\n');
  return (
    <Tooltip content={full} multiline asChild>
      <div
        role="img"
        aria-label={`Indirect columns: ${text}`}
        className="text-[9px]"
        style={{ boxSizing: 'border-box', height: COLUMN_FACT_LINE_HEIGHT, padding: '0 8px', flexShrink: 0, color: 'var(--ln-fg-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...style }}
      >
        {text}
      </div>
    </Tooltip>
  );
}

function ColumnTraceRowLine({
  identifierCaseSensitive,
  row,
  nodeId,
  nodeTitle,
  lineState,
  startsIndirect,
  focused,
  isTabStop,
  registerRef,
  onKeyDown,
  onFocusStart,
  onFocusEnd,
}: {
  identifierCaseSensitive?: boolean;
  row: ColumnTraceRow;
  nodeId: string;
  nodeTitle: string;
  lineState: ColumnLineState | undefined;
  /** First of the indirect-only rows, which follow the direct rows below a dashed rule. */
  startsIndirect: boolean;
  focused: boolean;
  isTabStop: boolean;
  registerRef: (name: string, el: HTMLDivElement | null) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, name: string) => void;
  onFocusStart: () => void;
  onFocusEnd: () => void;
}) {
  const { hoveredPath, onColumnHover, onColumnSelect, pinnedRow } = useColumnHover();
  const rowKey = columnRowKey(nodeId, row.name, identifierCaseSensitive);
  const isHoveredRow = !!hoveredPath?.has(rowKey);
  const isDeemphasised = !!hoveredPath && !isHoveredRow;
  const isPinnedRow = pinnedRow === rowKey;

  const style: CSSProperties = {
    height: COLUMN_ROW_HEIGHT,
    boxSizing: 'border-box',
    ...(startsIndirect ? { borderTop: '1px dashed var(--ln-border-light)' } : {}),
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '0 8px',
    backgroundColor: isHoveredRow ? THREAD_ROW_BACKGROUND : 'transparent',
    boxShadow: focused ? 'inset 0 0 0 2px var(--ln-focus-border)'
      : isPinnedRow ? 'inset 0 0 0 2px var(--ln-highlight-yellow)'
      : isHoveredRow ? 'inset 3px 0 0 var(--ln-focus-border)'
      : undefined,
    transition: ROW_TRANSITION,
  };

  const marks = row.indirect?.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]);
  const ariaLabel = `${nodeTitle} column ${row.name}${row.dataType ? `, ${row.dataType}` : ''}${row.computed !== undefined ? ', computed' : ''}${marks ? `, ${marks.join(' · ')}` : ''}`;

  return (
    <div
      ref={el => registerRef(row.name, el)}
      style={style}
      role="listitem"
      data-off-thread={isDeemphasised || undefined}
      tabIndex={isTabStop ? 0 : -1}
      aria-label={ariaLabel}
      data-indirect={row.indirect?.join(' ')}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          onColumnSelect(nodeId, row.name);
          return;
        }
        onKeyDown(event, row.name);
      }}
      onClick={event => { event.stopPropagation(); onColumnSelect(nodeId, row.name); }}
      onMouseEnter={() => onColumnHover(nodeId, row.name)}
      onMouseLeave={() => onColumnHover(nodeId, null)}
      aria-current={isPinnedRow ? 'true' : undefined}
      onFocus={() => { onFocusStart(); onColumnHover(nodeId, row.name); }}
      onBlur={() => { onFocusEnd(); onColumnHover(nodeId, null); }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: 999,
          flexShrink: 0,
          // A ring off the thread, a filled dot otherwise: visible where muted equals body text.
          ...(isDeemphasised
            ? { boxShadow: `inset 0 0 0 1px ${lineStateColor(lineState)}` }
            : { backgroundColor: lineStateColor(lineState) }),
        }}
      />
      <span className="text-[10px]" style={{ color: row.indirectOnly || isDeemphasised ? 'var(--ln-fg-muted)' : 'var(--ln-fg)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: isHoveredRow ? 600 : 400 }}>
        {row.name}
      </span>
      {marks && (
        <Tooltip content={row.clause ?? marks.join(' · ')} placement="top" multiline asChild>
          <span className="text-[10px]" aria-hidden="true" style={{ color: 'var(--ln-fg-muted)', flexShrink: 0, fontStyle: 'italic', whiteSpace: 'nowrap' }}>
            {marks.join(' · ')}
          </span>
        </Tooltip>
      )}
      {row.computed !== undefined && (
        <Tooltip content={row.computed || 'Computed column'} placement="top" multiline asChild>
          <span className="text-[9px]" style={{ color: 'var(--ln-fg-muted)', flexShrink: 0 }}>computed</span>
        </Tooltip>
      )}
      {row.dataType && (
        <span className="text-[9px]" style={{ color: 'var(--ln-fg-muted)', flexShrink: 0, whiteSpace: 'nowrap' }}>
          {row.dataType}
        </span>
      )}
    </div>
  );
}

/** Process cog in the Lucide "settings" silhouette, lightly filled so it reads at 18px. */
function GearGlyph() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillOpacity={0.18}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" fill="var(--ln-bg-elevated)" fillOpacity={1} />
    </svg>
  );
}

/**
 * Transform hub for a procedure or scalar function: a circle with a gear. The circle is the whole
 * node and carries the selection stroke. It keeps the column card's id, click wiring and port
 * handles so neighbours and the column thread behave the same. The name strip sits under it.
 */
function TransformNodeBody({ view, nodeTitle, aiHighlight, strokeColor, boxShadow, schemaColor }: {
  view: ColumnTraceNodeData['view'];
  nodeTitle: string;
  /** AI group of the hub; its label is the title's hover text. */
  aiHighlight: ColumnTraceNodeData['aiHighlight'];
  /** Circle stroke — the schema colour, or the highlight colour while the node is selected. */
  strokeColor: string;
  /** Selection glow, drawn on the circle; no card box surrounds it. */
  boxShadow: string | undefined;
  /** Source-policy-aware color already computed by the owning node. */
  schemaColor: string;
}) {
  const width = view.width || COLUMN_TRANSFORM_NODE_WIDTH;
  const height = view.height || COLUMN_TRANSFORM_NODE_HEIGHT;
  const factLine = view.localFacts ? COLUMN_FACT_LINE_HEIGHT : 0;
  const { cx, cy, radius } = transformPortGeometry(view.rows.length, width, height - factLine);

  return (
    <>
      <div
        aria-hidden="true"
        className="ln-node-hub"
        style={{
          position: 'absolute',
          left: cx - radius,
          top: cy - radius,
          width: radius * 2,
          height: radius * 2,
          borderRadius: '50%',
          border: `1px solid ${strokeColor}`,
          background: `color-mix(in srgb, ${schemaColor} 10%, var(--ln-bg-elevated))`,
          boxShadow,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--ln-fg-muted)',
          pointerEvents: 'none',
        }}
      >
        <GearGlyph />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: factLine,
          height: COLUMN_TRANSFORM_NAME_STRIP_HEIGHT,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '0 4px',
        }}
      >
        <AiHighlightTooltip highlight={aiHighlight}>
          <span className="text-[10px]" style={{ color: 'var(--ln-fg)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {nodeTitle}
          </span>
        </AiHighlightTooltip>
      </div>
      {view.localFacts && <FactSummary facts={view.localFacts} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, textAlign: 'center' }} />}
    </>
  );
}

function ColumnTraceNodeComponent({ id, data }: { id: string; data: ColumnTraceNodeData }) {
  const { view } = data;
  const [focusedRow, setFocusedRow] = useState<string | null>(null);
  const { hoveredPath: threadPath, pinnedRow } = useColumnHover();
  const { picker, applyTraceAction, closePicker, selectPickerOption } = useTraceNeighborPicker(data.traceControls);

  const [activeRow, setActiveRow] = useState<string | null>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const registerRowRef = useCallback((name: string, el: HTMLDivElement | null) => {
    if (el) rowElements.current.set(name, el);
    else rowElements.current.delete(name);
  }, []);

  const card = useRef<HTMLDivElement>(null);
  const { optionsStore } = useReactFlowStoreApi();
  const rowNames = view.rows.map(row => row.name);
  const ports = JSON.stringify([data.identifierCaseSensitive, view.isTransformNode, rowNames]);
  const measuredPorts = useRef(ports);
  useLayoutEffect(() => {
    if (measuredPorts.current === ports) return;
    measuredPorts.current = ports;
    // A replacement trace can change port IDs without resizing the node. Use the actual
    // element because a quoted SQL identifier can contain CSS selector delimiters.
    const nodeElement = card.current?.closest<HTMLDivElement>('.react-flow__node');
    if (!nodeElement) return;
    const frame = requestAnimationFrame(() => optionsStore.getState().updateNodeInternals(
      new Map([[id, { id, nodeElement, force: true }]]), { triggerFitView: false },
    ));
    return () => cancelAnimationFrame(frame);
  }, [id, optionsStore, ports]);
  const tabStopRow = activeRow && rowNames.includes(activeRow) ? activeRow : rowNames[0];

  const handleRowKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>, name: string) => {
    const names = view.rows.map(row => row.name);
    const from = names.indexOf(name);
    if (from < 0) return;
    const to =
      event.key === 'ArrowDown' ? Math.min(from + 1, names.length - 1)
      : event.key === 'ArrowUp' ? Math.max(from - 1, 0)
      : event.key === 'Home' ? 0
      : event.key === 'End' ? names.length - 1
      : -1;
    if (to < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const target = names[to];
    setActiveRow(target);
    rowElements.current.get(target)?.focus();
  }, [view.rows]);

  const icon = TYPE_COLORS[view.objectType as ObjectType]?.icon ?? '▪';
  const typeLabel = SHORT_TYPE_LABELS[view.objectType as ObjectType] ?? view.objectType;
  const schemaColor = data.schemaColor ?? getSchemaColor(view.schema, undefined, data.identifierCaseSensitive);
  const nodeTitle = view.schema ? `${view.schema}.${view.label}` : view.label;

  const rowsBlockHeight = view.rows.length * COLUMN_ROW_HEIGHT;

  const offThread = !!threadPath && !view.rows.some(r => threadPath.has(columnRowKey(id, r.name, data.identifierCaseSensitive)));
  const ownsPin = !!pinnedRow && view.rows.some(r => columnRowKey(id, r.name, data.identifierCaseSensitive) === pinnedRow);
  const onPinnedThread = !!pinnedRow && !!threadPath && !offThread;
  const { isHighlighted: highlighted, highlightColor, boxShadow, zIndex } =
    resolveNodeHighlightStyle(ownsPin ? 'yellow' : onPinnedThread || data.highlighted, data.aiHighlight);
  const dimRing = data.aiHighlight
    && `0 0 0 5px color-mix(in srgb, ${data.aiHighlight.glow} var(--ln-dim-node-frame-strength), transparent)`;

  return (
    <>
      {picker && (
        <TraceNeighborPickerToolbar picker={picker} onClose={closePicker} onSelect={selectPickerOption} />
      )}
    {/* Trace buttons and AI annotations sit outside the card edge, so this box must not clip.
        The dim class sits here so the card, the transform hub and their text share it. */}
    <div
      ref={card}
      className={data.dimmed || offThread ? 'ln-node-dimmed' : undefined}
      {...aiHighlightGroupProps(data.aiHighlight)}
      style={{
        position: 'relative',
        width: view.width || (view.isTransformNode ? COLUMN_TRANSFORM_NODE_WIDTH : COLUMN_NODE_WIDTH),
        height: view.height,
        zIndex,
        ...(dimRing && { '--ln-node-dim-ring': dimRing }),
      }}
    >
      {data.aiBadge && <AiBadgeToolbar {...data.aiBadge} />}
      {data.aiNote && <AiNoteToolbar text={data.aiNote.text} />}
      <TraceControlsRail traceControls={data.traceControls} onAction={applyTraceAction} />
    <div
      className={view.isTransformNode ? 'transition-all duration-300 ease-in-out' : 'rounded-lg border ln-node-card transition-all duration-300 ease-in-out'}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        ...(view.isTransformNode ? {} : {
          borderWidth: COLUMN_NODE_BORDER_WIDTH,
          ...cardHighlightStyle(highlighted, highlightColor, schemaColor),
          boxShadow,
        }),
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {view.isTransformNode ? (
        <TransformNodeBody
          view={view}
          nodeTitle={nodeTitle}
          aiHighlight={data.aiHighlight}
          strokeColor={highlighted ? highlightColor : schemaColor}
          boxShadow={boxShadow}
          schemaColor={schemaColor}
        />
      ) : (
        <>
          <div
            style={{
              height: COLUMN_NODE_HEADER_HEIGHT,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '0 8px',
              flexShrink: 0,
              backgroundColor: 'var(--ln-bg-elevated)',
              borderBottom: '2px solid var(--ln-border-light)',
            }}
          >
            <span className="text-[11px]" aria-hidden="true" style={{ color: 'var(--ln-fg-muted)', lineHeight: 1 }}>{icon}</span>
            <AiHighlightTooltip highlight={data.aiHighlight}>
              <span className="text-[10px]" style={{ color: 'var(--ln-fg)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                {nodeTitle}
              </span>
            </AiHighlightTooltip>
            <span className="text-[8px]" style={{ color: 'var(--ln-fg-muted)', flexShrink: 0 }}>{typeLabel}</span>
          </div>

          <div role="list" style={{ position: 'relative', height: rowsBlockHeight, flexShrink: 0 }}>
            {view.rows.map((row, i) => (
              <ColumnTraceRowLine
                key={row.name}
                startsIndirect={!!row.indirectOnly && !view.rows[i - 1]?.indirectOnly && i > 0}
                row={row}
                nodeId={id}
                nodeTitle={nodeTitle}
                identifierCaseSensitive={data.identifierCaseSensitive}
                lineState={data.rowLineStates?.[row.name]}
                focused={focusedRow === row.name}
                isTabStop={row.name === tabStopRow}
                registerRef={registerRowRef}
                onKeyDown={handleRowKeyDown}
                onFocusStart={() => { setFocusedRow(row.name); setActiveRow(row.name); }}
                onFocusEnd={() => setFocusedRow(null)}
              />
            ))}
          </div>
          {view.localFacts && <FactSummary facts={view.localFacts} />}
        </>
      )}

      {view.rows.length === 0 && (
        <>
          <Handle type="target" position={Position.Left} className="w-2! h-2! ln-handle" style={view.isTransformNode ? portHandleStyle(view, 0, 'target') : undefined} />
          <Handle type="source" position={Position.Right} className="w-2! h-2! ln-handle" style={view.isTransformNode ? portHandleStyle(view, 0, 'source') : undefined} />
        </>
      )}
      {view.rows.map((row, i) => (
        <Handle
          key={`t-${row.name}`}
          type="target"
          position={Position.Left}
          id={columnHandleId(row.name, 'target', data.identifierCaseSensitive)}
          className="w-2! h-2! ln-handle"
          style={portHandleStyle(view, i, 'target')}
        />
      ))}
      {view.rows.map((row, i) => (
        <Handle
          key={`s-${row.name}`}
          type="source"
          position={Position.Right}
          id={columnHandleId(row.name, 'source', data.identifierCaseSensitive)}
          className="w-2! h-2! ln-handle"
          style={portHandleStyle(view, i, 'source')}
        />
      ))}
    </div>
    </div>
    </>
  );
}

/** Column-trace node for an object's traced columns or a transform's ports; one row per column. */
export const ColumnTraceNode = memo(ColumnTraceNodeComponent);
