/**
 * Turns the DatabaseModel into React Flow graphs: the graphology graph, Dagre layout, trace
 * projection, bidirectional edge consolidation and schema-level overview graphs.
 */

import Graph from 'graphology';
import dagre from '@dagrejs/dagre';
import type { Node as FlowNode, Edge as FlowEdge } from '@xyflow/react';
import {
  DEFAULT_CONFIG, type DatabaseModel, type TraceState, type ExtensionConfig, type SchemaNodeData,
} from './types';
import type { LogCategory } from './shared/bridgeContract';
import { restrictToNodes } from './shared/modelFilters';
import { projectGraphNode, type GraphNodeAttributes } from './shared/graphNodeAttributes';
import { createSchemaColorMap, getExternalNodeColor, getSchemaColorFromMap, getSchemaDisplayColor, isExternalOnlyTypeBreakdown, type SchemaColorMap } from '../utils/schemaColors';
import {
  projectExpandedSchemaView,
  projectSchemaQuotient,
  type ExpandedSchemaViewRenderOptions,
  type SchemaBridgeEdge,
  type SchemaProjectionEdge,
  type SchemaProjectionNode,
} from './schemaProjection';

/**
 * Optional diagnostics for one graph build. Callbacks stay outside the worker's layout input.
 */
export interface GraphDiagnostics {
  log(category: LogCategory, level: 'info' | 'debug' | 'warn' | 'error', text: string): void;
  onLayoutFailure?(layout: 'Dagre layout' | 'Schema layout'): void;
}

export const NODE_WIDTH = 220;
export const NODE_HEIGHT = 80;
/**
 * Space reserved above an annotated node for its AI badge, so stacked annotated nodes in one rank
 * never overlap. Approximate: it does not track the exact chip height.
 */
export const AI_BADGE_BAND = 26;
/** Space reserved below an annotated node for its AI footnote; see {@link AI_BADGE_BAND}. */
export const AI_NOTE_BAND = 20;
export const SCHEMA_NODE_WIDTH = 200;
export const SCHEMA_NODE_HEIGHT = 80;
/**
 * Schema View spacing, deliberately independent of `layout.rankSeparation` and
 * `layout.nodeSeparation`: schema nodes carry a name plus counts and need more room.
 */
const SCHEMA_RANK_SEPARATION = 160;
/** Node separation for Schema View; see {@link SCHEMA_RANK_SEPARATION}. */
const SCHEMA_NODE_SEPARATION = 80;

const LABEL_BG_PAD: [number, number] = [4, 4];
const GRID_DEFAULT_COLS = 4;
/** Padding between nodes in grid layout (px). */
const GRID_CELL_PADDING = 40;

interface GraphResult {
  flowNodes: FlowNode[];
  flowEdges: FlowEdge[];
  graph: Graph;
}

/** Builds a lineage flow node; a null `graph` (synthesized out-of-filter node) has zero degree. */
function buildLineageFlowNode(
  source: GraphNodeAttributes,
  graph: Graph | null,
  position: { x: number; y: number },
  options?: { highlighted?: boolean; schemaColor?: string },
): FlowNode {
  return {
    id: source.id,
    type: 'lineageNode',
    position,
    draggable: true,
    selectable: true,
    data: {
      label: source.name,
      schema: source.schema,
      fullName: source.fullName,
      objectType: source.type,
      inDegree: graph?.hasNode(source.id) ? graph.inDegree(source.id) : 0,
      outDegree: graph?.hasNode(source.id) ? graph.outDegree(source.id) : 0,
      ...(source.externalType && { externalType: source.externalType }),
      ...(source.externalUrl && { externalUrl: source.externalUrl }),
      ...(source.externalDatabase && { externalDatabase: source.externalDatabase }),
      ...(source.definitionUnreadable && { definitionUnreadable: true }),
      ...(source.unsupported && { unsupported: source.unsupported }),
      ...(source.notLoaded && { notLoaded: source.notLoaded }),
      ...(options?.highlighted !== undefined && { highlighted: options.highlighted }),
      ...(options?.schemaColor && { schemaColor: options.schemaColor }),
    },
  };
}

/**
 * Builds the directed graph; the identifier policy is kept as a graph attribute for schema views.
 */
export function buildGraphologyGraph(model: DatabaseModel, diagnostics?: GraphDiagnostics): Graph {
  const graph = new Graph({ type: 'directed', multi: false });
  graph.setAttribute('identifierCaseSensitive', model.identifierCaseSensitive === true);
  const dropped: string[] = [];
  for (const node of model.nodes) {
    if (!node.id) {
      dropped.push(`empty id (${node.schema}.${node.name})`);
      continue;
    }
    if (graph.hasNode(node.id)) {
      dropped.push(`duplicate id ${node.id}`);
      continue;
    }
    graph.addNode(node.id, projectGraphNode(node));
  }
  if (dropped.length > 0) {
    diagnostics?.log('Bridge', 'warn', `Nodes dropped — count=${dropped.length}`);
    diagnostics?.log('Bridge', 'debug', `Nodes dropped — ${dropped.join('; ')}`);
  }
  for (const edge of model.edges) {
    if (graph.hasNode(edge.source) && graph.hasNode(edge.target)) {
      const edgeId = `${edge.source}→${edge.target}`;
      if (!graph.hasEdge(edgeId)) {
        graph.addEdgeWithKey(edgeId, edge.source, edge.target, { type: edge.type });
      }
    }
  }
  return graph;
}

