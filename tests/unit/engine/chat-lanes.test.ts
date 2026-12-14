/**
 * Optional chat lanes: a host that registers none offers only the API-key providers, no lane
 * group, heading or model command; a host that registers the VS Code language-model and ChatGPT
 * lanes gets their groups, headings, commands and sign-in entries. The turn's budget carries the
 * host's setting names to the port.
 */
import { describe, expect, it, vi } from 'vitest';
import { ChatController, type ChatHostDeps } from '../../../src/bridge/chatHandlers';
import { ModelPickStore } from '../../../src/bridge/modelPickStore';
import { chatgptLane } from '../../../src/ai/providers/chatgptLane';
import { parseModelEntries } from '../../../src/ai/providers/modelEntries';
import type { ModelLane } from '../../../src/ai/providers/modelLanes';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { BASE_MODEL_GROUPS, type ChatToWebviewMsg } from '../../../src/engine/shared/chatContract';
import { vscodeLmLane } from '../../../src/host-vscode/vscodeLmLane';
import type { LmModelInfo } from '../../../src/host-vscode/vscodeLmTransport';
import { readTurnSettings } from '../../../src/configCore';
import { shippedTurnBudget } from '../../harness/turnBudget';

const entry = (extra: object) => ({ id: 'e', name: 'E', provider: 'openai', model: 'm', maxInputTokens: 100_000, maxOutputTokens: 8_000, ...extra });
const live = { selectionId: 'lm:copilot/m1', id: 'm1', name: 'Model One', vendor: 'copilot', family: 'f', version: '1', maxInputTokens: 1000, model: {} } as unknown as LmModelInfo;

/** The lanes the VS Code host registers. */
const vscodeLanes = (): ModelLane[] => [vscodeLmLane(() => [live]), chatgptLane(async () => 'token')];

async function host(opts: { lanes?: ModelLane[]; models?: unknown[]; provider?: string }) {
  const posted: ChatToWebviewMsg[] = [];
  const runModelCommand = vi.fn(async (_command: string) => undefined);
  const memento = new Map<string, unknown>();
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const session = { getDiscoveryTranscript: () => [], phase: { kind: 'idle' }, previewOfferAvailable: () => false, smOfferAvailable: () => false };
  const controller = new ChatController({
    getSession: () => session,
    modelSources: () => ({ provider: opts.provider ?? 'api-key', environment: 'node', ...(opts.lanes && { lanes: opts.lanes }), models: opts.models, secrets: {} }),
    picks: new ModelPickStore({ get: (key) => memento.get(key), update: async (key, value) => void memento.set(key, value) }, 'k', () => undefined),
    runModelCommand,
    logger,
    notifier: { info: () => undefined, warning: () => undefined, error: () => undefined },
  } as unknown as ChatHostDeps);
  controller.attachView({ post: (msg) => posted.push(msg) });
  await controller.receive({ type: 'chat.ready' });
  const state = posted.find((msg) => msg.type === 'chat.state');
  if (state?.type !== 'chat.state') throw new Error('no chat.state frame');
  return { state, controller, runModelCommand };
}

