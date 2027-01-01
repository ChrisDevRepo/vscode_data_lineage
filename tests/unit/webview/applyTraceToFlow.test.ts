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
import type { DatabaseModel, TraceState } from '../../../src/engine/types';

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

  it.each(['[dbo].[in_Archive]', '[dbo].[in↔Archive]'])(
    'keeps the collapsed edge with the original endpoints and ID for %s',
    (table) => {
      const procedure = '[dbo].[p]';
      const rendered = edge(`${procedure}↔${table}`, procedure, table);
      const result = applyTraceToFlow([node(procedure), node(table)], [rendered], traceState({
        tracedNodeIds: new Set([procedure, table]),
        tracedEdgeIds: new Set([`${table}→${procedure}`]),
      }));
      expect(result.edges).toMatchObject([rendered]);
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

  it.each(['HIDDEN', '[dbo].[in→Archive]'])(
    'injects hidden %s with the original edge IDs, endpoints and degrees',
    (hidden) => {
      const hiddenModel: DatabaseModel = {
        nodes: [modelNode('A'), modelNode('B'), modelNode(hidden)],
        edges: [
          { source: 'A', target: hidden, type: 'body' },
          { source: hidden, target: 'B', type: 'body' },
        ],
        schemas: [],
        catalog: {},
        neighborIndex: {},
      };
      const pathTrace = traceState({
        mode: 'path-applied',
        tracedNodeIds: new Set(['A', hidden, 'B']),
        tracedEdgeIds: new Set([`A→${hidden}`, `${hidden}→B`]),
      });
      const result = applyTraceToFlow([node('A'), node('B')], [], pathTrace, DEFAULT_CONFIG, hiddenModel);
      expect(result.nodes.map(entry => entry.id)).toEqual(['A', 'B', hidden]);
      expect(result.edges).toMatchObject([edge(`A→${hidden}`, 'A', hidden), edge(`${hidden}→B`, hidden, 'B')]);
      const injected = result.nodes.find(entry => entry.id === hidden);
      expect(injected?.data.inDegree).toBe(1);
      expect(injected?.data.outDegree).toBe(1);
    },
  );

  it('carries the attributes of an external reference onto the injected node', () => {
    const externalModel: DatabaseModel = {
      nodes: [modelNode('A'), modelNode('EXT', { externalType: 'db', externalDatabase: 'Other', externalUrl: 'x://y' })],
      edges: [], schemas: [], catalog: {}, neighborIndex: {},
    };
    const result = applyTraceToFlow([node('A')], [], traceState({
      mode: 'path-applied',
      tracedNodeIds: new Set(['A', 'EXT']),
      tracedEdgeIds: new Set(['A→EXT']),
    }), DEFAULT_CONFIG, externalModel);
    expect(result.nodes.find(entry => entry.id === 'EXT')?.data)
      .toMatchObject({ externalType: 'db', externalDatabase: 'Other', externalUrl: 'x://y' });
  });

  it('collapses synthesized antiparallel edges into one bidirectional edge and counts both directions', () => {
    const bidirModel: DatabaseModel = {
      nodes: [modelNode('A'), modelNode('HIDDEN', { type: 'procedure' })],
      edges: [
        { source: 'A', target: 'HIDDEN', type: 'body' },
        { source: 'HIDDEN', target: 'A', type: 'body' },
      ],
      schemas: [],
      catalog: {},
      neighborIndex: {},
    };
    const trace = traceState({
      mode: 'applied',
      tracedNodeIds: new Set(['A', 'HIDDEN']),
      tracedEdgeIds: new Set(['A→HIDDEN', 'HIDDEN→A']),
    });
    const result = applyTraceToFlow([], [], trace, DEFAULT_CONFIG, bidirModel, true);
    expect(result.edges.map(entry => ({ id: entry.id, source: entry.source, target: entry.target, label: entry.label })))
      .toEqual([{ id: 'HIDDEN↔A', source: 'HIDDEN', target: 'A', label: '⇄' }]);
    const injectedTable = result.nodes.find(entry => entry.id === 'A');
    const injectedProc = result.nodes.find(entry => entry.id === 'HIDDEN');
    expect(injectedTable?.data.inDegree).toBe(1);
    expect(injectedTable?.data.outDegree).toBe(1);
    expect(injectedProc?.data.inDegree).toBe(1);
    expect(injectedProc?.data.outDegree).toBe(1);
  });
});
