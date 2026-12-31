import { makeGraph } from '../helpers/testUtils';
import {
  buildTraceScopeGraph,
  buildVisibleTraceScope,
  canPruneTraceNode,
  collectScopeEdgeIds,
  isManualTraceScopeEdit,
  traceSidePruneChoices,
  unionConnectingPaths,
} from '../../../src/engine/traceScope';
import { analyzeRemoval, bfsReachable, directedScopeReachable } from '../../../src/engine/graphGuards';
import { findShortestPathOrdered } from '../../../src/engine/shared/lineageTrace';
import type { DatabaseModel, LineageEdge, LineageNode, TraceState } from '../../../src/engine/types';
import { describe, expect, it } from 'vitest';

describe("Trace Scope Safety Tests", () => {
  const chain = () => makeGraph([{ id: 'A' }, { id: 'B' }, { id: 'C' }], [['A', 'B'], ['B', 'C']]);
  const diamond = () => makeGraph(
    [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }],
    [['A', 'B'], ['A', 'D'], ['B', 'C'], ['D', 'C']],
  );

  function edges(...pairs: Array<[string, string]>): LineageEdge[] {
    return pairs.map(([source, target]) => ({ source, target, type: 'body' as const }));
  }
  it.each([
    {
      name: 'buildVisibleTraceScope',
      base: ['A', 'B', 'C'],
      added: [],
      pruned: [],
      expected: ['A', 'B', 'C'],
    },
    {
      name: 'add: A B C all present',
      base: ['A', 'B'],
      added: ['C'],
      pruned: [],
      expected: ['A', 'B', 'C'],
    },
    {
      name: 'prune: A and C remain',
      base: ['A', 'B', 'C'],
      added: [],
      pruned: ['B'],
      expected: ['A', 'C'],
    },
    {
      name: 'add+prune: A present',
      base: ['A', 'B'],
      added: ['C', 'D'],
      pruned: ['B', 'C'],
      expected: ['A', 'D'],
    },
  ])('$name', ({ base, added, pruned, expected }) => {
    const { nodeIds } = buildVisibleTraceScope(new Set(base), new Set(added), new Set(pruned), []);
    expect(nodeIds).toEqual(new Set(expected));
  });

  it.each<[string, Array<[string, string]>, string[], string[]]>([
    ['3 nodes: every edge between them, none to an object outside', [['A', 'B'], ['B', 'C'], ['A', 'C'], ['B', 'D']], ['A', 'B', 'C'], ['A→B', 'B→C', 'A→C']],
    ['empty node scope', [['A', 'B']], [], []],
    ['self-loop of a node in scope', [['A', 'A']], ['A'], ['A→A']],
  ])('edge collection: %s', (_name, pairs, scope, expected) => {
    expect([...collectScopeEdgeIds(edges(...pairs), new Set(scope))]).toEqual(expected);
  });

  it("the visible scope carries the edges between its nodes", () => {
    const { nodeIds, edgeIds } = buildVisibleTraceScope(new Set(['A', 'B']), new Set(), new Set(), edges(['A', 'B'], ['B', 'D']));
    expect([nodeIds.size, [...edgeIds]]).toEqual([2, ['A→B']]);
  });

  it.each<[string, string[], string | undefined, Set<string> | undefined, string[]]>([
    ['the whole chain', [], undefined, undefined, ['A', 'B', 'C']],
    ['removed B leaves A, the start', ['B'], undefined, undefined, ['A']],
    ['candidate B excluded cuts off C', [], 'B', undefined, ['A']],
    ['scope A+B reaches both only', [], undefined, new Set(['A', 'B']), ['A', 'B']],
  ])("bfsReachable: %s", (_name, removed, candidate, scope, expected) => {
    expect(bfsReachable(chain(), 'A', new Set(removed), candidate, scope)).toEqual(new Set(expected));
  });

  it('directedScopeReachable: a start the graph lacks reaches nothing', () => {
    const scope = new Set(['A', 'B', 'C', 'missing']);
    expect(directedScopeReachable(chain(), 'missing', 'downstream', scope, new Set())).toEqual(new Set());
  });

  it.each([
    ['origin', 'missing', 'B'],
    ['clicked node', 'A', 'missing'],
  ])('traceSidePruneChoices offers nothing when the graph lacks the %s', (_name, origin, node) => {
    const visible = new Set(['A', 'B', 'C', 'missing']);
    expect(traceSidePruneChoices(chain(), origin, visible, node, ['C'], ['upstream', 'downstream'])).toEqual(new Map());
  });

  it.each([
    ['analyzeRemoval: bridge removal cuts its subtree', chain, [], ['C']],
    ['analyzeRemoval: diamond keeps C reachable through the other branch', diamond, [], []],
    ['analyzeRemoval: keep set excludes an already-visited node from the cut', chain, ['C'], []],
  ] as const)('%s', (_name, makeFixture, visited, expectedCut) => {
    const graph = makeFixture();
    const { cutIds } = analyzeRemoval(graph, {
      originId: 'A',
      scope: new Set(graph.nodes()),
      removedBefore: new Set(),
      removedAfter: new Set(['B']),
      visited: new Set(visited),
      sides: ['downstream', 'upstream'],
    });
    expect(cutIds).toEqual(expectedCut);
  });

  it.each<[string, string | null, string[], string, string]>([
    ['the origin', 'O', ['O', 'A', 'B'], 'O', 'origin'],
    ['a node that is not visible', 'O', ['O', 'A'], 'HIDDEN', 'not-visible'],
    ['with a null origin', null, ['A'], 'A', 'origin'],
    ['with the origin not visible', 'O', ['A'], 'A', 'origin'],
  ])("canPruneTraceNode refuses %s", (_name, origin, visible, node, reason) => {
    const g = makeGraph([{ id: 'O' }, { id: 'A' }, { id: 'B' }], [['O', 'A'], ['A', 'B']]);
    const check = canPruneTraceNode(g, origin, new Set(visible), node, ['downstream', 'upstream']);
    expect([check.safe, check.reason]).toEqual([false, reason]);
  });

  it("bridge prune: self-prune, safe, takes C with it", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'B' }, { id: 'C' }],
    [['O', 'B'], ['B', 'C']]
  );
  const visible = new Set(['O', 'B', 'C']);
  const check = canPruneTraceNode(g, 'O', visible, 'B', ['downstream', 'upstream']);
  expect(check.safe, 'bridge prune: self-prune is safe, never refused').toBe(true);
  expect(check.reason === undefined, 'bridge prune: no reason').toBe(true);
  expect(check.cutNodeIds, 'bridge prune: C leaves with B (its subtree)').toEqual(['C']);
});

  it("safe leaf prune: safe=true, nothing cut", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }],
    [['O', 'A'], ['O', 'B']]
  );
  const visible = new Set(['O', 'A', 'B']);
  const check = canPruneTraceNode(g, 'O', visible, 'A', ['downstream', 'upstream']);
  expect(check.safe, 'safe leaf prune: safe=true').toBe(true);
  expect(check.reason === undefined, 'safe leaf prune: no reason').toBe(true);
  expect(check.cutNodeIds, 'safe leaf prune: no subtree').toEqual([]);
});

  it("diamond prune A: safe, nothing cut — C reachable via B", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }, { id: 'C' }],
    [['O', 'A'], ['O', 'B'], ['A', 'C'], ['B', 'C']]
  );
  const visible = new Set(['O', 'A', 'B', 'C']);
  const check = canPruneTraceNode(g, 'O', visible, 'A', ['downstream', 'upstream']);
  expect([check.safe, check.reason], 'diamond prune A: safe — C reachable via B').toEqual([true, undefined]);
  expect(check.cutNodeIds, 'diamond prune A: C survives, nothing cut').toEqual([]);
});

  it("chain origin→A→B→C plus origin→D: pruning A cuts B and C, D survives", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }],
    [['O', 'A'], ['A', 'B'], ['B', 'C'], ['O', 'D']]
  );
  const visible = new Set(['O', 'A', 'B', 'C', 'D']);
  const check = canPruneTraceNode(g, 'O', visible, 'A', ['downstream', 'upstream']);
  expect([check.safe, check.reason], 'chain prune A: safe').toEqual([true, undefined]);
  expect(new Set(check.cutNodeIds), 'chain prune A: cuts [B, C]').toEqual(new Set(['B', 'C']));
  expect(check.cutNodeIds?.length, 'chain prune A: exactly 2 cut').toBe(2);

  const remaining = new Set(visible);
  remaining.delete('A');
  for (const id of check.cutNodeIds ?? []) remaining.delete(id);
  const stillReachable = bfsReachable(g, 'O', new Set(['A', ...(check.cutNodeIds ?? [])]));
  for (const id of remaining) {
    expect(stillReachable.has(id), `no island: ${id} stays reachable from origin after prune+cut`).toBe(true);
  }
});

  it("manually added co-parent leaves with the only node it hangs on", () => {
  // O→N traced downstream; M→N was added with the + control (no directed support from O).
  const g = makeGraph([{ id: 'O' }, { id: 'N' }, { id: 'M' }], [['O', 'N'], ['M', 'N']]);
  const check = canPruneTraceNode(g, 'O', new Set(['O', 'N', 'M']), 'N', ['downstream']);
  expect([check.safe, check.reason]).toEqual([true, undefined]);
  expect(check.cutNodeIds, 'M would be stranded without N').toEqual(['M']);
});

  it("manually added sibling chain leaves with the cut branch that carries it", () => {
  // O→A→B traced downstream; S (S→B) and then T (T→S) were added by hand.
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }, { id: 'S' }, { id: 'T' }],
    [['O', 'A'], ['A', 'B'], ['S', 'B'], ['T', 'S']],
  );
  const check = canPruneTraceNode(g, 'O', new Set(['O', 'A', 'B', 'S', 'T']), 'A', ['downstream']);
  expect([check.safe, check.reason]).toEqual([true, undefined]);
  expect(new Set(check.cutNodeIds)).toEqual(new Set(['B', 'S', 'T']));
});

  it("manually added node with another visible link survives the prune", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'N' }, { id: 'K' }, { id: 'M' }],
    [['O', 'N'], ['O', 'K'], ['M', 'N'], ['M', 'K']],
  );
  const check = canPruneTraceNode(g, 'O', new Set(['O', 'N', 'K', 'M']), 'N', ['downstream']);
  expect([check.safe, check.reason]).toEqual([true, undefined]);
  expect(check.cutNodeIds).toEqual([]);
});

  it("a node already disconnected before the prune is not swept into an unrelated cut", () => {
  const g = makeGraph([{ id: 'O' }, { id: 'N' }, { id: 'Z' }], [['O', 'N']]);
  const check = canPruneTraceNode(g, 'O', new Set(['O', 'N', 'Z']), 'N', ['downstream']);
  expect([check.safe, check.reason]).toEqual([true, undefined]);
  expect(check.cutNodeIds).toEqual([]);
});