/** Position of every node in a view built without layout; see {@link buildGraphNoLayout}. */
const ORIGIN = { x: 0, y: 0 };

/** The laid-out position of `id`; a layout omitting a node is a defect, not a position of zero. */
export function positionOf(positions: ReadonlyMap<string, { x: number; y: number }>, id: string): { x: number; y: number } {
  const position = positions.get(id);
  if (!position) throw new Error(`Layout has no position for node "${id}"`);
  return position;
}

function toFlowResult(
  model: DatabaseModel,
  graph: Graph,
  positions: Map<string, { x: number; y: number }> | null,
  config: ExtensionConfig
): GraphResult {
  const seen = new Set<string>();
  const flowNodes: FlowNode[] = [];
  for (const node of model.nodes) {
    if (!node.id || !graph.hasNode(node.id) || seen.has(node.id)) continue;
    seen.add(node.id);
    flowNodes.push(buildLineageFlowNode(
      node,
      graph,
      positions ? positionOf(positions, node.id) : ORIGIN,
    ));
  }
  const flowEdges: FlowEdge[] = buildFlowEdges(model.edges, graph, config);
  return { flowNodes, flowEdges, graph };
}

/**
 * Fully builds and lays out a graph for visualization.
 *
 * @param annotatedNodeIds - Ids carrying an AI badge or footnote; see {@link computeLayout}.
 */
export function buildGraph(
  model: DatabaseModel,
  config: ExtensionConfig = DEFAULT_CONFIG,
  annotatedNodeIds?: readonly string[],
  diagnostics?: GraphDiagnostics,
): GraphResult {
  const graph = buildGraphologyGraph(model, diagnostics);
  const positions = computeLayout(graph, config, annotatedNodeIds, diagnostics);
  return toFlowResult(model, graph, positions, config);
}

/** Builds a graph without layout, preserving default (zeroed) positions. */
export function buildGraphNoLayout(
  model: DatabaseModel,
  config: ExtensionConfig = DEFAULT_CONFIG,
  diagnostics?: GraphDiagnostics,
): GraphResult {
  const graph = buildGraphologyGraph(model, diagnostics);
  return toFlowResult(model, graph, null, config);
}

function gridLayout(nodeIds: string[], cols: number = GRID_DEFAULT_COLS): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const cellW = NODE_WIDTH + GRID_CELL_PADDING;
  const cellH = NODE_HEIGHT + GRID_CELL_PADDING;
  nodeIds.forEach((id, i) => {
    positions.set(id, { x: (i % cols) * cellW, y: Math.floor(i / cols) * cellH });
  });
  return positions;
}

/** Trace modes that trigger synthesis of out-of-filter nodes and edges into the visible set. */
function isSynthesizingMode(trace: TraceState, synthesizeOutOfFilter?: boolean): boolean {
  return trace.mode === 'path-applied' || !!synthesizeOutOfFilter;
}

/** A bidirectional edge `A↔B` matches a traced `A→B` or `B→A`. */
function projectFlowToTrace(
  flowNodes: FlowNode[],
  flowEdges: FlowEdge[],
  trace: TraceState,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes = flowNodes.filter((n) => trace.tracedNodeIds.has(n.id));
  const edges = flowEdges.filter((e) => {
    if (trace.tracedEdgeIds.has(e.id)) return true;
    const { source, target } = e;
    if (e.id === `${source}↔${target}`) {
      return trace.tracedEdgeIds.has(`${source}→${target}`) || trace.tracedEdgeIds.has(`${target}→${source}`);
    }
    return false;
  });
  return { nodes, edges };
}

/** Adds traced nodes and edges missing from the visible flow. Mutates in place for later layout. */
function synthesizeMissingTraceScope(
  filteredNodes: FlowNode[],
  filteredEdges: FlowEdge[],
  trace: TraceState,
  config: ExtensionConfig,
  model: DatabaseModel,
): void {
  const flowNodeIdSet = new Set(filteredNodes.map((n) => n.id));
  const modelNodeMap = new Map(model.nodes.map((n) => [n.id, n]));
  for (const id of trace.tracedNodeIds) {
    if (flowNodeIdSet.has(id)) continue;
    const mn = modelNodeMap.get(id);
    if (!mn) continue;
    filteredNodes.push(buildLineageFlowNode(mn, null, { x: 0, y: 0 }));
    flowNodeIdSet.add(id);
  }

  const existingEdgeIds = new Set(filteredEdges.map((e) => e.id));
  const tracedModelEdges = new Map<string, DatabaseModel['edges'][number]>();
  for (const edge of model.edges) {
    const { source, target } = edge;
    const id = `${source}→${target}`;
    if (trace.tracedEdgeIds.has(id) && flowNodeIdSet.has(source) && flowNodeIdSet.has(target) && !tracedModelEdges.has(id)) {
      tracedModelEdges.set(id, edge);
    }
  }
  const missingEdges: Array<{ source: string; target: string }> = [];
  for (const edgeId of trace.tracedEdgeIds) {
    if (existingEdgeIds.has(edgeId)) continue;
    const edge = tracedModelEdges.get(edgeId);
    if (!edge) continue;
    const { source, target } = edge;
    if (existingEdgeIds.has(`${source}↔${target}`) || existingEdgeIds.has(`${target}↔${source}`)) continue;
    missingEdges.push(edge);
  }
  if (missingEdges.length === 0) return;

  const missingGraph = new Graph({ type: 'directed', multi: false });
  for (const id of flowNodeIdSet) {
    const mn = modelNodeMap.get(id);
    missingGraph.addNode(id, { type: mn?.type ?? 'table' });
  }
  for (const { source, target } of missingEdges) {
    if (!missingGraph.hasEdge(source, target)) missingGraph.addEdge(source, target);
  }
  filteredEdges.push(...buildFlowEdges(missingEdges, missingGraph, config));
}

