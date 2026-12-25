/**
 * Column-level rendering of an AI column trace: traced columns are rows inside their object, and
 * relations are edges between row handles. Derives only from `AIViewMetadata.columnAspect.edges`
 * and node verdicts; never mutates the object-view model.
 */

import { AI_BADGE_BAND, AI_NOTE_BAND, dagreLayout, positionOf, type GraphDiagnostics } from './graphBuilder';
import { normalizeColName, schemaKey } from '../utils/sql';
import { COLUMN_TRANSFORM_CLASSES, COLUMN_TRANSFORM_DIRECTION, isIndirectEdge, type ColumnAspectEdge, type ColumnTransformClass, type NodeVerdict } from './shared/bridgeContract';
import type { ExtensionConfig } from './types';

/** Display name of a transform class, as the first line of the chip tooltip; user-facing. */
export const COLUMN_TRANSFORM_CLASS_LABELS: Readonly<Record<ColumnTransformClass, string>> = {
  pass_through: 'Pass through',
  compute: 'Compute',
  aggregate: 'Aggregate',
  combine: 'Combine',
  filter: 'Filter',
};

/**
 * Whether the value at a relation's target is the value that left its source, judged on the two
 * endpoints, not the path. `unknown` when nothing settles it; renders no glyph.
 */
export type ColumnLineState = 'passthrough' | 'transformation' | 'unknown';

/**
 * One row of a column-trace node: a traced column or a transform port. Metadata supplies names and
 * types but never adds an untraced row.
 */
export interface ColumnTraceRow {
  /** Extracted column name when available, else the recorded or borrowed transform-port name. */
  name: string;
  /**
   * Indirect classes (`COLUMN_TRANSFORM_DIRECTION`) the column plays at a step, in class order,
   * beside any direct role, or every class of an indirect-side value edge; absent when no indirect
   * fact names the column.
   */
  indirect?: ColumnTransformClass[];
  /**
   * The column only shapes rows and carries no value: no direct relation touches it. Such rows
   * follow the direct rows of their node.
   */
  indirectOnly?: true;
  /** One-clause model notes of its indirect facts ("ON c.Id = f.CustId"), one per line. */
  clause?: string;
  /**
   * Declared SQL data type from the extracted model (backend metadata, never an AI claim); absent
   * for borrowed transform-port names and columns the host model declares no type for.
   */
  dataType?: string;
  computed?: string; // formula of a computed table column, '' unknown; absent otherwise
}

/** Object identity the view needs for a node header, supplied by the caller's graph model. */
export interface ColumnTraceViewObject {
  /** Canonical node id, matching the ids used in the column relations. */
  id: string;
  label: string;
  schema: string;
  /** Object type as carried by the graph model. */
  objectType: string;
  /**
   * Declared column data types from the extracted model, keyed by {@link normalizeColName} under
   * the source policy, shown beside the row name; absent when the host model declares no columns
   * for the object.
   */
  columnTypes?: ReadonlyMap<string, string>;
  /** Extracted column display names, keyed by {@link normalizeColName} under the source policy. */
  columnNames?: ReadonlyMap<string, string>;
  computedColumns?: ReadonlyMap<string, string>; // {@link computedColumns} of the object
}

/** A node in the column-trace view, positioned and sized for the canvas. */
export interface ColumnTraceViewNode extends ColumnTraceViewObject {
  /**
   * Whether rows are ports rather than declared columns: true for procedures and for functions that
   * declare no columns (scalar UDFs). A table-valued function with extracted columns stays a column
   * card. Hub rows carry borrowed names and show no data type.
   */
  isTransformNode: boolean;
  /** Rows to render, in first-seen order. */
  rows: ColumnTraceRow[];
  /** Node width in canvas units. */
  width: number;
  /** Node height in canvas units, derived from the row count, plus the fact line when drawn. */
  height: number;
  /** Layout position assigned by this module. */
  position: { x: number; y: number };
  /**
   * Indirect facts of this step with no row of their own to sit on: those of a transform hub and
   * those naming an object that is not drawn. Summarised on one line beneath the card.
   */
  localFacts?: ColumnTraceStepFact[];
}

/**
 * An indirect fact of a step, named by its neighbour's id and column, with the classes it plays.
 */
export interface ColumnTraceStepFact {
  node: string;
  column: string;
  classes: ColumnTransformClass[];
}

