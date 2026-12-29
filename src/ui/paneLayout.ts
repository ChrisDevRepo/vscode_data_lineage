/**
 * The space beside the graph: which panes are open, how large they are and which one gives way.
 * Pure. The dock keeps one {@link DockState}, and tabs, panes and graph read {@link layoutPanes}.
 */

/** A pane of the dock: chat, the AI report, or the pane a host adds. */
export type PaneId = 'chat' | 'report' | 'host';

/** Which edge of the canvas the report is docked against. */
export type ReportPosition = 'right' | 'left' | 'bottom';

/** The least the graph keeps (px); in an area below twice this size it keeps half. */
const GRAPH_MIN = 360;
/** Height for the pane tabs on the graph when the report docks below it (px). */
const GRAPH_TAB_HEIGHT = 96;
const MAX_SHARE = 0.75;

/** Sizes the user chose (px), under the names the host's view state keeps them. */
export interface PaneSizes {
  chatDockWidth?: number;
  reportPaneWidth?: number;
  reportPaneHeight?: number;
  hostPaneWidth?: number;
}

export interface DockState {
  /** Width of the dock: the graph and the panes beside it. */
  width: number;
  /** Height of the area the graph shares with a report docked at the bottom. */
  height: number;
  position: ReportPosition;
  sizes: PaneSizes;
  /** The open panes, the one used longest ago first. */
  open: readonly PaneId[];
}

/** Current size of a pane and the limits its handle moves within (px). */
export interface PaneBox {
  size: number;
  min: number;
  max: number;
}

/** The panes that are shown. A pane without a box is collapsed to its tab. */
export type PaneBoxes = Partial<Record<PaneId, PaneBox>>;

/** Limits and default of each stored size; `share` caps the default in a small window. */
const SIZE_RULES: Readonly<Record<keyof PaneSizes, { min: number; initial: number; share: number }>> = {
  chatDockWidth: { min: 280, initial: 440, share: MAX_SHARE },
  reportPaneWidth: { min: 260, initial: 440, share: 0.55 },
  reportPaneHeight: { min: 160, initial: 360, share: 0.45 },
  hostPaneWidth: { min: 260, initial: 440, share: 0.55 },
};

/** The names of the stored sizes. */
export const PANE_SIZE_KEYS = Object.keys(SIZE_RULES) as (keyof PaneSizes)[];

function sizeKey(pane: PaneId, position: ReportPosition): keyof PaneSizes {
  if (pane === 'chat') return 'chatDockWidth';
  if (pane === 'host') return 'hostPaneWidth';
  return position === 'bottom' ? 'reportPaneHeight' : 'reportPaneWidth';
}

/** Fits panes that lie side by side into `extent`, of which `reserved` px belong to no pane. */
function fitPanes(panes: readonly PaneId[], state: DockState, extent: number, reserved: number): PaneBoxes {
  const room = Math.max(0, extent - reserved);
  const wanted = panes.map(pane => {
    const key = sizeKey(pane, state.position);
    const { min, initial, share } = SIZE_RULES[key];
    const limit = Math.max(min, Math.round(extent * MAX_SHARE));
    const preferred = key === 'reportPaneWidth' ? Math.max(initial, extent / 3) : initial;
    const size = Math.round(state.sizes[key] ?? Math.min(preferred, extent * share));
    return { pane, min, limit, size: Math.min(Math.max(size, min), limit) };
  });
  const total = (of: 'size' | 'min') => wanted.reduce((sum, pane) => sum + pane[of], 0);
  while (wanted.length > 1 && total('min') > room) wanted.shift();

  const over = total('size') - room;
  const slack = total('size') - total('min');
  if (over > 0) {
    for (const pane of wanted) {
      // Only a single pane is left without enough slack: it takes the room there is.
      pane.size = over > slack ? room : pane.size - Math.ceil((over * (pane.size - pane.min)) / slack);
    }
  }
  const used = total('size');
  return Object.fromEntries(wanted.map(({ pane, min, limit, size }) => [pane, {
    size,
    min: Math.min(min, size),
    max: Math.max(size, Math.min(limit, room - (used - size))),
  }]));
}

/**
 * The boxes of the shown panes. The graph keeps its minimum width: first all panes shrink, each by
 * its share, then the ones used longest ago collapse. The pane used last always stays.
 */
export function layoutPanes(state: DockState): PaneBoxes {
  const below = state.position === 'bottom';
  const beside = state.open.filter(pane => !(below && pane === 'report'));
  const tabRoom = Math.min(GRAPH_TAB_HEIGHT, Math.ceil(state.height / 2));
  return {
    ...fitPanes(beside, state, state.width, Math.ceil(Math.min(GRAPH_MIN, state.width / 2))),
    ...(below && state.open.includes('report') ? fitPanes(['report'], state, state.height, tabRoom) : {}),
  };
}

const shownPanes = (state: DockState): PaneId[] => {
  const boxes = layoutPanes(state);
  return state.open.filter(pane => boxes[pane]);
};

/** Opens a pane as the one used last. The panes it leaves no room for collapse. */
export function openPane(state: DockState, pane: PaneId): DockState {
  const next = { ...state, open: [...shownPanes(state).filter(other => other !== pane), pane] };
  return { ...next, open: shownPanes(next) };
}

/** Collapses a pane. No other pane opens in its place. */
export function closePane(state: DockState, pane: PaneId): DockState {
  if (!state.open.includes(pane)) return state;
  return { ...state, open: shownPanes(state).filter(other => other !== pane) };
}

/** Marks a shown pane as the one used last. */
export function touchPane(state: DockState, pane: PaneId): DockState {
  if (state.open.at(-1) === pane || !layoutPanes(state)[pane]) return state;
  return { ...state, open: [...state.open.filter(other => other !== pane), pane] };
}

/** Sizes a shown pane within its limits. Its neighbours keep the width they show. */
export function resizePane(state: DockState, pane: PaneId, size: number): DockState {
  const boxes = layoutPanes(state);
  const box = boxes[pane];
  if (!box) return state;
  const sizes = { ...state.sizes };
  for (const other of shownPanes(state)) sizes[sizeKey(other, state.position)] = boxes[other]?.size;
  sizes[sizeKey(pane, state.position)] = Math.min(Math.max(Math.round(size), box.min), box.max);
  return { ...state, sizes };
}
