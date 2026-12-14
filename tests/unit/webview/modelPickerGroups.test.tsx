// @vitest-environment jsdom
/**
 * The picker's groups, headings and manage rows come from the host's frame: a host that registers a
 * lane with a manage command gets its row, a base-only host gets none.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatContext } from '../../../src/components/chat/ChatContext';
import { ComposerControls } from '../../../src/components/chat/ChatPane';
import { initialChatState } from '../../../src/components/chat/chatStore';
import { BASE_MODEL_GROUPS } from '../../../src/engine/shared/chatContract';

const LANE_GROUP = { id: 'lane-a', heading: 'Lane A', order: 0, manage: { command: 'manage-lane', label: 'Manage lane A' } };

async function openPicker(state: object) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => undefined;
  const modelCommand = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ChatContext.Provider value={{ state: { ...initialChatState, ready: true, ...state }, actions: { selectModel: () => undefined, modelCommand } } as never}><ComposerControls /></ChatContext.Provider>));
  await act(async () => (host.querySelector('[data-slot="model-selector-trigger"]') as HTMLElement).click());
  const rows = () => [...document.querySelectorAll('[data-slot="command-item"]')].map((row) => row.textContent);
  const headings = () => [...document.querySelectorAll('[data-group]')].map((group) => group.getAttribute('data-group'));
  return { modelCommand, rows, headings, close: () => act(async () => root.unmount()) };
}

describe('model picker groups from the host frame', () => {
  it('shows a lane group in its place with its manage row, which sends the lane\'s command', async () => {
    const picker = await openPicker({
      groups: [...BASE_MODEL_GROUPS, LANE_GROUP],
      models: [{ id: 'a', name: 'Alpha', group: 'api-key' }, { id: 'b', name: 'Beta', group: 'lane-a' }],
      selectedModelId: 'a',
    });
    expect(picker.headings()).toEqual(['lane-a', 'api-key']);
    expect(picker.rows()).toContain('Manage lane A');
    await act(async () => (([...document.querySelectorAll('[data-slot="command-item"]')].find((row) => row.textContent === 'Manage lane A')) as HTMLElement).click());
    expect(picker.modelCommand).toHaveBeenCalledExactlyOnceWith('manage-lane');
    await picker.close();
  });

  it('shows no lane row and no lane group on base groups only', async () => {
    const picker = await openPicker({ models: [{ id: 'a', name: 'Alpha', group: 'api-key' }], selectedModelId: 'a' });
    expect(picker.headings()).toEqual(['api-key']);
    expect(picker.rows()).toEqual(['Manage models…']);
    await picker.close();
  });
});