/** A per-column edge in the column-trace view, addressing row handles rather than nodes. */
export interface ColumnTraceViewEdge {
  /** Stable edge id, unique across the view. */
  id: string;
  source: string;
  /** Handle id on the source node, from {@link columnHandleId}. */
  sourceHandle: string;
  /** Source row's display name, for callers that follow a thread across edges. */
  sourceColumn: string;
  target: string;
  /** Handle id on the target node, from {@link columnHandleId}. */
  targetHandle: string;
  /** Target row's display name, for callers that follow a thread across edges. */
  targetColumn: string;
  /** Whether the value changed between the two endpoints. */
  state: ColumnLineState;
  /**
   * Transform classes the model recorded for the relation; absent on an unclassified edge. The
   * marker chip keys its per-class glyphs off this; when present it, not the verdict-derived
   * {@link state}, decides what the chip shows.
   */
  transforms?: ColumnTransformClass[];
  /**
   * One-clause model note for the relation ("SUM of line totals"), absent when the model offered
   * none. Printed verbatim as the chip tooltip's second line; a leg several relations share carries
   * each distinct note on its own line, as `<classes>: <note>`.
   */
  note?: string;
}

/**
 * An object-level edge between two presented objects, drawn where a column edge cannot be: the same
 * dependency the Objects view draws, added only when an endpoint carries no column relation, so it
 * never duplicates a column thread.
 */
interface ColumnTraceViewObjectEdge {
  /** Stable edge id, unique in the view and distinct from every {@link ColumnTraceViewEdge} id. */
  id: string;
  source: string;
  target: string;
  /** Handle on the source node: its first row's handle, absent on a node without rows. */
  sourceHandle?: string;
  /** Handle on the target node: its first row's handle, absent on a node without rows. */
  targetHandle?: string;
  /**
   * Indirect columns of the source the target step uses (join keys and filter columns, once each
   * however many traced columns repeat them); absent on a plain dependency.
   */
  columns?: string[];
  /** Indirect classes of those columns, in class order. */
  transforms?: ColumnTransformClass[];
  /** The columns' model notes, one per line, each once. */
  note?: string;
}

/**
 * Inside link of a hop: a column renamed across an analysing node (`Qty` in, `TotalRevenue` out).
 * Drawn as nothing, but lets a thread cross the hop. One per relation, so unrelated threads through
 * one procedure do not merge.
 */
interface ColumnTracePortBridge {
  /** Node whose two ports the bridge links. */
  nodeId: string;
  /** Column name of the port the relation enters on. */
  fromColumn: string;
  /** Column name of the port the relation leaves on. */
  toColumn: string;
}

/** The complete column-level rendering of one trace. */
interface ColumnTraceView {
  identifierCaseSensitive?: boolean;
  nodes: ColumnTraceViewNode[];
  edges: ColumnTraceViewEdge[];
  /** Object-level edges that join an object without traced columns to its neighbours. */
  objectEdges: ColumnTraceViewObjectEdge[];
  /** Inside-the-hop port links, drawn as nothing and traversed like an edge. */
  portBridges: ColumnTracePortBridge[];
}

/**
 * One recorded column relation, as it arrives on the wire — the wire shape of
 * `AIViewMetadata.columnAspect.edges`.
 */
export type ColumnTraceRelation = ColumnAspectEdge;

export interface ColumnTraceViewInput {
  /** Checked model catalog policy; missing metadata retains CI. */
  identifierCaseSensitive?: boolean;
  /** Recorded column relations from `AIViewMetadata.columnAspect.edges`. */
  relations: ColumnTraceRelation[];
  /**
   * Object identity for every presented node, keyed by {@link schemaKey} under the source policy.
   * An object no relation touches still becomes a node with no rows, so the column view shows the
   * same objects as the object view.
   */
  objects: Map<string, ColumnTraceViewObject>;
  /**
   * Dependency edges of the object view between presented objects, by node id. Drawn only where an
   * endpoint has no column relation; endpoints missing from `objects` and self edges are ignored.
   */
  objectEdges?: ReadonlyArray<{ source: string; target: string }>;
  /**
   * Per-node trace verdict, keyed by {@link schemaKey} under the source policy. `passthrough` means
   * the node applied no logic, so every relation whose hop node carries it is a `passthrough` line;
   * absent entries yield `unknown`, which renders no glyph.
   */
  verdicts?: Map<string, NodeVerdict['verdict']>;
  /**
   * Live extension configuration (layout separations, default direction). Required, not defaulted:
   * a default would silently render the column and object views under different settings.
   */
  config: ExtensionConfig;
  /** Layout direction requested by the view; defaults to the configured direction. */
  layoutDirection?: 'LR' | 'TB';
}

