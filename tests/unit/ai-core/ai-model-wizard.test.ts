/** The Add / Edit AI Model wizard: the step numbering of an OpenAI-compatible entry. */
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
  registerAiModelCommands({ secrets } as never, Logger.create({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as never, 'AI'));
  return { secrets, run: (command: string, ...args: unknown[]) => host.handlers.get(command)!(...args) };
}

beforeEach(() => {
  host.models = [];
  host.inputs = [];
  host.steps = [];
  vi.unstubAllGlobals();
});

describe('Add AI Model', () => {
  it('numbers OpenAI add and edit steps 1/4..4/4 without overflowing totalSteps', async () => {
    const { secrets, run } = register();
    // The connection test is a plain request: one JSON body, not a stream.
    const ok = () => new Response(
      JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    vi.stubGlobal('fetch', vi.fn(async () => ok()));
    host.inputs = [
      () => 'http://localhost:11434/v1/',
      () => 'llama3',
      () => 'dummy-key',
      ({ value }) => value,
    ];
    expect(await run('dataLineageViz.addAiModel')).toBe('llama3');
    expect(host.steps).toEqual(['1/4', '2/4', '3/4', '4/4']);

    host.steps = [];
    secrets.get.mockResolvedValue('dummy-key');
    host.inputs = [({ value }) => value, ({ value }) => value, () => '', ({ value }) => value];
    expect(await run('dataLineageViz.editAiModel', 'llama3')).toBe('llama3');
    expect(host.steps).toEqual(['1/4', '2/4', '3/4', '4/4']);
  });
});
