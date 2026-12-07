import { describe, expect, it } from 'vitest';
import { panelBorderBox } from '../../../src/components/AiDescriptionOverlay';

/**
 * GraphCanvas leaves the report panel's measured size free at the dock edge, so the measure is the
 * whole box: the border box, with the padding (the strip under the collapsed chat tab, the 8 px above
 * and below), not the content box a ResizeObserver entry reports as `contentRect`.
 */
const entry = (parts: { borderBoxSize?: { inlineSize: number; blockSize: number }[]; box: { width: number; height: number }; content: { width: number; height: number } }) => ({
  borderBoxSize: parts.borderBoxSize,
  contentRect: parts.content,
  target: { getBoundingClientRect: () => parts.box },
}) as unknown as ResizeObserverEntry;

describe('report panel box', () => {
  it('reports the border box, not the content box', () => {
    const measured = panelBorderBox(entry({ borderBoxSize: [{ inlineSize: 440.4, blockSize: 600 }], box: { width: 1, height: 1 }, content: { width: 404, height: 584 } }));
    expect(measured).toEqual({ width: 440, height: 600 });
  });

  it('falls back to the bounding rectangle when the entry has no border box size', () => {
    expect(panelBorderBox(entry({ box: { width: 440, height: 600.6 }, content: { width: 404, height: 584 } }))).toEqual({ width: 440, height: 601 });
  });
});
