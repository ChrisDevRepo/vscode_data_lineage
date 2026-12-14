import { ChatMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { chatgptLane } from '../../../src/ai/providers/chatgptLane';
import { parseModelEntries, type NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { NAMED_PROVIDERS, createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import { shippedTurnBudget } from '../../harness/turnBudget';

/** The request rules a signed-in OpenAI entry follows, and a keyed one does not. */
const signIn = chatgptLane(async () => 'token').signIn!;
const BASE = { id: 'e', name: 'E', provider: 'openai', model: 'm', maxInputTokens: 1000, maxOutputTokens: 100 };
const entryOf = (raw: object) => parseModelEntries([{ ...BASE, ...raw }], [chatgptLane(async () => 'token')]).entries[0] as NamedModelEntry;
const token = { kind: 'token', getToken: async () => 'token' } as const;
const key = { kind: 'api-key', apiKey: 'k' } as const;

describe('ChatGPT sign-in request rules', () => {
  it('stores nothing and sends no output cap for a signed-in entry', () => {
    const model = NAMED_PROVIDERS.openai.create(entryOf({ auth: 'sign-in' }), token, true, { signIn: signIn.request });
    expect(model).toMatchObject({ zdrEnabled: true, maxTokens: -1 });
  });

  it('keeps a keyed entry\'s own cap and storage', () => {
    const model = NAMED_PROVIDERS.openai.create(entryOf({}), key, true);
    expect(model).toMatchObject({ zdrEnabled: false, maxTokens: 100 });
  });

  it('sends the system text as a developer message', () => {
    const [system, user] = [new SystemMessage('rules'), new HumanMessage('hi')].map(signIn.request.message);
    expect(system).toBeInstanceOf(ChatMessage);
    expect(system).toMatchObject({ role: 'developer', content: 'rules' });
    expect(user).toBeInstanceOf(HumanMessage);
  });

  it('builds a port for the signed-in entry', () => {
    const port = createNamedModelPort(entryOf({ auth: 'sign-in' }), token, { budget: shippedTurnBudget(1000) }, { signIn: signIn.request, environment: 'node' });
    expect(port.identity).toMatchObject({ id: 'e', version: 'ChatOpenAI/responses/sign-in' });
  });
});
