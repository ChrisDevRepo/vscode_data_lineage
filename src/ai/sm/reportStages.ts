import { DirectedGraph } from 'graphology';
import { stronglyConnectedComponents } from 'graphology-components';
import { carriesData } from '../support/aiPresenter';

/** Suggest source-first report stages, keeping mutually dependent objects together. */
export function suggestReportStages(nodeIds: Iterable<string>, edges: ReadonlyArray<[string, string, string]>): Array<{ label: string; node_ids: string[] }> {
  const flow = new DirectedGraph();
  for (const id of nodeIds) flow.addNode(id);
  for (const [source, target, kind] of edges) {
    if (carriesData(kind)) flow.mergeDirectedEdge(source, target);
  }

  const components = stronglyConnectedComponents(flow);
  const componentOf = new Map<string, number>();
  components.forEach((members, index) => {
    for (const id of members) componentOf.set(id, index);
  });
  const successors = components.map(() => new Set<number>());
  const pending = components.map(() => 0);
  flow.forEachDirectedEdge((_edge, _attributes, source, target) => {
    const from = componentOf.get(source)!;
    const to = componentOf.get(target)!;
    if (from !== to && !successors[from].has(to)) {
      successors[from].add(to);
      pending[to]++;
    }
  });

  // Release a reader only after its last supplying component has appeared.
  let ready = pending.flatMap((degree, index) => degree === 0 ? [index] : []);
  const stages = [];
  while (ready.length > 0) {
    stages.push({ label: `Stage ${stages.length + 1}`, node_ids: ready.flatMap(index => components[index]).sort() });
    const next: number[] = [];
    for (const component of ready) {
      for (const to of successors[component]) {
        if (--pending[to] === 0) next.push(to);
      }
    }
    ready = next;
  }
  return stages;
}
