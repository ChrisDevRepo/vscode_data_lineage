/**
 * Optional chat lanes: a host that registers none offers only the API-key providers, no lane
 * group, heading or model command. A host that registers the VS Code language-model lane gets
 * its groups and command. The turn's budget carries the host's setting names to the port.
 */
import { describe, expect, it, vi } from 'vitest';
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { ChatController, type ChatHostDeps } from '../../../src/bridge/chatHandlers';
import type { ModelLane } from '../../../src/ai/providers/modelLanes';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { BASE_MODEL_GROUPS, type HostToChatMsg } from '../../../src/engine/shared/chatContract';
import { vscodeLmLane } from '../../../src/host-vscode/vscodeLmLane';
import { vendorOfSelection, type LmModelInfo } from '../../../src/host-vscode/vscodeLmTransport';
import { readTurnSettings } from '../../../src/configCore';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { scriptedChat } from '../ai-core/helpers/scriptedChat';

const entry = (extra: object) => ({ id: 'e', name: 'E', provider: 'openai', requestBody: { model: 'm' }, ...extra });
const live = { selectionId: 'lm:copilot/m1', id: 'm1', name: 'Model One', vendor: 'copilot', family: 'f', version: '1', maxInputTokens: 1000, model: {} } as unknown as LmModelInfo;

/** The lanes the VS Code host registers. */
const vscodeLanes = (): ModelLane[] => [vscodeLmLane(() => [live])];

async function host(opts: { lanes?: ModelLane[]; models?: unknown[]; provider?: string; readOnly?: boolean }) {
  const posted: HostToChatMsg[] = [];
  const runModelCommand = vi.fn(async (_command: string) => undefined);
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const session = { getDiscoveryTranscript: () => [], phase: { kind: 'idle' }, previewOfferAvailable: () => false, smOfferAvailable: () => false };
  const controller = new ChatController({
    getSession: () => session,
    modelSources: () => ({ provider: opts.provider ?? 'api-key', environment: 'node', ...(opts.lanes && { lanes: opts.lanes }), models: opts.models, secrets: {} }),
    ...(!opts.readOnly && { runModelCommand }),
    logger,
    notifier: { info: () => undefined, warning: () => undefined, error: () => undefined },
  } as unknown as ChatHostDeps);
  controller.attachView({ post: (msg) => posted.push(msg) });
  await controller.receive({ type: 'chat.ready' });
  const state = posted.find((msg) => msg.type === 'chat.state');
  if (state?.type !== 'chat.state') throw new Error('no chat.state frame');
  return { state, controller, runModelCommand, posted };
}

