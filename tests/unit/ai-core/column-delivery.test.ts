/**
 * What a column trace delivers of its stored edges. Direct lineage runs back to the start; an
 * indirect edge is delivered when one of its ends is on a traced column.
 */
import { describe, expect, it } from 'vitest';
import { ColumnTracer } from '../../../src/ai/sm/columnTracer';
import type { ColumnEdge } from '../../../src/ai/sm/smTypes';
import { buildColumnTraceView } from '../../../src/engine/columnTraceView';
import { DEFAULT_CONFIG } from '../../../src/engine/types';

const edge = (from: string, to: string, transform: 'compute' | 'filter' | 'combine'): ColumnEdge => {
  const [fromNode, fromCol] = from.split('.'), [toNode, toCol] = to.split('.');
  return { hop: 1, hop_node: 'F', from_node: fromNode!, from_col: fromCol!, to_node: toNode!, to_col: toCol!, transforms: [transform] };
};
const viewOf = (edges: readonly ColumnEdge[]) => {
  const objects = ['S', 'V', 'F'].map(id => ({ id, label: id, schema: 'dbo', objectType: 'view' as const }));
  return buildColumnTraceView({ config: DEFAULT_CONFIG, objects: new Map(objects.map(object => [object.id.toLowerCase(), object])),
    relations: edges.map(e => ({ hopNode: e.hop_node, fromNode: e.from_node, fromCol: e.from_col, toNode: e.to_node, toCol: e.to_col,
      ...(e.transforms ? { transforms: e.transforms } : {}), ...(e.indirect ? { indirect: e.indirect } : {}) })),
    objectEdges: [{ source: 'S', target: 'F' }, { source: 'V', target: 'F' }] });
};

describe('delivered column edges', () => {
  it('withholds only the indirect edge with both ends off the traced columns, and the view does not change', () => {
    const cost = edge('S.Cost', 'F.Total', 'compute'), price = edge('V.Price', 'F.Total', 'compute');
    const stored = [cost, price, edge('V.Price', 'F.Id', 'filter'), edge('V.Region', 'F.Total', 'combine'), edge('V.Region', 'F.Id', 'combine')];
    const tracer = new ColumnTracer(['Cost']);
    tracer.edges.push(...stored);
    const delivered = tracer.deliveredState(new Set(), [{ node: 'S', col: 'Cost' }], 'downstream').edges;
    const pair = (e: ColumnEdge) => `${e.from_node}.${e.from_col}>${e.to_node}.${e.to_col}`;
    expect(stored.map(pair).filter(key => !delivered.map(pair).includes(key))).toEqual(['V.Region>F.Id']);
    // `V.Price` is a second contributor: its value edge keeps the role the AI gave it.
    expect(delivered).toContainEqual(price);
    expect(viewOf(delivered)).toEqual(viewOf(stored));
    expect(viewOf(delivered).nodes.find(node => node.id === 'V')!.rows.map(row => row.name)).toEqual(['Price', 'Region']);
  });
});
