/**
 * Structural analyses of the schema graph on `graphology`: islands, hubs, orphans, longest
 * dependency path, cycles and external references.
 */

import Graph from 'graphology';
import { databaseObjectLabel } from './shared/graphNodeAttributes';
import { connectedComponents, stronglyConnectedComponents } from 'graphology-components';
import { bidirectional } from 'graphology-shortest-path';
import { bfsFromNode } from 'graphology-traversal';
import { DEFAULT_CONFIG, type AnalysisType, type AnalysisResult, type AnalysisGroup, type AnalysisConfig } from './types';

function objectSchema(graph: Graph, id: string): string {
  return graph.getNodeAttribute(id, 'externalType') === 'file' ? '' : graph.getNodeAttribute(id, 'schema') ?? '';
}

function groupSchemas(graph: Graph, ids: string[]): string {
  return [...new Set(ids.map(id => objectSchema(graph, id)).filter(Boolean))].join(', ');
}

/**
 * Detects isolated subgraphs (islands) disconnected from the rest of the graph; `maxSize` is the
 * largest node count a component may have to count as an island.
 */
export function analyzeIslands(graph: Graph, maxSize: number): AnalysisResult {
  let components = connectedComponents(graph);
  components.sort((a, b) => a.length - b.length);
  components = components.filter(c => c.length >= 2 && c.length <= maxSize);

  const groups: AnalysisGroup[] = components.map((nodeIds, i) => {
    return {
      id: `island-${i}`,
      label: `Island ${i + 1}`,
      nodeIds,
      meta: {
        nodes: nodeIds.length,
        schemas: groupSchemas(graph, nodeIds),
      },
    };
  });

  return {
    type: 'islands',
    groups,
    summary: `${groups.length} island${groups.length !== 1 ? 's' : ''} (max ${maxSize} nodes)`,
  };
}

/** Identifies high-degree "hub" nodes; `minDegree` is the degree threshold for a hub. */
export function analyzeHubs(graph: Graph, minDegree: number): AnalysisResult {
  const nodesByDegree: Array<{ id: string; degree: number; inDegree: number; outDegree: number }> = [];
  graph.forEachNode((id) => {
    const degree = graph.degree(id);
    if (degree >= minDegree) {
      nodesByDegree.push({
        id,
        degree,
        inDegree: graph.inDegree(id),
        outDegree: graph.outDegree(id),
      });
    }
  });

  nodesByDegree.sort((a, b) => b.degree - a.degree);

  const groups: AnalysisGroup[] = nodesByDegree.map((hub) => {
    const schema = objectSchema(graph, hub.id);
    const name = graph.getNodeAttribute(hub.id, 'name');
    const type = graph.getNodeAttribute(hub.id, 'type');
    return {
      id: `hub-${hub.id}`,
      label: schema ? `[${schema}].${name}` : name,
      nodeIds: [hub.id],
      meta: {
        type,
        degree: hub.degree,
        inDegree: hub.inDegree,
        outDegree: hub.outDegree,
      },
    };
  });

  return {
    type: 'hubs',
    groups,
    summary: `${groups.length} hub${groups.length !== 1 ? 's' : ''} with ${minDegree}+ connections`,
  };
}

/** Orphan nodes with no inbound or outbound connections, grouped by schema and object type. */
export function analyzeOrphans(graph: Graph): AnalysisResult {
  const orphanIds: string[] = [];
  graph.forEachNode((id) => {
    if (graph.degree(id) === 0) {
      orphanIds.push(id);
    }
  });

  const buckets = new Map<string, { schema: string; type: string; nodeIds: string[] }>();
  for (const id of orphanIds) {
    const schema = objectSchema(graph, id);
    const type = graph.getNodeAttribute(id, 'type');
    const key = `${schema}/${type}`;
    const bucket = buckets.get(key) ?? { schema, type, nodeIds: [] as string[] };
    bucket.nodeIds.push(id);
    buckets.set(key, bucket);
  }

  const sortedKeys = [...buckets.keys()].sort(
    (a, b) => buckets.get(b)!.nodeIds.length - buckets.get(a)!.nodeIds.length
  );

  const groups: AnalysisGroup[] = sortedKeys.map((key) => {
    const { schema, type, nodeIds } = buckets.get(key)!;
    return {
      id: `orphan-${key}`,
      label: schema ? `[${schema}] ${type}s` : `${type}s`,
      nodeIds,
      meta: {
        ...(schema && { schema }),
        type,
        count: nodeIds.length,
      },
    };
  });

  return {
    type: 'orphans',
    groups,
    summary: `${orphanIds.length} orphan node${orphanIds.length !== 1 ? 's' : ''} in ${groups.length} group${groups.length !== 1 ? 's' : ''}`,
  };
}

