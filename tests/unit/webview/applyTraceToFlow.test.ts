/**
 * Covers `applyTraceToFlow` — the projection from a BFS trace onto the rendered flow.
 *
 * One representative case per step: passthrough, bidirectional-edge aliasing, grid layout and the
 * synthesis of traced objects the filter hid; a defect renders a correct trace wrongly.
 */

import type { Edge as FlowEdge, Node as FlowNode } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { applyTraceToFlow } from '../../../src/engine/graphBuilder';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import type { TraceState } from '../../../src/engine/types';

function traceState(overrides: Partial<TraceState> = {}): TraceState {
  return {
    mode: 'applied',
    selectedNodeId: null,
    targetNodeId: null,
    upstreamLevels: 1,
    downstreamLevels: 1,
    tracedNodeIds: new Set<string>(),
    tracedEdgeIds: new Set<string>(),
    ...overrides,
  } as TraceState;
}

const node = (id: string): FlowNode => ({ id, position: { x: 0, y: 0 }, data: { label: id } });
const edge = (id: string, source: string, target: string): FlowEdge => ({ id, source, target });

const nodes = [node('A'), node('B'), node('C')];
const edges = [edge('A→B', 'A', 'B'), edge('B→C', 'B', 'C')];

describe('applyTraceToFlow — projection and layout', () => {
  it.each(['none', 'configuring', 'pathfinding'] as const)(
    'returns the unfiltered flow in %s mode',
    (mode) => {
      const result = applyTraceToFlow(nodes, edges, traceState({ mode }));
      expect(result.nodes).toBe(nodes);
      expect(result.edges).toBe(edges);
    },
  );

  it.each(['A→B', 'B→A'])(
    'keeps the bidirectional edge A↔B when the trace recorded it as %s',
    (recorded) => {
      const result = applyTraceToFlow(nodes, [edge('A↔B', 'A', 'B')], traceState({
        tracedNodeIds: new Set(['A', 'B']),
        tracedEdgeIds: new Set([recorded]),
      }));
      expect(result.edges.map(entry => entry.id)).toEqual(['A↔B']);
    },
  );

  it('grids orphan analysis, which has no edges for dagre to rank', () => {
    const result = applyTraceToFlow(nodes, [], traceState({
      mode: 'analysis',
      analysisType: 'orphans',
      tracedNodeIds: new Set(['A', 'B', 'C']),
    }));
    const placed = new Set(result.nodes.map(entry => `${entry.position.x},${entry.position.y}`));
    expect(placed.size).toBe(3);
  });
});

describe('applyTraceToFlow — out-of-filter synthesis', () => {
  const modelNode = (id: string, extra: Record<string, unknown> = {}) => ({
    id, schema: 'dbo', name: id, fullName: `[dbo].[${id}]`, type: 'table' as const, columns: [], ...extra,
  });

  const hiddenModel = {
    nodes: [modelNode('A'), modelNode('B'), modelNode('HIDDEN')],
    edges: [],
    schemas: [],
    catalog: {},
    neighborIndex: {},
  } as unknown as Parameters<typeof applyTraceToFlow>[4];

  const pathTrace = () => traceState({
    mode: 'path-applied',
    tracedNodeIds: new Set(['A', 'HIDDEN', 'B']),
    tracedEdgeIds: new Set(['A→HIDDEN', 'HIDDEN→B']),
  });

  it('injects a traced object the current filter hid', () => {
    const result = applyTraceToFlow([node('A'), node('B')], [], pathTrace(), DEFAULT_CONFIG, hiddenModel);
    expect(result.nodes.map(entry => entry.id).sort()).toEqual(['A', 'B', 'HIDDEN']);
  });

  it('gives an injected object its degrees from the synthesized edges, not zero', () => {
    const result = applyTraceToFlow([node('A'), node('B')], [], pathTrace(), DEFAULT_CONFIG, hiddenModel);
    const injected = result.nodes.find(entry => entry.id === 'HIDDEN');
    expect(injected?.data.inDegree).toBe(1);
    expect(injected?.data.outDegree).toBe(1);
  });
});
