// @vitest-environment jsdom
/**
 * The dock as a user and a host meet it: one strip of tabs for chat, the report and a pane of the
 * host, the shared resize handle, and what is kept in the host's view state.
 */
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiDescriptionOverlay } from '../../../src/components/AiDescriptionOverlay';
import { ChatDock } from '../../../src/components/ChatDock';
import { PaneRegion } from '../../../src/components/PaneRegion';
import { HostContext } from '../../../src/contexts/HostContext';
import { usePaneDock } from '../../../src/contexts/PaneDockContext';

vi.mock('../../../src/components/chat/ChatPane', () => ({ default: () => <p>chat</p> }));

let root: Root;
let state: Record<string, unknown> | undefined;
const container = () => document.querySelector<HTMLElement>('#mount')!;
const tabs = () => [...container().querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')];
const tab = (text: string) => tabs().find(item => item.textContent === text)!;
const click = (text: string) => act(async () => tab(text).click());
const handle = (name: string) => container().querySelector<HTMLElement>(`[role="separator"][aria-label="${name}"]`)!;
const press = (target: Element, key: string) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const pointer = (target: EventTarget, type: string, at: { clientX?: number; clientY?: number }) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, ...at }));
});

/** Stands in for the canvas, which names its report to the dock. */
function Canvas({ title }: { title?: string }) {
  const { setReportTitle, setReportPosition, reportOpen } = usePaneDock();
  return <PaneRegion report={title === undefined ? undefined : <p>{reportOpen ? 'report text' : null}</p>}>
    <button onClick={() => setReportTitle(title)}>name report</button>
    <button onClick={() => setReportPosition('left')}>left</button>
    <button onClick={() => setReportPosition('bottom')}>bottom</button>
  </PaneRegion>;
}
const button = (text: string) => act(async () => {
  [...container().querySelectorAll('button')].find(item => item.textContent === text)!.click();
});

