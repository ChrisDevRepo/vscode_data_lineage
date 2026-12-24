import { memo, type CSSProperties } from 'react';
import { Handle, Position, NodeToolbar, useViewportStore } from '@xyflow/react';
import { TYPE_COLORS, TYPE_LABELS, SHORT_TYPE_LABELS, getSchemaColor, getExternalNodeColor } from '../utils/schemaColors';
import { cardHighlightStyle, resolveNodeHighlightStyle } from '../utils/nodeHighlightVisuals';
import { Tooltip } from './ui/Tooltip';
import { AiBadgeToolbar, AiNoteToolbar, aiHighlightGroupProps } from './AiNodeAnnotations';
import { CloseIcon } from './ui/CloseIcon';
import { useTraceNeighborPicker, type TraceNeighborAction, type TraceNeighborPicker } from '../hooks/useTraceNeighborPicker';
import { SIMPLE_NODE_ZOOM_THRESHOLD } from '../engine/nodeDecoration';
import type { CustomNodeData, TraceNeighborOption, TraceNodeControls } from '../engine/types';
import { graphObjectLabel } from '../engine/shared/graphNodeAttributes';
import type { NeighborSide } from '../engine/graphGuards';

/** Whether canvas zoom is low enough that a node renders as a plain, undecorated box. @internal */
export function isZoomBelowSimpleThreshold(zoom: number): boolean {
  return zoom < SIMPLE_NODE_ZOOM_THRESHOLD;
}

function traceActionLabel(action: TraceNeighborAction, side: NeighborSide, options: TraceNeighborOption[]): string {
  const direction = side === 'in' ? 'inbound' : 'outbound';
  if (action === 'add') return `Add ${direction} neighbor`;
  if (options.length === 1 && options[0].selfPrune) return `Prune this node (${direction})`;
  return options.some(option => option.selfPrune) ? `Prune node (${direction})` : `Prune ${direction} neighbor`;
}

/** Cut-size suffix shown on a prune candidate that would also remove other visible trace nodes. */
function formatPruneCutSuffix(option: TraceNeighborOption): string {
  return option.cutCount && option.cutCount > 0 ? ` (+${option.cutCount} removed with it)` : '';
}

function traceActionTooltip(
  action: TraceNeighborAction,
  side: NeighborSide,
  options: TraceNeighborOption[],
  availableCount: number,
  disabledReason: string,
): string {
  if (availableCount === 0) return disabledReason;

  const label = traceActionLabel(action, side, options);
  return options.length === 1
    ? `${label}: ${options[0].schema ? `${options[0].schema}.` : ''}${options[0].label}${action === 'prune' ? formatPruneCutSuffix(options[0]) : ''}`
    : `${label}: ${availableCount} available`;
}