/**
 * Recomputes degrees for synthesized zero-degree nodes; visible nodes keep their full-graph degree.
 */
function recomputeSynthesizedDegrees(filteredNodes: FlowNode[], filteredEdges: FlowEdge[]): void {
  const synthesizedIds = new Set(
    filteredNodes.filter((n) => n.data.inDegree === 0 && n.data.outDegree === 0).map((n) => n.id),
  );
  if (synthesizedIds.size === 0) return;

  const inCount = new Map<string, number>();
  const outCount = new Map<string, number>();
  for (const e of filteredEdges) {
    const bidir = e.id === `${e.source}↔${e.target}`;
    if (synthesizedIds.has(e.target)) inCount.set(e.target, (inCount.get(e.target) ?? 0) + 1);
    if (synthesizedIds.has(e.source)) outCount.set(e.source, (outCount.get(e.source) ?? 0) + 1);
    if (bidir) {
      if (synthesizedIds.has(e.source)) inCount.set(e.source, (inCount.get(e.source) ?? 0) + 1);
      if (synthesizedIds.has(e.target)) outCount.set(e.target, (outCount.get(e.target) ?? 0) + 1);
    }
  }
  for (const n of filteredNodes) {
    if (!synthesizedIds.has(n.id)) continue;
    n.data.inDegree = inCount.get(n.id) ?? 0;
    n.data.outDegree = outCount.get(n.id) ?? 0;
  }
}

/** Picks the trace-scope layout: grid for orphan analysis, Dagre otherwise. */
function layoutTraceFlow(
  filteredNodes: FlowNode[],
  filteredEdges: FlowEdge[],
  trace: TraceState,
  config: ExtensionConfig,
  diagnostics?: GraphDiagnostics,
): Map<string, { x: number; y: number }> {
  if (trace.mode === 'analysis' && trace.analysisType === 'orphans') {
    return gridLayout(filteredNodes.map((n) => n.id));
  }
  return dagreLayout({
    nodeIds: filteredNodes.map((n) => n.id),
    edges: filteredEdges.map((e) => ({ source: e.source, target: e.target })),
    config,
  }, diagnostics);
}

/**
 * Applies trace state to the visual graph, re-laying it out as needed.
 *
 * @param synthesizeOutOfFilter - Whether to synthesize hidden out-of-filter nodes.
 * @returns Scoped nodes and edges, the synthesized graph when synthesis ran, and a `notice` for an
 *   empty or invisible trace.
 */
export function applyTraceToFlow(
  flowNodes: FlowNode[],
  flowEdges: FlowEdge[],
  trace: TraceState,
  config: ExtensionConfig = DEFAULT_CONFIG,
  model?: DatabaseModel | null,
  synthesizeOutOfFilter?: boolean,
  diagnostics?: GraphDiagnostics,
): { nodes: FlowNode[]; edges: FlowEdge[]; graph?: Graph; notice?: string } {
  if (trace.mode === 'none' || trace.mode === 'configuring' || trace.mode === 'pathfinding') {
    return { nodes: flowNodes, edges: flowEdges };
  }
  if (trace.tracedNodeIds.size === 0) {
    diagnostics?.log('Filter', 'warn', `applyTraceToFlow: tracedNodeIds empty, mode=${trace.mode}`);
    return { nodes: flowNodes, edges: flowEdges, notice: 'Trace produced no results.' };
  }

  const { nodes: filteredNodes, edges: filteredEdges } = projectFlowToTrace(flowNodes, flowEdges, trace);

  const synth = isSynthesizingMode(trace, synthesizeOutOfFilter);
  if (synth && model && filteredNodes.length < trace.tracedNodeIds.size) {
    synthesizeMissingTraceScope(filteredNodes, filteredEdges, trace, config, model);
  }
  if (synth && model) {
    recomputeSynthesizedDegrees(filteredNodes, filteredEdges);
  }

  let notice: string | undefined;
  if (filteredNodes.length === 0 && flowNodes.length > 0) {
    diagnostics?.log('Filter', 'warn', `applyTraceToFlow: 0 match for ${trace.tracedNodeIds.size} ids (mode=${trace.mode})`);
    notice = 'Traced nodes are not visible in the current view.';
  }

  let traceGraph: Graph | undefined;
  if (synth && model) {
    const nodeIdSet = new Set(filteredNodes.map((n) => n.id));
    traceGraph = buildGraphologyGraph(restrictToNodes(model, nodeIdSet), diagnostics);
  }

  const positions = layoutTraceFlow(filteredNodes, filteredEdges, trace, config, diagnostics);

  const nodes = filteredNodes.map((n) => ({
    ...n,
    position: positionOf(positions, n.id),
    data: {
      ...n.data,
      highlighted: n.id === trace.selectedNodeId
        ? true
        : n.id === trace.targetNodeId
          ? ('yellow' as const)
          : false,
    },
  }));
  const edges = filteredEdges.map((e) => ({ ...e, style: { ...e.style, strokeWidth: 1.8 } }));

  return { nodes, edges, graph: traceGraph, notice };
}

