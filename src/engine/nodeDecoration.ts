import type { Node as FlowNode } from '@xyflow/react';
import { COLUMN_TRANSFORM_CLASS_LABELS, columnRowKey, type ColumnTraceRelation, type ColumnTraceViewNode } from './columnTraceView';
import { COLUMN_TRANSFORM_CLASSES, COLUMN_TRANSFORM_DIRECTION, isIndirectEdge } from './shared/bridgeContract';
import type { AiBadge, AiHighlight, ColumnTraceNodeData, ColumnUse, CustomNodeData, GraphMode, TraceNodeControls, TraceState } from './types';

/**
 * Per-node display state from selection, trace and AI overlay. Position is deliberately absent: a
 * drag emits a position change per frame, which would rebuild every node's `data` and defeat
 * `React.memo`.
 */
export interface NodeDecorationInputs {
  /** Whether the canvas renders schema clusters or individual objects. */
  graphMode: GraphMode;
  /** Node the user last clicked; null or undefined when nothing is focused. */
  highlightedNodeId: string | null | undefined;
  /** Direct neighbors of the highlighted node, which stay undimmed. */
  level1Neighbors: ReadonlySet<string>;
  /**
   * Explicit lit set replacing click-selection lighting (e.g. a trace-tree path). Unset or empty
   * disables it; the trace origin stays lit either way.
   */
  litOverride?: ReadonlySet<string>;
  /** Objects of a column analysis that only join or filter, which stand back. */
  indirectNodeIds?: ReadonlySet<string>;
  /** Current trace mode, which decides whether the trace origin keeps its highlight. */
  traceMode: TraceState['mode'];
  traceSelectedNodeId: string | null;
  /** Interactive trace controls, populated for the highlighted node only. */
  traceControlsByNode: ReadonlyMap<string, TraceNodeControls>;
  /** AI-authored highlight styling by node id. */
  aiHighlightMap: ReadonlyMap<string, AiHighlight>;
  /** AI-authored badges by node id. */
  aiBadgeMap: ReadonlyMap<string, AiBadge>;
  /** AI-authored notes by node id. */
  aiNoteMap: ReadonlyMap<string, { text: string }>;
  /** Expands a schema cluster into its objects; undefined outside Schema View. */
  onExpandSchema?: (schemaName: string) => void;
  /** Recenters Expanded Schema View on a schema; undefined outside Schema View. */
  onMakeSchemaCenter?: (schemaName: string) => void;
}

/** One id's last decoration, kept with the inputs that produced it. */
interface CacheEntry {
  source: FlowNode;
  key: readonly unknown[];
  result: FlowNode;
}

/** Retains the decorated node produced for each id across renders. */
type NodeDecorationCache = Map<string, CacheEntry>;

/** Retention map {@link decorateFlowNodes} reuses across renders. */
export function createNodeDecorationCache(): NodeDecorationCache {
  return new Map();
}

/**
 * Class for nodes exempt from the selection dim. `src/index.css` dims everything outside it, so an
 * ordinary node's `data` never changes when another node is clicked.
 */
export const LIT_CLASS_NAME = 'ln-lit';

/** Class of an object that only joins or filters in a column analysis: a quiet card. */
const INDIRECT_CLASS_NAME = 'ln-node-indirect';

/**
 * Node count above which React Flow's `onlyRenderVisibleElements` culling pays for itself; below it
 * the per-frame visibility bookkeeping costs more than the render work it skips.
 * @internal
 */
export const VIRTUALIZATION_NODE_THRESHOLD = 300;

/**
 * Edge count above which a connected edge's dash animation is off regardless of `config.layout`, so
 * a dense graph is not repainted every frame for a flourish nobody can track.
 * @internal
 */
export const EDGE_ANIMATION_COUNT_THRESHOLD = 200;

/** Whether the rendered node count justifies React Flow's viewport-culling mode. */
export function shouldVirtualizeCanvas(renderedNodeCount: number): boolean {
  return renderedNodeCount > VIRTUALIZATION_NODE_THRESHOLD;
}