/** One add/prune control on a trace node; hidden when that side has no neighbors at all. */
function TraceActionButton({
  action,
  side,
  options,
  hasContext,
  disabledReason,
  onAction,
}: {
  action: TraceNeighborAction;
  side: NeighborSide;
  options: TraceNeighborOption[];
  /** Whether this side has any relevant neighbor — when false the button is hidden, not grayed. */
  hasContext: boolean;
  disabledReason: string;
  onAction: (action: TraceNeighborAction, side: NeighborSide, options: TraceNeighborOption[]) => void;
}) {
  const availableCount = options.filter(option => !option.disabledReason).length;
  const enabled = availableCount > 0;
  if (!enabled && !hasContext) return null;

  const label = traceActionLabel(action, side, options);
  return (
    <>
      <Tooltip content={traceActionTooltip(action, side, options, availableCount, disabledReason)} placement="top" asChild>
        <button
          type="button"
          aria-label={label}
          aria-disabled={!enabled}
          className={`ln-trace-node-action ln-trace-node-action--${side} ln-trace-node-action--${action}${enabled ? '' : ' ln-trace-node-action--disabled'}`}
          onClick={(e) => {
            e.stopPropagation();
            if (!enabled) return;
            onAction(action, side, options);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="ln-trace-node-action__icon">
            {action === 'add' ? (
              <path d="M8 3v10M3 8h10" />
            ) : (
              <path d="M3 8h10" />
            )}
          </svg>
        </button>
      </Tooltip>
      {action === 'add' && enabled && (
        <span className={`ln-trace-node-action-count ln-trace-node-action-count--${side}`}>+{availableCount}</span>
      )}
    </>
  );
}

/** Bottom toolbar listing neighbor options for the active add/prune picker. */
export function TraceNeighborPickerToolbar({
  picker,
  onClose,
  onSelect,
}: {
  picker: TraceNeighborPicker;
  onClose: () => void;
  onSelect: (option: TraceNeighborOption) => void;
}) {
  return (
    <NodeToolbar position={Position.Bottom} align="center" offset={22} isVisible>
      <div className="ln-trace-node-picker" onClick={(e) => e.stopPropagation()}>
        <div className="ln-trace-node-picker__header">
          <span>{picker.action === 'add' ? 'Add neighbor' : 'Prune node'}</span>
          <button
            type="button"
            aria-label="Close"
            className="ln-trace-node-picker__close"
            onClick={onClose}
          >
            <CloseIcon className="w-3 h-3" />
          </button>
        </div>
        {picker.options.map(option => (
          <button
            key={option.id}
            type="button"
            className="ln-trace-node-picker__row"
            disabled={!!option.disabledReason}
            onClick={() => onSelect(option)}
          >
            <span className="ln-trace-node-picker__type">{SHORT_TYPE_LABELS[option.objectType]}</span>
            <span className="ln-trace-node-picker__name">
              {option.schema ? `[${option.schema}].` : ''}{option.label}
              {picker.action === 'prune' ? formatPruneCutSuffix(option) : ''}
              {option.disabledReason && <span className="ln-trace-node-picker__reason"> {option.disabledReason}</span>}
            </span>
          </button>
        ))}
      </div>
    </NodeToolbar>
  );
}

/** Renders the add/prune buttons for the in and out trace sides; nothing without trace controls. */
export function TraceControlsRail({
  traceControls,
  onAction,
}: {
  traceControls: TraceNodeControls | undefined;
  onAction: (action: TraceNeighborAction, side: NeighborSide, options: TraceNeighborOption[]) => void;
}) {
  if (!traceControls) return null;
  return (
    <>
      <TraceActionButton action="add" side="in" options={traceControls.in.add} hasContext={traceControls.in.neighborCount > 0} disabledReason={traceControls.in.addDisabledReason} onAction={onAction} />
      <TraceActionButton action="prune" side="in" options={traceControls.in.prune} hasContext={traceControls.in.visibleNeighborCount > 0} disabledReason={traceControls.in.pruneDisabledReason} onAction={onAction} />
      <TraceActionButton action="add" side="out" options={traceControls.out.add} hasContext={traceControls.out.neighborCount > 0} disabledReason={traceControls.out.addDisabledReason} onAction={onAction} />
      <TraceActionButton action="prune" side="out" options={traceControls.out.prune} hasContext={traceControls.out.visibleNeighborCount > 0} disabledReason={traceControls.out.pruneDisabledReason} onAction={onAction} />
    </>
  );
}

function CustomNodeComponent({ data }: { id: string; data: CustomNodeData }) {
  const isExternal = data.objectType === 'external';
  const schemaColor = isExternal ? getExternalNodeColor() : (data.schemaColor ?? getSchemaColor(data.schema));
  const { isHighlighted: highlighted, highlightColor, boxShadow, opacity, transform, zIndex } =
    resolveNodeHighlightStyle(data.highlighted, data.aiHighlight);
  const isSimple = useViewportStore((s) => isZoomBelowSimpleThreshold(s.transform[2]));
  const { picker, applyTraceAction, closePicker, selectPickerOption } = useTraceNeighborPicker(data.traceControls);
  const cardStyle: CSSProperties = {
    position: 'relative',
    ...cardHighlightStyle(highlighted, highlightColor, schemaColor),
    opacity,
    width: 180,
    height: 70,
    boxShadow,
    transform,
    zIndex,
  };

  if (isSimple) {
    return (
      <div
        className="rounded-lg border-2 ln-node-card"
        style={cardStyle}
      >
        <Handle type="target" position={Position.Left} className="w-2! h-2! ln-handle" />
        <Handle type="source" position={Position.Right} className="w-2! h-2! ln-handle" />
      </div>
    );
  }

  const style = TYPE_COLORS[data.objectType] || TYPE_COLORS.table;
  const isVirtual = data.externalType === 'file' || data.externalType === 'db';
  const displayIcon = isVirtual ? '⬡' : data.externalType === 'et' ? '⬢' : style.icon;
  const label = graphObjectLabel(data);
  const tooltipLines: string[] = data.aiHighlight ? [data.aiHighlight.label] : [];
  if (data.externalType === 'file' && data.externalUrl) tooltipLines.push(data.externalUrl);
  else if (data.externalType === 'db' && data.externalDatabase) tooltipLines.push(`${data.externalDatabase}.${label}`);
  else tooltipLines.push(`${data.schema}.${data.label}`);
  tooltipLines.push(`Object Type: ${TYPE_LABELS[data.objectType]}${isVirtual ? (data.externalType === 'file' ? ' (File Source)' : ' (Cross-Database)') : ''}`);
  tooltipLines.push(`In: ${data.inDegree} | Out: ${data.outDegree}`);
  if (data.definitionUnreadable) tooltipLines.push('⚠ Definition not readable (encrypted or no permission) — dependencies not shown');
  for (const label of data.unsupported ?? []) tooltipLines.push(`⚠ ${label}: ${label === 'Cursor' ? 'links may be incomplete' : 'not read, links may be missing'}`);
  if (data.notLoaded) tooltipLines.push(`Not in the loaded model: ${data.notLoaded.join(', ')}`);

  return (
    <>
      {picker && (
        <TraceNeighborPickerToolbar picker={picker} onClose={closePicker} onSelect={selectPickerOption} />
      )}
      <Tooltip content={tooltipLines.join('\n')} placement="top" multiline maxWidth={300} asChild>
        <div
          className="rounded-lg border-2 transition-all duration-300 ease-in-out ln-node-card"
          {...aiHighlightGroupProps(data.aiHighlight)}
          style={cardStyle}
        >
          {data.aiBadge && <AiBadgeToolbar {...data.aiBadge} />}
          {data.aiNote && <AiNoteToolbar text={data.aiNote.text} />}
          <TraceControlsRail traceControls={data.traceControls} onAction={applyTraceAction} />
          <Handle type="target" position={Position.Left} className="w-2! h-2! ln-handle" />
          <div className="px-3 pt-1 pb-1 flex flex-col h-full">
            <div className="flex items-center justify-between gap-1.5 whitespace-nowrap" style={{ lineHeight: 1 }}>
              <span className="text-base font-medium whitespace-nowrap leading-none" style={{ color: 'var(--ln-fg-muted)' }}>{displayIcon}{(data.definitionUnreadable || data.unsupported) && <span className="ln-text-warning text-[11px]"> ⚠</span>}</span>
              <span className="text-[9px] shrink-0 whitespace-nowrap" style={{ color: 'var(--ln-fg-muted)' }}>{data.inDegree}↓ {data.outDegree}↑</span>
            </div>
            <div className="text-[11px] overflow-hidden text-ellipsis whitespace-nowrap mt-0.5" style={{ color: 'var(--ln-fg)' }}>{label}</div>
            <div className="text-[9px] overflow-hidden text-ellipsis whitespace-nowrap" style={{ color: 'var(--ln-fg-muted)', lineHeight: 1.1 }}>
              {data.externalType === 'file' ? 'File Source' : data.externalType === 'db' ? `↗ ${data.externalDatabase || 'Cross-DB'}` : data.schema}
            </div>
          </div>
          <Handle type="source" position={Position.Right} className="w-2! h-2! ln-handle" />
        </div>
      </Tooltip>
    </>
  );
}

/** Renders an object or schema node inside the React Flow canvas. */
export const CustomNode = memo(CustomNodeComponent);