/**
 * Input to {@link dagreLayout}. `annotatedNodeIds` is a plain list, not a function, so the input
 * stays structured-cloneable for a layout worker. All fields participate in the cache key.
 */
export interface LayoutInput {
  nodeIds: string[];
  edges: Array<{ source: string; target: string }>;
  config: ExtensionConfig;
  /** Dagre ranking algorithm; omitted uses Dagre's default (`network-simplex`). */
  ranker?: string;
  /** Overrides `config.layout.direction`. */
  direction?: string;
  /** Per-node box; defaults to the uniform object-view node size. */
  sizeOf?: (id: string) => { width: number; height: number };
  /** Ids whose box grows by {@link AI_BADGE_BAND} above and {@link AI_NOTE_BAND} below. */
  annotatedNodeIds?: readonly string[];
}

const LAYOUT_CACHE_SIZE = 12;
const layoutCache: Array<{ key: string; positions: Map<string, { x: number; y: number }> }> = [];

/** Layout cache identity from sorted topology, layout settings, node sizes and annotations. */
export function layoutCacheKey({ nodeIds, edges, config, ranker, direction, sizeOf, annotatedNodeIds }: LayoutInput): string {
  const sortedNodes = [...nodeIds].sort();
  const sortedEdges = edges.map(e => `${e.source}→${e.target}`).sort();
  const sizes = sizeOf ? sortedNodes.map(id => { const s = sizeOf(id); return `${s.width}x${s.height}`; }).join(',') : '';
  const annotated = annotatedNodeIds ? [...annotatedNodeIds].sort().join(',') : '';
  return `${direction ?? config.layout.direction}|${config.layout.rankSeparation}|${config.layout.nodeSeparation}|${ranker ?? ''}|${sortedNodes.join(',')}|${sortedEdges.join(',')}|${sizes}|${annotated}`;
}

function reportLayoutFailure(
  diagnostics: GraphDiagnostics | undefined,
  what: 'Dagre layout' | 'Schema layout',
  error: unknown,
): void {
  if (!diagnostics) return;
  diagnostics.log('Bridge', 'error', `${what} failed`);
  diagnostics.log('Bridge', 'debug', `${what} failed — ${error instanceof Error ? error.message : String(error)}`);
  diagnostics.onLayoutFailure?.(what);
}

/**
 * Dagre positions (top-left per node) behind an LRU cache. A failure is reported and rethrown,
 * uncached.
 */
export function dagreLayout(input: LayoutInput, diagnostics?: GraphDiagnostics): Map<string, { x: number; y: number }> {
  const key = layoutCacheKey(input);
  const cached = layoutCache.find(e => e.key === key);
  if (cached) {
    layoutCache.splice(layoutCache.indexOf(cached), 1);
    layoutCache.unshift(cached);
    return cached.positions;
  }
  let positions: Map<string, { x: number; y: number }>;
  try {
    positions = runDagre(input);
  } catch (e) {
    reportLayoutFailure(diagnostics, 'Dagre layout', e);
    throw e;
  }
  storeLayout(key, positions);
  return positions;
}

/** Inserts one layout at the front of the LRU cache, evicting the oldest entry past its size. */
function storeLayout(key: string, positions: Map<string, { x: number; y: number }>): void {
  const existing = layoutCache.findIndex(e => e.key === key);
  if (existing >= 0) layoutCache.splice(existing, 1);
  layoutCache.unshift({ key, positions });
  if (layoutCache.length > LAYOUT_CACHE_SIZE) layoutCache.pop();
}

/**
 * Runs Dagre on one layout input without the cache: the unit a layout worker runs off-thread.
 * Throws when Dagre fails, so a worker call rejects and the caller decides how to report it.
 */
export function runDagre({ nodeIds, edges, config, ranker, direction, sizeOf, annotatedNodeIds }: LayoutInput): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: direction ?? config.layout.direction,
    ranksep: config.layout.rankSeparation,
    nodesep: config.layout.nodeSeparation,
    ...(ranker && { ranker }),
    marginx: 20,
    marginy: 20,
  });
  g.setDefaultEdgeLabel(() => ({}));

  const annotated = annotatedNodeIds && annotatedNodeIds.length > 0 ? new Set(annotatedNodeIds) : undefined;
  const topBandOf = (id: string): number => (annotated?.has(id) ? AI_BADGE_BAND : 0);
  const bottomBandOf = (id: string): number => (annotated?.has(id) ? AI_NOTE_BAND : 0);

  for (const id of nodeIds) {
    const box = sizeOf ? sizeOf(id) : { width: NODE_WIDTH, height: NODE_HEIGHT };
    g.setNode(id, { width: box.width, height: box.height + topBandOf(id) + bottomBandOf(id) });
  }
  for (const { source, target } of edges) g.setEdge(source, target);

  dagre.layout(g);

  const positions = new Map<string, { x: number; y: number }>();
  for (const id of g.nodes()) {
    const n = g.node(id);
    if (n) positions.set(id, { x: n.x - n.width / 2, y: n.y - n.height / 2 + topBandOf(id) });
  }
  return positions;
}

