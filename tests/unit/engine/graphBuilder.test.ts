/**
 * Graph construction and BFS trace traversal.
 *
 * @remarks
 * The trace is the heart of the product, so every directional rule is its own `it`: which
 * nodes a depth cap admits, and which edges survive the toward-the-origin filter, fail for
 * different reasons and must be able to fail independently.
 */

import { readFileSync } from 'fs';
import Graph from 'graphology';
import { bfsFromNode } from 'graphology-traversal';
import dagre from '@dagrejs/dagre';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractDacpac } from '../../../src/engine/dacpacExtractor';
import { AI_BADGE_BAND, AI_NOTE_BAND, NODE_HEIGHT, buildGraph, buildGraphologyGraph, buildSchemaGraph, dagreLayout, hasCachedLayout, runDagre, type GraphDiagnostics, type LayoutInput } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { DEFAULT_CONFIG, type DatabaseModel } from '../../../src/engine/types';
import { PARSE_RULES, loadAdventureWorksModel, testPath } from '../helpers/testUtils';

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

  it('emits one flow node per model node', () => {
    expect(buildGraph(model).flowNodes).toHaveLength(model.nodes.length);
  });

  it('emits flow edges and a populated graphology graph', () => {
    const result = buildGraph(model);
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

  it('excludes the grandparent, which sits at depth 2', () => {
    expect(traceNodeWithLevels(graph(), 'X', 1, 1).nodeIds.has('GP')).toBe(false);
  });

  it('includes every edge between traced nodes, the P1→C1 shortcut included', () => {
    const traced = traceNodeWithLevels(graph(), 'X', 1, 1);
    expect([...traced.edgeIds].sort()).toEqual(['P1→C1', 'P1→X', 'P2→X', 'X→C1', 'X→C2']);
  });

  it('reaches the whole graph when both caps are infinite', () => {
    const traced = traceNodeWithLevels(graph(), 'X', Infinity, Infinity);
    expect(traced.nodeIds.has('GP')).toBe(true);
    expect(traced.edgeIds.has('GP→P1')).toBe(true);
    expect(traced.edgeIds.has('P1→C1')).toBe(true);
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

  it('walks past a bidirectional pair instead of stopping at it', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 7, 0);
    expect([...traced.nodeIds].sort())
      .toEqual(['SP1', 'SP2', 'SP3', 'Table', 'TableA', 'TableB', 'TableC']);
  });

  it('keeps both halves of a bidirectional pair, because each endpoint is inside the trace', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 7, 0);
    expect([...traced.edgeIds].sort())
      .toEqual([
        'SP1→Table', 'SP1→TableA', 'SP2→TableA', 'SP3→TableB',
        'TableA→SP1', 'TableB→SP2', 'TableC→SP3', 'Table→SP1',
      ]);
  });

  it('keeps every edge when both directions are active', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 7, 7);
    expect(traced.edgeIds.size).toBe(8);
    expect(traced.edgeIds.has('Table→SP1')).toBe(true);
    expect(traced.edgeIds.has('SP1→TableA')).toBe(true);
  });

  it('stops at the depth cap, counting the bidirectional hop once', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', 2, 0);
    expect([...traced.nodeIds].sort()).toEqual(['SP1', 'Table', 'TableA']);
    expect([...traced.edgeIds].sort()).toEqual(['SP1→Table', 'SP1→TableA', 'TableA→SP1', 'Table→SP1']);
  });

  it('treats an infinite cap as the uncapped trace', () => {
    const traced = traceNodeWithLevels(graph(), 'Table', Infinity, 0);
    expect(traced.nodeIds.size).toBe(7);
    expect(traced.edgeIds.size).toBe(8);
    expect(traced.edgeIds.has('Table→SP1')).toBe(true);
  });

  it('is deterministic across repeated runs', () => {
    const signature = () => {
      const traced = traceNodeWithLevels(graph(), 'Table', 7, 0);
      return `${[...traced.nodeIds].sort()}|${[...traced.edgeIds].sort()}`;
    };
    const baseline = signature();
    expect(new Set(Array.from({ length: 50 }, signature))).toEqual(new Set([baseline]));
  });
});

