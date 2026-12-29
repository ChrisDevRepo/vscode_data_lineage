/**
 * The one owner of the space beside the graph: which panes are open, their sizes and which gives
 * way. The graph keeps 360 px, or half of an area below 720.
 */
import { describe, expect, it } from 'vitest';
import {
  closePane, layoutPanes, openPane, resizePane, touchPane,
  type DockState, type PaneId, type ReportPosition,
} from '../../../src/ui/paneLayout';

const dock = (width: number, open: PaneId[] = [], more: Partial<DockState> = {}): DockState => ({
  width, height: 800, position: 'right', sizes: {}, open, ...more,
});
const shown = (state: DockState) => Object.keys(layoutPanes(state)).sort();
const graphWidth = (state: DockState) => {
  const { chat, report, host } = layoutPanes(state);
  const side = state.position === 'bottom' ? undefined : report;
  return state.width - [chat, side, host].reduce((sum, box) => sum + (box?.size ?? 0), 0);
};

describe('pane layout', () => {
  it('opens each pane at its stored size, or at the default without one', () => {
    const state = dock(1442, ['chat', 'report'], { sizes: { chatDockWidth: 500 } });
    expect(layoutPanes(state)).toMatchObject({ chat: { size: 500 }, report: { size: 481 } });
  });

  it.each(['left', 'right'] as const)('opens an unsized %s report at a third of a wide dock and remembers an explicit width', position => {
    const wide = dock(1920, ['report'], { position });
    expect(layoutPanes(wide).report?.size).toBe(640);
    expect(layoutPanes({ ...wide, width: 1200 }).report?.size).toBe(440);
    const resized = resizePane(wide, 'report', 380);
    expect(layoutPanes(openPane(closePane(resized, 'report'), 'report')).report?.size).toBe(380);
  });

  it('shrinks all open panes before one collapses, and leaves the graph 360 px', () => {
    const state = (['chat', 'report', 'host'] as const).reduce(openPane, dock(1442));
    expect(shown(state)).toEqual(['chat', 'host', 'report']);
    expect(graphWidth(state)).toBeGreaterThanOrEqual(360);
    const boxes = layoutPanes(state);
    expect(boxes.chat!.size).toBeGreaterThanOrEqual(280);
    expect(boxes.report!.size).toBeGreaterThanOrEqual(260);
    expect(boxes.host!.size).toBeGreaterThanOrEqual(260);
  });

  it('collapses the pane that was used longest ago, and keeps its size', () => {
    const wide = { sizes: { chatDockWidth: 500 } };
    const opened = (['chat', 'report', 'host'] as const).reduce(openPane, dock(1100, [], wide));
    expect(shown(opened)).toEqual(['host', 'report']);
    const used = openPane(touchPane(dock(1100, ['chat', 'report'], wide), 'chat'), 'host');
    expect(shown(used)).toEqual(['chat', 'host']);
    expect(layoutPanes(openPane(closePane(closePane(opened, 'host'), 'report'), 'chat')).chat!.size).toBe(500);
  });

  it('never reopens a pane when another one closes, but does when the window grows back', () => {
    const narrow = (['chat', 'report'] as const).reduce(openPane, dock(800));
    expect(shown(closePane(narrow, 'report'))).toEqual([]);
    const both = dock(1442, ['chat', 'report']);
    expect(shown({ ...both, width: 800 })).toEqual(['report']);
    expect(shown({ ...both, width: 1442 })).toEqual(['chat', 'report']);
  });

  it.each([1442, 1000, 721, 720, 600, 400, 200])('keeps the graph its share of a %i px window with any panes open', width => {
    for (const position of ['right', 'left', 'bottom'] as ReportPosition[]) {
      const state = (['chat', 'report', 'host'] as const).reduce(openPane, dock(width, [], { position }));
      expect(shown(state).length).toBeGreaterThan(0);
      expect(graphWidth(state)).toBeGreaterThanOrEqual(Math.min(360, width / 2));
    }
  });

  it.each([[800, 200], [500, 125]])('leaves the graph a quarter above a bottom report in an area %i px high', (height, graph) => {
    const state = openPane(dock(1442, ['chat'], { height, position: 'bottom', sizes: { reportPaneHeight: 5000 } }), 'report');
    expect(shown(state)).toEqual(['chat', 'report']);
    expect(height - layoutPanes(state).report!.size).toBe(graph);
    expect(layoutPanes({ ...state, sizes: {} }).report!.size).toBe(Math.round(height * 0.45));
  });

  it('keeps graph tabs reachable above a bottom report in a short webview', () => {
    const state = dock(1442, ['report'], { height: 154, position: 'bottom' });
    // The toolbar and banner have already taken their space out of this height.
    expect(layoutPanes(state).report!.size).toBe(77);
    expect(layoutPanes(resizePane(state, 'report', 5000)).report!.max).toBe(77);
  });

  it('holds a resize between the smallest width and 75 % of the window', () => {
    const state = dock(3000, ['report']);
    expect(layoutPanes(resizePane(state, 'report', 9000)).report!.size).toBe(2250);
    expect(layoutPanes(resizePane(state, 'report', 10)).report!.size).toBe(260);
    expect(layoutPanes(resizePane(state, 'report', 540)).report!.size).toBe(540);
  });

  it('moves only the dragged edge: the neighbours keep the width they show', () => {
    const state = (['chat', 'report', 'host'] as const).reduce(openPane, dock(1442));
    const before = layoutPanes(state);
    const after = layoutPanes(resizePane(state, 'report', before.report!.size - 40));
    expect(after.report!.size).toBe(before.report!.size - 40);
    expect(after.chat!.size).toBe(before.chat!.size);
    expect(after.host!.size).toBe(before.host!.size);
    expect(layoutPanes(resizePane(state, 'report', 9000)).report!.size).toBe(before.report!.max);
  });

  it('keeps the height of the bottom report apart from its width at the sides', () => {
    const bottom = resizePane(dock(1442, ['report'], { position: 'bottom' }), 'report', 250);
    expect(layoutPanes(bottom).report!.size).toBe(250);
    expect(layoutPanes({ ...bottom, position: 'right' }).report!.size).toBe(481);
  });
});
