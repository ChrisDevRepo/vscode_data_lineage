import { describe, expect, it } from 'vitest';
import { panelBorderBox } from '../../../src/components/AiDescriptionOverlay';

/**
 * GraphCanvas leaves the report panel's measured size free at the dock edge, so the measure is the
 * whole box: the border box, with the padding (the strip under the collapsed chat tab, the 8 px above
 * and below), not the content box a ResizeObserver entry reports as `contentRect`.
 */
const entry = (parts: { borderBoxSize: { inlineSize: number; blockSize: number }[]; content: { width: number; height: number } }) => ({
  borderBoxSize: parts.borderBoxSize,
  contentRect: parts.content,
}) as unknown as ResizeObserverEntry;

describe('report panel box', () => {
  it('reports the border box, not the content box', () => {
    const measured = panelBorderBox(entry({ borderBoxSize: [{ inlineSize: 440.4, blockSize: 600 }], content: { width: 404, height: 584 } }));
    expect(measured).toEqual({ width: 440, height: 600 });
  });
});
