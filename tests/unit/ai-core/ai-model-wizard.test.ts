/**
 * The Add / Edit AI Model wizard: the lanes, step numbering, what each lane asks, sign-in, and the
 * saved key Edit keeps or deletes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAiModelCommands } from '../../../src/host/aiModelCommands';
import { ModelSignIn } from '../../../src/host/modelSignIn';
import { Logger } from '../../../src/utils/log';

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  models: [] as unknown[],
  inputs: [] as Array<(options: { value?: string; password?: boolean; prompt?: string }) => string | undefined>,
  picks: [] as Array<(items: Array<Record<string, unknown>>) => Record<string, unknown> | undefined>,
  steps: [] as string[],
  getSession: vi.fn(),
  errors: [] as string[],
  port: undefined as undefined | { completeText: () => Promise<unknown> },
}));

vi.mock('../../../src/host/wizardSteps', async (importActual) => ({
  ...(await importActual<typeof import('../../../src/host/wizardSteps')>()),
  wizardPrompts: () => ({
    askInput: async (options: { step: number; totalSteps?: number; value?: string; password?: boolean; prompt?: string }) => {
      host.steps.push(`${options.step}/${options.totalSteps}`);
      return host.inputs.length > 0 ? host.inputs.shift()!(options) : options.value;
    },
    askPick: async (options: { step?: number; totalSteps?: number; items: Array<Record<string, unknown>> }) => {
      if (options.step !== undefined) host.steps.push(`${options.step}/${options.totalSteps}`);
      return host.picks.shift()!(options.items);
    },
  }),
}));

vi.mock('../../../src/ai/providers/modelPortFactory', async (importActual) => {
  const actual = await importActual<typeof import('../../../src/ai/providers/modelPortFactory')>();
  return { ...actual, createConfiguredModelPort: (...args: Parameters<typeof actual.createConfiguredModelPort>) => (host.port ? Promise.resolve(host.port) : actual.createConfiguredModelPort(...args)) };
});

vi.mock('vscode', async (importActual) => ({
  ...(await importActual<object>()),
  commands: { registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => { host.handlers.set(id, handler); return { dispose: () => {} }; }, executeCommand: vi.fn() },
  authentication: { getSession: host.getSession },
  window: {
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: (message: string) => { host.errors.push(message); },
    withProgress: async (_options: unknown, task: (progress: unknown, token: { isCancellationRequested: boolean; onCancellationRequested: () => { dispose: () => void } }) => unknown) =>
      task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
  },
  workspace: { getConfiguration: () => ({ get: (key?: string) => (key === 'models' ? host.models : undefined), update: async (_key: string, value: unknown[]) => { host.models = value; } }) },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
}));

function register() {
  const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };
  const context = { secrets };
  registerAiModelCommands(context as never, Logger.create({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'));
  return { secrets, run: (command: string, ...args: unknown[]) => host.handlers.get(command)!(...args) };
}

beforeEach(() => {
  host.models = [];
  host.inputs = [];
  host.picks = [];
  host.steps = [];
  host.errors = [];
  host.port = undefined;
  host.getSession.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The connection test is a plain request: one JSON body, not a stream. */
const ok = () => new Response(
  JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);

const keep = ({ value }: { value?: string }) => value;
const lane = (id: string) => (items: Array<Record<string, unknown>>) => items.find((item) => item.lane === id);
const choose = (key: string, value: string) => (items: Array<Record<string, unknown>>) => items.find((item) => item[key] === value);
const passingPort = () => ({ completeText: vi.fn(async () => ({})) });

