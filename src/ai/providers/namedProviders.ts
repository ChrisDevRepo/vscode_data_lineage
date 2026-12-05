/**
 * The named providers: Azure AI Foundry / Azure OpenAI and OpenAI (`ChatOpenAI` on the Responses
 * API; Azure on its OpenAI-compatible v1 route) and Anthropic (`ChatAnthropic`), each spoken to
 * through its own LangChain class with the options that class offers (thinking level, tool binding,
 * structured output, usage). One table keyed by provider holds what differs: how the model is built
 * from an entry and a credential, how a picker level maps to the class option, and the provider's
 * model listing. Keys and tokens reach only the class's own credential option, never a log or an
 * error text.
 *
 * The retry is the SDK's where the class leaves it on (`ChatOpenAI`); `ChatAnthropic` builds its
 * SDK client with retries off, so LangChain's own caller retries there (`maxRetries: 2`, the SDK
 * default; it never retries a 4xx other than 408/429). Every named request streams: the Anthropic
 * SDK refuses a plain request whose output cap could run past ten minutes, and Sign in with ChatGPT
 * requires a stream.
 */
import Anthropic from '@anthropic-ai/sdk';
import { ChatAnthropic, type ChatAnthropicInput } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import { ChatMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { ModelPortError } from '../model/modelPort';
import {
  ProviderModelPort,
  providerErrorLine,
  toPortError,
  type ChatTool,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import { effortLevels, signInAccountOf, type NamedModelEntry, type NamedProviderId } from './modelEntries';
import { isContentFilter, ownProviderState } from './openAiTransport';

/**
 * What an entry authenticates with: a key, or a token the host obtains and renews (asked per
 * request).
 */
export type Credential =
  | { readonly kind: 'api-key'; readonly apiKey: string }
  | { readonly kind: 'token'; readonly getToken: () => Promise<string> };

/** One model a provider's listing offers. */
export interface ListedModel {
  /** What the entry's `model` holds. */
  readonly id: string;
  readonly name: string;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  /**
   * The thinking levels the listing reports; empty when the model takes none, absent when unsaid.
   */
  readonly efforts?: readonly string[];
}

/** The chat model of a named entry. */
type NamedChatModel = ChatOpenAI | ChatAnthropic;

/**
 * What differs between the named providers. The provider's name for the user and its sign-in
 * account are `providerLabel` and `signInAccountOf` in `modelEntries.ts`, which the entry schema
 * reads too.
 */
export interface NamedProvider {
  /**
   * The chat model of `entry`; `effort` is the picked thinking level, absent for the provider's
   * own.
   */
  create(entry: NamedModelEntry, credential: Credential, effort: string | undefined): NamedChatModel;
  /** The class option that sets a picker level. */
  effort(level: string): Partial<ChatOpenAI & ChatAnthropicInput>;
  /** Whether a request with a thinking level may force a tool call (Anthropic refuses it). */
  readonly forcedToolChoiceWithEffort: boolean;
  /**
   * The wire the class speaks; the first `wire-request` of a trace names it as
   * `<class>/<api>/<auth>`.
   */
  readonly api: string;
  /**
   * The models the provider's API lists; absent where it offers none (Azure: type the deployment
   * name).
   */
  listModels?(credential: Credential, url?: string, options?: ListOptions): Promise<readonly ListedModel[]>;
}

/** What a listing reports to: the caller's cancellation and the two logs. */
interface ListOptions {
  readonly signal?: AbortSignal;
  /** The model count; never a key or an address. */
  readonly debugLog?: (message: string) => void;
  /** The output channel at error level: a failing listing's {@link providerErrorLine}. */
  readonly errorLog?: (message: string) => void;
}

/**
 * Azure's OpenAI-compatible v1 route: Responses lives at `<endpoint>/openai/v1/responses` with the
 * deployment as `model`; the deployments route (`AzureChatOpenAI`) serves no Responses.
 */
const AZURE_V1_PATH = '/openai/v1';
const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** Anthropic's effort levels in the order the picker lists them. */
const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

type OpenAiReasoningEffort = NonNullable<ChatOpenAI['reasoning']>['effort'];
type AnthropicEffort = NonNullable<NonNullable<ChatAnthropicInput['outputConfig']>['effort']>;

/** The credential's key; a provider that takes no sign-in token never receives one. */
function apiKeyOf(credential: Credential, subject: string): string {
  if (credential.kind !== 'api-key') throw new ModelPortError('invalid_request', `${subject} requires an API key.`);
  return credential.apiKey;
}

/** The base URL as the SDKs join their paths to it. */
const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/** Whether the entry signs in with a ChatGPT plan, whose requests follow the plan-usage rules. */
const isChatGptSignIn = (entry: NamedModelEntry) => entry.auth === 'sign-in' && signInAccountOf(entry.provider) === 'chatgpt';

/**
 * ChatGPT plan usage rejects a `system` input item and takes the system text as a developer
 * message; `ChatOpenAI` sends `developer` only for model names it reads as reasoning models.
 */
const asDeveloperMessage = (message: BaseMessage): BaseMessage => (
  SystemMessage.isInstance(message) ? new ChatMessage({ role: 'developer', content: message.content }) : message
);

function createOpenAi(entry: NamedModelEntry, credential: Credential, effort: string | undefined): ChatOpenAI {
  const signedIn = isChatGptSignIn(entry);
  return new ChatOpenAI({
    model: entry.model,
    // A function is asked for the token on every request: it rotates.
    apiKey: credential.kind === 'token' ? credential.getToken : credential.apiKey,
    configuration: {
      baseURL: withoutTrailingSlash(entry.url ?? OPENAI_BASE_URL),
      maxRetries: 2,
      // `null` so ambient OpenAI env vars never attach headers.
      organization: null,
      project: null,
    },
    useResponsesApi: true,
    // ChatGPT plan usage requires `store: false` (the client's zero-data-retention mode) and takes
    // no output cap (`maxTokens: -1` omits `max_output_tokens`).
    zdrEnabled: signedIn,
    maxTokens: signedIn ? -1 : entry.maxOutputTokens,
    streaming: true,
    maxRetries: 0,
    // The Responses API makes a function tool strict unless told otherwise.
    supportsStrictToolCalling: false,
    ...(effort ? NAMED_PROVIDERS.openai.effort(effort) : {}),
  });
}

function createAzure(entry: NamedModelEntry, credential: Credential, effort: string | undefined): ChatOpenAI {
  return new ChatOpenAI({
    model: entry.model,
    apiKey: apiKeyOf(credential, `Model entry "${entry.id}"`),
    configuration: {
      baseURL: `${withoutTrailingSlash(entry.url ?? '')}${AZURE_V1_PATH}`,
      maxRetries: 2,
      // `null` so ambient OpenAI env vars never attach headers.
      organization: null,
      project: null,
    },
    useResponsesApi: true,
    // The Responses API makes a function tool strict unless told otherwise.
    supportsStrictToolCalling: false,
    maxTokens: entry.maxOutputTokens,
    streaming: true,
    maxRetries: 0,
    ...(effort ? NAMED_PROVIDERS.azure.effort(effort) : {}),
  });
}

function createAnthropic(entry: NamedModelEntry, credential: Credential, effort: string | undefined): ChatAnthropic {
  return new ChatAnthropic({
    model: entry.model,
    apiKey: apiKeyOf(credential, `Model entry "${entry.id}"`),
    anthropicApiUrl: withoutTrailingSlash(entry.url ?? ANTHROPIC_BASE_URL),
    maxTokens: entry.maxOutputTokens,
    streaming: true,
    maxRetries: 2,
    ...(effort ? NAMED_PROVIDERS.anthropic.effort(effort) : {}),
  });
}

const positiveInt = (value: number | null | undefined) => (value && value > 0 ? value : undefined);

/**
 * The effort levels a listed model takes with adaptive thinking; absent where it lists no
 * capabilities.
 */
function anthropicEfforts(capabilities: Anthropic.ModelInfo['capabilities']): readonly string[] | undefined {
  if (!capabilities) return undefined;
  const { effort, thinking } = capabilities;
  if (!effort.supported || !thinking.types.adaptive.supported) return [];
  return ANTHROPIC_EFFORTS.filter((level) => effort[level]?.supported);
}

/**
 * `list` as a logged listing: the debug log gets the provider and the model count; a failure is a
 * port error, on the error log as every provider failure is, and thrown to the caller.
 */
function logged(
  provider: NamedProviderId,
  list: (credential: Credential, url: string | undefined, signal: AbortSignal | undefined) => Promise<readonly ListedModel[]>,
): NonNullable<NamedProvider['listModels']> {
  return async (credential, url, { signal, debugLog, errorLog } = {}) => {
    try {
      const models = await list(credential, url, signal);
      debugLog?.(`[AI] model-list provider=${provider} count=${models.length}`);
      return models;
    } catch (error) {
      const failure = toPortError(error, signal);
      errorLog?.(providerErrorLine(provider, failure));
      throw failure;
    }
  };
}

async function listAnthropic(credential: Credential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new Anthropic({ apiKey: apiKeyOf(credential, 'Anthropic'), baseURL: withoutTrailingSlash(url ?? ANTHROPIC_BASE_URL) });
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ limit: 1000 }, { signal })) {
    const maxInputTokens = positiveInt(model.max_input_tokens);
    const maxOutputTokens = positiveInt(model.max_tokens);
    const efforts = anthropicEfforts(model.capabilities);
    models.push({
      id: model.id,
      name: model.display_name,
      ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(efforts ? { efforts } : {}),
    });
  }
  return models;
}