/**
 * Stores worker-computed positions under the input's cache key. Returns false, storing nothing,
 * when any input node is missing a position: a malformed reply must not serve a layout without
 * positions.
 *
 * @param key - Precomputed cache key; derived from `input` when omitted.
 */
export function seedLayoutCache(
  input: LayoutInput,
  positions: Map<string, { x: number; y: number }>,
  key: string = layoutCacheKey(input),
): boolean {
  if (!input.nodeIds.every(id => positions.has(id))) return false;
  storeLayout(key, positions);
  return true;
}

/** Whether {@link dagreLayout} would serve this input from the cache; `key` defaults to its own. */
export function hasCachedLayout(input: LayoutInput, key: string = layoutCacheKey(input)): boolean {
  return layoutCache.some(e => e.key === key);
}

/** Canonical direction for a bidirectional edge pair, favoring data flow (transformers → sinks). */
function canonicalDirection(graph: Graph, a: string, b: string): [string, string] {
  const aType = graph.getNodeAttributes(a).type;
  const bType = graph.getNodeAttributes(b).type;
  const aIsTransformer = aType === 'procedure' || aType === 'function';
  const bIsTransformer = bType === 'procedure' || bType === 'function';

  if (aIsTransformer && !bIsTransformer) return [a, b];
  if (bIsTransformer && !aIsTransformer) return [b, a];
  return a < b ? [a, b] : [b, a];
}

/** Transforms relational model edges into React Flow edges, handling bidirectionality. */
function buildFlowEdges(edges: ReadonlyArray<{ source: string; target: string }>, graph: Graph, config: ExtensionConfig = DEFAULT_CONFIG): FlowEdge[] {
  const valid = edges.filter(
    (e) => graph.hasNode(e.source) && graph.hasNode(e.target)
  );

  const consumed = new Set<string>();
  const result: FlowEdge[] = [];

  for (const edge of valid) {
    const fwd = `${edge.source}→${edge.target}`;
    const rev = `${edge.target}→${edge.source}`;

    if (consumed.has(fwd)) continue;

    if (graph.hasEdge(edge.target, edge.source) && !consumed.has(rev)) {
      const [canonSource, canonTarget] = canonicalDirection(graph, edge.source, edge.target);
      consumed.add(fwd);
      consumed.add(rev);
      result.push({
        id: `${canonSource}↔${canonTarget}`,
        source: canonSource,
        target: canonTarget,
        type: config.layout.edgeStyle === 'default' ? undefined : config.layout.edgeStyle,
        label: '⇄',
        labelStyle: { fontSize: 16, fill: 'var(--ln-edge-color)', fontWeight: 700 },
        labelBgStyle: { fill: 'transparent' },
        labelBgPadding: LABEL_BG_PAD,
        style: {
          stroke: 'var(--ln-edge-color)',
          strokeWidth: 1.2,
        },
        markerEnd: { type: 'arrowclosed' as const, width: 20, height: 20, color: 'var(--ln-edge-color)' },
        markerStart: { type: 'arrow' as const, width: 16, height: 16, color: 'var(--ln-edge-color)' },
      });
    } else {
      consumed.add(fwd);
      result.push({
        id: fwd,
        source: edge.source,
        target: edge.target,
        type: config.layout.edgeStyle === 'default' ? undefined : config.layout.edgeStyle,
        style: {
          stroke: 'var(--ln-edge-color)',
          strokeWidth: 1.2,
        },
        markerEnd: { type: 'arrowclosed' as const, width: 20, height: 20, color: 'var(--ln-edge-color)' },
      });
    }
  }

  return result;
}

/**
 * Stroke width from the schema-to-schema connection count. Edge strength is not set here: an inline
 * opacity would multiply with the themed `--ln-edge-color` (and its density fade) and drop the
 * light theme below 3:1 (WCAG 2.2 SC 1.4.11).
 */
function schemaEdgeStroke(count: number): { strokeWidth: number } {
  const t = Math.min(Math.log2(Math.max(count, 1)) / 6, 1);
  return { strokeWidth: 0.8 + t * 2.2 };
}

function schemaNamesFromGraph(graph: Graph): string[] {
  const present = new Set<string>();
  graph.forEachNode((id) => {
    const schema = String(graph.getNodeAttribute(id, 'schema') ?? '');
    const type = graph.getNodeAttribute(id, 'type');
    if (schema && type !== 'external') present.add(schema);
  });
  return [...present].sort((a, b) => a.localeCompare(b));
}

/** Builds the working-set schema color map shared by every overview surface. */
function buildOverviewColorMap(graph: Graph): SchemaColorMap {
  return createSchemaColorMap(schemaNamesFromGraph(graph), undefined, graph.getAttribute('identifierCaseSensitive') === true);
}

/**
 * Builds the Schema View graph. `config` supplies direction and edge style only; spacing is
 * view-owned.
 */