/** Node width used for every column-trace node. */
export const COLUMN_NODE_WIDTH = 214;

/**
 * Node width of a transform super node (a procedure or function drawn as a circle-and-gear hub).
 * Narrower than a table card on purpose: its identity is the circle, not a column list.
 */
export const COLUMN_TRANSFORM_NODE_WIDTH = 150;

/** Diameter of a transform super node's circle, fixed however many ports run through it. */
export const COLUMN_TRANSFORM_CIRCLE_DIAMETER = 40;

/** Height of the name strip beneath a transform super node's circle. */
export const COLUMN_TRANSFORM_NAME_STRIP_HEIGHT = 20;

/** Fixed height: ports compress along the circle's arc rather than growing the node. */
export const COLUMN_TRANSFORM_NODE_HEIGHT = COLUMN_TRANSFORM_CIRCLE_DIAMETER + 8 + COLUMN_TRANSFORM_NAME_STRIP_HEIGHT;

/** Max spacing between port handles on a transform node; shrinks when the arc is full. */
export const COLUMN_TRANSFORM_PORT_SPREAD = 10;

/** Height of a column-trace node header. */
export const COLUMN_NODE_HEADER_HEIGHT = 28;

/** Height of one column row. */
export const COLUMN_ROW_HEIGHT = 22;

/** Height of the one-line summary of a step's local facts, beneath its rows or hub name. */
export const COLUMN_FACT_LINE_HEIGHT = 14;

/** Counted in node height: the card is `border-box`, so omitting it clips the last row. */
export const COLUMN_NODE_BORDER_WIDTH = 2;

/**
 * Space for the AI badge and note, which render outside the node box and are invisible to Dagre.
 * Added to the separation, not the node height, since Dagre returns centred boxes. Shared with the
 * object view via {@link AI_BADGE_BAND} and {@link AI_NOTE_BAND}.
 */
export const COLUMN_AI_ANNOTATION_BAND = AI_BADGE_BAND + AI_NOTE_BAND;

/** Edge opacity off the hovered path. Change together with {@link COLUMN_ROW_DIM_OPACITY}. */
export const COLUMN_EDGE_DIM_OPACITY = 0.25;

/** Opacity of a column row outside the hovered path; see {@link COLUMN_EDGE_DIM_OPACITY}. */
export const COLUMN_ROW_DIM_OPACITY = 0.5;

/** `side` is in the id because one row can carry both an incoming and an outgoing edge. */
export function columnHandleId(column: string, side: 'source' | 'target', identifierCaseSensitive = false): string {
  return `${side}:${normalizeColName(column, identifierCaseSensitive)}`;
}

/**
 * Builds the canonical key for a node-and-column pair: the row itself, a different key space from
 * {@link columnHandleId}, which addresses one of the row's two handles.
 */
export function columnRowKey(nodeId: string, column: string, identifierCaseSensitive = false): string {
  return JSON.stringify([schemaKey(nodeId, identifierCaseSensitive), normalizeColName(column, identifierCaseSensitive)]);
}

/** Row-key adjacency of a column view, one map per direction the value flows. */
export interface ColumnThreadIndex {
  /** Row key → the row keys it feeds. */
  down: Map<string, string[]>;
  /** Row key → the row keys it is fed by. */
  up: Map<string, string[]>;
}

/**
 * Directed row adjacency of a column view. Port bridges are indexed like edges, so a thread
 * entering a renaming procedure does not stop at its inbound port.
 */
