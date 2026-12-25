import { describe, expect, it } from 'vitest';
import type { ChatOpenAI } from '@langchain/openai';
import { DEFAULT_EFFORT, effortOf, parseModelEntries, type NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { NAMED_PROVIDERS } from '../../../src/ai/providers/namedProviders';

/**
 * The shipped path of an entry whose `requestBody` states no level: the host's level, and without
 * one none, so the provider's own applies. A level the entry states goes out as written.
 */
const BASE = { id: 'e', name: 'E', provider: 'anthropic' };
const entryOf = (requestBody: object = {}, provider = 'anthropic'): NamedModelEntry =>
  parseModelEntries([{ ...BASE, provider, requestBody: { model: 'm', ...requestBody } }]).entries[0] as NamedModelEntry;

describe('thinking level of a named model entry', () => {
  it('an entry without a level and no host value sends none, leaving the provider default', () => {
    expect(DEFAULT_EFFORT).toBe('default');
    expect(effortOf(entryOf())).toBeUndefined();
    expect(effortOf(entryOf(), { defaultEffort: undefined })).toBeUndefined();
  });

  it('the host level is the level of an entry without one; default sends none', () => {
    expect(effortOf(entryOf(), { defaultEffort: 'medium' })).toBe('medium');
    expect(effortOf(entryOf(), { defaultEffort: 'high' })).toBe('high');
    expect(effortOf(entryOf(), { defaultEffort: 'default' })).toBeUndefined();
  });

  it("the entry's level overrides the host's, under the name its API gives it", () => {
    expect(effortOf(entryOf({ output_config: { effort: 'low' } }), { defaultEffort: 'high' })).toBe('low');
    expect(effortOf(entryOf({ reasoning: { effort: 'xhigh' } }, 'openai'), { defaultEffort: 'high' })).toBe('xhigh');
  });
});

describe('a level is sent', () => {
  const sentEffort = (requestBody: object, defaultEffort?: string) => {
    const chat = NAMED_PROVIDERS.openai.create(entryOf(requestBody, 'openai'), { kind: 'api-key', apiKey: 'k' }, false, { defaultEffort }) as ChatOpenAI;
    return (chat.invocationParams() as { reasoning?: { effort?: string } }).reasoning?.effort;
  };

  it('from the host only to reasoning models, not to others or unknown deployment names', () => {
    expect(sentEffort({ model: 'gpt-5' })).toBeUndefined();
    expect(sentEffort({ model: 'gpt-5' }, 'medium')).toBe('medium');
    expect(sentEffort({ model: 'o3' }, 'medium')).toBe('medium');
    expect(sentEffort({ model: 'gpt-4.1' }, 'medium')).toBeUndefined();
    expect(sentEffort({ model: 'prod-llm' }, 'medium')).toBeUndefined();
  });

  it('from the entry whatever the model name', () => {
    expect(sentEffort({ model: 'prod-llm', reasoning: { effort: 'medium' } })).toBe('medium');
    expect(sentEffort({ model: 'gpt-4.1', reasoning: { effort: 'low' } })).toBe('low');
  });

  it('Anthropic sends neither thinking nor a host level when the model capabilities are unknown', () => {
    expect(NAMED_PROVIDERS.anthropic.effort('medium', null)).toEqual({});
    expect(NAMED_PROVIDERS.anthropic.effort('medium', undefined)).toEqual({});
  });
});