export function buildSchemaGraph(
  graph: Graph,
  config: ExtensionConfig = DEFAULT_CONFIG,
  diagnostics?: GraphDiagnostics,
): { nodes: FlowNode<SchemaNodeData>[]; edges: FlowEdge[] } {
  const projection = projectSchemaQuotient(graph);
  const schemaIdSet = new Set(projection.nodes.keys());
  const schemaIds = [...schemaIdSet];
  const schemaColorMap = buildOverviewColorMap(graph);
  const edgesForLayout: Array<{ source: string; target: string }> = [];
  for (const edge of projection.edges) edgesForLayout.push({ source: edge.sourceSchema, target: edge.targetSchema });

  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: config.layout.direction,
    ranksep: SCHEMA_RANK_SEPARATION,
    nodesep: SCHEMA_NODE_SEPARATION,
    marginx: 30,
    marginy: 30,
  });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of schemaIds) g.setNode(id, { width: SCHEMA_NODE_WIDTH, height: SCHEMA_NODE_HEIGHT });
  for (const { source, target } of edgesForLayout) {
    if (g.hasNode(source) && g.hasNode(target)) g.setEdge(source, target);
  }
  try {
    dagre.layout(g);
  } catch (e) {
    reportLayoutFailure(diagnostics, 'Schema layout', e);
    throw e;
  }

  const nodes: FlowNode<SchemaNodeData>[] = schemaIds.map((schema) => {
    const pos = g.node(schema);
    const meta = projection.nodes.get(schema)!;
    return {
      id: `__schema__${schema}`,
      type: 'schemaNode',
      position: { x: pos.x - SCHEMA_NODE_WIDTH / 2, y: pos.y - SCHEMA_NODE_HEIGHT / 2 },
      draggable: true,
      selectable: true,
      data: {
        schemaName: schema,
        objectCount: meta.objectCount,
        typeBreakdown: meta.typeBreakdown,
        color: getSchemaDisplayColor(schema, schemaColorMap, meta.typeBreakdown, graph.getAttribute('identifierCaseSensitive') === true),
        isExternalOnly: isExternalOnlyTypeBreakdown(meta.typeBreakdown),
      },
    };
  });

  const edges: FlowEdge[] = [];
  for (const edge of projection.edges) {
    const srcId = `__schema__${edge.sourceSchema}`;
    const tgtId = `__schema__${edge.targetSchema}`;
    if (!schemaIdSet.has(edge.sourceSchema) || !schemaIdSet.has(edge.targetSchema)) continue;

    const { strokeWidth } = schemaEdgeStroke(edge.totalCount);
    edges.push({
      id: edge.bidirectional
        ? `__schema__${edge.sourceSchema}↔${edge.targetSchema}`
        : `__schema__${edge.sourceSchema}→${edge.targetSchema}`,
      source: srcId,
      target: tgtId,
      type: config.layout.edgeStyle === 'default' ? undefined : config.layout.edgeStyle,
      label: edge.bidirectional ? `⇄ ${edge.totalCount}` : `${edge.count}`,
      labelStyle: { fontSize: 11, fill: 'var(--ln-fg-muted)' },
      labelBgStyle: { fill: 'var(--ln-bg)', opacity: 0.8 },
      labelBgPadding: LABEL_BG_PAD,
      style: { stroke: 'var(--ln-edge-color)', strokeWidth },
      markerEnd: { type: 'arrowclosed' as const, width: 18, height: 18, color: 'var(--ln-edge-color)' },
      ...(edge.bidirectional && {
        markerStart: { type: 'arrow' as const, width: 14, height: 14, color: 'var(--ln-edge-color)' },
      }),
    });
  }

  return { nodes, edges };
}

/**
 * Dagre input for connected nodes plus the isolated ids. Shared with the layout worker so cache
 * keys match.
 */
function objectLayoutPlan(graph: Graph, config: ExtensionConfig, annotatedNodeIds?: readonly string[]): { input: LayoutInput; isolatedIds: string[] } {
  const seen = new Set<string>();
  const edges: Array<{ source: string; target: string }> = [];

  graph.forEachEdge((_edge, _attrs, source, target) => {
    if (graph.hasEdge(target, source)) {
      const [s, t] = canonicalDirection(graph, source, target);
      const key = `${s}→${t}`;
      if (!seen.has(key)) { seen.add(key); edges.push({ source: s, target: t }); }
    } else {
      edges.push({ source, target });
    }
  });

  const connectedIds = new Set<string>();
  for (const { source, target } of edges) { connectedIds.add(source); connectedIds.add(target); }
  const allIds = graph.nodes();
  return {
    input: {
      nodeIds: allIds.filter(id => connectedIds.has(id)),
      edges,
      config,
      ranker: 'longest-path',
      ...(annotatedNodeIds && annotatedNodeIds.length > 0 && { annotatedNodeIds }),
    },
    isolatedIds: allIds.filter(id => !connectedIds.has(id)),
  };
}

/**
 * Dagre input {@link buildGraph} lays out for a model; structured-cloneable (no `sizeOf`) so a
 * layout worker can compute it and {@link seedLayoutCache} can store the result.
 */
export function objectLayoutInput(model: DatabaseModel, config: ExtensionConfig = DEFAULT_CONFIG): LayoutInput {
  return objectLayoutInputForGraph(buildGraphologyGraph(model), config);
}

/** {@link objectLayoutInput} for a graph already built from the model, so it is not built twice. */
export function objectLayoutInputForGraph(graph: Graph, config: ExtensionConfig = DEFAULT_CONFIG, annotatedNodeIds?: readonly string[]): LayoutInput {
  return objectLayoutPlan(graph, config, annotatedNodeIds).input;
}

