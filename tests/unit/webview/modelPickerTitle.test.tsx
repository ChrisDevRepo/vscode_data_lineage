// @vitest-environment jsdom
/**
 * The picker keeps a model's full text in the title of its trigger and of each row, so a narrow
 * picker can cut it with an ellipsis (ENG-1179).
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatContext } from '../../../src/components/chat/ChatContext';
import { ComposerControls } from '../../../src/components/chat/ChatPane';
import { initialChatState } from '../../../src/components/chat/chatStore';

const NAME = 'A very long model display name that does not fit a narrow picker (High · 200K input)';

describe('model picker titles', () => {
  it('puts the full name in the title of the trigger and of each row, which cut long text with an ellipsis', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has neither; the open list (cmdk) needs both.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = () => undefined;
    const state = { ...initialChatState, ready: true, models: [{ id: 'a', name: NAME, group: 'api-key' as const }], selectedModelId: 'a' };
    const actions = { selectModel: () => undefined, selectEffort: () => undefined, modelCommand: () => undefined };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<ChatContext.Provider value={{ state, actions } as never}><ComposerControls /></ChatContext.Provider>));
    const trigger = host.querySelector('[data-slot="model-selector-trigger"]') as HTMLElement;
    expect(trigger.getAttribute('title')).toBe(NAME);
    expect(trigger.querySelector('.truncate')?.textContent).toBe(NAME);
    await act(async () => trigger.click());
    const row = document.querySelector('[data-slot="model-selector-item"]') as HTMLElement;
    expect(row.getAttribute('title')).toBe(NAME);
    expect(row.querySelector('.truncate')?.textContent).toBe(NAME);
    await act(async () => root.unmount());
  });
});