describe('a host with the base lanes only', () => {
  const openai = entry({ id: 'k', provider: 'openai' });

  it('offers only the base groups and no live-model mode', async () => {
    const { state } = await host({ models: [openai] });
    expect(state.groups.map(({ id }) => id)).toEqual(BASE_MODEL_GROUPS.map(({ id }) => id));
    expect(state.groups.some(({ manage }) => manage)).toBe(false);
    expect(state.live).toBeUndefined();
    expect(state.models).toEqual([{ id: 'k', name: 'E (100K input)', group: 'openai' }]);
  });

  it('rejects a model command it did not declare and runs the base ones', async () => {
    const { controller, runModelCommand } = await host({ models: [openai] });
    for (const command of ['manage-vscode', 'workbench-action']) await controller.receive({ type: 'chat.modelCommand', command });
    expect(runModelCommand).not.toHaveBeenCalled();
    for (const command of ['add', 'manage']) await controller.receive({ type: 'chat.modelCommand', command });
    expect(runModelCommand.mock.calls.map(([command]) => command)).toEqual(['add', 'manage']);
  });

  it('does not offer an entry that signs in to an account no lane registers', async () => {
    const read = parseModelEntries([entry({ auth: 'sign-in' })]);
    expect(read.entries).toEqual([]);
    expect(read.invalid.flatMap((item) => item.issues)).toEqual([expect.stringContaining('requires an API key')]);
    const { state } = await host({ models: [entry({ auth: 'sign-in' })] });
    expect(state.models).toEqual([]);
  });

  it('refuses a live selection and a sign-in entry at the port', async () => {
    const budget = shippedTurnBudget(1000);
    const sources = { provider: 'api-key', environment: 'node' as const, models: [entry({ auth: 'sign-in' })], secrets: { get: vi.fn() } };
    await expect(createConfiguredModelPort(sources, { entryId: 'lm:copilot/m1', budget })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(createConfiguredModelPort(sources, { entryId: 'e', budget })).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('a host that registers the VS Code lanes', () => {
  it('lists the lanes\' groups in order, each with its heading and manage row', async () => {
    const { state } = await host({ lanes: vscodeLanes(), models: [] });
    expect(state.groups.map(({ id }) => id)).toEqual(['copilot', 'vscode-byok', 'azure', 'chatgpt', 'openai', 'anthropic', 'api-key']);
    expect(state.groups.find(({ id }) => id === 'chatgpt')).toMatchObject({ heading: 'ChatGPT' });
    expect(state.groups.find(({ id }) => id === 'copilot')).toMatchObject({ heading: 'GitHub Copilot', manage: { command: 'manage-vscode' } });
  });

  it('offers the live models, in place of the entries, while the lane\'s mode is active', async () => {
    const { state } = await host({ lanes: vscodeLanes(), provider: 'vscode-lm', models: [entry({ provider: 'anthropic' })] });
    expect(state.live).toMatchObject({ label: 'VS Code LM' });
    expect(state.models).toEqual([{ id: 'lm:copilot/m1', name: 'Model One (1K input)', group: 'copilot' }]);
  });

  it('runs the declared manage command', async () => {
    const { controller, runModelCommand } = await host({ lanes: vscodeLanes(), models: [] });
    await controller.receive({ type: 'chat.modelCommand', command: 'manage-vscode' });
    expect(runModelCommand).toHaveBeenCalledExactlyOnceWith('manage-vscode');
  });

  it('offers a signed-in OpenAI entry under the ChatGPT group', async () => {
    const { state } = await host({ lanes: vscodeLanes(), models: [entry({ auth: 'sign-in' })] });
    expect(state.models).toEqual([{ id: 'e', name: 'E (100K input)', group: 'chatgpt' }]);
  });

  it('builds the port of a signed-in entry on the lane\'s token', async () => {
    const port = await createConfiguredModelPort(
      { provider: 'api-key', environment: 'node', lanes: vscodeLanes(), models: [entry({ auth: 'sign-in' })], secrets: { get: vi.fn() } },
      { entryId: 'e', budget: shippedTurnBudget(1000) },
    );
    expect(port.identity).toMatchObject({ id: 'e', vendor: 'openai', version: 'ChatOpenAI/responses/sign-in' });
  });
});

describe('the budget a turn hands its port', () => {
  const turnBudget = async (settingName?: (key: string) => string) => {
    const budgets: { settingName: (key: string) => string }[] = [];
    const memento = new Map<string, unknown>();
    const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, forTurn: () => logger };
    const session = { getDiscoveryTranscript: () => [], phase: { kind: 'idle' }, previewOfferAvailable: () => false, smOfferAvailable: () => false, id: 's' };
    const controller = new ChatController({
      getSession: () => session,
      modelSources: () => ({ provider: 'api-key', environment: 'node', models: [entry({})], secrets: {} }),
      picks: new ModelPickStore({ get: (key) => memento.get(key), update: async (key, value) => void memento.set(key, value) }, 'k', () => undefined),
      turnSettings: () => readTurnSettings({ get: () => undefined }),
      ...(settingName && { settingName }),
      createPort: async (_sources: unknown, options: { budget: { settingName: (key: string) => string } }) => {
        budgets.push(options.budget);
        throw new Error('stop after the port');
      },
      runtime: {},
      logger,
      notifier: { info: () => undefined, warning: () => undefined, error: () => undefined },
    } as unknown as ChatHostDeps);
    controller.attachView({ post: () => undefined });
    await controller.receive({ type: 'chat.ready' });
    await controller.receive({ type: 'chat.send', text: 'hello' });
    await vi.waitFor(() => expect(budgets).toHaveLength(1));
    return budgets[0]!;
  };

  it('names settings through the host\'s settingName', async () => {
    expect((await turnBudget((key) => `X.${key}`)).settingName('ai.maxRounds')).toBe('X.ai.maxRounds');
  });

  it('names the bare key when the host supplies none', async () => {
    expect((await turnBudget()).settingName('ai.maxRounds')).toBe('ai.maxRounds');
  });
});