describe('Add AI Model', () => {
  it('Other OpenAI-compatible asks the lane, then URL, model, key, name, wire format and both limits (1/7..7/7) and fills nothing', async () => {
    const { secrets, run } = register();
    vi.stubGlobal('fetch', vi.fn(async () => ok()));
    host.picks = [lane('openai-compatible'), choose('apiType', 'chat-completions')];
    host.inputs = [() => 'https://api.example.com/v1', () => 'some-model', () => 'dummy-key', keep, () => '200000', () => '32000'];
    expect(await run('dataLineageViz.addAiModel')).toBe('some-model');
    expect(host.steps).toEqual(['1/7', '2/7', '3/7', '4/7', '5/7', '6/7', '7/7']);
    expect(host.models).toEqual([{ id: 'some-model', name: 'some-model', url: 'https://api.example.com/v1', model: 'some-model', apiType: 'chat-completions', maxInputTokens: 200000, maxOutputTokens: 32000 }]);
    expect(secrets.store).toHaveBeenCalledWith('dataLineageViz.ai.apiKey.some-model', 'dummy-key');
  });

  it('Anthropic asks the lane, then key, model from the provider list and name (1/3..3/3), writing the limits of the listing', async () => {
    const { secrets, run } = register();
    const listing = { data: [{ id: 'claude-x', display_name: 'Claude X', max_input_tokens: 200000, max_tokens: 64000 }], has_more: false };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(listing)));
    host.port = passingPort();
    host.picks = [lane('anthropic'), choose('label', 'Claude X')];
    host.inputs = [() => 'sk-ant-test', keep];
    expect(await run('dataLineageViz.addAiModel')).toBe('claude-x');
    expect(host.steps).toEqual(['1/3', '2/3', '3/3']);
    expect(host.models).toEqual([{ id: 'claude-x', name: 'Claude X', provider: 'anthropic', model: 'claude-x', maxInputTokens: 200000, maxOutputTokens: 64000 }]);
    expect(secrets.store).toHaveBeenCalledWith('dataLineageViz.ai.apiKey.claude-x', 'sk-ant-test');
  });

  it('Azure AI Foundry asks for an API key, then the deployment name', async () => {
    const { secrets, run } = register();
    host.port = passingPort();
    host.picks = [lane('azure')];
    host.inputs = [() => 'https://res.openai.azure.com', ({ password }) => {
      expect(password).toBe(true);
      return 'dummy-key';
    }, () => 'my-deployment', keep, () => '128000', () => '16000'];
    expect(await run('dataLineageViz.addAiModel')).toBe('my-deployment');
    expect(host.getSession).not.toHaveBeenCalled();
    expect(host.models).toEqual([{ id: 'my-deployment', name: 'my-deployment', provider: 'azure', model: 'my-deployment', url: 'https://res.openai.azure.com', maxInputTokens: 128000, maxOutputTokens: 16000 }]);
    expect(secrets.store).toHaveBeenCalledWith('dataLineageViz.ai.apiKey.my-deployment', 'dummy-key');
  });

  it('a failed sign-in is reported and returns to the connection choice, saving nothing', async () => {
    const { run } = register();
    vi.spyOn(ModelSignIn.prototype, 'signIn').mockRejectedValue(new Error('User did not consent'));
    host.picks = [lane('openai'), choose('auth', 'sign-in'), () => undefined];
    expect(await run('dataLineageViz.addAiModel')).toBeUndefined();
    expect(host.errors).toEqual(['User did not consent']);
    expect(host.models).toEqual([]);
  });

  it('a failed connection test shows the provider error with secrets removed, with no endpoint hint added', async () => {
    const { run } = register();
    host.port = { completeText: async () => { throw new Error('Request failed: Bearer abc123def456 was refused'); } };
    host.picks = [lane('openai-compatible'), choose('apiType', 'chat-completions')];
    host.inputs = [() => 'https://api.example.com/v1', () => 'some-model', () => 'dummy-key', keep, () => '200000', () => '32000'];
    expect(await run('dataLineageViz.addAiModel')).toBeUndefined();
    expect(host.errors).toEqual(['Request failed: Bearer ‹redacted› was refused']);
  });

  it('a model list that fails leaves the user to type the model name', async () => {
    const { run } = register();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: 'invalid x-api-key' } }, { status: 401 })));
    host.port = passingPort();
    host.picks = [lane('anthropic')];
    host.inputs = [() => 'bad-key', () => 'claude-typed', keep, () => '200000', () => '64000'];
    expect(await run('dataLineageViz.addAiModel')).toBe('claude-typed');
    expect(host.models[0]).toMatchObject({ provider: 'anthropic', model: 'claude-typed', maxInputTokens: 200000, maxOutputTokens: 64000 });
  });
});