/**
 * The model list a ChatGPT sign-in token gets from `/models`: a `models` array, not the API's
 * `data` page. `slug` is what `model` carries; only `visibility: "list"` is offered.
 */
const ChatgptModelListSchema = z.object({
  models: z.array(z.object({ slug: z.string(), display_name: z.string(), visibility: z.string() })),
});

/**
 * OpenAI's list is ids only. An OpenAI token is a ChatGPT sign-in's, whose list has its own shape
 * ({@link ChatgptModelListSchema}), in the server's order.
 */
async function listOpenAi(credential: Credential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new OpenAI({
    apiKey: credential.kind === 'token' ? credential.getToken : credential.apiKey,
    baseURL: withoutTrailingSlash(url ?? OPENAI_BASE_URL),
    organization: null,
    project: null,
  });
  if (credential.kind === 'token') {
    const { models } = ChatgptModelListSchema.parse(await client.get('/models', { signal }));
    return models.filter((model) => model.visibility === 'list').map((model) => ({ id: model.slug, name: model.display_name }));
  }
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ signal })) models.push({ id: model.id, name: model.id });
  return models;
}

/** The named providers, keyed by the entry's `provider`. */
export const NAMED_PROVIDERS: Readonly<Record<NamedProviderId, NamedProvider>> = {
  azure: {
    api: 'ChatOpenAI/responses/azure-v1',
    create: createAzure,
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    forcedToolChoiceWithEffort: true,
  },
  openai: {
    api: 'ChatOpenAI/responses',
    create: createOpenAi,
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    forcedToolChoiceWithEffort: true,
    listModels: logged('openai', listOpenAi),
  },
  anthropic: {
    api: 'ChatAnthropic/messages',
    create: createAnthropic,
    // The picked effort is adaptive thinking. A later call in the turn changes the
    // prompt and tools, so a thinking block signed earlier is another conversation:
    // drop that block and continue. The beta header is what makes the drop legal.
    effort: (level) => ({
      thinking: {
        type: 'adaptive',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      } as ChatAnthropicInput['thinking'],
      outputConfig: { effort: level as AnthropicEffort },
      clientOptions: { defaultHeaders: { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } },
    }),
    forcedToolChoiceWithEffort: false,
    listModels: logged('anthropic', listAnthropic),
  },
};