/** Edge animation: the config toggle, off past {@link EDGE_ANIMATION_COUNT_THRESHOLD} edges. */
export function shouldAnimateEdges(renderedEdgeCount: number, configAllowsAnimation: boolean): boolean {
  return configAllowsAnimation && renderedEdgeCount <= EDGE_ANIMATION_COUNT_THRESHOLD;
}

/**
 * Zoom below which `CustomNode` drops its label, badges and trace controls for a plain box: only
 * once the 11px label renders under ~2px. Labels stay at every readable zoom; legibility, not
 * repaint cost, decides.
 */
export const SIMPLE_NODE_ZOOM_THRESHOLD = 0.15;

/**
 * Default for React Flow's `minZoom`. The canvas lowers it when a fit needs more, so a fit never
 * clamps and leaves nodes outside the pane.
 */
export const MIN_CANVAS_ZOOM = 0.02;

/** Compares two decoration keys field by field, treating `NaN`-safe identity as equal. */
export function sameKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/** Drops cache entries for ids no longer present in the current render pass. */
export function pruneStaleEntries<K, V>(cache: Map<K, V>, present: ReadonlySet<K>): void {
  for (const id of [...cache.keys()]) {
    if (!present.has(id)) cache.delete(id);
  }
}

/** Decoration inputs of a single node; Schema View callbacks and graph mode are cluster-only. */
export type NodeSelectionInputs = Omit<NodeDecorationInputs, 'graphMode' | 'indirectNodeIds' | 'onExpandSchema' | 'onMakeSchemaCenter'>;

/** Selection, trace, and AI state derived for one non-schema node. */
export interface NodeDecoration {
  /** Highlight: `true` for the trace origin, `'yellow'` for the clicked node, else its own. */
  highlighted: boolean | 'yellow' | undefined;
  /** Whether the node is de-emphasised because another node is focused. */
  dimmed: boolean;
  /**
   * Whether the node is exempt from the active-selection dim (itself, a level-1 neighbour, or the
   * trace origin). Unlike {@link dimmed}, it stays `false` for an ordinary node whether or not a
   * selection is active, so the object view can use it as a `className` (see
   * {@link LIT_CLASS_NAME}) that changes identity only for nodes entering or leaving the lit set.
   */
  lit: boolean;
  /** Interactive trace controls, populated for the highlighted node only. */
  traceControls: TraceNodeControls | undefined;
  aiHighlight: AiHighlight | undefined;
  aiBadge: AiBadge | undefined;
  /** AI-authored note for this node, dropped while notes are hidden. */
  aiNote: { text: string } | undefined;
}

/** Schema-cluster callbacks, which are attached only while Schema View is on stage. */
function schemaCallbacks(inputs: NodeDecorationInputs): { onExpandSchema?: (schemaName: string) => void; onMakeSchemaCenter?: (schemaName: string) => void } {
  const schemaView = inputs.graphMode === 'overview';
  return {
    onExpandSchema: schemaView ? inputs.onExpandSchema : undefined,
    onMakeSchemaCenter: schemaView ? inputs.onMakeSchemaCenter : undefined,
  };
}

/** Base click-selection highlight/dim state, before the trace-origin override. */
function resolveBaseSelectionState(
  nodeId: string,
  highlightedNodeId: string | null | undefined,
  level1Neighbors: ReadonlySet<string>,
): { highlighted: boolean; isNeighbor: boolean; dimmed: boolean } {
  const highlighted = highlightedNodeId === nodeId;
  const isNeighbor = level1Neighbors.has(nodeId);
  const dimmed = !!highlightedNodeId && !highlighted && !isNeighbor;
  return { highlighted, isNeighbor, dimmed };
}

/** Whether `nodeId` is the origin of an applied, filtered, or path trace. */
function isTraceOriginNode(
  nodeId: string,
  inputs: Pick<NodeDecorationInputs, 'traceSelectedNodeId' | 'traceMode'>,
): boolean {
  return nodeId === inputs.traceSelectedNodeId && (
    inputs.traceMode === 'applied' || inputs.traceMode === 'filtered' || inputs.traceMode === 'path-applied'
  );
}

