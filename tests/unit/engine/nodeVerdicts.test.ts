/**
 * CT-only additive fields on `AIViewMetadata`: per-node `nodeVerdicts` and
 * the per-edge `columnAspect.edges[].transforms` classification.
 *
 * @remarks
 * Proves each field round-trips through the strict write schema used to send `ai-view-preview`
 * frames to the webview, and that the tolerant read schema used for persisted project records
 * keeps a record whose entries carry a field this build never declared — the same
 * forward-compatibility guarantee already covered for `badges`/`columnAspect` in
 * `projectStore.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import {
  HostToUiMsgSchema,
  ProjectReadSchema,
  type FilterProfile,
} from '../../../src/engine/shared/bridgeContract';
import type { DacpacConnection } from '../../../src/engine/projectStore';

const dacpacConn: DacpacConnection = {
  type: 'dacpac',
  path: '/data/AdventureWorks.dacpac',
  displayName: 'AdventureWorks',
  schemas: ['dbo', 'Sales'],
};

const baseAiMetadata = {
  createdAt: '2026-01-01T00:00:00.000Z',
  modelName: 'Test Model',
  highlightGroups: [],
  badges: [],
};

describe('AIViewMetadata strict write schema', () => {
  it.each<[string, object]>([
    ['verdict', { nodeVerdicts: [{ nodeId: '[dbo].[FactSales]', verdict: 'contracted' }] }],
    ['transform', { columnAspect: { edges: [{ hopNode: '[dbo].[vwSales]', fromNode: '[dbo].[FactSales]', toNode: '[dbo].[vwSales]',
      fromCol: 'Amount', toCol: 'NetAmount', transforms: ['derive'] }] } }],
  ])('rejects an unrecognised %s value', (_field, aspect) => {
    const msg = { type: 'ai-view-preview', name: 'Trace', nodeIds: ['[dbo].[FactSales]'], aiMetadata: { ...baseAiMetadata, ...aspect } };
    expect(HostToUiMsgSchema.safeParse(msg).success).toBe(false);
  });
});

describe('AIViewMetadata.nodeVerdicts', () => {
  it('round-trips through the strict ai-view-preview write schema', () => {
    const msg = {
      type: 'ai-view-preview',
      name: 'Trace',
      nodeIds: ['[dbo].[FactSales]', '[dbo].[DimDate]'],
      aiMetadata: {
        ...baseAiMetadata,
        nodeVerdicts: [
          { nodeId: '[dbo].[FactSales]', verdict: 'analyze' },
          { nodeId: '[dbo].[DimDate]', verdict: 'passthrough' },
        ],
      },
    };
    const parsed = HostToUiMsgSchema.safeParse(msg);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.type === 'ai-view-preview' && parsed.data.aiMetadata.nodeVerdicts)
      .toEqual(msg.aiMetadata.nodeVerdicts);
  });

  it('keeps a persisted project whose nodeVerdicts entries carry an unrecognised field', () => {
    const filterProfiles: FilterProfile[] = [{
      id: 'view-1',
      name: 'CT View',
      createdAt: '2026-01-01T00:00:00.000Z',
      filter: {
        schemas: [],
        types: [],
        hideIsolated: false,
        focusSchemas: [],
        showExternalRefs: true,
        externalRefTypes: [],
      },
      aiMetadata: {
        ...baseAiMetadata,
        nodeVerdicts: [{ nodeId: '[dbo].[FactSales]', verdict: 'analyze' }],
      },
    }];
    const project = {
      id: 'proj-1',
      name: 'AW',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      connection: dacpacConn,
      filterProfiles: [{
        ...filterProfiles[0],
        aiMetadata: {
          ...filterProfiles[0].aiMetadata,
          nodeVerdicts: [{ nodeId: '[dbo].[FactSales]', verdict: 'analyze', futureVerdictField: 1 }],
        },
      }],
    };
    const parsed = ProjectReadSchema.safeParse(project);
    expect(parsed.success).toBe(true);
    const verdicts = parsed.success ? parsed.data.filterProfiles?.[0]?.aiMetadata?.nodeVerdicts : undefined;
    expect(verdicts).toEqual([{ nodeId: '[dbo].[FactSales]', verdict: 'analyze' }]);
  });
});

describe('AIViewMetadata.columnAspect edge transforms', () => {
  const edge = {
    hopNode:  '[dbo].[vwSales]',
    fromNode: '[dbo].[FactSales]',
    toNode:   '[dbo].[vwSales]',
    fromCol:  'Amount',
    toCol:    'NetAmount',
  };
  const preview = (edges: unknown[]): unknown => ({
    type: 'ai-view-preview',
    name: 'Trace',
    nodeIds: ['[dbo].[vwSales]', '[dbo].[FactSales]'],
    aiMetadata: { ...baseAiMetadata, columnAspect: { edges } },
  });

  it('round-trips a multi-select classification, or none, through the strict write schema', () => {
    const parsed = HostToUiMsgSchema.safeParse(
      preview([{ ...edge, transforms: ['aggregate', 'compute', 'filter'] }]),
    );
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.type === 'ai-view-preview'
      && parsed.data.aiMetadata.columnAspect?.edges[0]?.transforms)
      .toEqual(['aggregate', 'compute', 'filter']);

    const bare = HostToUiMsgSchema.safeParse(preview([edge]));
    expect(bare.success, 'an edge may carry no transforms at all').toBe(true);
    expect(bare.success && bare.data.type === 'ai-view-preview'
      && bare.data.aiMetadata.columnAspect?.edges[0]?.transforms)
      .toBeUndefined();
  });
});
