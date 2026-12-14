import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { LIVE_MODEL_ID_PREFIX, parseModelEntries } from '../../../src/ai/providers/modelEntries';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { shippedTurnBudget } from '../../harness/turnBudget';
import type { LmModelInfo } from '../../../src/host-vscode/vscodeLmTransport';
import { vscodeLmLane } from '../../../src/host-vscode/vscodeLmLane';

/**
 * VS Code language models come only from `vscode.lm`: a `vscode-lm` `ai.models` entry is invalid,
 * and a live selection builds its port with no entry and no key.
 */
const LM = { id: 'cp', name: 'Copilot', apiType: 'vscode-lm', selector: { vendor: 'copilot', family: 'gpt' } };
const API = { id: 'api', name: 'Api', url: 'https://example.test/v1/', model: 'm', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100 };

const invalidIssues = (entry: unknown) => parseModelEntries([entry]).invalid.flatMap((item) => item.issues);

describe('ai.models entries', () => {
  it('names a vscode-lm entry invalid and offers the API entry beside it', () => {
    const read = parseModelEntries([LM, API]);
    expect(read.entries.map((entry) => entry.id)).toEqual(['api']);
    expect(read.invalid.map((item) => item.name)).toEqual(['cp']);
  });

  it('rejects the reserved live-model id prefix', () => {
    expect(invalidIssues({ ...API, id: `${LIVE_MODEL_ID_PREFIX}x` })).not.toEqual([]);
  });

  it('requires the API fields and rejects a selector', () => {
    expect(invalidIssues({ ...API, url: undefined })).not.toEqual([]);
    expect(invalidIssues({ ...API, selector: {} })).not.toEqual([]);
  });
});

describe('createConfiguredModelPort for a live VS Code model', () => {
  const info = (over: Partial<LmModelInfo> = {}): LmModelInfo => ({
    selectionId: 'lm:copilot/gpt', id: 'gpt', name: 'GPT', vendor: 'copilot', family: 'gpt', version: '1', maxInputTokens: 5000,
    model: { id: 'gpt', name: 'GPT', vendor: 'copilot', family: 'gpt', version: '1', maxInputTokens: 5000, countTokens: async () => 1, sendRequest: vi.fn() } as unknown as vscode.LanguageModelChat,
    ...over,
  });

  it('builds a port for a live selection, with no entry in settings and no key read', async () => {
    const get = vi.fn();
    const port = await createConfiguredModelPort(
      { provider: 'vscode-lm', environment: 'node', lanes: [vscodeLmLane(() => [info()])], models: undefined, secrets: { get } },
      { entryId: 'lm:copilot/gpt', budget: shippedTurnBudget(5000) },
    );
    expect(get).not.toHaveBeenCalled();
    expect(port.identity).toMatchObject({ id: 'lm:copilot/gpt', name: 'GPT' });
  });

  it('names a live selection that is gone', async () => {
    await expect(createConfiguredModelPort(
      { provider: 'vscode-lm', environment: 'node', lanes: [vscodeLmLane(() => [])], models: undefined, secrets: { get: vi.fn() } },
      { entryId: 'lm:copilot/gone', budget: shippedTurnBudget(0) },
    )).rejects.toMatchObject({ code: 'model_not_found' });
  });
});