export function buildColumnThreadIndex(view: Pick<ColumnTraceView, 'nodes' | 'edges' | 'objectEdges' | 'portBridges' | 'identifierCaseSensitive'>): ColumnThreadIndex {
  const index: ColumnThreadIndex = { down: new Map(), up: new Map() };
  const link = (from: string, to: string): void => {
    const down = index.down.get(from);
    if (down) down.push(to); else index.down.set(from, [to]);
    const up = index.up.get(to);
    if (up) up.push(from); else index.up.set(to, [from]);
  };
  for (const edge of view.edges) link(columnRowKey(edge.source, edge.sourceColumn, view.identifierCaseSensitive), columnRowKey(edge.target, edge.targetColumn, view.identifierCaseSensitive));
  const steps = new Map(view.nodes.map(node => [node.id, node]));
  for (const { source, target, columns } of view.objectEdges) {
    for (const column of columns ?? []) {
      for (const row of steps.get(target)?.rows ?? []) {
        if (!row.indirectOnly) link(columnRowKey(source, column, view.identifierCaseSensitive), columnRowKey(target, row.name, view.identifierCaseSensitive));
      }
    }
  }
  for (const bridge of view.portBridges) link(columnRowKey(bridge.nodeId, bridge.fromColumn, view.identifierCaseSensitive), columnRowKey(bridge.nodeId, bridge.toColumn, view.identifierCaseSensitive));
  return index;
}

/**
 * Row keys in the trace cone of one row, upstream and downstream. Two directed walks: an undirected
 * walk would turn around at a fan-in and light unrelated inputs.
 *
 * @param index - Directed adjacency from {@link buildColumnThreadIndex}.
 * @param startKey - Row key from {@link columnRowKey}.
 */
export function columnThread(index: ColumnThreadIndex, startKey: string): Set<string> {
  const cone = new Set<string>([startKey]);
  for (const adjacency of [index.up, index.down]) {
    const seen = new Set<string>([startKey]);
    const stack = [startKey];
    while (stack.length > 0) {
      for (const next of adjacency.get(stack.pop()!) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        cone.add(next);
        stack.push(next);
      }
    }
  }
  return cone;
}

/**
 * Line state of a column edge from its hop node's verdict alone. Exported for its unit test; a
 * second resolver would be a second governor of the same glyph.
 *
 * @param hopNode - Hop node id, compared under the source identifier policy.
 */
export function resolveVerdictLineState(
  hopNode: string,
  verdicts?: Map<string, NodeVerdict['verdict']>,
  identifierCaseSensitive = false,
): ColumnLineState {
  const verdict = verdicts?.get(schemaKey(hopNode, identifierCaseSensitive));
  if (verdict === 'passthrough') return 'passthrough';
  if (verdict === 'analyze') return 'transformation';
  return 'unknown';
}

/** Merges two line states: transformation dominates; disagreement without it is `unknown`. */
function mergeLineState(a: ColumnLineState, b: ColumnLineState): ColumnLineState {
  if (a === b) return a;
  return a === 'transformation' || b === 'transformation' ? 'transformation' : 'unknown';
}

/**
 * Reduces every edge arriving at a row to that row's single line state: a transforming contributor
 * makes it a transformation; `passthrough` requires every contributor to agree; a disagreement with
 * no transformation is `unknown` (the honest-unknown rule of {@link resolveVerdictLineState}).
 *
 * @returns Line state keyed by the {@link columnRowKey} of each edge's target row.
 */
export function resolveRowLineStates(
  edges: readonly ColumnTraceViewEdge[],
  identifierCaseSensitive = false,
): Map<string, ColumnLineState> {
  const byRow = new Map<string, ColumnLineState>();
  for (const edge of edges) {
    const key = columnRowKey(edge.target, edge.targetColumn, identifierCaseSensitive);
    const seen = byRow.get(key);
    byRow.set(key, seen === undefined ? edge.state : mergeLineState(seen, edge.state));
  }
  return byRow;
}

/** Per-node accumulator built while walking `input.relations`. */
interface NodeAccumulator {
  /** Object identity supplied by the caller. */
  object: ColumnTraceViewObject;
  /** Normalised row keys in first-seen order. */
  rowKeys: string[];
  /** Normalised row key to metadata display name, or first-seen spelling without metadata. */
  rowNames: Map<string, string>;
  /** Row keys a direct relation touches. */
  direct: Set<string>;
  /** Row key to the indirect classes and notes of the facts naming it. */
  indirect: Map<string, { classes: Set<ColumnTransformClass>; notes: string[] }>;
  /** Indirect facts of this step with no row to sit on, keyed by neighbour and column. */
  localFacts: Map<string, ColumnTraceStepFact>;
}

/**
 * Adds the column's row on first sight; `direct` false for a column only an indirect fact names.
 */
function touchRow(acc: NodeAccumulator, columnName: string, identifierCaseSensitive: boolean | undefined, direct = true): string {
  const rowKey = normalizeColName(columnName, identifierCaseSensitive);
  if (!acc.rowNames.has(rowKey)) {
    acc.rowNames.set(rowKey, acc.object.columnNames?.get(rowKey) ?? columnName);
    acc.rowKeys.push(rowKey);
  }
  if (direct) acc.direct.add(rowKey);
  return rowKey;
}

