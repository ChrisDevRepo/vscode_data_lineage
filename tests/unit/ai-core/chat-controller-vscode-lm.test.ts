/**
 * The chat host's model list and start model with VS Code language models: the live models the
 * picker offers with no entry sorted by name per group, the first displayed entry as the start with no saved pick
 * (owner 2026-12-03, FT-1164), the saved pick winning the start while the API entries and live models stay offered,
 * a stale saved pick deleted, and the provider switch.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ModelPort } from '../../../src/ai/model/modelPort';
import type { LmModelInfo } from '../../../src/ai/providers/vscodeLmTransport';
import type { TurnTokenBudget } from '../../../src/ai/support/tokenBudget';
import { AiSession } from '../../../src/ai/session/session';
import { ChatController } from '../../../src/bridge/chatHandlers';
import { ModelPickStore } from '../../../src/bridge/modelPickStore';
import { NO_MODEL_MESSAGE, type ChatToWebviewMsg } from '../../../src/engine/shared/chatContract';
import { Logger } from '../../../src/utils/log';

const API = { id: 'api', name: 'Api', url: 'https://example.test/v1/', model: 'm', apiType: 'chat-completions', maxInputTokens: 100_000, maxOutputTokens: 4_000 };
const SETTINGS = { discoveryNodeCap: 100, discoveryTokenBudget: 10_000, maxRounds: 5, maxTraceColumns: 50 };

const info = (vendor: string, id: string, maxInputTokens = 8_000): LmModelInfo => ({
  selectionId: `lm:${vendor}/${id}`, id, name: `${vendor} ${id}`, vendor, family: `f-${id}`, version: '1', maxInputTokens, model: {} as never,
});
const LIVE = [info('other', 'a'), info('copilot', 'c', 64_000), info('copilot', 'd')];

function setup(options: { provider?: 'vscode-lm' | 'api-key'; models?: unknown[]; live?: readonly LmModelInfo[]; lastPick?: string; loaded?: boolean } = {}) {
  const frames: ChatToWebviewMsg[] = [];
  const created: Array<{ entryId?: string; budget?: TurnTokenBudget }> = [];
  const memento = new Map<string, unknown>(options.lastPick ? [['picks', { model: options.lastPick, efforts: {} }]] : []);
  const update = vi.fn(async (key: string, value: unknown) => { memento.set(key, value); });
  const lastPick = new ModelPickStore({ get: (key) => memento.get(key), update }, 'picks', () => {});
  const warnings: string[] = [];
  const catalog = options.loaded === false ? undefined : options.live ?? LIVE;
  const controller = new ChatController({
    runtime: { run: vi.fn(async ({ sink }) => { sink.result('ok'); return { outcome: 'ok' as const, modelCalls: 1 }; }), runSuggestions: vi.fn(), resumeGate: vi.fn() },
    getSession: () => new AiSession(),
    modelSources: () => ({ provider: options.provider, models: options.models, secrets: { get: async () => undefined }, lmModel: () => undefined }),
    turnSettings: () => SETTINGS,
    lmCatalog: () => catalog,
    picks: lastPick,
    logger: Logger.create({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'),
    showErrorMessage: vi.fn(),
    showWarningMessage: (message) => { warnings.push(message); },
    runModelCommand: vi.fn(),
    createPort: async (_sources, portOptions) => { created.push(portOptions); return {} as ModelPort; },
  });
  controller.attachView({ post: (msg) => { frames.push(msg); } });
  const state = async () => {
    await controller.receive({ type: 'chat.ready' });
    return frames.filter((frame): frame is Extract<ChatToWebviewMsg, { type: 'chat.state' }> => frame.type === 'chat.state').at(-1)!;
  };
  const turn = async () => {
    await controller.receive({ type: 'chat.send', text: 'hello' });
    await vi.waitFor(() => { expect(frames.some((frame) => frame.type === 'chat.event' && frame.event.type === 'terminal')).toBe(true); });
  };
  return { controller, frames, created, lastPick, memento, update, warnings, state, turn };
}

describe('chat model list with live VS Code models', () => {
  it('lists the live models sorted by name within their group and starts on the first displayed one when nothing was picked before', async () => {
    const { state, turn, created } = setup({ live: [LIVE[0], LIVE[2], LIVE[1]] });
    const shown = await state();
    expect(shown.models.map((model) => model.id)).toEqual(['lm:copilot/c', 'lm:copilot/d', 'lm:other/a']);
    expect(shown.selectedModelId).toBe('lm:copilot/c');
    await turn();
    expect(created[0].entryId).toBe('lm:copilot/c');
  });

  it('lists API entries after the live groups and starts on the first displayed model', async () => {
    const { state } = setup({ models: [API] });
    const shown = await state();
    expect(shown.models.map((model) => model.id)).toEqual(['lm:copilot/c', 'lm:copilot/d', 'lm:other/a', 'api']);
    expect(shown.selectedModelId).toBe('lm:copilot/c');
  });

  it('starts on the first displayed model when no live model is Copilot', async () => {
    const { state } = setup({ live: [LIVE[0]] });
    expect((await state()).selectedModelId).toBe('lm:other/a');
  });

  it('lets the kept last pick decide the start model while the live models stay offered', async () => {
    const { state } = setup({ models: [API], lastPick: 'api' });
    const shown = await state();
    expect(shown.models.map((model) => model.id)).toEqual(['lm:copilot/c', 'lm:copilot/d', 'lm:other/a', 'api']);
    expect(shown.selectedModelId).toBe('api');
  });

  it('keeps the last pick in the store and starts on it later', async () => {
    const first = setup();
    await first.state();
    await first.controller.receive({ type: 'chat.selectModel', modelId: 'lm:other/a' });
    expect(first.lastPick.get().model).toBe('lm:other/a');
    const later = setup({ lastPick: first.lastPick.get().model });
    expect((await later.state()).selectedModelId).toBe('lm:other/a');
  });

  it('deletes a last pick that is no longer offered and falls back to the first displayed model', async () => {
    const { state, lastPick } = setup({ lastPick: 'lm:gone/x' });
    expect((await state()).selectedModelId).toBe('lm:copilot/c');
    expect(lastPick.get()).toEqual({ efforts: {} });
  });

  it('offers an ai.models entry whatever its window: only Copilot subscription models have a lower boundary', async () => {
    const { state, warnings } = setup({ models: [{ ...API, maxInputTokens: 12_078 }] });
    expect((await state()).models.map((model) => model.id)).toContain('api');
    expect(warnings).toEqual([]);
  });

  it('rejects a selection of a model that is not offered', async () => {
    const { controller, update, state } = setup();
    await state();
    await controller.receive({ type: 'chat.selectModel', modelId: 'lm:gone/x' });
    expect(update).not.toHaveBeenCalled();
  });

  it('shows the no-model message when there is no entry and no live model', async () => {
    const { state, turn, frames, created } = setup({ live: [] });
    expect((await state()).selectedModelId).toBe('');
    await turn();
    expect(created).toEqual([]);
    expect(JSON.stringify(frames)).toContain(NO_MODEL_MESSAGE);
  });

  it('shows no live model before the catalog has loaded', async () => {
    const { state, warnings } = setup({ loaded: false });
    const shown = await state();
    expect(shown.models).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('names a vscode-lm entry as invalid and does not offer it', async () => {
    const { state, warnings } = setup({ models: [{ id: 'mine', name: 'Mine', apiType: 'vscode-lm', selector: { family: 'fc' } }] });
    expect((await state()).models.map((model) => model.id)).toEqual(['lm:copilot/c', 'lm:copilot/d', 'lm:other/a']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"mine"');
  });
});

describe('chat model groups', () => {
  it('puts an API entry in the api-key group, Copilot models in copilot and every other vscode.lm vendor in vscode-byok', async () => {
    const { state } = setup({ models: [API] });
    expect((await state()).models.map((m) => [m.id, m.group])).toEqual([
      ['lm:copilot/c', 'copilot'], ['lm:copilot/d', 'copilot'], ['lm:other/a', 'vscode-byok'], ['api', 'api-key'],
    ]);
  });
});

describe('chat live models', () => {
  it('sizes the turn window from the catalog window of a live model and takes the token budget from the settings', async () => {
    const live = setup();
    await live.state();
    await live.turn();
    expect(live.created[0].budget).toMatchObject({
      modelWindowTokens: 64_000,
      discovery: { nodeCap: 100, tokenBudget: 10_000 },
      exploration: { maxRounds: 5, maxTraceColumns: 50 },
    });
  });

  it('disambiguates duplicate live model display names with bracketed ids', async () => {
    const dupA = { ...info('copilot', 'gpt-4o-mini'), name: 'GPT-4o' };
    const dupB = { ...info('copilot', 'gpt-4o-2024'), name: 'GPT-4o' };
    const { state } = setup({ live: [dupA, dupB] });
    const shown = await state();
    expect(shown.models.map((m) => [m.id, m.name])).toEqual([
      ['lm:copilot/gpt-4o-2024', 'GPT-4o [gpt-4o-2024]'],
      ['lm:copilot/gpt-4o-mini', 'GPT-4o [gpt-4o-mini]'],
    ]);
  });

  it('isolates vscode-lm mode and api-key mode via the provider hard switch', async () => {
    const lmMode = setup({ provider: 'vscode-lm', models: [API] });
    const lmState = await lmMode.state();
    expect(lmState.provider).toBe('vscode-lm');
    expect(lmState.models.map((m) => m.id)).toEqual(['lm:copilot/c', 'lm:copilot/d', 'lm:other/a']);

    const apiMode = setup({ provider: 'api-key', models: [API] });
    const apiState = await apiMode.state();
    expect(apiState.provider).toBe('api-key');
    expect(apiState.models.map((m) => m.id)).toEqual(['api']);
  });
});