type RequestModel = ReturnType<ProviderChat['request']>['model'];

/** What `request` asks of the class: its two public ways to offer tools and a structured result. */
interface Offering {
  bindTools(tools: ChatTool[], options: { tool_choice: string }): RequestModel;
  withStructuredOutput(schema: Record<string, unknown>, config: { name: string; method: 'functionCalling'; includeRaw: true }): RequestModel;
}

/**
 * `entry` as a provider chat: the provider's own class, as is. `level` is the thinking level the
 * picker chose, else the entry's `effort`.
 * @throws `ModelPortError` `invalid_request` when the level is not one the entry offers.
 */
function createNamedChat(entry: NamedModelEntry, credential: Credential, level?: string): ProviderChat {
  const effort = level ?? entry.effort;
  if (effort !== undefined && !effortLevels(entry).includes(effort)) {
    throw new ModelPortError('invalid_request', `Thinking level "${effort}" is not offered for model entry "${entry.id}".`);
  }
  const provider = NAMED_PROVIDERS[entry.provider];
  const chat: NamedChatModel = provider.create(entry, credential, effort);
  const offering: Offering = chat;
  const chatgpt = isChatGptSignIn(entry);
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: entry.provider, family: entry.model, version: `${provider.api}/${entry.auth ?? 'api-key'}` },
    wire: { lane: 'api-key', ...(effort ? { reasoningEffort: effort } : {}), maxOutputTokens: entry.maxOutputTokens },
    request(messages: readonly BaseMessage[], tools, toolChoice, { structured }) {
      // A provider that refuses a forced tool call while thinking is on gets `auto`.
      const forced = toolChoice !== undefined && toolChoice !== 'auto' && toolChoice !== 'none';
      const choice = forced && effort && !provider.forcedToolChoiceWithEffort ? 'auto' : toolChoice;
      const model = structured
        ? offering.withStructuredOutput(
          { ...structured.schema, description: structured.description },
          { name: structured.name, method: 'functionCalling', includeRaw: true },
        )
        : tools.length > 0 && choice !== undefined ? offering.bindTools([...tools], { tool_choice: choice }) : chat;
      return {
        model,
        messages: chatgpt ? ownProviderState(messages, entry.id).map(asDeveloperMessage) : ownProviderState(messages, entry.id),
        options: structured && choice !== undefined ? { tool_choice: choice } : {},
      };
    },
    check(chunk) {
      const metadata = chunk.response_metadata as Record<string, unknown> | undefined;
      if (metadata?.finish_reason === 'error') {
        throw new ModelPortError('provider_error', 'Provider ended the generation with finish_reason error.');
      }
      // A vendor safety refusal ends the turn: resending the flagged text only repeats it.
      if (isContentFilter(metadata) || metadata?.finish_reason === 'refusal') throw new ModelPortError('blocked', 'Model declined to respond.');
    },
    finish: chatgpt
      ? (message) => {
        // Only `response.completed` ends a ChatGPT response; a failed, incomplete or cut stream
        // fails.
        if (message.response_metadata.status !== 'completed') {
          throw new ModelPortError('provider_error', 'The ChatGPT response ended without response.completed.');
        }
      }
      : undefined,
  };
}

/**
 * The model port over one named entry: the connection a turn runs on once the user picked the
 * entry.
 */
export function createNamedModelPort(entry: NamedModelEntry, credential: Credential, level: string | undefined, options: ProviderModelPortOptions): ProviderModelPort {
  return new ProviderModelPort(createNamedChat(entry, credential, level), options);
}