/** Places nodes Dagre cannot rank in a grid row below the laid-out positions, in place. */
function placeIsolatedRow(positions: Map<string, { x: number; y: number }>, isolatedIds: readonly string[]): void {
  if (isolatedIds.length === 0) return;
  let maxY = 0;
  for (const pos of positions.values()) {
    if (pos.y + NODE_HEIGHT > maxY) maxY = pos.y + NODE_HEIGHT;
  }
  const rowY = maxY > 0 ? maxY + GRID_CELL_PADDING * 2 : 0;
  const cellW = NODE_WIDTH + GRID_CELL_PADDING;
  isolatedIds.forEach((id, i) => positions.set(id, { x: i * cellW, y: rowY }));
}

/**
 * Spatial layout for the object graph. Isolated nodes go in a row below the Dagre layout, because
 * Dagre's longest-path ranker fails on fully disconnected components.
 */
function computeLayout(
  graph: Graph,
  config: ExtensionConfig = DEFAULT_CONFIG,
  annotatedNodeIds?: readonly string[],
  diagnostics?: GraphDiagnostics,
): Map<string, { x: number; y: number }> {
  const { input, isolatedIds } = objectLayoutPlan(graph, config, annotatedNodeIds);
  const positions = new Map(dagreLayout(input, diagnostics));
  placeIsolatedRow(positions, isolatedIds);
  return positions;
}

const EXPANDED_SCHEMA_VIEW_CLUSTER_PREFIX = '__expandedschemaviewcluster__';

type LayoutEdge = { source: string; target: string };

function expandedSchemaViewClusterId(schema: string): string {
  return `${EXPANDED_SCHEMA_VIEW_CLUSTER_PREFIX}${schema}`;
}

function toBridgeLayoutEdge(bridge: SchemaBridgeEdge): LayoutEdge {
  return bridge.dir === 'down'
    ? { source: bridge.nearId, target: expandedSchemaViewClusterId(bridge.schema) }
    : { source: expandedSchemaViewClusterId(bridge.schema), target: bridge.nearId };
}

function collectConnectedIds(edges: readonly LayoutEdge[]): Set<string> {
  const connectedIds = new Set<string>();
  for (const edge of edges) {
    connectedIds.add(edge.source);
    connectedIds.add(edge.target);
  }
  return connectedIds;
}

function buildExpandedSchemaViewPositions(
  individualIds: readonly string[],
  clusterSchemas: readonly string[],
  individualEdges: readonly LayoutEdge[],
  bridges: ReadonlyMap<string, SchemaBridgeEdge>,
  schemaClusterEdges: readonly SchemaProjectionEdge[],
  config: ExtensionConfig,
  diagnostics?: GraphDiagnostics,
): Map<string, { x: number; y: number }> {
  const clusterNodeIds = clusterSchemas.map(expandedSchemaViewClusterId);
  const bridgeLayoutEdges = [...bridges.values()].map(toBridgeLayoutEdge);
  const schemaClusterLayoutEdges = schemaClusterEdges.map((edge) => ({
    source: expandedSchemaViewClusterId(edge.sourceSchema),
    target: expandedSchemaViewClusterId(edge.targetSchema),
  }));

  const layoutEdges = [...individualEdges, ...bridgeLayoutEdges, ...schemaClusterLayoutEdges];
  const connectedIds = collectConnectedIds(layoutEdges);
  const candidateIds = [...individualIds, ...clusterNodeIds];
  const positions = new Map(dagreLayout({
    nodeIds: candidateIds.filter((id) => connectedIds.has(id)),
    edges: layoutEdges,
    config,
  }, diagnostics));

  placeIsolatedRow(positions, candidateIds.filter((id) => !connectedIds.has(id)));
  return positions;
}

function buildExpandedSchemaViewFlowNodes(
  individualIds: readonly string[],
  clusterMeta: ReadonlyMap<string, SchemaProjectionNode>,
  positions: ReadonlyMap<string, { x: number; y: number }>,
  graph: Graph,
  colorMap: SchemaColorMap,
  focusId: string | null,
  hideClusters = false,
): FlowNode[] {
  const flowNodes: FlowNode[] = [];

  for (const id of individualIds) {
    if (!graph.hasNode(id)) continue;
    const n = graph.getNodeAttributes(id) as Partial<GraphNodeAttributes>;
    const source: GraphNodeAttributes = {
      id: String(n.id ?? id),
      name: String(n.name ?? id),
      schema: String(n.schema ?? ''),
      fullName: String(n.fullName ?? id),
      type: n.type ?? 'table',
      externalType: n.externalType,
      externalUrl: n.externalUrl,
      externalDatabase: n.externalDatabase,
      definitionUnreadable: n.definitionUnreadable,
      unsupported: n.unsupported,
      notLoaded: n.notLoaded,
    };
    flowNodes.push(buildLineageFlowNode(
      source,
      graph,
      positionOf(positions, id),
      {
        highlighted: id === focusId,
        schemaColor: source.type === 'external' ? getExternalNodeColor() : getSchemaColorFromMap(source.schema, colorMap, graph.getAttribute('identifierCaseSensitive') === true),
      },
    ));
  }

  for (const [schema, meta] of clusterMeta) {
    flowNodes.push({
      id: expandedSchemaViewClusterId(schema),
      type: 'schemaNode',
      position: positionOf(positions, expandedSchemaViewClusterId(schema)),
      draggable: true,
      selectable: true,
      ...(hideClusters && { hidden: true }),
      data: {
        schemaName: schema,
        objectCount: meta.objectCount,
        typeBreakdown: meta.typeBreakdown,
        color: getSchemaDisplayColor(schema, colorMap, meta.typeBreakdown, graph.getAttribute('identifierCaseSensitive') === true),
        isExternalOnly: isExternalOnlyTypeBreakdown(meta.typeBreakdown),
        isExpandedSchemaViewCluster: true,
      } satisfies SchemaNodeData,
    });
  }

  return flowNodes;
}

