/**
 * Graph construction and BFS trace traversal.
 *
 * @remarks
 * The trace is the heart of the product, so every directional rule is its own `it`: which
 * nodes a depth cap admits, and which edges survive the toward-the-origin filter, fail for
 * different reasons and must be able to fail independently.
 */

import Graph from 'graphology';
import dagre from '@dagrejs/dagre';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_BADGE_BAND, AI_NOTE_BAND, NODE_HEIGHT, buildGraph, buildGraphologyGraph, buildSchemaGraph, dagreLayout, hasCachedLayout, runDagre, type GraphDiagnostics, type LayoutInput } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { DEFAULT_CONFIG, type DatabaseModel } from '../../../src/engine/types';
import { loadAdventureWorksModel } from '../helpers/testUtils';

function directedGraph(
  nodeIds: string[],
  edges: Array<[string, string]>,
  attrs: (id: string) => Record<string, unknown> = () => ({}),
): Graph {
  const graph = new Graph({ type: 'directed', multi: false });
  for (const id of nodeIds) graph.addNode(id, attrs(id));
  for (const [source, target] of edges) {
    graph.addEdgeWithKey(`${source}→${target}`, source, target, { type: 'body' });
  }
  return graph;
}

vi.mock('../../../src/utils/notify', () => {
  throw new Error('Graph engines and workers must not import webview notifications');
});

describe('buildGraph', () => {
  let model: DatabaseModel;

  beforeAll(async () => { model = await loadAdventureWorksModel(); });

  it('emits one flow node per model node, flow edges and a populated graphology graph', () => {
    const result = buildGraph(model);
    expect(result.flowNodes).toHaveLength(model.nodes.length);
    expect(result.flowEdges.length).toBeGreaterThan(0);
    expect(result.graph.order).toBe(model.nodes.length);
  });
});

describe('traceNodeWithLevels — siblings and shortcuts', () => {
  const graph = () => directedGraph(
    ['GP', 'P1', 'P2', 'X', 'C1', 'C2'],
    [['GP', 'P1'], ['GP', 'P2'], ['P1', 'X'], ['P2', 'X'], ['X', 'C1'], ['X', 'C2'], ['P1', 'C1']],
  );

  it('admits both parents and both children at depth 1', () => {
    const traced = traceNodeWithLevels(graph(), 'X', 1, 1);
    expect([...traced.nodeIds].sort()).toEqual(['C1', 'C2', 'P1', 'P2', 'X']);
  });

  it('includes every edge between traced nodes, the P1→C1 shortcut included', () => {
    const traced = traceNodeWithLevels(graph(), 'X', 1, 1);
    expect([...traced.edgeIds].sort()).toEqual(['P1→C1', 'P1→X', 'P2→X', 'X→C1', 'X→C2']);
  });

  it('keeps only edges flowing toward the origin when tracing upstream', () => {
    const traced = traceNodeWithLevels(graph(), 'X', 2, 0);
    expect(traced.nodeIds.has('GP')).toBe(true);
    expect([...traced.edgeIds].sort()).toEqual(['GP→P1', 'GP→P2', 'P1→X', 'P2→X']);
  });

  it('keeps only edges flowing away from the origin when tracing downstream', () => {
    const traced = traceNodeWithLevels(graph(), 'X', 0, 1);
    expect([...traced.nodeIds].sort()).toEqual(['C1', 'C2', 'X']);
    expect([...traced.edgeIds].sort()).toEqual(['X→C1', 'X→C2']);
  });
});

describe('traceNodeWithLevels — bidirectional edges', () => {
  const graph = () => directedGraph(
    ['Table', 'SP1', 'TableA', 'SP2', 'TableB', 'SP3', 'TableC'],
    [
      ['SP1', 'Table'], ['Table', 'SP1'],
      ['TableA', 'SP1'], ['SP1', 'TableA'],
      ['SP2', 'TableA'], ['TableB', 'SP2'],
      ['SP3', 'TableB'], ['TableC', 'SP3'],
    ],
    (id) => ({ type: id.startsWith('SP') ? 'procedure' : 'table' }),
  );

  it('walks past a bidirectional pair and keeps both halves, because each endpoint is inside the trace', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 7, 0);
    expect([...traced.nodeIds].sort())
      .toEqual(['SP1', 'SP2', 'SP3', 'Table', 'TableA', 'TableB', 'TableC']);
    expect([...traced.edgeIds].sort())
      .toEqual([
        'SP1→Table', 'SP1→TableA', 'SP2→TableA', 'SP3→TableB',
        'TableA→SP1', 'TableB→SP2', 'TableC→SP3', 'Table→SP1',
      ]);
  });

  it('stops at the depth cap, counting the bidirectional hop once', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 2, 0);
    expect([...traced.nodeIds].sort()).toEqual(['SP1', 'Table', 'TableA']);
    expect([...traced.edgeIds].sort()).toEqual(['SP1→Table', 'SP1→TableA', 'TableA→SP1', 'Table→SP1']);
  });
});

