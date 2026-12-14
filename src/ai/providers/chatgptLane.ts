/**
 * The ChatGPT sign-in lane: an OpenAI entry with `auth: sign-in` runs on the account's token under
 * the plan-usage rules, and its models come from the account's own list. A host registers it with
 * the token source its sign-in provides; a host that does not bundles none of this.
 */
import OpenAI from 'openai';
import { ChatMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { ModelPortError } from '../model/modelPort';
import { isNamedEntry, type ModelEntry } from './modelEntries';
import type { ModelLane, SignInLane } from './modelLanes';
import { logged, OPENAI_BASE_URL, withoutTrailingSlash, type ListedModel } from './namedProviders';

const PROVIDER = 'openai';

/** Whether the entry signs in under a ChatGPT plan, whose requests follow the plan-usage rules. */
export function isChatGptSignIn(entry: ModelEntry): boolean {
  return isNamedEntry(entry) && entry.auth === 'sign-in' && entry.provider === PROVIDER;
}

/**
 * ChatGPT plan usage rejects a `system` input item and takes the system text as a developer
 * message; `ChatOpenAI` sends `developer` only for model names it reads as reasoning models.
 */
const asDeveloperMessage = (message: BaseMessage): BaseMessage => (
  SystemMessage.isInstance(message) ? new ChatMessage({ role: 'developer', content: message.content }) : message
);

/**
 * The model list a ChatGPT sign-in token gets from `/models`: a `models` array, not the API's
 * `data` page. `slug` is what `model` carries; only `visibility: "list"` is offered.
 */
const ChatgptModelListSchema = z.object({
  models: z.array(z.object({ slug: z.string(), display_name: z.string(), visibility: z.string() })),
});

/** The account's list, in the server's order. */
const listModels = logged(PROVIDER, async (credential, url, signal): Promise<readonly ListedModel[]> => {
  if (credential.kind !== 'token') throw new ModelPortError('invalid_request', 'ChatGPT sign-in requires a token.');
  const client = new OpenAI({
    apiKey: credential.getToken,
    baseURL: withoutTrailingSlash(url ?? OPENAI_BASE_URL),
    organization: null,
    project: null,
  });
  const { models } = ChatgptModelListSchema.parse(await client.get('/models', { signal }));
  return models.filter((model) => model.visibility === 'list').map((model) => ({ id: model.slug, name: model.display_name }));
});

/**
 * The lane for `token`, the host's renewed access token of the signed-in account. ChatGPT plan
 * usage requires `store: false` (the client's zero-data-retention mode) and takes no output cap
 * (`maxTokens: -1` omits `max_output_tokens`).
 */
export function chatgptLane(token: SignInLane['token']): ModelLane {
  const group = { id: 'chatgpt', heading: 'ChatGPT', order: 30 };
  return {
    id: 'chatgpt',
    groups: [group],
    signIn: {
      provider: PROVIDER,
      account: 'chatgpt',
      group: group.id,
      request: { chatOptions: { zdrEnabled: true, maxTokens: -1 }, message: asDeveloperMessage },
      token,
      listModels,
    },
  };
}
