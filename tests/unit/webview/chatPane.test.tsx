// @vitest-environment jsdom
/**
 * Covers the ChatPane seams: the store-to-library message mapping, and the composer notice shown
 * while the host offers no model.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatContext } from '../../../src/components/chat/ChatContext';
import ChatPane, { ComposerControls, modelsMissing, toContent, toThreadMessage } from '../../../src/components/chat/ChatPane';
import { initialChatState, type ChatMessage, type ChatState } from '../../../src/components/chat/chatStore';
import type { ChatActions } from '../../../src/components/chat/useChat';
import { BRIDGE_PROTOCOL_VERSION } from '../../../src/engine/shared/bridgeContract';
import { NO_MODEL_MESSAGE } from '../../../src/engine/shared/chatContract';
import { VsCodeProvider } from '../../../src/contexts/VsCodeContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const gate = { type: 'gate', gateId: 'g1', summary: 'Trace 3', decision: undefined } as const;

describe('toContent', () => {
  it('maps text to a text part and a status to a status tool call keyed by the turn', () => {
    expect(toContent([{ type: 'status', label: 'Searching' }, { type: 'text', text: 'hi' }], 't1')).toEqual([
      { type: 'tool-call', toolCallId: 't1:status', toolName: 'lineage_status', args: { label: 'Searching' } },
      { type: 'text', text: 'hi' },
    ]);
  });

  it('maps an open gate to a tool call without a result', () => {
    const [part] = toContent([gate], 't1');
    expect(part).toMatchObject({
      type: 'tool-call', toolCallId: 'g1', toolName: 'lineage_gate',
      args: { turnId: 't1', gateId: 'g1', summary: 'Trace 3' },
    });
    expect(part).not.toHaveProperty('result');
  });

  it('maps a decided gate to a finished tool call carrying the decision', () => {
    const [part] = toContent([{ ...gate, decision: 'approve' }], 't1');
    expect(part).toMatchObject({ result: 'approve', args: { decision: 'approve' } });
  });
});

describe('toThreadMessage', () => {
  it('turns an error part into the incomplete error status of the message and drops it from the content', () => {
    const message: ChatMessage = { id: 't1', role: 'assistant', parts: [{ type: 'text', text: 'partial' }, { type: 'error', message: 'provider down' }] };
    expect(toThreadMessage(message)).toEqual({
      id: 't1',
      role: 'assistant',
      content: [{ type: 'text', text: 'partial' }],
      status: { type: 'incomplete', reason: 'error', error: 'provider down' },
    });
  });

  it('leaves a message without an error without a status', () => {
    expect(toThreadMessage({ id: 'u', role: 'user', parts: [{ type: 'text', text: 'q' }] })).toEqual({
      id: 'u', role: 'user', content: [{ type: 'text', text: 'q' }],
    });
  });
});

describe('no configured model', () => {
  const noModels: ChatState = { ...initialChatState, ready: true, provider: 'api-key' };
  const actions = {} as ChatActions;
  const markup = (state: ChatState): string => renderToStaticMarkup(
    <ChatContext.Provider value={{ state, actions }}><ComposerControls /></ChatContext.Provider>,
  );

  it('is unknown, not missing, until the host has sent its first state', () => {
    expect(modelsMissing(initialChatState)).toBe(false);
    expect(markup(initialChatState)).toBe('');
  });

  it('is missing once the host reports an empty model list, and the composer offers the Add model button', async () => {
    expect(modelsMissing(noModels)).toBe(true);
    expect(markup(noModels)).toContain(NO_MODEL_MESSAGE);
    const modelCommand = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<ChatContext.Provider value={{ state: noModels, actions: { modelCommand } as unknown as ChatActions }}><ComposerControls /></ChatContext.Provider>));
    await act(async () => { host.querySelector('button')?.click(); });
    act(() => root.unmount());
    expect(modelCommand).toHaveBeenCalledExactlyOnceWith('add');
  });

  it('is not missing when the host lists a model', () => {
    expect(modelsMissing({ ...noModels, models: [{ id: 'm', name: 'M', group: 'api-key' }], selectedModelId: 'm' })).toBe(false);
  });
});

describe('thinking-level switch', () => {
  const named: ChatState = {
    ...initialChatState, ready: true, provider: 'api-key', selectedModelId: 'cl',
    models: [{ id: 'cl', name: 'Claude', group: 'api-key', efforts: ['low', 'high'], effort: 'low' }, { id: 'gen', name: 'Generic', group: 'api-key' }],
  };

  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    Element.prototype.scrollIntoView = () => {};
  });

  it('offers the host levels of a named model, marks the level in use, and posts the one picked for that model', async () => {
    const selectEffort = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<ChatContext.Provider value={{ state: named, actions: { selectEffort } as unknown as ChatActions }}><ComposerControls /></ChatContext.Provider>));
    await act(async () => { host.querySelector<HTMLElement>('[data-slot="model-selector-trigger"]')?.click(); });
    const radios = [...document.querySelectorAll<HTMLElement>('[data-slot="model-selector-effort"] [role="radio"]')];
    expect(radios.map((radio) => `${radio.textContent}:${radio.getAttribute('aria-checked')}`)).toEqual(['Low:true', 'High:false']);
    await act(async () => { radios[1].click(); });
    act(() => root.unmount());
    host.remove();
    expect(selectEffort).toHaveBeenCalledExactlyOnceWith('cl', 'high');
  });

  it('marks no level on a model that has none picked after a pick on the previous model', async () => {
    const two: ChatState = { ...named, selectedModelId: 'a', models: ['a', 'b'].map((id) => ({ id, name: id.toUpperCase(), group: 'api-key' as const, efforts: ['low', 'high'] })) };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const show = (state: ChatState) => act(() => root.render(<ChatContext.Provider value={{ state, actions: { selectEffort: vi.fn() } as unknown as ChatActions }}><ComposerControls /></ChatContext.Provider>));
    const checked = () => [...document.querySelectorAll('[data-slot="model-selector-effort"] [role="radio"]')].map((radio) => radio.getAttribute('aria-checked'));
    show(two);
    await act(async () => { host.querySelector<HTMLElement>('[data-slot="model-selector-trigger"]')?.click(); });
    await act(async () => { document.querySelectorAll<HTMLElement>('[data-slot="model-selector-effort"] [role="radio"]')[1].click(); });
    show({ ...two, selectedModelId: 'b' });
    expect(checked()).toEqual(['false', 'false']);
    act(() => root.unmount());
    host.remove();
  });

  it('shows no switch for a model without levels', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<ChatContext.Provider value={{ state: { ...named, selectedModelId: 'gen' }, actions: {} as ChatActions }}><ComposerControls /></ChatContext.Provider>));
    await act(async () => { host.querySelector<HTMLElement>('[data-slot="model-selector-trigger"]')?.click(); });
    expect(document.querySelector('[data-slot="model-selector-effort"]')).toBeNull();
    act(() => root.unmount());
    host.remove();
  });
});

describe('follow-up suggestions', () => {
  describe('in the mounted pane', () => {
    let root: Root | undefined;
    let host: HTMLElement | undefined;
    afterEach(() => {
      act(() => root?.unmount());
      host?.remove();
    });

    it.each([true, false])('posts the deeper-analysis action when clicked (transcript present: %s)', async (hasHistory) => {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      const postMessage = vi.fn();
      const api = { postMessage, getState: () => undefined, setState: () => undefined } as unknown as VsCodeAPI;
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      act(() => root?.render(<VsCodeProvider api={api}><ChatPane /></VsCodeProvider>));
      const post = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { protocolVersion: BRIDGE_PROTOCOL_VERSION, ...(data as object) } })); });
      post({ type: 'chat.history', messages: hasHistory ? [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }] : [] });
      post({
        type: 'chat.state', models: [{ id: 'm', name: 'M', group: 'api-key' }], selectedModelId: 'm', busy: false,
        followups: [{ label: 'Start deeper hop-by-hop analysis', prompt: 'Run trace', offerId: 's:1' }],
      });
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Start deeper hop-by-hop analysis');
      expect(button).toBeDefined();
      await act(async () => { button?.click(); });
      expect(postMessage.mock.calls.map(([frame]) => frame).filter((frame) => frame.type === 'chat.send' || frame.type === 'chat.followup')).toEqual([
        { type: 'chat.followup', offerId: 's:1' },
      ]);
    });

    it('offers Stop only once the host reports the running turn, and Stop posts that turn id', async () => {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      const postMessage = vi.fn();
      const api = { postMessage, getState: () => undefined, setState: () => undefined } as unknown as VsCodeAPI;
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      act(() => root?.render(<VsCodeProvider api={api}><ChatPane /></VsCodeProvider>));
      const post = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { protocolVersion: BRIDGE_PROTOCOL_VERSION, ...(data as object) } })); });
      const stop = () => host?.querySelector('.aui-composer-cancel');
      post({ type: 'chat.history', messages: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }] });
      post({ type: 'chat.state', models: [{ id: 'm', name: 'M', group: 'api-key' }], selectedModelId: 'm', busy: false, followups: [{ label: 'Go', prompt: 'Go on' }] });
      expect(stop()).toBeNull();
      // A send before the host reports its turn offers no Stop that could only be dropped.
      await act(async () => { [...(host?.querySelectorAll('button') ?? [])].find((el) => el.textContent === 'Go')?.click(); });
      expect(postMessage).toHaveBeenCalledWith({ type: 'chat.send', text: 'Go on' });
      expect(stop()).toBeNull();
      post({ type: 'chat.state', provider: 'api-key', models: [{ id: 'm', name: 'M', group: 'api-key' }], selectedModelId: 'm', busy: true, turnId: 's:r1', followups: [] });
      expect(host.querySelector('[data-slot="chat-transport-footer"]')?.textContent).toBe('Mode: Direct API key');
      await act(async () => { (stop() as HTMLElement | null)?.click(); });
      expect(postMessage).toHaveBeenCalledWith({ type: 'chat.cancel', turnId: 's:r1' });
    });

    it('groups the picker by source; one heading per named provider; the VS Code groups have Manage models disabled and a Manage in VS Code row, our groups keep Manage models', async () => {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = () => undefined;
      const postMessage = vi.fn();
      const api = { postMessage, getState: () => undefined, setState: () => undefined } as unknown as VsCodeAPI;
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      act(() => root?.render(<VsCodeProvider api={api}><ChatPane /></VsCodeProvider>));
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: {
          protocolVersion: BRIDGE_PROTOCOL_VERSION, type: 'chat.state', models: [
            { id: 'mine', name: 'Mine', group: 'api-key' }, { id: 'claude', name: 'Claude', group: 'anthropic' }, { id: 'gpt', name: 'GPT', group: 'openai' },
            { id: 'plan', name: 'Plan', group: 'chatgpt' }, { id: 'dep', name: 'Dep', group: 'azure' },
            { id: 'lm:other/b', name: 'Byok', group: 'vscode-byok' },
            { id: 'lm:copilot/a', name: 'Auto', group: 'copilot' },
          ], selectedModelId: 'lm:copilot/a', busy: false, followups: [],
        } }));
      });
      await act(async () => { host?.querySelector<HTMLElement>('[data-slot="model-selector-trigger"]')?.click(); });
      const groups = [...document.querySelectorAll('[data-slot="model-selector-group"]')];
      expect(groups.map((group) => group.getAttribute('data-group'))).toEqual(['copilot', 'vscode-byok', 'azure', 'chatgpt', 'openai', 'anthropic', 'api-key']);
      expect(groups.map((group) => group.querySelector('[cmdk-group-heading]')?.textContent)).toEqual(['GitHub Copilot', 'VS Code BYOK', 'Azure AI Foundry', 'ChatGPT', 'OpenAI', 'Anthropic', 'Other endpoints']);
      const rows = (group: Element) => [...group.querySelectorAll<HTMLElement>('[cmdk-item]')].map((row) => [row.textContent, row.getAttribute('aria-disabled')]);
      expect(rows(groups[0])).toEqual([['Auto', 'false'], ['Manage models…', 'true'], ['Manage in VS Code', 'false']]);
      expect(rows(groups[1])).toEqual([['Byok', 'false'], ['Manage models…', 'true'], ['Manage in VS Code', 'false']]);
      expect(groups.slice(2).map(rows)).toEqual(['Dep', 'Plan', 'GPT', 'Claude', 'Mine'].map((name) => [[name, 'false'], ['Manage models…', 'false']]));

      const row = (group: Element, text: string) => [...group.querySelectorAll<HTMLElement>('[cmdk-item]')].find((item) => item.textContent === text);
      await act(async () => { row(groups[0], 'Manage models…')?.click(); });
      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.modelCommand' }));
      await act(async () => { row(groups[0], 'Manage in VS Code')?.click(); });
      expect(postMessage).toHaveBeenLastCalledWith({ type: 'chat.modelCommand', command: 'manage-vscode' });
      await act(async () => { host?.querySelector<HTMLElement>('[data-slot="model-selector-trigger"]')?.click(); });
      await act(async () => { row(document.querySelector('[data-group="api-key"]')!, 'Manage models…')?.click(); });
      expect(postMessage).toHaveBeenLastCalledWith({ type: 'chat.modelCommand', command: 'manage' });
    });
  });
});