function buildMixedBridgeEdges(bridges: Iterable<SchemaBridgeEdge>): FlowEdge[] {
  return [...bridges].map((bridge) => {
    const cluster = expandedSchemaViewClusterId(bridge.schema);
    const [source, target] = bridge.dir === 'down' ? [bridge.nearId, cluster] : [cluster, bridge.nearId];
    return {
      id: `__bridge__${source}→${target}`,
      source,
      target,
      label: `${bridge.count}`,
      labelStyle: { fontSize: 11, fill: 'var(--ln-fg-muted)' },
      labelBgStyle: { fill: 'var(--ln-bg)', opacity: 0.8 },
      labelBgPadding: LABEL_BG_PAD,
      style: { stroke: 'var(--ln-edge-color)', strokeWidth: 1.0, strokeDasharray: '4 3' },
      markerEnd: { type: 'arrowclosed' as const, width: 18, height: 18, color: 'var(--ln-edge-color)' },
    };
  });
}

function buildMixedClusterEdges(
  schemaClusterEdges: readonly SchemaProjectionEdge[],
): FlowEdge[] {
  return schemaClusterEdges.map((edge) => {
    const source = expandedSchemaViewClusterId(edge.sourceSchema);
    const target = expandedSchemaViewClusterId(edge.targetSchema);
    const { strokeWidth } = schemaEdgeStroke(edge.totalCount);
    return {
      id: edge.bidirectional ? `__clusteredge__${edge.sourceSchema}↔${edge.targetSchema}` : `__clusteredge__${edge.sourceSchema}→${edge.targetSchema}`,
      source,
      target,
      label: edge.bidirectional ? `⇄ ${edge.totalCount}` : `${edge.count}`,
      labelStyle: { fontSize: 11, fill: 'var(--ln-fg-muted)' },
      labelBgStyle: { fill: 'var(--ln-bg)', opacity: 0.8 },
      labelBgPadding: LABEL_BG_PAD,
      style: { stroke: 'var(--ln-edge-color)', strokeWidth, strokeDasharray: '4 3' },
      markerEnd: { type: 'arrowclosed' as const, width: 18, height: 18, color: 'var(--ln-edge-color)' },
      ...(edge.bidirectional && {
        markerStart: { type: 'arrow' as const, width: 14, height: 14, color: 'var(--ln-edge-color)' },
      }),
    };
  });
}

function buildExpandedSchemaViewFlowEdges(
  graph: Graph,
  individualEdges: readonly LayoutEdge[],
  bridges: ReadonlyMap<string, SchemaBridgeEdge>,
  schemaClusterEdges: readonly SchemaProjectionEdge[],
  config: ExtensionConfig,
  hideClusters = false,
): FlowEdge[] {
  return [
    ...buildFlowEdges(individualEdges, graph, config),
    ...buildMixedBridgeEdges(bridges.values()).map(e => hideClusters ? { ...e, hidden: true } : e),
    ...buildMixedClusterEdges(schemaClusterEdges).map(e => hideClusters ? { ...e, hidden: true } : e),
  ];
}

/**
 * Expanded Schema View graph: schemas in `expandedSchemas` render as objects, every other schema
 * collapses to one cluster node joined by bridge edges.
 *
 * @param focusId - Node to highlight and center on; `null` for a schema double-click.
 * @param options - Render-only options, e.g. hiding clusters without changing filters.
 */
export function buildExpandedSchemaViewGraph(
  graph: Graph,
  expandedSchemas: ReadonlySet<string>,
  focusId: string | null,
  config: ExtensionConfig = DEFAULT_CONFIG,
  options: ExpandedSchemaViewRenderOptions = {},
  diagnostics?: GraphDiagnostics,
): { flowNodes: FlowNode[]; flowEdges: FlowEdge[] } {
  const projection = projectExpandedSchemaView(graph, expandedSchemas,
    { ...options, includeCollapsedSchemaClusters: true });
  const hideClusters = options.hideClusters ?? false;
  const colorMap = buildOverviewColorMap(graph);
  const individualIds = [...projection.individual];
  const positions = buildExpandedSchemaViewPositions(
    individualIds,
    [...projection.collapsedSchemas.keys()],
    projection.individualEdges,
    projection.bridges,
    projection.schemaClusterEdges,
    config,
    diagnostics,
  );

  return {
    flowNodes: buildExpandedSchemaViewFlowNodes(individualIds, projection.collapsedSchemas, positions, graph, colorMap, focusId, hideClusters),
    flowEdges: buildExpandedSchemaViewFlowEdges(graph, projection.individualEdges, projection.bridges, projection.schemaClusterEdges, config, hideClusters),
  };
}
