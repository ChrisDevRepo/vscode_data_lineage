/** Phase-one previews preserve checked identifier policy and reject malformed metadata at IPC. */
import { describe, expect, expectTypeOf, it } from 'vitest';
import { HostToUiMsgSchema, type HostToUiMsg } from '../../../src/engine/shared/bridgeContract';
import type { SchemaPreview } from '../../../src/engine/types';

describe.each(['db-schema-preview', 'dacpac-schema-preview'] as const)('%s metadata boundary', (type) => {
  const preview: SchemaPreview = {
    identifierCaseSensitive: true,
    schemas: ['Sales', 'sales'].map(name => ({ name, nodeCount: 1, types: { table: 1, view: 0, procedure: 0, function: 0, external: 0 } })),
    totalObjects: 2,
  };
  const message = { type, preview, config: {}, sourceName: 'Synthetic catalog' };

  const { identifierCaseSensitive: _policy, ...legacy } = preview;

  it.each([
    ['checked CS schema twins', preview],
    ['additional preview metadata of the flexible payload', { ...preview, sourceMetadata: 'synthetic' }],
    ['the absent-policy legacy CI payload', legacy],
  ])('declares every preview field and preserves %s', (_name, payload) => {
    type BoundaryPreview = Extract<HostToUiMsg, { type: typeof type }>['preview'];
    expectTypeOf<BoundaryPreview['identifierCaseSensitive']>().toEqualTypeOf<SchemaPreview['identifierCaseSensitive']>();
    const original = { ...message, preview: payload };
    expect(HostToUiMsgSchema.parse(original)).toEqual(original);
  });

  it.each(['true', 1, null])('rejects malformed policy %s', (identifierCaseSensitive) => {
    expect(HostToUiMsgSchema.safeParse({ ...message, preview: { ...preview, identifierCaseSensitive } }).success).toBe(false);
  });
});