async function mount(props: Partial<ComponentProps<typeof ChatDock>> = {}, title?: string) {
  const host = {
    post: () => {}, subscribe: () => () => {},
    getState: () => state, setState: (next: Record<string, unknown>) => { state = next; },
  };
  await act(async () => root.render(
    <HostContext.Provider value={host}><ChatDock {...props}><Canvas title={title} /></ChatDock></HostContext.Provider>,
  ));
  await button('name report');
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('innerWidth', 1442);
  vi.stubGlobal('innerHeight', 900);
  state = undefined;
  const element = document.createElement('div');
  element.id = 'mount';
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('pane strip', () => {
  it.each([
    ['chat only', true, undefined, ['Chat']],
    ['a report without chat', undefined, 'Orders', ['Orders']],
    ['chat that the host turned off', false, 'Orders', ['Chat', 'Orders']],
    ['neither', undefined, undefined, []],
  ])('shows the tabs of %s', async (_name, enabled, title, expected) => {
    await mount({ enabled }, title);
    expect(tabs().map(item => item.textContent)).toEqual(expected);
  });

  it('opens a pane with its tab, marks the tab and collapses the pane again', async () => {
    await mount({ enabled: true }, 'Orders');
    await click('Orders');
    expect(tab('Orders').getAttribute('aria-expanded')).toBe('true');
    expect(tab('Chat').getAttribute('aria-expanded')).toBe('false');
    expect(container().textContent).toContain('report text');
    expect(document.getElementById(tab('Orders').getAttribute('aria-controls')!)?.hidden).toBe(false);
    await click('Orders');
    expect(tab('Orders').getAttribute('aria-expanded')).toBe('false');
    expect(container().textContent).not.toContain('report text');
  });

  it('is one tab stop whose arrow keys move between the tabs', async () => {
    await mount({ enabled: true }, 'Orders');
    expect(container().querySelector('[role="toolbar"]')?.getAttribute('aria-orientation')).toBe('vertical');
    expect(tabs().map(item => item.tabIndex)).toEqual([0, -1]);
    await act(async () => tab('Chat').focus());
    await press(tab('Chat'), 'ArrowDown');
    expect(document.activeElement).toBe(tab('Orders'));
    expect(tabs().map(item => item.tabIndex)).toEqual([-1, 0]);
    await press(tab('Orders'), 'ArrowUp');
    expect(document.activeElement).toBe(tab('Chat'));
  });

  it('returns the focus to the tab when Escape collapses a pane', async () => {
    await mount({ enabled: true });
    await click('Chat');
    handle('Resize chat').focus();
    await press(handle('Resize chat'), 'Escape');
    expect(tab('Chat').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(tab('Chat'));
  });

  it('collapses a disabled chat pane via its header button and returns focus to the Chat tab', async () => {
    await mount({ enabled: false });
    await click('Chat');
    expect(tab('Chat').getAttribute('aria-expanded')).toBe('true');
    const hide = container().querySelector<HTMLButtonElement>('aside[aria-label="Chat"] button[aria-label="Hide chat"]')!;
    expect(hide).not.toBeNull();
    await act(async () => hide.click());
    expect(tab('Chat').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(tab('Chat'));
  });
});

describe('resize handle', () => {
  it.each([
    ['right', 'vertical', { clientX: 900 }, { clientX: 800 }, 'ArrowLeft'],
    ['left', 'vertical', { clientX: 440 }, { clientX: 540 }, 'ArrowRight'],
    ['bottom', 'horizontal', { clientY: 500 }, { clientY: 400 }, 'ArrowUp'],
  ])('widens a report docked %s by the pointer and the arrow keys, and keeps the size', async (dock, orientation, from, to, key) => {
    await mount({ enabled: true }, 'Orders');
    if (dock !== 'right') await button(dock);
    await click('Orders');
    const value = () => Number(handle('Resize report').getAttribute('aria-valuenow'));
    const kept = () => state?.[dock === 'bottom' ? 'reportPaneHeight' : 'reportPaneWidth'];
    const before = value();
    expect(handle('Resize report').getAttribute('aria-orientation')).toBe(orientation);
    await pointer(handle('Resize report'), 'pointerdown', from);
    await pointer(window, 'pointermove', to);
    expect(value()).toBe(before + 100);
    expect(kept()).toBeUndefined();
    await pointer(window, 'pointerup', to);
    expect(kept()).toBe(before + 100);
    await press(handle('Resize report'), key);
    expect(value()).toBe(before + 124);
    await click('Orders');
    await click('Orders');
    expect(value()).toBe(before + 124);
  });

  it('opens at the sizes and the position kept by the last session', async () => {
    state = { chatDockOpen: true, chatDockWidth: 500, reportPaneWidth: 300, aiDockPosition: 'left' };
    await mount({ enabled: true }, 'Orders');
    await click('Orders');
    expect(handle('Resize chat').getAttribute('aria-valuenow')).toBe('500');
    expect(handle('Resize report').getAttribute('aria-valuenow')).toBe('300');
    expect(handle('Resize report').getAttribute('data-edge')).toBe('right');
  });
});

describe('pane of the host', () => {
  function Host({ onOpen }: { onOpen: (open: boolean) => void }) {
    const [open, setOpen] = useState(false);
    const [selected, setSelected] = useState(false);
    const host = { post: () => {}, subscribe: () => () => {} };
    return <HostContext.Provider value={host}>
      <button onClick={() => { setSelected(true); setOpen(true); }}>show details</button>
      <button onClick={() => setSelected(false)}>deselect</button>
      <ChatDock enabled hostPane={selected ? {
        name: 'SQL', content: <p>select 1</p>, open, onOpenChange: next => { onOpen(next); setOpen(next); },
      } : undefined}><Canvas title="Orders" /></ChatDock>
    </HostContext.Provider>;
  }

  it('is the third tab while the host supplies it, and the host opens it', async () => {
    const onOpen = vi.fn();
    await act(async () => root.render(<Host onOpen={onOpen} />));
    await button('name report');
    expect(tabs().map(item => item.textContent)).toEqual(['Chat', 'Orders']);
    await button('show details');
    expect(tabs().map(item => item.textContent)).toEqual(['Chat', 'Orders', 'SQL']);
    expect(tab('SQL').getAttribute('aria-expanded')).toBe('true');
    expect(onOpen).not.toHaveBeenCalled();
    await click('SQL');
    expect(onOpen).toHaveBeenLastCalledWith(false);
    expect(container().textContent, 'the content stays').toContain('select 1');
    await button('show details');
    expect(tab('SQL').getAttribute('aria-expanded')).toBe('true');
    await button('deselect');
    expect(tabs().map(item => item.textContent)).toEqual(['Chat', 'Orders']);
  });

  it('tells the host when the pane collapses because the graph needs the room', async () => {
    vi.stubGlobal('innerWidth', 800);
    const onOpen = vi.fn();
    await act(async () => root.render(<Host onOpen={onOpen} />));
    await button('name report');
    await button('show details');
    await click('Orders');
    expect(onOpen).toHaveBeenLastCalledWith(false);
    expect(tab('SQL').getAttribute('aria-expanded')).toBe('false');
    await button('show details');
    expect(tab('SQL').getAttribute('aria-expanded')).toBe('true');
    expect(tab('Orders').getAttribute('aria-expanded')).toBe('false');
  });
});

it('lets the compact chapter picker focus and clear the same numbered section as a chip', async () => {
  const sections = ['Sources', 'Match', 'Price', 'Result'].map((label, index) => ({ n: index + 1, label, nodeIds: [] }));
  const onFocusSection = vi.fn();
  const host = { post: () => {}, subscribe: () => () => {} };
  const show = (count: number) => act(async () => root.render(
    <HostContext.Provider value={host}>
      <AiDescriptionOverlay viewName="Report" description="Summary" expanded
        sections={sections.slice(0, count)} activeSection={2} onFocusSection={onFocusSection} />
    </HostContext.Provider>,
  ));
  await show(3);
  expect(container().querySelector('select')).toBeNull();
  await show(4);
  const picker = container().querySelector<HTMLSelectElement>('select[aria-label="Jump to report chapter"]')!;
  expect(picker.selectedOptions[0].textContent).toBe('2 Match');
  const chips = [...container().querySelectorAll<HTMLButtonElement>('.ln-ai-section-chip')];
  expect([...picker.options].slice(1).map(option => option.textContent)).toEqual(chips.map(chip => chip.textContent));
  const select = (value: string) => act(() => {
    picker.value = value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  select('4');
  expect(onFocusSection).toHaveBeenLastCalledWith(4);
  select('');
  expect(onFocusSection).toHaveBeenLastCalledWith(null);
});
