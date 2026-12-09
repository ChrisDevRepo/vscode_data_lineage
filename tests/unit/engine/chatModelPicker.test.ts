/**
 * The chat model picker's names: a known thinking level and input capacity follow the display
 * name in brackets; an unknown value is left out.
 */
import { describe, expect, it } from 'vitest';
import { ChatController, formatInputCapacity, type ChatHostDeps } from '../../../src/bridge/chatHandlers';
import { ModelPickStore } from '../../../src/bridge/modelPickStore';
import type { LmModelInfo } from '../../../src/ai/providers/vscodeLmTransport';
import type { ChatToWebviewMsg } from '../../../src/engine/shared/chatContract';

const base = { maxOutputTokens: 8_000 };
const named = (extra: object) => ({ id: 'son', name: 'Sonnet', provider: 'anthropic', model: 'claude-sonnet', maxInputTokens: 200_000, ...base, ...extra });
const generic = (extra: object) => ({ id: 'gen', name: 'Local', url: 'https://llm.example/v1/', apiType: 'chat-completions', model: 'm', maxInputTokens: 128_000, ...base, ...extra });
const live = (extra: Partial<LmModelInfo>): LmModelInfo => ({
  selectionId: 'lm:copilot/m1', id: 'm1', name: 'Model One', vendor: 'copilot', family: 'f', version: '1', maxInputTokens: 921_790, model: {} as LmModelInfo['model'], ...extra,
});

/** The picker list the host sends for `models` (api-key mode) or `catalog` (vscode-lm mode). */
async function picker(opts: { models?: unknown[]; catalog?: LmModelInfo[]; efforts?: Record<string, string> }) {
  const posted: ChatToWebviewMsg[] = [];
  const memento = new Map<string, unknown>([['k', { efforts: opts.efforts }]]);
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const session = { getDiscoveryTranscript: () => [], phase: { kind: 'idle' }, previewOfferAvailable: () => false, smOfferAvailable: () => false };
  const controller = new ChatController({
    getSession: () => session,
    modelSources: () => ({ provider: opts.catalog ? 'vscode-lm' : 'api-key', models: opts.models, secrets: {} }),
    lmCatalog: () => opts.catalog,
    picks: new ModelPickStore({ get: (key) => memento.get(key), update: async (key, value) => void memento.set(key, value) }, 'k', () => undefined),
    logger,
    notifier: { info: () => undefined, warning: () => undefined, error: () => undefined },
  } as unknown as ChatHostDeps);
  controller.attachView({ post: (msg) => posted.push(msg) });
  await controller.receive({ type: 'chat.ready' });
  const state = posted.find((msg) => msg.type === 'chat.state');
  if (state?.type !== 'chat.state') throw new Error('no chat.state frame');
  return state.models.map(({ id, name }) => ({ id, name }));
}

describe('input capacity text', () => {
  it.each([
    [921_790, '922K'], [1_000_000, '1M'], [200_000, '200K'], [128_000, '128K'], [999_600, '1M'], [1_500_000, '1.5M'], [8_000, '8K'], [500, '500'], [4_096, '4.1K'],
  ])('writes %d as %s', (tokens, text) => {
    expect(formatInputCapacity(tokens)).toBe(text);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('leaves %s out as unknown', (tokens) => {
    expect(formatInputCapacity(tokens)).toBeUndefined();
  });
});

describe('picker names', () => {
  it('shows a named entry\'s selected level and its input capacity', async () => {
    expect(await picker({ models: [named({ effort: 'medium' })] })).toEqual([{ id: 'son', name: 'Sonnet (Medium · 200K input)' }]);
  });

  it('follows the level the user picked on the entry', async () => {
    expect(await picker({ models: [named({ effort: 'medium' })], efforts: { son: 'high' } })).toEqual([{ id: 'son', name: 'Sonnet (High · 200K input)' }]);
  });

  it('shows no level for a named entry that has none selected', async () => {
    expect(await picker({ models: [named({})] })).toEqual([{ id: 'son', name: 'Sonnet (200K input)' }]);
  });

  it('shows the effort a direct endpoint documents in requestBody', async () => {
    expect(await picker({ models: [generic({ requestBody: { reasoning_effort: 'high' } })] })).toEqual([{ id: 'gen', name: 'Local (High · 128K input)' }]);
  });

  it('shows only the capacity of a direct endpoint whose requestBody sets no effort', async () => {
    expect(await picker({ models: [generic({ requestBody: { temperature: 1 } })] })).toEqual([{ id: 'gen', name: 'Local (128K input)' }]);
  });

  it('shows a Copilot or BYOK model\'s maxInputTokens as input capacity and never a level', async () => {
    const names = await picker({ catalog: [live({}), live({ selectionId: 'lm:byok/b1', id: 'b1', name: 'Mine', vendor: 'byok', maxInputTokens: 1_000_000 })] });
    expect(names).toEqual([{ id: 'lm:copilot/m1', name: 'Model One (922K input)' }, { id: 'lm:byok/b1', name: 'Mine (1M input)' }]);
  });

  it('leaves a model with no reported window as its plain name, without empty brackets', async () => {
    expect(await picker({ catalog: [live({ maxInputTokens: 0 })] })).toEqual([{ id: 'lm:copilot/m1', name: 'Model One' }]);
  });

  it('tells models of the same display name apart before the brackets', async () => {
    const names = await picker({ catalog: [live({}), live({ selectionId: 'lm:copilot/m2', id: 'm2', maxInputTokens: 200_000 })] });
    expect(names.map(({ name }) => name)).toEqual(['Model One [m1] (922K input)', 'Model One [m2] (200K input)']);
    const entries = await picker({ models: [named({ id: 'a', effort: 'low' }), named({ id: 'b', effort: 'low' })] });
    expect(entries.map(({ name }) => name)).toEqual(['Sonnet [a] (Low · 200K input)', 'Sonnet [b] (Low · 200K input)']);
  });

  it('keeps the list order when a pick changes the bracket', async () => {
    const models = [named({ id: 'a', name: 'Alpha', effort: 'low' }), named({ id: 'b', name: 'Alpha (j)', effort: 'low' })];
    const names = async (efforts?: Record<string, string>) => (await picker({ models, efforts })).map(({ id }) => id);
    expect(await names({ a: 'high' })).toEqual(['a', 'b']);
    expect(await names()).toEqual(['a', 'b']);
  });
});