describe('traceNodeWithLevels — virtual external nodes', () => {
  const graph = () => directedGraph(
    ['FileNode', 'SP1', 'Table1'],
    [['FileNode', 'SP1'], ['SP1', 'Table1']],
    (id) => ({ type: id === 'FileNode' ? 'external' : id.startsWith('SP') ? 'procedure' : 'table' }),
  );

  it.each<[string, string, number, number, string[], string[]]>([
    ['reaches the external node upstream and the table downstream', 'SP1', Infinity, Infinity, ['FileNode', 'SP1', 'Table1'], ['FileNode→SP1', 'SP1→Table1']],
    ['stops short of the external node at depth 1', 'Table1', 1, 0, ['SP1', 'Table1'], ['SP1→Table1']],
    ['reaches the external node at depth 2, with its edge', 'Table1', 2, 0, ['FileNode', 'SP1', 'Table1'], ['FileNode→SP1', 'SP1→Table1']],
  ])('%s', (_name, origin, up, down, nodes, edges) => {
    const traced = traceNodeWithLevels(graph(), origin, up, down);
    expect([...traced.nodeIds].sort()).toEqual(nodes);
    expect([...traced.edgeIds].sort()).toEqual(edges);
  });
});

describe('layout failure', () => {
  function throwingLayout(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(dagre, 'layout').mockImplementation(() => {
      throw new Error('rank assignment failed');
    });
  }

  function layoutInput(nodeIds: string[]): LayoutInput {
    return { nodeIds, edges: [{ source: nodeIds[0], target: nodeIds[1] }], config: DEFAULT_CONFIG };
  }

  const onLayoutFailure = vi.fn();
  const diagnostics: GraphDiagnostics = { log: vi.fn(), onLayoutFailure };
  beforeEach(() => { onLayoutFailure.mockClear(); });

  it('dagreLayout rethrows, stores no cache entry and notifies the caller', () => {
    const input = layoutInput(['fail.a', 'fail.b']);
    const spy = throwingLayout();
    try {
      expect(() => dagreLayout(input, diagnostics)).toThrow('rank assignment failed');
    } finally {
      spy.mockRestore();
    }

    expect(hasCachedLayout(input)).toBe(false);
    expect([...dagreLayout(input).keys()].sort()).toEqual(['fail.a', 'fail.b']);
    expect(onLayoutFailure).toHaveBeenCalledTimes(1);
    expect(onLayoutFailure).toHaveBeenCalledWith('Dagre layout');
  });

  it('dagreLayout reports the failure to the supplied sink at error level, the message at debug', () => {
    const lines: Array<{ category: string; level: string; text: string }> = [];
    const sink: GraphDiagnostics = { log: (category, level, text) => lines.push({ category, level, text }) };
    const spy = throwingLayout();
    try {
      expect(() => dagreLayout(layoutInput(['sink.a', 'sink.b']), sink)).toThrow();
      expect(() => dagreLayout(layoutInput(['silent.a', 'silent.b']))).toThrow();
    } finally {
      spy.mockRestore();
    }

    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ category: 'Bridge', level: 'error', text: 'Dagre layout failed' });
    expect(lines[1].level).toBe('debug');
    expect(lines[1].text).toContain('rank assignment failed');
  });

  it('runDagre throws without notifying, so a layout worker rejects instead of returning an empty map', () => {
    const spy = throwingLayout();
    try {
      expect(() => runDagre(layoutInput(['worker.a', 'worker.b']))).toThrow('rank assignment failed');
    } finally {
      spy.mockRestore();
    }
  });

  it('buildGraph throws and notifies the caller instead of placing every node at the origin', async () => {
    const model = await loadAdventureWorksModel();
    const spy = throwingLayout();
    try {
      expect(() => buildGraph({ ...model, nodes: model.nodes.slice(0, 5), edges: model.edges }, DEFAULT_CONFIG, undefined, diagnostics)).toThrow('rank assignment failed');
    } finally {
      spy.mockRestore();
    }
    expect(onLayoutFailure).toHaveBeenCalledTimes(1);
  });

  it('buildSchemaGraph throws and notifies the caller instead of placing every schema at the origin', async () => {
    const model = await loadAdventureWorksModel();
    const graph = buildGraphologyGraph(model);
    const spy = throwingLayout();
    try {
      expect(() => buildSchemaGraph(graph, DEFAULT_CONFIG, diagnostics)).toThrow('rank assignment failed');
    } finally {
      spy.mockRestore();
    }
    expect(onLayoutFailure).toHaveBeenCalledWith('Schema layout');
    expect(onLayoutFailure).toHaveBeenCalledTimes(1);
  });
});

describe('dagreLayout — AI badge/footnote band', () => {
  /** Two same-rank siblings under one root, so `nodesep` alone governs their vertical gap. */
  function siblingLayout(annotatedNodeIds?: string[]): Map<string, { x: number; y: number }> {
    return dagreLayout({
      nodeIds: ['root', 'a', 'b'],
      edges: [{ source: 'root', target: 'a' }, { source: 'root', target: 'b' }],
      config: DEFAULT_CONFIG,
      direction: 'LR',
      ...(annotatedNodeIds && { annotatedNodeIds }),
    });
  }

  /** Vertical space between two nodes' real boxes, independent of which dagre stacked on top. */
  function realGap(positions: Map<string, { x: number; y: number }>): number {
    const a = positions.get('a')!;
    const b = positions.get('b')!;
    const [top, bottom] = a.y <= b.y ? [a, b] : [b, a];
    return bottom.y - (top.y + NODE_HEIGHT);
  }

  const band = AI_BADGE_BAND + AI_NOTE_BAND;

  it('reserves the badge-plus-footnote band between stacked annotated nodes and only the node separation otherwise', () => {
    expect(realGap(siblingLayout())).toBeLessThan(band);
    expect(realGap(siblingLayout(['a', 'b']))).toBeGreaterThanOrEqual(band);
  });
});
