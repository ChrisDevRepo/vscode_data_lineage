/**
 * Covers `runAnalysis` — the dispatcher the product calls.
 *
 * The per-analysis functions are tested directly in graphAnalysis.test.ts, but nothing
 * exercised the switch that routes to them or the threshold arithmetic it applies. A
 * mis-wired case there returns a well-formed report for the wrong analysis, which every
 * direct-call test still passes.
 */

import Graph from 'graphology';
import { describe, expect, it } from 'vitest';
import { runAnalysis } from '../../../src/engine/graphAnalysis';
import type { AnalysisConfig, AnalysisType } from '../../../src/engine/types';
import { makeGraph } from '../helpers/testUtils';

const CONFIG: AnalysisConfig = { hubMinDegree: 2, islandMaxSize: 4, longestPathMinNodes: 2 };

/**
 * One hub (`H`, degree 4), one 2-node island (`I1`→`I2`), one orphan (`O`), one cycle
 * (`C1`→`C2`→`C1`) and a chain long enough for the longest-path analysis.
 */
function mixedGraph(): Graph {
  return makeGraph(
    [
      { id: 'H' }, { id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' },
      { id: 'I1' }, { id: 'I2' },
      { id: 'O' },
      { id: 'C1' }, { id: 'C2' },
    ],
    [
      ['a', 'H'], ['b', 'H'], ['H', 'c'], ['H', 'd'],
      ['I1', 'I2'],
      ['C1', 'C2'], ['C2', 'C1'],
    ],
  );
}

describe('runAnalysis — dispatch', () => {
  const TYPES: AnalysisType[] = ['islands', 'hubs', 'orphans', 'longest-path', 'cycles', 'external-refs'];

  it.each(TYPES)('routes %s to the matching analysis and labels the result with it', (type) => {
    const result = runAnalysis(mixedGraph(), type, CONFIG);
    expect(result.type).toBe(type);
    expect(typeof result.summary).toBe('string');
    expect(Array.isArray(result.groups)).toBe(true);
  });

  it.each(TYPES)('returns an empty %s report for an empty graph instead of throwing', (type) => {
    const result = runAnalysis(new Graph({ type: 'directed', multi: false }), type, CONFIG);
    expect(result.type).toBe(type);
    expect(result.groups).toEqual([]);
    expect(result.summary).toBe('No nodes in graph');
  });

  it('finds the island, the hub, the orphan and the cycle each under its own type', () => {
    const graph = mixedGraph();
    const nodesOf = (type: AnalysisType): string[] =>
      runAnalysis(graph, type, CONFIG).groups.flatMap(group => group.nodeIds).sort();
    expect(nodesOf('islands')).toEqual(['C1', 'C2', 'I1', 'I2']);
    expect(runAnalysis(graph, 'hubs', CONFIG).groups.map(group => group.id)).toContain('hub-H');
    expect(nodesOf('orphans')).toEqual(['O']);
    expect(nodesOf('cycles')).toEqual(['C1', 'C2']);
  });

  it.each(['cycles', 'longest-path'] as const)('handles a deep dependency chain in %s', (type) => {
    const graph = new Graph({ type: 'directed' });
    const ids = Array.from({ length: 10_000 }, (_, i) => String(i));
    for (const id of ids) graph.addNode(id, { name: id });
    for (let i = 1; i < ids.length; i++) graph.addEdge(ids[i - 1], ids[i]);

    const report = runAnalysis(graph, type, CONFIG);
    expect(report.groups.map(group => group.nodeIds)).toEqual(type === 'cycles' ? [] : [ids]);

    // A back edge at the deep end joins just the last two objects.
    graph.addEdge(ids[9999], ids[9998]);
    const cyclic = runAnalysis(graph, type, CONFIG);
    expect(cyclic.groups.map(group => group.nodeIds)).toEqual(type === 'cycles' ? [[ids[9999], ids[9998]]] : [ids]);
  });

  it('caps islandMaxSize at maxNodes — the tighter of the two bounds wins', () => {
    const graph = makeGraph(
      [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
      [['A', 'B'], ['B', 'C']],
    );
    expect(runAnalysis(graph, 'islands', { ...CONFIG, islandMaxSize: 3 }, 2).groups).toEqual([]);
    expect(runAnalysis(graph, 'islands', { ...CONFIG, islandMaxSize: 3 }, 3).groups).toHaveLength(1);
  });

  it('caps how many chains longest-path reports, without displacing the deepest one', () => {
    const nodes: Array<{ id: string }> = [];
    const edges: Array<[string, string]> = [];
    for (let chain = 0; chain < 40; chain++) {
      for (let step = 0; step < 6; step++) {
        nodes.push({ id: `n${chain}_${step}` });
        if (step > 0) edges.push([`n${chain}_${step - 1}`, `n${chain}_${step}`]);
      }
    }
    for (let step = 0; step < 9; step++) {
      nodes.push({ id: `deep_${step}` });
      if (step > 0) edges.push([`deep_${step - 1}`, `deep_${step}`]);
    }

    const groups = runAnalysis(makeGraph(nodes, edges), 'longest-path', CONFIG).groups;
    expect(groups.length).toBeLessThan(40);
    expect(groups[0].nodeIds).toHaveLength(9);
  });

  it('threads hubMinDegree through rather than applying a built-in default', () => {
    const graph = mixedGraph();
    expect(runAnalysis(graph, 'hubs', { ...CONFIG, hubMinDegree: 4 }).groups.map(group => group.id)).toContain('hub-H');
    expect(runAnalysis(graph, 'hubs', { ...CONFIG, hubMinDegree: 99 }).groups).toEqual([]);
  });
});