describe('a host with the base lanes only', () => {
  const openai = entry({ id: 'k', provider: 'openai' });

  it.each([
    { readOnly: false, models: [openai], offered: ['k'] },
    { readOnly: true, models: [openai], offered: ['k'] },
    { readOnly: true, models: [openai, entry({ id: 'b', name: 'B' })], offered: ['b', 'k'] },
  ])('offers only base groups without storage (read-only=$readOnly, offered=$offered)', async ({ readOnly, models, offered }) => {
    const { state, controller, posted } = await host({ models, readOnly });
    expect(state.groups.map(({ id }) => id)).toEqual(BASE_MODEL_GROUPS.map(({ id }) => id));
    expect(state.groups.some(({ manage }) => manage)).toBe(false);
    expect(state.live).toBeUndefined();
    expect(state.models.map(({ id }) => id)).toEqual(offered);
    expect(state.models.find(({ id }) => id === 'k')).toEqual({ id: 'k', name: 'E', group: 'openai' });
    expect(state.readOnlyCatalog === true).toBe(readOnly);
    expect(state.selectedModelId).toBe(offered[0]);
    await controller.receive({ type: 'chat.selectModel', modelId: 'unknown' });
    expect(posted.filter(msg => msg.type === 'chat.state')).toEqual([state]);
    await controller.receive({ type: 'chat.selectModel', modelId: 'k' });
    expect(posted.at(-1)).toMatchObject({ type: 'chat.state', selectedModelId: 'k' });
    controller.refresh();
    expect(posted.at(-1)).toMatchObject({ type: 'chat.state', selectedModelId: 'k' });
  });

  it('rejects a model command it did not declare and runs the base ones', async () => {
    const { controller, runModelCommand } = await host({ models: [openai] });
    for (const command of ['manage-vscode', 'workbench-action']) await controller.receive({ type: 'chat.modelCommand', command });
    expect(runModelCommand).not.toHaveBeenCalled();
    for (const command of ['add', 'manage']) await controller.receive({ type: 'chat.modelCommand', command });
    expect(runModelCommand.mock.calls.map(([command]) => command)).toEqual(['add', 'manage']);
  });

  it('omits model entries with unsupported settings', async () => {
    const { state } = await host({ lanes: vscodeLanes(), models: [entry({ auth: 'sign-in' })] });
    expect(state.models).toEqual([]);
  });

  it('resolves a live selection only when the host registers its lane', async () => {
    const identity = { id: 'm1', name: 'Model One', vendor: 'custom', family: 'f', version: '1' };
    const response = new AIMessageChunk({ content: 'Ready.', response_metadata: { finish_reason: 'stop' } });
    const chat = scriptedChat([response], identity);
    const entryId = 'lm:custom/m1';
    const lane: ModelLane = {
      id: 'custom', groups: [{ id: 'private-models', heading: 'Private models', order: 10 }],
      live: {
        catalog: () => [{ ...identity, selectionId: entryId, maxInputTokens: 1000 }],
        group: () => 'private-models',
        chat: (id) => id === entryId ? { ...chat, wire: { lane: lane.id } } : undefined,
        label: 'Private models', emptyNotice: 'No private models are available.',
      },
    };
    const wireLog = vi.fn();
    const options = { entryId, budget: shippedTurnBudget(1000), wireLog };
    await expect(createConfiguredModelPort({ provider: 'api-key', environment: 'node', models: [openai] }, options))
      .rejects.toMatchObject({ code: 'invalid_request' });

    const port = await createConfiguredModelPort({ provider: lane.id, environment: 'browser', lanes: [lane] }, options);
    expect(port.identity).toEqual(identity);
    const { state } = await host({ lanes: [lane], provider: lane.id });
    expect(state.models).toEqual([{ id: entryId, name: 'Model One (1K input)', group: 'private-models' }]);
    await port.generateToolTurn({ messages: [new HumanMessage('Hello')], tools: [], toolChoice: 'none', phase: 'test' });
    expect(wireLog).toHaveBeenCalledWith(expect.objectContaining({ type: 'wire-request', lane: 'custom' }));
  });
});

describe('a host that registers the VS Code lanes', () => {
  it('lists the lanes\' groups in order, each with its heading and manage row', async () => {
    const { state } = await host({ lanes: vscodeLanes(), models: [] });
    expect(state.groups.map(({ id }) => id)).toEqual(['copilot', 'vscode-byok', 'azure', 'openai', 'anthropic', 'api-key']);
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

  it('parses only well-formed live selection ids and ignores inactive invalid ai.models', async () => {
    expect(vendorOfSelection('lm:copilot/gpt-4o')).toBe('copilot');
    expect(vendorOfSelection('lm:copilot')).toBe('');
    expect(vendorOfSelection('copilot/gpt-4o')).toBe('');
    await expect(createConfiguredModelPort(
      { provider: 'vscode-lm', environment: 'node', lanes: vscodeLanes(), models: [{ id: 'bad', auth: 'sign-in' }], readOnlyCatalog: false },
      { entryId: 'bad', budget: shippedTurnBudget(1000) },
    )).rejects.toMatchObject({ code: 'invalid_request', message: expect.not.stringContaining('ai.models') });
  });
});

describe('the budget a turn hands its port', () => {
  const turnBudget = async (settingName?: (key: string) => string) => {
    const budgets: { settingName: (key: string) => string }[] = [];
    const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, forTurn: () => logger };
    const session = { getDiscoveryTranscript: () => [], phase: { kind: 'idle' }, previewOfferAvailable: () => false, smOfferAvailable: () => false, id: 's' };
    const controller = new ChatController({
      getSession: () => session,
      modelSources: () => ({ provider: 'api-key', environment: 'node', models: [entry({})], secrets: {} }),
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
