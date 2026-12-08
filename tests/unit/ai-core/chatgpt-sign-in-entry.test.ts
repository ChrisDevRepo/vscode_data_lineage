import { describe, expect, it } from 'vitest';
import { isChatGptSignIn, parseModelEntries } from '../../../src/ai/providers/modelEntries';

/** One check of "this entry signs in under a ChatGPT plan", shared by every caller. */
const BASE = { id: 'e', name: 'E', model: 'm', maxInputTokens: 1000, maxOutputTokens: 100 };
const entryOf = (raw: object) => parseModelEntries([{ ...BASE, ...raw }]).entries[0]!;

describe('isChatGptSignIn', () => {
  it('is true only for an OpenAI entry with auth sign-in', () => {
    expect(isChatGptSignIn(entryOf({ provider: 'openai', auth: 'sign-in' }))).toBe(true);
    expect(isChatGptSignIn(entryOf({ provider: 'openai', auth: 'api-key' }))).toBe(false);
    expect(isChatGptSignIn(entryOf({ provider: 'openai' }))).toBe(false);
    expect(isChatGptSignIn(entryOf({ provider: 'anthropic' }))).toBe(false);
  });

  it('is false for an OpenAI-compatible entry', () => {
    expect(isChatGptSignIn(entryOf({ url: 'https://example.test/v1/', apiType: 'chat-completions' }))).toBe(false);
  });
});
