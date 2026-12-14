/** The model, preview and profile schemas are exported so a second host validates what it sends. */
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  DatabaseModelSchema,
  FilterProfileSchema,
  LineageEdgeSchema,
  SchemaPreviewSchema,
} from '../../../src/engine/shared/bridgeContract';
import type { DatabaseModel, LineageEdge, SchemaPreview } from '../../../src/engine/types';

const types = { table: 1, view: 0, procedure: 0, function: 0, external: 0 };

describe('exported bridge schemas', () => {
  it('parses a database model, keeping every edge', () => {
    const model: DatabaseModel = {
      nodes: [
        { id: '[s].[a]', schema: 's', name: 'a', fullName: '[s].[a]', type: 'table' },
        { id: '[s].[p]', schema: 's', name: 'p', fullName: '[s].[p]', type: 'procedure' },
      ],
      edges: [{ source: '[s].[a]', target: '[s].[p]', type: 'body' }, { source: '[s].[p]', target: '[s].[a]', type: 'exec', deleteOnly: true }],
      schemas: [{ name: 's', nodeCount: 2, types }],
      neighborIndex: { '[s].[a]': { in: [], out: ['[s].[p]'] }, '[s].[p]': { in: ['[s].[a]'], out: [] } },
      catalog: {},
    };
    expect(DatabaseModelSchema.parse(model)).toEqual(model);
  });

  it('parses a schema preview and rejects a malformed one', () => {
    const preview: SchemaPreview = { schemas: [{ name: 's', nodeCount: 1, types }], totalObjects: 1 };
    expect(SchemaPreviewSchema.parse(preview)).toEqual(preview);
    expect(SchemaPreviewSchema.safeParse({ ...preview, totalObjects: '1' }).success).toBe(false);
  });

  it('parses a filter profile and rejects an unknown field', () => {
    const profile = {
      id: 'p1', name: 'View', createdAt: '2026-01-01T00:00:00.000Z',
      filter: { schemas: ['s'], types: ['table'], hideIsolated: false, focusSchemas: [], showExternalRefs: true, externalRefTypes: [] },
    };
    expect(FilterProfileSchema.parse(profile)).toEqual(profile);
    expect(FilterProfileSchema.safeParse({ ...profile, extra: 1 }).success).toBe(false);
  });

  it('gives an edge the type values of LineageEdge, and no other', () => {
    expectTypeOf<z.infer<typeof LineageEdgeSchema>['type']>().toEqualTypeOf<LineageEdge['type']>();
    expect(LineageEdgeSchema.safeParse({ source: 'a', target: 'b', type: 'dependency' }).success).toBe(false);
    for (const type of ['body', 'exec']) expect(LineageEdgeSchema.safeParse({ source: 'a', target: 'b', type }).success).toBe(true);
  });
});