it('uses the selected trace side for a reciprocal target and for their union', () => {
  const graph = makeGraph(['O', 'U', 'T'].map(id => ({ id })), [['T', 'U'], ['U', 'O'], ['O', 'T']]);
  const up = { nodeId: 'T', side: 'up' } as const;
  const down = { nodeId: 'T', side: 'down' } as const;
  expect(unionConnectingPaths(graph, 'O', [up])?.edgeIds).toEqual(new Set(['T→U', 'U→O']));
  expect(unionConnectingPaths(graph, 'O', [down])?.edgeIds).toEqual(new Set(['O→T']));
  expect(unionConnectingPaths(graph, 'O', [up, down])?.edgeIds).toEqual(new Set(['T→U', 'U→O', 'O→T']));
  expect(unionConnectingPaths(graph, 'T', [{ nodeId: 'U', side: 'up' }])?.edgeIds)
    .toEqual(new Set(['U→O', 'O→T']));
  graph.dropEdge('O→T');
  expect(unionConnectingPaths(graph, 'O', [down])).toBeNull();
});

  it("union: origin-anchored legs merge, origin target skipped", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }, { id: 'C' }],
    [['O', 'A'], ['A', 'B'], ['O', 'C']]
  );
  const union = unionConnectingPaths(g, 'O', ['B', 'C', 'O']);
  expect(union !== null, 'union: legs resolve').toBe(true);
  expect(new Set(union!.nodeIds), 'union: O A B C merged').toEqual(new Set(['O', 'A', 'B', 'C']));
  expect([...union!.edgeIds].sort()).toEqual(['A→B', 'O→A', 'O→C']);
});

  it("union: a diamond keeps both branches and every edge between them", () => {
  const g = makeGraph(
    [{ id: 'O' }, { id: 'A' }, { id: 'B' }, { id: 'T' }, { id: 'S' }],
    [['O', 'A'], ['O', 'B'], ['A', 'T'], ['B', 'T'], ['O', 'S']]
  );
  const union = unionConnectingPaths(g, 'O', ['T']);
  expect([...union!.nodeIds].sort(), 'diamond: both branches, side branch excluded').toEqual(['A', 'B', 'O', 'T']);
  expect([...union!.edgeIds].sort(), 'diamond: all four branch edges').toEqual(['A→T', 'B→T', 'O→A', 'O→B']);
});

  it("union: an upstream target resolves against the reverse direction", () => {
  const g = makeGraph(
    [{ id: 'U' }, { id: 'M1' }, { id: 'M2' }, { id: 'O' }, { id: 'D' }],
    [['U', 'M1'], ['U', 'M2'], ['M1', 'O'], ['M2', 'O'], ['O', 'D']]
  );
  const union = unionConnectingPaths(g, 'O', ['U']);
  expect([...union!.nodeIds].sort(), 'upstream diamond: both branches').toEqual(['M1', 'M2', 'O', 'U']);
  expect([...union!.edgeIds].sort(), 'O→D is off every U route').toEqual(['M1→O', 'M2→O', 'U→M1', 'U→M2']);
});

  it("union: a cycle through the origin stays off the route", () => {
  const g = makeGraph(
    [{ id: 'P' }, { id: 'O' }, { id: 'C1' }, { id: 'C2' }],
    [['P', 'O'], ['O', 'C1'], ['C1', 'C2'], ['C2', 'O']]
  );
  const union = unionConnectingPaths(g, 'O', ['P']);
  expect([...union!.nodeIds].sort(), 'cycle: only the P → O route').toEqual(['O', 'P']);
  expect([...union!.edgeIds], 'cycle: only the route edge').toEqual(['P→O']);
});

  it("union: any unreachable leg fails the whole union", () => {
  const g = makeGraph([{ id: 'O' }, { id: 'A' }, { id: 'X' }], [['O', 'A']]);
  expect(unionConnectingPaths(g, 'O', ['A', 'X']) === null, 'union: island leg → null').toBe(true);
  expect(unionConnectingPaths(g, 'MISSING', ['A']) === null, 'union: missing origin → null').toBe(true);
});

  it("no-path: disconnected → null", () => {
  const g = makeGraph([{ id: 'A' }, { id: 'B' }], []); // no edges
  const result = findShortestPathOrdered(g, 'A', 'B');
  expect(result === null, 'no-path: disconnected → null').toBe(true);
});

  it("reverse path: result not null", () => {
  const g = makeGraph(
    [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    [['C', 'B'], ['B', 'A']]
  );
  const result = findShortestPathOrdered(g, 'A', 'C');
  expect(result !== null, 'reverse path: result not null').toBe(true);
  expect(result!.direction, "reverse path: direction='target_to_source'").toBe('target_to_source');
  expect(result!.path[0], 'reverse path: starts at C (target)').toBe('C');
  expect(result!.path[result!.path.length - 1], 'reverse path: ends at A (source)').toBe('A');
});

});

