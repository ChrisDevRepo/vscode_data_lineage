import { describe, expect, it } from 'vitest';
import type { ChatOpenAI } from '@langchain/openai';
import { DEFAULT_EFFORT, effortOf, parseModelEntries, type NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { NAMED_PROVIDERS } from '../../../src/ai/providers/namedProviders';

/**
 * Test profiles pin `effort` on their entries, so they never exercise the shipped path: an entry
 * a user adds without `effort`, read with the `ai.reasoningEffort` setting or its default.
 */
const BASE = { id: 'e', name: 'E', provider: 'anthropic', model: 'm', maxInputTokens: 1000, maxOutputTokens: 100 };
const entryOf = (raw: object = {}): NamedModelEntry => parseModelEntries([{ ...BASE, ...raw }]).entries[0] as NamedModelEntry;

describe('shipped thinking level of a named model entry', () => {
  it('an entry without effort and no setting value sends medium', () => {
    expect(DEFAULT_EFFORT).toBe('medium');
    expect(effortOf(entryOf())).toBe('medium');
    expect(effortOf(entryOf(), { defaultEffort: undefined })).toBe('medium');
  });

  it('the setting sets the level of an entry without effort; default sends none', () => {
    expect(effortOf(entryOf(), { defaultEffort: 'high' })).toBe('high');
    expect(effortOf(entryOf(), { defaultEffort: 'default' })).toBeUndefined();
  });

  it("an entry's effort overrides the setting", () => {
    expect(effortOf(entryOf({ effort: 'low' }), { defaultEffort: 'high' })).toBe('low');
    expect(effortOf(entryOf({ effort: 'default' }), { defaultEffort: 'high' })).toBeUndefined();
  });
});

describe('the shipped medium level is sent only where the model takes it', () => {
  const sentEffort = (model: string) => {
    const chat = NAMED_PROVIDERS.openai.create(entryOf({ provider: 'openai', model }), { kind: 'api-key', apiKey: 'k' }, false) as ChatOpenAI;
    return (chat.invocationParams() as { reasoning?: { effort?: string } }).reasoning?.effort;
  };

  it('OpenAI and Azure send it to reasoning models and omit it for others or unknown deployment names', () => {
    expect(sentEffort('gpt-5')).toBe('medium');
    expect(sentEffort('o3')).toBe('medium');
    expect(sentEffort('gpt-4.1')).toBeUndefined();
    expect(sentEffort('prod-llm')).toBeUndefined();
  });

  it('Anthropic sends neither thinking nor effort when the model capabilities are unknown', () => {
    expect(NAMED_PROVIDERS.anthropic.effort('medium', null)).toEqual({});
    expect(NAMED_PROVIDERS.anthropic.effort('medium', undefined)).toEqual({});
  });
});
