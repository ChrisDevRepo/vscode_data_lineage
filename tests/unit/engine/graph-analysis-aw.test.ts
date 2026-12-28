/**
 * Snapshot baseline for graph analysis over AdventureWorks2025_AI.dacpac.
 *
 * COMPARES AGAINST: tests/fixtures/graph-baseline-aw.json (verified with NetworkX)
 *
 * `longestPath.maxDepth` is the exception to the NetworkX check: the 13-node value was validated
 * hop by hop against the graph — every consecutive pair is a real edge and no node repeats.
 *
 * The baseline carries no write edge `[ai].[spImportOrders] → [ai].[ActiveRegions]`: the procedure
 * only reads that table, inside `IN (SELECT …)` and `NOT EXISTS (SELECT …)` subqueries, so the two
 * objects form no cycle.
 * The local three-part read in `dbo.fnExternal` contributes
 * `[ext].[externalsales] → [dbo].[fnexternal]`: its `COUNT(*)` reads the loaded table
 * through `[AdventureWorks2025].[ext].[ExternalSales]`, adding one edge and one island member.
 *
 * @remarks
 * One test per baseline dimension: a node-count drift and a BFS reachability drift are
 * different defects with different causes. The dacpac is extracted once in `beforeAll` and
 * shared read-only.
 */

import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import Graph from 'graphology';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  analyzeCycles,
  analyzeHubs,
  analyzeIslands,
  analyzeLongestPath,
} from '../../../src/engine/graphAnalysis';
import { buildGraph } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { bfsReachable } from '../../../src/engine/graphGuards';
import type { DatabaseModel } from '../../../src/engine/types';
import { loadAdventureWorksModel } from '../helpers/testUtils';

const __dirname = dirname(fileURLToPath(import.meta.url));

type Baseline = {
  stats: { nodes: number; edges: number };
  analysis: {
    cycles: { groupCount: number; totalNodes: number };
    islands: { groupCount: number; totalNodes: number };
    hubs: { topId: string; topDegree: number };
    longestPath: { maxDepth: number };
  };
  reachability: { origin: string; undirectedCount: number; upstreamCount: number; downstreamCount: number };
};

const baseline = JSON.parse(
  readFileSync(resolve(__dirname, '../../fixtures/graph-baseline-aw.json'), 'utf8'),
) as Baseline;

let model: DatabaseModel;
let graph: Graph;

beforeAll(async () => {
  model = await loadAdventureWorksModel();
  graph = buildGraph(model).graph;
});

describe('AdventureWorks baseline — graph shape', () => {
  it(`carries ${baseline.stats.nodes} nodes and ${baseline.stats.edges} edges`, () => {
    expect(graph.order).toBe(baseline.stats.nodes);
    expect(graph.size).toBe(baseline.stats.edges);
  });
});

describe('AdventureWorks baseline — analysis', () => {
  it(`finds ${baseline.analysis.cycles.groupCount} cycle groups over ${baseline.analysis.cycles.totalNodes} nodes`, () => {
    const groups = analyzeCycles(graph).groups;
    expect(groups).toHaveLength(baseline.analysis.cycles.groupCount);
    expect(groups.reduce((total, group) => total + group.nodeIds.length, 0))
      .toBe(baseline.analysis.cycles.totalNodes);
  });

  it(`finds ${baseline.analysis.islands.groupCount} islands over ${baseline.analysis.islands.totalNodes} nodes`, () => {
    const groups = analyzeIslands(graph, 1000).groups;
    expect(groups).toHaveLength(baseline.analysis.islands.groupCount);
    expect(groups.reduce((total, group) => total + group.nodeIds.length, 0))
      .toBe(baseline.analysis.islands.totalNodes);
  });

  it(`ranks ${baseline.analysis.hubs.topId} top, at degree ${baseline.analysis.hubs.topDegree}`, () => {
    const top = analyzeHubs(graph, 10).groups[0];
    expect(top.id).toBe(baseline.analysis.hubs.topId);
    expect(top.meta?.degree).toBe(baseline.analysis.hubs.topDegree);
  });

  it(`finds a longest chain of ${baseline.analysis.longestPath.maxDepth} nodes`, () => {
    const depths = analyzeLongestPath(graph, 3, 100).groups.map(group => group.nodeIds.length);
    expect(Math.max(...depths)).toBe(baseline.analysis.longestPath.maxDepth);
  });
});

describe('AdventureWorks baseline — named edges', () => {
  it('keeps the local three-part COUNT(*) read of ExternalSales by fnExternal', () => {
    const fn = model.nodes.find(node => node.id === '[dbo].[fnexternal]');
    expect(fn?.bodyScript).toContain('FROM [AdventureWorks2025].[ext].[ExternalSales]');
    expect(graph.hasEdge('[ext].[externalsales]', '[dbo].[fnexternal]')).toBe(true);
    expect(graph.hasEdge('[dbo].[fnexternal]', '[ext].[externalsales]')).toBe(false);
  });

  it('reads [ai].[activeregions] from [ai].[spimportorders] and does not write it', () => {
    expect(graph.hasEdge('[ai].[activeregions]', '[ai].[spimportorders]')).toBe(true);
    expect(graph.hasEdge('[ai].[spimportorders]', '[ai].[activeregions]')).toBe(false);
  });
});

describe('AdventureWorks baseline — BFS reachability', () => {
  const { origin } = baseline.reachability;

  it(`reaches ${baseline.reachability.undirectedCount} nodes undirected, ${baseline.reachability.upstreamCount} upstream and ${baseline.reachability.downstreamCount} downstream from ${origin}`, () => {
    expect(bfsReachable(graph, origin, new Set()).size).toBe(baseline.reachability.undirectedCount);
    expect(traceNodeWithLevels(graph, origin, Infinity, 0).nodeIds.size).toBe(baseline.reachability.upstreamCount);
    expect(traceNodeWithLevels(graph, origin, 0, Infinity).nodeIds.size).toBe(baseline.reachability.downstreamCount);
  });
});