/**
 * Chain count cap for {@link analyzeLongestPath}. Chains are emitted deepest first, so the cap
 * drops only the shallow tail. Not `DEFAULT_CONFIG.maxNodes`, which is a node limit too loose for
 * a per-chain payload.
 */
const DEFAULT_MAX_CHAINS = 25;

/** Acyclic condensation with one vertex per strongly connected component. */
interface Condensation {
  components: string[][];
  /** Keeps every `[tail, head]` pair: parallel bridges can differ in length. */
  successors: Map<number, Map<number, Array<[string, string]>>>;
  /** Per successor component, not per parallel edge. */
  inDegree: number[];
  /**
   * Arrival nodes per component; a root starting only at `members[0]` could miss the longest chain.
   */
  entriesOf: string[][];
}

/** Condenses each strongly connected component of `graph` to a single vertex. */
function condense(graph: Graph): Condensation {
  const components = stronglyConnectedComponents(graph);
  const componentOf = new Map<string, number>();
  components.forEach((members, index) => {
    for (const id of members) componentOf.set(id, index);
  });

  const successors = new Map<number, Map<number, Array<[string, string]>>>();
  const inDegree = new Array<number>(components.length).fill(0);
  const heads = components.map(() => new Set<string>());
  graph.forEachEdge((_edge, _attrs, source, target) => {
    const from = componentOf.get(source)!;
    const to = componentOf.get(target)!;
    if (from === to) return;
    let edges = successors.get(from);
    if (!edges) {
      edges = new Map();
      successors.set(from, edges);
    }
    let pairs = edges.get(to);
    if (!pairs) {
      pairs = [];
      edges.set(to, pairs);
      inDegree[to]++;
    }
    pairs.push([source, target]);
    heads[to].add(target);
  });

  const entriesOf = components.map((members, index) =>
    inDegree[index] === 0 ? [...members] : [...heads[index]]);

  return { components, successors, inDegree, entriesOf };
}

/** Walks one component from `entry` to `exit`; the graph-wide search stays inside the SCC. */
function walkComponent(graph: Graph, members: readonly string[], entry: string, exit: string): string[] {
  if (members.length === 1 || entry === exit) return [entry];
  return bidirectional(graph, entry, exit) ?? [entry];
}

/** Calls `visit` with the distance from `entry` to each member; the walk stays inside the SCC. */
function walkMembers(graph: Graph, members: ReadonlySet<string>, entry: string, visit: (member: string, depth: number) => void): void {
  if (members.size === 1) return visit(entry, 0);
  bfsFromNode(graph, entry, (node, _attributes, depth) => {
    if (!members.has(node)) return true;
    visit(node, depth);
  }, { mode: 'outbound' });
}

/** One `(component, realized entry node)` state of the chain DP. */
interface ChainState {
  component: number;
  /** Member the chain arrives at. */
  entry: string;
}

/** The path of one {@link ChainState} inside its component. */
interface ChainStep {
  /** Node ids this component contributes, in chain order. */
  segment: string[];
  /** Where the chain continues, or `null` when it ends inside this component. */
  next: ChainState | null;
}

/** Real objects on the longest chain from each `(component, entry)` state, its own included. */
type ChainLengths = Map<number, Map<string, number>>;

/**
 * Longest chain length from every `(component, entry)` state, in real node counts. Counting one
 * hop per component would undercount branches through multi-node SCCs. Successors resolve first
 * (reverse Kahn order), which is exact because the condensation is acyclic. A root is solved only
 * as far as its first best entry, the one its chain starts at.
 */