/**
 * Selection, trace and AI decoration for one non-schema node, shared by both canvas views. The
 * trace origin is highlighted and never dimmed. Computed once per pass, so the retention key cannot
 * describe a different decoration than the emitted `data`.
 *
 * @param ownHighlight - The node's own highlight state, kept when neither selection rule applies.
 */
export function computeNodeDecoration(
  nodeId: string,
  ownHighlight: boolean | 'yellow' | undefined,
  inputs: NodeSelectionInputs,
): NodeDecoration {
  const { highlighted: isHighlighted, isNeighbor, dimmed: baseDimmed } = resolveBaseSelectionState(nodeId, inputs.highlightedNodeId, inputs.level1Neighbors);
  const isTraceOrigin = isTraceOriginNode(nodeId, inputs);
  const override = inputs.litOverride?.size ? inputs.litOverride : undefined;
  const lit = override
    ? override.has(nodeId) || isTraceOrigin
    : isHighlighted || isNeighbor || isTraceOrigin;
  return {
    highlighted: isTraceOrigin ? true : isHighlighted ? 'yellow' : ownHighlight,
    dimmed: override ? !lit : baseDimmed && !isTraceOrigin,
    lit,
    traceControls: inputs.traceControlsByNode.get(nodeId),
    aiHighlight: inputs.aiHighlightMap.get(nodeId),
    aiBadge: inputs.aiBadgeMap.get(nodeId),
    aiNote: inputs.aiNoteMap.get(nodeId),
  };
}

/**
 * Returns the retained result for `node` when `key` matches the one it was built with, else the
 * freshly built node, recorded against the new key. Both reuse paths keep `React.memo` alive: an
 * unchanged node object is returned untouched, and a node replaced by a position-only change
 * carries the previous `data` and `className` so even the dragged node's renderer skips.
 */
function reuseOrBuild(
  node: FlowNode,
  key: readonly unknown[],
  cache: NodeDecorationCache,
  build: () => FlowNode,
): FlowNode {
  const cached = cache.get(node.id);
  if (cached && sameKey(cached.key, key)) {
    if (cached.source === node) return cached.result;
    if (cached.source.data === node.data) {
      const moved = { ...node, className: cached.result.className, data: cached.result.data };
      cache.set(node.id, { source: node, key, result: moved });
      return moved;
    }
  }
  const result = build();
  cache.set(node.id, { source: node, key, result });
  return result;
}

/**
 * Applies an already-computed decoration to its node. The dim is not written into `data`:
 * {@link NodeDecoration.lit} becomes the node's `className` (see {@link LIT_CLASS_NAME}), which
 * React Flow applies to the outer wrapper without passing it to the memoized renderer, so `data`
 * stays stable whichever node is dimmed.
 */
function applyDecoration(node: FlowNode, d: NodeDecoration, indirect: boolean): FlowNode {
  return {
    ...node,
    className: [d.lit && LIT_CLASS_NAME, indirect && INDIRECT_CLASS_NAME].filter(Boolean).join(' ') || undefined,
    data: {
      ...node.data,
      highlighted: d.highlighted,
      traceControls: d.traceControls,
      aiHighlight: d.aiHighlight,
      aiBadge: d.aiBadge,
      aiNote: d.aiNote,
    },
  };
}

/**
 * Applies decoration to each node, reusing the previous result when its inputs are unchanged. This
 * keeps untouched nodes' `data` stable so a drag frame does not re-render the whole canvas.
 *
 * @param cache - Mutated in place; entries for ids absent from `nodes` are dropped.
 */
