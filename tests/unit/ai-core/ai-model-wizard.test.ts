/** The Add / Edit AI Model wizard: the step numbering of an OpenAI-compatible entry. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAiModelCommands } from '../../../src/host/aiModelCommands';
import { Logger } from '../../../src/utils/log';

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  models: [] as unknown[],
  provider: undefined as string | undefined,
  picks: [] as Array<(items: Array<Record<string, any>>) => unknown>,
  inputs: [] as Array<(options: { value?: string; password?: boolean }) => string | undefined>,
  steps: [] as string[],
  info: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('../../../src/host/wizardSteps', async (importActual) => ({
  ...(await importActual<typeof import('../../../src/host/wizardSteps')>()),
  wizardPrompts: (_title: string, fallbackTotal?: number) => ({
    askPick: async ({ step, totalSteps, items }: { step: number; totalSteps?: number; items: Array<Record<string, any>> }) => {
      host.steps.push(`${step}/${totalSteps ?? fallbackTotal}`);
      return host.picks.shift()!(items);
    },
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
    showInformationMessage: host.info,
    withProgress: async (_options: unknown, task: (progress: unknown, token: { isCancellationRequested: boolean; onCancellationRequested: () => { dispose: () => void } }) => unknown) =>
      task({}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }),
  },
  workspace: { getConfiguration: () => ({ get: (key?: string) => (key === 'provider' ? host.provider : host.models), update: async (_key: string, value: unknown[]) => { host.models = value; } }) },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
}));

function register() {
  const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };
  registerAiModelCommands({ secrets } as never, Logger.create({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'));
  return { secrets, run: (command: string, ...args: unknown[]) => host.handlers.get(command)!(...args) };
}

beforeEach(() => {
  host.models = [];
  host.picks = [];
  host.inputs = [];
  host.steps = [];
  host.provider = undefined;
  host.info.mockClear();
  vi.unstubAllGlobals();
});

describe('Add AI Model', () => {
  it('numbers OpenAI add steps 1/5..5/5 and edit steps 1/4..4/4 without overflowing totalSteps', async () => {
    const { secrets, run } = register();
    // The connection test is a plain request: one JSON body, not a stream.
    const ok = () => new Response(
      JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    vi.stubGlobal('fetch', vi.fn(async () => ok()));
    host.picks = [(items) => items.find((item) => item.label === 'Ollama')];
    host.inputs = [
      ({ value }) => value,
      () => 'llama3',
      () => 'dummy-key',
      ({ value }) => value,
    ];
    expect(await run('dataLineageViz.addAiModel')).toBe('llama3');
    expect(host.steps).toEqual(['1/5', '2/5', '3/5', '4/5', '5/5']);

    host.steps = [];
    secrets.get.mockResolvedValue('dummy-key');
    host.inputs = [({ value }) => value, ({ value }) => value, () => '', ({ value }) => value];
    expect(await run('dataLineageViz.editAiModel', 'llama3')).toBe('llama3');
    expect(host.steps).toEqual(['1/4', '2/4', '3/4', '4/4']);
  });

  it('saves nothing in vscode-lm mode: entries apply only to the api-key provider', async () => {
    host.provider = 'vscode-lm';
    const { secrets, run } = register();
    expect(await run('dataLineageViz.addAiModel')).toBeUndefined();
    expect(host.models).toEqual([]);
    expect(host.steps).toEqual([]);
    expect(secrets.store).not.toHaveBeenCalled();
    expect(host.info).toHaveBeenCalledWith(expect.stringContaining('api-key'));
  });
});