function solveChains(graph: Graph, condensation: Condensation, order: readonly number[]): ChainLengths {
  const { components, successors, inDegree, entriesOf } = condensation;
  const best: ChainLengths = new Map();

  for (let i = order.length - 1; i >= 0; i--) {
    const component = order[i];
    const members = new Set(components[component]);
    const beyond = new Map<string, number>();
    let longestBeyond = 0;
    for (const [to, pairs] of successors.get(component) ?? []) {
      for (const [edgeTail, edgeHead] of pairs) {
        const nodes = best.get(to)!.get(edgeHead)!;
        if (nodes > (beyond.get(edgeTail) ?? 0)) beyond.set(edgeTail, nodes);
        longestBeyond = Math.max(longestBeyond, nodes);
      }
    }
    if (inDegree[component] === 0 && beyond.size === 1 && members.size > 1) {
      // One inbound walk gives every distance to the only exit. If that path beats even
      // a chain visiting the entire component, the best entry must use the exit.
      const exit = beyond.keys().next().value!;
      const lengths = new Map<string, number>();
      let longest = 0;
      bfsFromNode(graph, exit, (member, _attributes, depth) => {
        if (!members.has(member)) return true;
        const nodes = depth + 1 + longestBeyond;
        lengths.set(member, nodes);
        longest = Math.max(longest, nodes);
      }, { mode: 'inbound' });
      if (longest > members.size) {
        const winner = entriesOf[component].find(entry => lengths.get(entry) === longest)!;
        best.set(component, new Map([[winner, longest]]));
        continue;
      }
    }
    const lengthFrom = (entry: string) => {
      let nodes = 0;
      walkMembers(graph, members, entry, (member, depth) => {
        nodes = Math.max(nodes, depth + 1 + (beyond.get(member) ?? 0));
      });
      return nodes;
    };
    const byEntry = new Map<string, number>();
    const bound = new Map<string, number>();
    let longest = 0;
    for (const entry of entriesOf[component]) {
      if ((bound.get(entry) ?? Infinity) <= longest) continue;
      const nodes = lengthFrom(entry);
      byEntry.set(entry, nodes);
      if (inDegree[component] !== 0) continue;
      longest = Math.max(longest, nodes);
      if (longest === members.size + longestBeyond) break;
      if (bound.size === 0) {
        // Every member can reach every exit via a pivot. Distance to the pivot plus its best
        // continuation bounds the entry's result. A busy pivot gives tight bounds on hubs.
        const pivot = components[component].reduce((a, b) => graph.inDegree(a) >= graph.inDegree(b) ? a : b);
        const length = pivot === entry ? nodes : lengthFrom(pivot);
        bfsFromNode(graph, pivot, (node, _attributes, depth) => {
          if (!members.has(node)) return true;
          bound.set(node, depth + length);
        }, { mode: 'inbound' });
      }
    }
    best.set(component, byEntry);
  }

  return best;
}

/**
 * Path of one state: to the first bridge that gives its length, else to the farthest member. Ties
 * keep the first member in `members` order and the first bridge in edge order.
 */
function chainStep(graph: Graph, condensation: Condensation, best: ChainLengths, { component, entry }: ChainState): ChainStep {
  const members = condensation.components[component];
  const dist = new Map<string, number>();
  walkMembers(graph, new Set(members), entry, (member, depth) => dist.set(member, depth));
  let exit = entry;
  let farthest = 0;
  for (const member of members) {
    if (dist.get(member)! > farthest) {
      farthest = dist.get(member)!;
      exit = member;
    }
  }
  let nodes = farthest + 1;
  let next: ChainState | null = null;
  for (const [to, pairs] of condensation.successors.get(component) ?? []) {
    for (const [edgeTail, edgeHead] of pairs) {
      const candidate = dist.get(edgeTail)! + 1 + best.get(to)!.get(edgeHead)!;
      if (candidate > nodes) {
        nodes = candidate;
        exit = edgeTail;
        next = { component: to, entry: edgeHead };
      }
    }
  }
  return { segment: walkComponent(graph, members, entry, exit), next };
}

