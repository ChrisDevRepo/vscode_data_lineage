import { describe, expect, it } from 'vitest';
import type { ChatOpenAI } from '@langchain/openai';
import { DEFAULT_EFFORT, effortOf, parseModelEntries, type NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { NAMED_PROVIDERS } from '../../../src/ai/providers/namedProviders';

/**
 * Test profiles pin `effort` on their entries, so they never exercise the shipped path: an entry
 * a user adds without `effort`, read with the `ai.reasoningEffort` setting or its default
 * (`default`: no level sent, the provider's own applies).
 */
const BASE = { id: 'e', name: 'E', provider: 'anthropic', model: 'm', maxInputTokens: 1000, maxOutputTokens: 100 };
const entryOf = (raw: object = {}): NamedModelEntry => parseModelEntries([{ ...BASE, ...raw }]).entries[0] as NamedModelEntry;

describe('shipped thinking level of a named model entry', () => {
  it('an entry without effort and no setting value sends none, leaving the provider default', () => {
    expect(DEFAULT_EFFORT).toBe('default');
    expect(effortOf(entryOf())).toBeUndefined();
    expect(effortOf(entryOf(), { defaultEffort: undefined })).toBeUndefined();
  });

  it('the setting sets the level of an entry without effort, as test profiles do with medium; default sends none', () => {
    expect(effortOf(entryOf(), { defaultEffort: 'medium' })).toBe('medium');
    expect(effortOf(entryOf(), { defaultEffort: 'high' })).toBe('high');
    expect(effortOf(entryOf(), { defaultEffort: 'default' })).toBeUndefined();
  });

  it("an entry's effort overrides the setting", () => {
    expect(effortOf(entryOf({ effort: 'low' }), { defaultEffort: 'high' })).toBe('low');
    expect(effortOf(entryOf({ effort: 'default' }), { defaultEffort: 'high' })).toBeUndefined();
  });
});

describe('a chosen level is sent only where the model takes it', () => {
  const sentEffort = (model: string, effort?: string) => {
    const chat = NAMED_PROVIDERS.openai.create(entryOf({ provider: 'openai', model, ...(effort && { effort }) }), { kind: 'api-key', apiKey: 'k' }, false) as ChatOpenAI;
    return (chat.invocationParams() as { reasoning?: { effort?: string } }).reasoning?.effort;
  };

  it('OpenAI and Azure send it to reasoning models and omit it for others or unknown deployment names', () => {
    expect(sentEffort('gpt-5')).toBeUndefined();
    expect(sentEffort('gpt-5', 'medium')).toBe('medium');
    expect(sentEffort('o3', 'medium')).toBe('medium');
    expect(sentEffort('gpt-4.1', 'medium')).toBeUndefined();
    expect(sentEffort('prod-llm', 'medium')).toBeUndefined();
  });

  it('Anthropic sends neither thinking nor effort when the model capabilities are unknown', () => {
    expect(NAMED_PROVIDERS.anthropic.effort('medium', null)).toEqual({});
    expect(NAMED_PROVIDERS.anthropic.effort('medium', undefined)).toEqual({});
  });
});
