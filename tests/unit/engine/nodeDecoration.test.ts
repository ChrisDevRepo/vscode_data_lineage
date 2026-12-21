import { describe, expect, it } from 'vitest';
import { computeNodeDecoration } from '../../../src/engine/nodeDecoration';

const inputs = {
  highlightedNodeId: null,
  level1Neighbors: new Set<string>(),
  traceMode: 'none' as const,
  traceSelectedNodeId: null,
  traceControlsByNode: new Map(),
  aiHighlightMap: new Map(),
  aiBadgeMap: new Map([['a', { text: '1 Intake' }]]),
  aiNoteMap: new Map([['a', { text: 'Loads daily' }]]),
};

describe('computeNodeDecoration AI annotations', () => {
  it('carries the badge and the note of an annotated node, whatever the canvas zoom', () => {
    const decoration = computeNodeDecoration('a', undefined, inputs);
    expect(decoration.aiBadge).toEqual({ text: '1 Intake' });
    expect(decoration.aiNote).toEqual({ text: 'Loads daily' });
  });

  it('leaves a node without a note without one', () => {
    expect(computeNodeDecoration('b', undefined, inputs).aiNote).toBeUndefined();
  });
});