/**
 * Expands the chain a state won into an ordered list of real node ids. `steps` is shared between
 * chains; an entry node belongs to one component, so its id names the state.
 */
function expandChain(graph: Graph, condensation: Condensation, best: ChainLengths, steps: Map<string, ChainStep>, root: ChainState): string[] {
  const chain: string[] = [];
  let state: ChainState | null = root;
  while (state !== null) {
    let step: ChainStep | undefined = steps.get(state.entry);
    if (!step) {
      step = chainStep(graph, condensation, best, state);
      steps.set(state.entry, step);
    }
    chain.push(...step.segment);
    state = step.next;
  }
  return chain;
}

/**
 * Longest dependency chains. Cycles condense to single vertices, so a chain crosses one as an
 * entry-to-exit segment instead of stopping at it.
 *
 * @param minNodes - Minimum nodes for a chain to be reported.
 * @param maxChains - Maximum number of chains to return.
 */
export function analyzeLongestPath(graph: Graph, minNodes = 5, maxChains: number = DEFAULT_MAX_CHAINS): AnalysisResult {
  const condensation = condense(graph);
  const { components, successors, inDegree } = condensation;

  const remaining = [...inDegree];
  const order: number[] = [];
  for (let i = 0; i < components.length; i++) if (remaining[i] === 0) order.push(i);
  for (let i = 0; i < order.length; i++) {
    for (const to of successors.get(order[i])?.keys() ?? []) {
      if (--remaining[to] === 0) order.push(to);
    }
  }

  const best = solveChains(graph, condensation, order);
  const roots = order.filter((component) => inDegree[component] === 0);
  const expandedChains: string[][] = [];
  const steps = new Map<string, ChainStep>();
  for (const root of roots) {
    const byEntry = best.get(root);
    if (!byEntry) continue;
    let winner: string | null = null;
    let bestNodes = -1;
    for (const [entry, nodes] of byEntry) {
      if (nodes > bestNodes) {
        bestNodes = nodes;
        winner = entry;
      }
    }
    if (winner) expandedChains.push(expandChain(graph, condensation, best, steps, { component: root, entry: winner }));
  }
  expandedChains.sort((a, b) => b.length - a.length);

  const chains: Array<{ nodeIds: string[]; length: number }> = [];
  const seenEndpoints = new Set<string>();

  for (const nodeIds of expandedChains) {
    const endNode = nodeIds[nodeIds.length - 1];
    if (seenEndpoints.has(endNode)) continue;
    seenEndpoints.add(endNode);

    if (nodeIds.length < minNodes) continue;
    chains.push({ nodeIds, length: nodeIds.length - 1 });
    if (chains.length >= maxChains) break;
  }

  const groups: AnalysisGroup[] = chains.map((chain, i) => {
    const startId = chain.nodeIds[0];
    const endId = chain.nodeIds[chain.nodeIds.length - 1];
    const startName = graph.getNodeAttribute(startId, 'name');
    const endName = graph.getNodeAttribute(endId, 'name');
    return {
      id: `chain-${i}`,
      label: `Chain ${i + 1} (${chain.length} steps)`,
      nodeIds: chain.nodeIds,
      meta: { depth: chain.length, from: startName, to: endName },
    };
  });

  const maxDepth = chains.length > 0 ? chains[0].length : 0;
  return {
    type: 'longest-path',
    groups,
    summary: maxDepth > 0
      ? `Deepest chain: ${maxDepth} step${maxDepth !== 1 ? 's' : ''} (${chains.length} chain${chains.length !== 1 ? 's' : ''})`
      : 'No dependency chains found',
  };
}