describe('traceNodeWithLevels — virtual external nodes', () => {
  const graph = () => directedGraph(
    ['FileNode', 'SP1', 'Table1'],
    [['FileNode', 'SP1'], ['SP1', 'Table1']],
    (id) => ({ type: id === 'FileNode' ? 'external' : id.startsWith('SP') ? 'procedure' : 'table' }),
  );

  it('reaches the external node upstream and the table downstream', () => {
    const traced = traceNodeWithLevels(graph(), 'SP1', Infinity, Infinity);
    expect([...traced.nodeIds].sort()).toEqual(['FileNode', 'SP1', 'Table1']);
    expect([...traced.edgeIds].sort()).toEqual(['FileNode→SP1', 'SP1→Table1']);
  });

  it('stops short of the external node at depth 1', () => {
    const traced = traceNodeWithLevels(graph(), 'Table1', 1, 0);
    expect(traced.nodeIds.has('SP1')).toBe(true);
    expect(traced.nodeIds.has('FileNode')).toBe(false);
  });

  it('reaches the external node at depth 2, with its edge', () => {
    const traced = traceNodeWithLevels(graph(), 'Table1', 2, 0);
    expect(traced.nodeIds.has('FileNode')).toBe(true);
    expect(traced.edgeIds.has('FileNode→SP1')).toBe(true);
  });
});

describe('traceNodeWithLevels — Synapse dacpac', () => {
  it('never returns an edge whose endpoint is outside the traced node set', async () => {
    const model = await extractDacpac(PARSE_RULES, readFileSync(testPath('AdventureWorks_sdk-style.dacpac')));
    const { graph } = buildGraph(model);

    const phantoms: string[] = [];
    let checked = 0;

    for (const proc of model.nodes.filter(node => node.type === 'procedure')) {
      if (!graph.hasNode(proc.id)) continue;
      if (graph.inDegree(proc.id) < 2 || graph.outDegree(proc.id) < 1) continue;
      checked++;

      const traced = traceNodeWithLevels(graph, proc.id, 2, 2);
      for (const edgeId of traced.edgeIds) {
        const source = graph.source(edgeId);
        const target = graph.target(edgeId);
        if (!traced.nodeIds.has(source) || !traced.nodeIds.has(target)) {
          phantoms.push(`${proc.id}: ${edgeId}`);
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(phantoms).toEqual([]);
  });

  it('reaches the same node set as a raw graphology BFS at the same depth', async () => {
    const model = await extractDacpac(PARSE_RULES, readFileSync(testPath('AdventureWorks_sdk-style.dacpac')));
    const { graph } = buildGraph(model);
    const origin = model.nodes.find(node => node.type === 'procedure' && graph.hasNode(node.id)
      && graph.inDegree(node.id) >= 2 && graph.outDegree(node.id) >= 1);
    expect(origin).toBeDefined();

    const reference = new Set<string>([origin!.id]);
    for (const mode of ['inbound', 'outbound'] as const) {
      bfsFromNode(graph, origin!.id, (node: string, _attrs: unknown, depth: number) => {
        if (depth > 2) return true;
        reference.add(node);
      }, { mode });
    }

    expect(traceNodeWithLevels(graph, origin!.id, 2, 2).nodeIds).toEqual(reference);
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

  it('leaves only the configured node separation between stacked nodes with no annotation', () => {
    expect(realGap(siblingLayout())).toBeLessThan(band);
  });

  it('reserves the badge-plus-footnote band between stacked annotated nodes', () => {
    expect(realGap(siblingLayout(['a', 'b']))).toBeGreaterThanOrEqual(band);
  });
});