/** Row keys in display order: the direct rows in first-seen order, then the indirect-only rows. */
function orderedRowKeys(acc: NodeAccumulator): string[] {
  return [...acc.rowKeys.filter(key => acc.direct.has(key)), ...acc.rowKeys.filter(key => !acc.direct.has(key))];
}

/** Derives one node's rows: display name and declared type per touched row key. */
function buildRows(acc: NodeAccumulator): ColumnTraceRow[] {
  return orderedRowKeys(acc).map((rowKey) => {
    const row: ColumnTraceRow = { name: acc.rowNames.get(rowKey)! };
    const use = acc.indirect.get(rowKey);
    if (use) {
      row.indirect = COLUMN_TRANSFORM_CLASSES.filter(c => use.classes.has(c));
      if (!acc.direct.has(rowKey)) row.indirectOnly = true;
      if (use.notes.length) row.clause = use.notes.join('\n');
    }
    const dataType = acc.object.columnTypes?.get(rowKey);
    if (dataType) row.dataType = dataType;
    row.computed = acc.object.computedColumns?.get(rowKey);
    return row;
  });
}

/**
 * Widens the separation along the axis the AI annotations grow. Returned as a config copy because
 * the layout cache keys on both separations.
 */
function withAnnotationBand(config: ExtensionConfig, direction: 'LR' | 'TB'): ExtensionConfig {
  const layout = direction === 'TB'
    ? { ...config.layout, rankSeparation: config.layout.rankSeparation + COLUMN_AI_ANNOTATION_BAND }
    : { ...config.layout, nodeSeparation: config.layout.nodeSeparation + COLUMN_AI_ANNOTATION_BAND };
  return { ...config, layout };
}

/**
 * Whether an object draws as a transform hub rather than a column card. Procedures declare no
 * columns; functions do only when table-valued with host-extracted columns, so a scalar UDF (empty
 * or absent map) stays a hub.
 */
function isColumnTraceTransformNode(object: ColumnTraceViewObject): boolean {
  if (object.objectType === 'procedure') return true;
  if (object.objectType === 'function') return !object.columnTypes || object.columnTypes.size === 0;
  return false;
}

/**
 * Builds the column-level rendering of an AI column trace.
 *
 * Rows follow first-seen order across `input.relations`. A relation drawn through an on-canvas hop
 * becomes two legs rather than one line past the hop, which would leave the hop with no inbound
 * edge. A relation with an endpoint missing from `input.objects` is filtered out. An untouched
 * object stays as a node with no rows, so the column view never loses an object.
 */