/** Detects circular dependencies (strongly connected components of size 2+). */
export function analyzeCycles(graph: Graph): AnalysisResult {
  const sccs = stronglyConnectedComponents(graph);
  const cycleComponents = sccs.filter(scc => scc.length >= 2);
  cycleComponents.sort((a, b) => b.length - a.length);

  const groups: AnalysisGroup[] = cycleComponents.map((nodeIds, i) => {
    return {
      id: `cycle-${i}`,
      label: nodeIds.length === 2
        ? `Bidirectional: ${graph.getNodeAttribute(nodeIds[0], 'name')} ↔ ${graph.getNodeAttribute(nodeIds[1], 'name')}`
        : `Cycle (${nodeIds.length} nodes)`,
      nodeIds,
      meta: { count: nodeIds.length, schemas: groupSchemas(graph, nodeIds) },
    };
  });

  const totalNodes = cycleComponents.reduce((sum, scc) => sum + scc.length, 0);
  return {
    type: 'cycles',
    groups,
    summary: totalNodes === 0
      ? 'No cycles detected — graph is a DAG'
      : `${groups.length} cycle${groups.length !== 1 ? 's' : ''} (${totalNodes} nodes)`,
  };
}

/** Identifies external references (files or cross-database links), grouped by kind. */
export function analyzeExternalRefs(graph: Graph): AnalysisResult {
  const fileGroups: AnalysisGroup[] = [];
  const dbGroups: AnalysisGroup[] = [];

  graph.forEachNode((id) => {
    const externalType = graph.getNodeAttribute(id, 'externalType');
    if (externalType !== 'file' && externalType !== 'db') return;

    const name: string = graph.getNodeAttribute(id, 'name') ?? id;
    const externalDatabase: string = graph.getNodeAttribute(id, 'externalDatabase') ?? '';
    const externalUrl: string = graph.getNodeAttribute(id, 'externalUrl') ?? '';

    const neighborIds: string[] = [];
    graph.forEachNeighbor(id, (neighbor) => neighborIds.push(neighbor));

    const nodeIds = [id, ...neighborIds];

    if (externalType === 'file') {
      const cleanedUrl = externalUrl.replace(/[?#].*$/, '');
      const label = cleanedUrl ? cleanedUrl.split('/').filter(Boolean).pop() ?? name : name;
      fileGroups.push({
        id: `extref-${id}`,
        label,
        nodeIds,
        meta: { kind: 'file', database: '', neighborCount: neighborIds.length },
      });
    } else {
      const object = databaseObjectLabel(objectSchema(graph, id), name, graph.getNodeAttribute(id, 'fullName') ?? id);
      const label = externalDatabase ? `${externalDatabase} / ${object}` : object;
      dbGroups.push({
        id: `extref-${id}`,
        label,
        nodeIds,
        meta: { kind: 'db', database: externalDatabase, neighborCount: neighborIds.length },
      });
    }
  });

  fileGroups.sort((a, b) => a.label.localeCompare(b.label));
  dbGroups.sort((a, b) => {
    const dbCmp = String(a.meta!.database).localeCompare(String(b.meta!.database));
    return dbCmp !== 0 ? dbCmp : a.label.localeCompare(b.label);
  });

  const groups = [...fileGroups, ...dbGroups];
  const filePart = fileGroups.length > 0 ? `${fileGroups.length} file source${fileGroups.length !== 1 ? 's' : ''}` : '';
  const dbPart = dbGroups.length > 0 ? `${dbGroups.length} cross-DB ref${dbGroups.length !== 1 ? 's' : ''}` : '';
  const summary = [filePart, dbPart].filter(Boolean).join(', ') || 'No external refs found';

  return { type: 'external-refs', groups, summary };
}

/**
 * Runs one analysis type.
 *
 * @param maxNodes - Caps island size only; the tighter of it and `islandMaxSize` applies.
 */
export function runAnalysis(graph: Graph, type: AnalysisType, analysisConfig: AnalysisConfig, maxNodes: number = DEFAULT_CONFIG.maxNodes): AnalysisResult {
  if (graph.order === 0) return { type, groups: [], summary: 'No nodes in graph' };
  switch (type) {
    case 'islands': return analyzeIslands(graph, Math.min(analysisConfig.islandMaxSize, maxNodes));
    case 'hubs': return analyzeHubs(graph, analysisConfig.hubMinDegree);
    case 'orphans': return analyzeOrphans(graph);
    case 'longest-path': return analyzeLongestPath(graph, analysisConfig.longestPathMinNodes);
    case 'cycles': return analyzeCycles(graph);
    case 'external-refs': return analyzeExternalRefs(graph);
  }
}