describe('isManualTraceScopeEdit', () => {
  function baseState(overrides: Partial<TraceState> = {}): TraceState {
    return {
      mode: 'applied',
      selectedNodeId: 'ORIGIN',
      targetNodeId: null,
      upstreamLevels: 2,
      downstreamLevels: 2,
      baseNodeIds: new Set(['ORIGIN', 'A', 'B']),
      baseEdgeIds: new Set(['ORIGIN→A', 'A→B']),
      manualAddedNodeIds: new Set(),
      manualPrunedNodeIds: new Set(),
      tracedNodeIds: new Set(['ORIGIN', 'A', 'B']),
      tracedEdgeIds: new Set(['ORIGIN→A', 'A→B']),
      autoPromoted: false,
      ...overrides,
    };
  }

  const added = { manualAddedNodeIds: new Set(['C']) };

  it.each<[string, Partial<TraceState>, Partial<TraceState>, boolean]>([
    ['no manual delta', {}, {}, false],
    ['a manual add', {}, added, true],
    ['a manual prune', {}, { manualPrunedNodeIds: new Set(['A']) }, true],
    ['the filtered view stays editable', { mode: 'filtered' }, added, true],
    ['a non-editable previous mode', { mode: 'none' }, added, false],
    ['a changed base scope', {}, { baseNodeIds: new Set(['ORIGIN', 'A', 'D']), ...added }, false],
  ])('%s', (_name, previous, next, expected) => {
    expect(isManualTraceScopeEdit(baseState(previous), baseState(next))).toBe(expected);
  });
});