export function decorateFlowNodes(
  nodes: readonly FlowNode[],
  inputs: NodeDecorationInputs,
  cache: NodeDecorationCache,
): FlowNode[] {
  const present = new Set<string>();
  const decorated = nodes.map((node) => {
    present.add(node.id);
    if (node.type === 'schemaNode') {
      const callbacks = schemaCallbacks(inputs);
      return reuseOrBuild(
        node,
        [callbacks.onExpandSchema, callbacks.onMakeSchemaCenter],
        cache,
        () => ({ ...node, data: { ...node.data, ...callbacks } }),
      );
    }
    const decoration = computeNodeDecoration(node.id, (node.data as CustomNodeData).highlighted, inputs);
    const indirect = !!inputs.indirectNodeIds?.has(node.id);
    return reuseOrBuild(
      node,
      [decoration.lit, indirect, decoration.highlighted, decoration.traceControls, decoration.aiHighlight, decoration.aiBadge, decoration.aiNote],
      cache,
      () => applyDecoration(node, decoration, indirect),
    );
  });
  pruneStaleEntries(cache, present);
  return decorated;
}

/**
 * What every column of a trace does in the steps that read it, keyed by {@link columnRowKey}.
 *
 * @param stepName - Display name of a step's node id.
 */
export function columnUses(
  relations: readonly ColumnTraceRelation[],
  stepName: (nodeId: string) => string,
  identifierCaseSensitive?: boolean,
): Map<string, ColumnUse> {
  const uses = new Map<string, ColumnUse>();
  for (const relation of relations) {
    const key = columnRowKey(relation.fromNode, relation.fromCol, identifierCaseSensitive);
    const use = uses.get(key) ?? { direct: [], steps: [] };
    uses.set(key, use);
    const classes = COLUMN_TRANSFORM_CLASSES.filter(c => relation.transforms?.includes(c));
    if (!isIndirectEdge(relation)) {
      use.direct = COLUMN_TRANSFORM_CLASSES.filter(c => use.direct.includes(c)
        || (COLUMN_TRANSFORM_DIRECTION[c] === 'DIRECT' && classes.includes(c)));
    }
    const what = relation.note ?? classes.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]).join(' · ');
    const line = [stepName(relation.hopNode), what].filter(Boolean).join(': ');
    if (!use.steps.includes(line)) use.steps.push(line);
  }
  return uses;
}

/** One column node's last projection, kept with the inputs that produced it. */
interface ColumnCacheEntry {
  data: ColumnTraceNodeData;
  x: number;
  y: number;
  result: FlowNode;
}

/** Retains the React Flow node produced for each column-view node across renders. */
type ColumnNodeCache = Map<string, ColumnCacheEntry>;

/** Retention map {@link projectColumnNodes} reuses across renders; the caller owns it. */
export function createColumnNodeCache(): ColumnNodeCache {
  return new Map();
}

/**
 * Projects the column-trace view onto React Flow nodes, reusing objects whose data and position are
 * unchanged: React Flow re-measures any node whose identity changed.
 *
 * `measured` repeats the declared size. React Flow takes `nodesInitialized` and fit bounds from it,
 * and the column canvas drops DOM-measured `dimensions` changes, so without it no fit can fire.
 *
 * @param dataById - Render data by node id; must cover every id in `views`.
 * @param positions - Hand-placed positions overriding the laid-out ones.
 * @param cache - Mutated in place; entries for ids absent from `views` are dropped.
 */
export function projectColumnNodes(
  views: readonly ColumnTraceViewNode[],
  dataById: ReadonlyMap<string, ColumnTraceNodeData>,
  positions: Readonly<Record<string, { x: number; y: number }>>,
  cache: ColumnNodeCache,
): FlowNode[] {
  const present = new Set<string>();
  const projected: FlowNode[] = [];
  for (const view of views) {
    const data = dataById.get(view.id);
    if (!data) continue;
    present.add(view.id);
    const position = positions[view.id] ?? view.position;
    const cached = cache.get(view.id);
    if (cached && cached.data === data && cached.x === position.x && cached.y === position.y) {
      projected.push(cached.result);
      continue;
    }
    const result: FlowNode = {
      id: view.id,
      type: 'columnTraceNode',
      position,
      width: view.width,
      height: view.height,
      measured: { width: view.width, height: view.height },
      data,
    };
    cache.set(view.id, { data, x: position.x, y: position.y, result });
    projected.push(result);
  }
  pruneStaleEntries(cache, present);
  return projected;
}