export function buildColumnTraceView(input: ColumnTraceViewInput, diagnostics?: GraphDiagnostics): ColumnTraceView {
  const nodeAccs = new Map<string, NodeAccumulator>();

  function getAcc(object: ColumnTraceViewObject): NodeAccumulator {
    const key = schemaKey(object.id, input.identifierCaseSensitive);
    let acc = nodeAccs.get(key);
    if (!acc) {
      acc = { object, rowKeys: [], rowNames: new Map(), direct: new Set(), indirect: new Map(), localFacts: new Map() };
      nodeAccs.set(key, acc);
    }
    return acc;
  }

  interface NormalizedRelation {
    index: number;
    sourceId: string;
    sourceCol: string;
    targetId: string;
    targetCol: string;
    hopNode: string;
    /** Rendered hop node the relation is drawn through; unset when the hop is an endpoint. */
    viaId?: string;
    /** Transform classes the model recorded, carried to every leg the relation is drawn as. */
    transforms?: ColumnTransformClass[];
    /** One-clause model note, carried beside the classes to every leg. */
    note?: string;
  }

  const normalized: NormalizedRelation[] = [];
  const portBridges: ColumnTracePortBridge[] = [];
  const seenBridges = new Set<string>();

  /** Indirect use of one neighbour by one step: a combined line's content. */
  interface IndirectUse {
    source: NodeAccumulator;
    step: NodeAccumulator;
    columns: Map<string, string>;
    classes: Set<ColumnTransformClass>;
    notes: string[];
  }
  const indirectUses = new Map<string, IndirectUse>();

  /**
   * Records the indirect part of a relation (join or filter columns of `fromNode` that the step
   * uses). Becomes a row and a line to the step, never a column edge, so it cannot continue a
   * thread. `ownEdge`: the relation's own solid edge already carries the classes.
   */
  function recordIndirect(relation: ColumnTraceRelation, sourceObj: ColumnTraceViewObject | undefined, stepObj: ColumnTraceViewObject | undefined, ownEdge: boolean): void {
    if (!stepObj) return;
    const sourceAcc = sourceObj && getAcc(sourceObj);
    const stepAcc = getAcc(stepObj);
    const indirectEdge = isIndirectEdge(relation);
    const classes = COLUMN_TRANSFORM_CLASSES.filter(c => relation.transforms?.includes(c) && (indirectEdge || COLUMN_TRANSFORM_DIRECTION[c] === 'INDIRECT'));
    // A mixed relation's note describes its direct expression.
    const note = indirectEdge ? relation.note : undefined;
    if (!sourceObj || isColumnTraceTransformNode(sourceObj) || isColumnTraceTransformNode(stepObj)) {
      const key = JSON.stringify([schemaKey(relation.fromNode, input.identifierCaseSensitive), normalizeColName(relation.fromCol, input.identifierCaseSensitive)]);
      const fact = stepAcc.localFacts.get(key) ?? { node: relation.fromNode, column: relation.fromCol, classes: [] };
      stepAcc.localFacts.set(key, fact);
      fact.classes = COLUMN_TRANSFORM_CLASSES.filter(c => fact.classes.includes(c) || classes.includes(c));
    }
    if (!sourceAcc) return;
    const addIndirectFact = (use: { classes: Set<ColumnTransformClass>; notes: string[] }): void => {
      for (const c of classes) use.classes.add(c);
      if (note && !use.notes.includes(note)) use.notes.push(note);
    };
    let column = relation.fromCol;
    if (!isColumnTraceTransformNode(sourceAcc.object)) {
      const rowKey = touchRow(sourceAcc, relation.fromCol, input.identifierCaseSensitive, false);
      column = sourceAcc.rowNames.get(rowKey)!;
      const use = sourceAcc.indirect.get(rowKey) ?? { classes: new Set<ColumnTransformClass>(), notes: [] };
      sourceAcc.indirect.set(rowKey, use);
      addIndirectFact(use);
    }
    if (sourceAcc === stepAcc || ownEdge) return;
    const pair = JSON.stringify([schemaKey(sourceAcc.object.id, input.identifierCaseSensitive), schemaKey(stepObj.id, input.identifierCaseSensitive)]);
    const use = indirectUses.get(pair) ?? { source: sourceAcc, step: stepAcc, columns: new Map<string, string>(), classes: new Set<ColumnTransformClass>(), notes: [] };
    indirectUses.set(pair, use);
    use.columns.set(normalizeColName(column, input.identifierCaseSensitive), column);
    addIndirectFact(use);
  }

  input.relations.forEach((relation, index) => {
    const sourceObj = input.objects.get(schemaKey(relation.fromNode, input.identifierCaseSensitive));
    const targetObj = input.objects.get(schemaKey(relation.toNode, input.identifierCaseSensitive));
    const indirectEdge = isIndirectEdge(relation);
    const ownEdge = !indirectEdge && !!sourceObj && !!targetObj;
    if (indirectEdge || relation.transforms?.some(c => COLUMN_TRANSFORM_DIRECTION[c] === 'INDIRECT')) {
      recordIndirect(relation, sourceObj, input.objects.get(schemaKey(relation.hopNode, input.identifierCaseSensitive)) ?? targetObj, ownEdge);
    }
    if (indirectEdge || !sourceObj || !targetObj) return;

    const sourceKey = schemaKey(sourceObj.id, input.identifierCaseSensitive);
    const targetKey = schemaKey(targetObj.id, input.identifierCaseSensitive);
    const hopKey = schemaKey(relation.hopNode, input.identifierCaseSensitive);

    touchRow(getAcc(sourceObj), relation.fromCol, input.identifierCaseSensitive);
    touchRow(getAcc(targetObj), relation.toCol, input.identifierCaseSensitive);

    let viaId: string | undefined;
    if (hopKey !== sourceKey && hopKey !== targetKey) {
      const hopObj = input.objects.get(hopKey);
      if (hopObj) {
        viaId = hopObj.id;
        const viaAcc = getAcc(hopObj);
        const inRowKey = touchRow(viaAcc, relation.fromCol, input.identifierCaseSensitive);
        const outRowKey = touchRow(viaAcc, relation.toCol, input.identifierCaseSensitive);
        if (inRowKey !== outRowKey) {
          const bridgeKey = JSON.stringify([hopKey, inRowKey, outRowKey]);
          if (!seenBridges.has(bridgeKey)) {
            seenBridges.add(bridgeKey);
            portBridges.push({ nodeId: hopObj.id, fromColumn: viaAcc.rowNames.get(inRowKey)!, toColumn: viaAcc.rowNames.get(outRowKey)! });
          }
        }
      }
    }

    normalized.push({
      index,
      sourceId: sourceObj.id,
      sourceCol: relation.fromCol,
      targetId: targetObj.id,
      targetCol: relation.toCol,
      hopNode: relation.hopNode,
      viaId,
      transforms: relation.transforms,
      note: relation.note,
    });
  });

  for (const object of input.objects.values()) getAcc(object);

  const nodes: ColumnTraceViewNode[] = Array.from(nodeAccs.values()).map((acc) => {
    const rows = buildRows(acc);
    const isTransform = isColumnTraceTransformNode(acc.object);
    const localFacts = [...acc.localFacts.values()];
    return {
      id: acc.object.id,
      label: acc.object.label,
      schema: acc.object.schema,
      objectType: acc.object.objectType,
      isTransformNode: isTransform,
      rows,
      width: isTransform ? COLUMN_TRANSFORM_NODE_WIDTH : COLUMN_NODE_WIDTH,
      height: (isTransform
        ? COLUMN_TRANSFORM_NODE_HEIGHT
        : COLUMN_NODE_HEADER_HEIGHT + rows.length * COLUMN_ROW_HEIGHT + 2 * COLUMN_NODE_BORDER_WIDTH)
        + (localFacts.length ? COLUMN_FACT_LINE_HEIGHT : 0),
      position: { x: 0, y: 0 },
      ...(localFacts.length ? { localFacts } : {}),
    };
  });

  const edges: ColumnTraceViewEdge[] = [];
  const edgeByLeg = new Map<string, ColumnTraceViewEdge>();
  const legRelations = new Map<ColumnTraceViewEdge, Array<{ transforms?: ColumnTransformClass[]; note?: string }>>();

  function pushEdge(
    index: number,
    leg: string,
    source: string,
    sourceCol: string,
    target: string,
    targetCol: string,
    state: ColumnLineState,
    transforms?: ColumnTransformClass[],
    note?: string,
  ): void {
    const legKey = JSON.stringify([schemaKey(source, input.identifierCaseSensitive), normalizeColName(sourceCol, input.identifierCaseSensitive), schemaKey(target, input.identifierCaseSensitive), normalizeColName(targetCol, input.identifierCaseSensitive)]);
    const shared = edgeByLeg.get(legKey);
    if (shared) {
      shared.state = mergeLineState(shared.state, state);
      if (transforms) {
        const merged = new Set([...(shared.transforms ?? []), ...transforms]);
        shared.transforms = COLUMN_TRANSFORM_CLASSES.filter(c => merged.has(c));
      }
      // A leg shared by several relationships keeps each note beside its own classes.
      const relations = legRelations.get(shared)!;
      const classKey = (c?: readonly ColumnTransformClass[]) => [...c ?? []].sort().join();
      if (!relations.some(r => r.note === note && classKey(r.transforms) === classKey(transforms))) {
        relations.push({ transforms, note });
        const lines = relations.flatMap(r => r.note ? [r.transforms?.length ? `${r.transforms.map(c => COLUMN_TRANSFORM_CLASS_LABELS[c]).join(' + ')}: ${r.note}` : r.note] : []);
        if (lines.length) shared.note = lines.join('\n');
      }
      return;
    }
    const edge: ColumnTraceViewEdge = {
      id: `${source}::${normalizeColName(sourceCol, input.identifierCaseSensitive)}->${target}::${normalizeColName(targetCol, input.identifierCaseSensitive)}#${index}${leg}`,
      source,
      sourceHandle: columnHandleId(sourceCol, 'source', input.identifierCaseSensitive),
      sourceColumn: nodeAccs.get(schemaKey(source, input.identifierCaseSensitive))!.rowNames.get(normalizeColName(sourceCol, input.identifierCaseSensitive))!,
      target,
      targetHandle: columnHandleId(targetCol, 'target', input.identifierCaseSensitive),
      targetColumn: nodeAccs.get(schemaKey(target, input.identifierCaseSensitive))!.rowNames.get(normalizeColName(targetCol, input.identifierCaseSensitive))!,
      state,
    };
    if (transforms) edge.transforms = transforms;
    if (note) edge.note = note;
    edgeByLeg.set(legKey, edge);
    legRelations.set(edge, [{ transforms, note }]);
    edges.push(edge);
  }

  for (const relation of normalized) {
    const state = resolveVerdictLineState(relation.hopNode, input.verdicts, input.identifierCaseSensitive);
    if (relation.viaId) {
      pushEdge(relation.index, 'a', relation.sourceId, relation.sourceCol, relation.viaId, relation.sourceCol, state, relation.transforms, relation.note);
      pushEdge(relation.index, 'b', relation.viaId, relation.targetCol, relation.targetId, relation.targetCol, state, relation.transforms, relation.note);
      continue;
    }
    pushEdge(relation.index, '', relation.sourceId, relation.sourceCol, relation.targetId, relation.targetCol, state, relation.transforms, relation.note);
  }

  const objectEdges: ColumnTraceViewObjectEdge[] = [];
  const firstRow = (acc: NodeAccumulator) => {
    const key = orderedRowKeys(acc)[0];
    return key === undefined ? undefined : acc.rowNames.get(key);
  };
  const objectEdge = (from: NodeAccumulator, to: NodeAccumulator, sourceRow: string | undefined): ColumnTraceViewObjectEdge => {
    const targetRow = firstRow(to);
    return {
      id: `object::${from.object.id}->${to.object.id}`,
      source: from.object.id,
      target: to.object.id,
      ...(sourceRow !== undefined ? { sourceHandle: columnHandleId(sourceRow, 'source', input.identifierCaseSensitive) } : {}),
      ...(targetRow !== undefined ? { targetHandle: columnHandleId(targetRow, 'target', input.identifierCaseSensitive) } : {}),
    };
  };
  const seenObjectEdges = new Set<string>();
  for (const { source, target } of input.objectEdges ?? []) {
    const sourceAcc = nodeAccs.get(schemaKey(source, input.identifierCaseSensitive));
    const targetAcc = nodeAccs.get(schemaKey(target, input.identifierCaseSensitive));
    if (!sourceAcc || !targetAcc || sourceAcc === targetAcc) continue;
    if (sourceAcc.rowKeys.length > 0 && targetAcc.rowKeys.length > 0) continue;
    const pair = JSON.stringify([schemaKey(source, input.identifierCaseSensitive), schemaKey(target, input.identifierCaseSensitive)]);
    if (seenObjectEdges.has(pair)) continue;
    seenObjectEdges.add(pair);
    objectEdges.push(objectEdge(sourceAcc, targetAcc, firstRow(sourceAcc)));
  }

  // One combined line per neighbour and step, replacing any plain dependency of the same pair.
  for (const { source, step, columns, classes, notes } of indirectUses.values()) {
    const keys = [...columns.values()];
    const line = {
      columns: keys,
      transforms: COLUMN_TRANSFORM_CLASSES.filter(c => classes.has(c)),
      ...(notes.length ? { note: notes.join('\n') } : {}),
    };
    // A hub has no key rows, so its line leaves from its first port (or its own handle).
    const fromRow = isColumnTraceTransformNode(source.object) ? firstRow(source) : keys[0];
    const existing = objectEdges.find(e => e.source === source.object.id && e.target === step.object.id);
    if (existing) Object.assign(existing, objectEdge(source, step, fromRow), line);
    else objectEdges.push({ ...objectEdge(source, step, fromRow), ...line });
  }

  const boxes = new Map(nodes.map(n => [n.id, { width: n.width, height: n.height }]));
  const direction = input.layoutDirection ?? input.config.layout.direction;
  const positions = dagreLayout({
    nodeIds: nodes.map(n => n.id),
    edges: [...edges, ...objectEdges].filter(e => e.source !== e.target).map(e => ({ source: e.source, target: e.target })),
    config: withAnnotationBand(input.config, direction),
    direction,
    sizeOf: id => boxes.get(id)!,
  }, diagnostics);
  for (const node of nodes) node.position = positionOf(positions, node.id);

  return { nodes, edges, objectEdges, portBridges, identifierCaseSensitive: input.identifierCaseSensitive };
}