describe('buildTraceScopeGraph', () => {
  function node(name: string): LineageNode {
    return { id: `[dbo].[${name}]`, schema: 'dbo', name, fullName: `[dbo].[${name}]`, type: 'table' };
  }
  function edge(source: string, target: string): LineageEdge {
    return { source: `[dbo].[${source}]`, target: `[dbo].[${target}]`, type: 'body' };
  }
  const model: DatabaseModel = {
    nodes: [node('A'), node('B'), node('C'), node('D')],
    edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'D')],
    schemas: [],
    catalog: {},
    neighborIndex: {},
  };

  it('keeps only scope members and internal edges', () => {
    const graph = buildTraceScopeGraph(model, new Set(['[dbo].[A]', '[dbo].[B]']));
    expect(graph.hasNode('[dbo].[A]') && graph.hasNode('[dbo].[B]'), 'scope members present').toBe(true);
    expect(!graph.hasNode('[dbo].[C]'), 'out-of-scope node absent').toBe(true);
    expect(graph.order, 'exact node count 2').toBe(2);
    expect(graph.size, 'only the internal edge survives').toBe(1);
  });

  it('answers the same focus union as the flow-provided graph', () => {
    const scope = new Set(['[dbo].[A]', '[dbo].[B]', '[dbo].[C]']);
    const graph = buildTraceScopeGraph(model, scope);
    const union = unionConnectingPaths(graph, '[dbo].[A]', ['[dbo].[C]']);
    expect(union, 'in-scope leg unions').not.toBeNull();
    expect([...union!.nodeIds].sort(), 'union path nodes').toEqual(['[dbo].[A]', '[dbo].[B]', '[dbo].[C]']);
    expect(unionConnectingPaths(graph, '[dbo].[A]', ['[dbo].[D]']), 'out-of-scope leg fails').toBeNull();
  });
});
