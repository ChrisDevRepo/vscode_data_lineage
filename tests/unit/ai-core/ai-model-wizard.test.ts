/** The Add / Edit AI Model wizard: step numbering, the preset fields Add writes, and the saved key Edit keeps or deletes. */
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAiModelCommands } from '../../../src/host/aiModelCommands';
import { Logger } from '../../../src/utils/log';

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  models: [] as unknown[],
  inputs: [] as Array<(options: { value?: string; password?: boolean }) => string | undefined>,
  steps: [] as string[],
}));

vi.mock('../../../src/host/wizardSteps', async (importActual) => ({
  ...(await importActual<typeof import('../../../src/host/wizardSteps')>()),
  wizardPrompts: (_title: string, fallbackTotal?: number) => ({
    askInput: async (options: { step: number; totalSteps?: number; value?: string; password?: boolean }) => {
      host.steps.push(`${options.step}/${options.totalSteps ?? fallbackTotal}`);
      return host.inputs.length > 0 ? host.inputs.shift()!(options) : options.value;
    },
  }),
}));

vi.mock('vscode', async (importActual) => ({
  ...(await importActual<object>()),
  commands: { registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => { host.handlers.set(id, handler); return { dispose: () => {} }; }, executeCommand: vi.fn() },
  window: {
    showInformationMessage: vi.fn(),
    withProgress: async (_options: unknown, task: (progress: unknown, token: { isCancellationRequested: boolean; onCancellationRequested: () => { dispose: () => void } }) => unknown) =>
      task({}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
  },
  workspace: { getConfiguration: () => ({ get: (key?: string) => (key === 'models' ? host.models : undefined), update: async (_key: string, value: unknown[]) => { host.models = value; } }) },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
}));

function register() {
  const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };
  // The shipped presets (assets/aiModelPresets.yaml); no user copy in this global storage.
  const context = { secrets, extensionPath: fileURLToPath(new URL('../../../', import.meta.url)), globalStorageUri: { fsPath: '/nonexistent-global-storage' } };
  registerAiModelCommands(context as never, Logger.create({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'));
  return { secrets, run: (command: string, ...args: unknown[]) => host.handlers.get(command)!(...args) };
}

beforeEach(() => {
  host.models = [];
  host.inputs = [];
  host.steps = [];
  vi.unstubAllGlobals();
});

/** The connection test is a plain request: one JSON body, not a stream. */
const ok = () => new Response(
  JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);

const keep = ({ value }: { value?: string }) => value;

describe('Add AI Model', () => {
  it('asks URL, model, key and name (1/4..4/4) and writes the generic preset into the entry, with no sampling', async () => {
    const { run } = register();
    vi.stubGlobal('fetch', vi.fn(async () => ok()));
    host.inputs = [() => 'https://api.example.com/v1', () => 'some-model', () => 'dummy-key', keep];
    expect(await run('dataLineageViz.addAiModel')).toBe('some-model');
    expect(host.steps).toEqual(['1/4', '2/4', '3/4', '4/4']);
    const [written] = host.models as Array<Record<string, unknown>>;
    expect(written).toMatchObject({ maxInputTokens: 131072, maxOutputTokens: 65536, requestTimeoutSeconds: 600 });
    expect(written).not.toHaveProperty('requestBody');
    expect(written).not.toHaveProperty('forcedToolChoice');
    expect(written).toMatchObject({ id: 'some-model', apiType: 'chat-completions' });
  });

  it.each(['claude-haiku-5-5', 'claude-sonnet-5-5'])('writes the shared sampling omissions for %s', async (model) => {
    const { run } = register();
    const fetchMock = vi.fn(async (_url: unknown, _init: { body: string }) => ok());
    vi.stubGlobal('fetch', fetchMock);
    host.inputs = [() => 'https://api.anthropic.com/v1', () => model, () => 'dummy-key', keep];
    expect(await run('dataLineageViz.addAiModel')).toBe(model);
    expect(host.models[0]).toMatchObject({
      requestBody: { temperature: null, top_p: null, reasoning_effort: 'medium' },
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as Record<string, unknown>;
    expect(body.reasoning_effort).toBe('medium');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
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