describe('Edit AI Model', () => {
  const saved = { id: 'm1', name: 'M1', url: 'https://old.example.com/v1', model: 'm', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100 };

  it('asks URL, model and name only (1/3..3/3) and keeps the saved key when the URL is unchanged', async () => {
    const { secrets, run } = register();
    host.models = [saved];
    secrets.get.mockResolvedValue('saved-key');
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    host.inputs = [keep, keep, keep];
    expect(await run('dataLineageViz.editAiModel', 'm1')).toBe('m1');
    expect(host.steps).toEqual(['1/3', '2/3', '3/3']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(secrets.store).not.toHaveBeenCalled();
    expect(secrets.delete).not.toHaveBeenCalled();
  });

  it('clears the saved key and sends it to no host when the base URL changes', async () => {
    const { secrets, run } = register();
    host.models = [saved];
    secrets.get.mockResolvedValue('saved-key');
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    host.inputs = [() => 'https://new.example.com/v1', keep, keep];
    expect(await run('dataLineageViz.editAiModel', 'm1')).toBe('m1');
    expect(host.steps).toEqual(['1/3', '2/3', '3/3']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(secrets.delete).toHaveBeenCalledWith('dataLineageViz.ai.apiKey.m1');
    expect(secrets.store).not.toHaveBeenCalled();
    expect((host.models as Array<{ url: string }>)[0].url).toBe('https://new.example.com/v1');
  });
});

describe('Edit AI Model of a named provider', () => {
  const claude = { id: 'cl', name: 'Claude', provider: 'anthropic', model: 'claude-a', maxInputTokens: 200000, maxOutputTokens: 64000, efforts: ['low', 'high'], effort: 'high' };

  it('drops the levels and asks the limits again when the model changes, and keeps them when it does not', async () => {
    const { secrets, run } = register();
    secrets.get.mockResolvedValue('saved-key');
    host.port = passingPort();
    host.models = [claude];
    host.inputs = [keep, keep];
    expect(await run('dataLineageViz.editAiModel', 'cl')).toBe('cl');
    expect(host.models).toEqual([claude]);
    host.inputs = [() => 'claude-unknown-b', keep, () => '100000', () => '8000'];
    expect(await run('dataLineageViz.editAiModel', 'cl')).toBe('cl');
    expect(host.models).toEqual([{ id: 'cl', name: 'Claude', provider: 'anthropic', model: 'claude-unknown-b', maxInputTokens: 100000, maxOutputTokens: 8000 }]);
  });
});

describe('Remove AI Model', () => {
  const chatgpt = (id: string) => ({ id, name: id, provider: 'openai', model: 'gpt-x', auth: 'sign-in', maxInputTokens: 1000, maxOutputTokens: 100 });
  const session = JSON.stringify({ hostId: 'urn:uuid:h', clientId: 'oaiapp_x', accessToken: 'a', refreshToken: 'r', expiresAt: 1 });

  it('signs ChatGPT out, keeping the install ids, when the last entry that signs in with it is removed', async () => {
    const { secrets, run } = register();
    host.models = [chatgpt('one')];
    secrets.get.mockResolvedValue(session);
    await run('dataLineageViz.removeAiModel', 'one');
    expect(host.models).toEqual([]);
    expect(secrets.store).toHaveBeenCalledExactlyOnceWith('dataLineageViz.ai.chatgpt.session', JSON.stringify({ hostId: 'urn:uuid:h', clientId: 'oaiapp_x' }));
  });

  it('keeps the ChatGPT sign-in while another entry still uses it, and for an entry with a key', async () => {
    const { secrets, run } = register();
    host.models = [chatgpt('one'), chatgpt('two'), { ...chatgpt('keyed'), auth: undefined }];
    secrets.get.mockResolvedValue(session);
    await run('dataLineageViz.removeAiModel', 'one');
    await run('dataLineageViz.removeAiModel', 'keyed');
    expect(secrets.store).not.toHaveBeenCalled();
  });
});
