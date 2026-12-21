/**
 * Pins `applyIsolationFilter` (Hide Isolated Nodes): flag on drops every degree-zero node and any
 * dangling edge; flag off passes the model through untouched.
 */

import { describe, it, expect } from 'vitest';
import { applyIsolationFilter } from '../../../src/engine/modelFilters';
import type { LineageNode, LineageEdge } from '../../../src/engine/types';
import { modelOf } from '../helpers/testUtils';

const node = (schema: string, name: string): LineageNode =>
  ({ id: `${schema}.${name}`.toLowerCase(), schema, name, fullName: `[${schema}].[${name}]`, type: 'table' });

const edge = (source: string, target: string): LineageEdge =>
  ({ source, target, type: 'body' });

const sample = () =>
  modelOf({
    nodes: [node('dbo', 'Orders'), node('dbo', 'Customers'), node('dbo', 'Orphan')],
    edges: [edge('dbo.orders', 'dbo.customers')],
  });

describe('isolation filter', () => {
  it('passes the model through untouched when the flag is off', () => {
    const input = sample();
    const filtered = applyIsolationFilter(input, false);

    expect(filtered).toBe(input);
  });

  it('removes degree-zero nodes and keeps every edge between survivors', () => {
    const filtered = applyIsolationFilter(sample(), true);

    expect(filtered.nodes.map((n) => n.id)).toEqual(['dbo.orders', 'dbo.customers']);
    expect(filtered.edges).toEqual([edge('dbo.orders', 'dbo.customers')]);
  });

  it('empties an edgeless model', () => {
    const filtered = applyIsolationFilter(modelOf({ nodes: [node('dbo', 'A'), node('dbo', 'B')], edges: [] }), true);

    expect(filtered.nodes).toEqual([]);
    expect(filtered.edges).toEqual([]);
  });
});
