/**
 * The thinking-level switch of the chat host: levels offered for a named provider's entry, the
 * level in use (the pick for that model, else the entry's own), the pick kept per model, and the
 * level handed to the port factory. A generic entry has no switch.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ModelPort } from '../../../src/ai/model/modelPort';
import type { ModelPortSources } from '../../../src/ai/providers/modelPortFactory';
import { AiSession } from '../../../src/ai/session/session';
import { ChatController } from '../../../src/bridge/chatHandlers';
import { ModelPickStore } from '../../../src/bridge/modelPickStore';
import type { ChatToWebviewMsg } from '../../../src/engine/shared/chatContract';
import { Logger } from '../../../src/utils/log';

const AZURE = { id: 'az', name: 'Azure', provider: 'azure', model: 'dep', url: 'https://res.openai.azure.com', maxInputTokens: 100_000, maxOutputTokens: 4_000 };
const CLAUDE = { id: 'cl', name: 'Claude', provider: 'anthropic', model: 'claude-x', maxInputTokens: 200_000, maxOutputTokens: 8_000, efforts: ['low', 'high'], effort: 'low' };
const GENERIC = { id: 'gen', name: 'Generic', url: 'https://example.test/v1/', model: 'm', apiType: 'chat-completions', maxInputTokens: 100_000, maxOutputTokens: 4_000, requestBody: { reasoning_effort: 'low' } };

function setup(models: unknown[]) {
  const frames: ChatToWebviewMsg[] = [];
  const sources: ModelPortSources[] = [];
  const memento = new Map<string, unknown>();
  const picks = new ModelPickStore({ get: (key) => memento.get(key), update: async (key, value) => { memento.set(key, value); } }, 'picks', () => {});
  const infoLines: string[] = [];
  const controller = new ChatController({
    runtime: { run: vi.fn(async ({ sink }) => { sink.result('ok'); return { outcome: 'ok' as const, modelCalls: 1 }; }), runSuggestions: vi.fn(), resumeGate: vi.fn() },
    getSession: () => new AiSession(),
    modelSources: () => ({ provider: 'api-key', models, secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} }, lmModel: () => undefined }),
    turnSettings: () => ({ discoveryNodeCap: 100, discoveryTokenBudget: 10_000, maxRounds: 5, maxTraceColumns: 50 }),
    lmCatalog: () => [],
    picks,
    logger: Logger.create({ info: (line: string) => infoLines.push(line), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    runModelCommand: vi.fn(),
    createPort: async (given) => { sources.push(given); return {} as ModelPort; },
  });
  controller.attachView({ post: (msg) => { frames.push(msg); } });
  const state = async () => {
    await controller.receive({ type: 'chat.ready' });
    return frames.filter((frame): frame is Extract<ChatToWebviewMsg, { type: 'chat.state' }> => frame.type === 'chat.state').at(-1)!;
  };
  const turn = async () => {
    const before = frames.length;
    await controller.receive({ type: 'chat.send', text: 'hello' });
    await vi.waitFor(() => { expect(frames.slice(before).some((frame) => frame.type === 'chat.event' && frame.event.type === 'terminal')).toBe(true); });
  };
  return { controller, state, turn, sources, picks, infoLines };
}

const byId = (shown: { models: Array<{ id: string }> }, id: string) => shown.models.find((model) => model.id === id);

describe('thinking level of a named entry', () => {
  it("offers the entry's levels and its own level, the provider's documented levels without efforts, and none for a generic entry", async () => {
    const { state } = setup([AZURE, CLAUDE, GENERIC]);
    const shown = await state();
    expect(byId(shown, 'cl')).toMatchObject({ group: 'anthropic', efforts: ['low', 'high'], effort: 'low' });
    const azure = byId(shown, 'az') as { efforts?: string[]; effort?: string };
    expect(azure.efforts).toEqual(['low', 'medium', 'high']);
    expect(azure.effort).toBeUndefined();
    expect(byId(shown, 'gen')).toEqual({ id: 'gen', name: 'Generic (low)', group: 'api-key' });
  });

  it('keeps the pick per model, shows it, and hands it to the port factory for that model only', async () => {
    const { controller, state, turn, sources, picks, infoLines } = setup([AZURE, CLAUDE]);
    await state();
    await controller.receive({ type: 'chat.selectEffort', modelId: 'cl', effort: 'high' });
    await controller.receive({ type: 'chat.selectEffort', modelId: 'az', effort: 'medium' });
    expect(picks.effortOf('cl')).toBe('high');
    const shown = await state();
    expect(byId(shown, 'cl')).toMatchObject({ effort: 'high' });
    expect(byId(shown, 'az')).toMatchObject({ effort: 'medium' });
    await controller.receive({ type: 'chat.selectModel', modelId: 'cl' });
    await turn();
    expect(sources[0].effort?.('cl')).toBe('high');
    expect(infoLines.some((line) => line.includes('thinking level changed default -> high'))).toBe(true);
  });

  it('rejects a level the model does not offer and a generic entry', async () => {
    const { controller, state, picks } = setup([CLAUDE, GENERIC]);
    await state();
    await controller.receive({ type: 'chat.selectEffort', modelId: 'cl', effort: 'max' });
    await controller.receive({ type: 'chat.selectEffort', modelId: 'gen', effort: 'low' });
    expect(picks.effortOf('cl')).toBeUndefined();
    expect(picks.effortOf('gen')).toBeUndefined();
  });

  it('forgets the level of a model that is no longer offered', async () => {
    const first = setup([CLAUDE]);
    await first.state();
    await first.controller.receive({ type: 'chat.selectEffort', modelId: 'cl', effort: 'high' });
    const store = first.picks;
    store.prune([{ id: 'other' }], false);
    expect(store.effortOf('cl')).toBeUndefined();
  });
});
