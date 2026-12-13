/**
 * The named providers: Azure AI Foundry / Azure OpenAI and OpenAI (`ChatOpenAI` on the Responses
 * API; Azure on its OpenAI-compatible v1 route) and Anthropic (`ChatAnthropic`), each spoken to
 * through its own LangChain class with the options that class offers (thinking level, tool binding,
 * structured output, usage). One table keyed by provider holds what differs: how the model is built
 * from an entry and a credential, how a picker level maps to the class option, and the provider's
 * model listing. Keys and tokens reach only the class's own credential option, never a log or an
 * error text.
 *
 * By default the SDK retries for `ChatOpenAI`. `ChatAnthropic` builds its
 * SDK client with retries off, so LangChain's own caller retries there (`maxRetries: 2`, the SDK
 * default; it never retries a 4xx other than 408/429). Only text the user reads as it arrives
 * streams; a tool call is one plain request, so the retry covers a connection reset or a 5xx there
 * (a stream that has started is never retried). A structured call is plain too, except on the
 * Responses lanes. Sign in with ChatGPT requires a stream, so that entry
 * streams every call.
 */
import type { Logger } from '../../utils/log';
import Anthropic from '@anthropic-ai/sdk';
import { ChatAnthropic, type ChatAnthropicInput } from '@langchain/anthropic';
import type { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import type { StructuredOutputMethodOptions } from '@langchain/core/language_models/base';
import { ChatMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { isRecord } from '../../utils/isRecord';
import { parseJson } from '../support/inputNormalization';
import { ModelPortError } from '../model/modelPort';
import {
  ProviderModelPort,
  providerErrorLine,
  toPortError,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import { effortLevels, isChatGptSignIn, isFoundrySignIn, type NamedModelEntry, type NamedProviderId } from './modelEntries';
import { foundryEvent, foundryTokenProvider, isFoundryEndpoint, type AzureCredential } from './foundryAuth';
import {
  checkFinish, checkResponsesStream, createChatOpenAi, NO_REQUEST_TIMEOUT, ownProviderState,
  SINGLE_SUBMISSION, submissionPolicy, type InferencePolicy,
} from './openAiTransport';

export type { AzureCredential } from './foundryAuth';

/**
 * The host authorizes the viewer and model, authenticates one Messages POST and returns the
 * response unchanged. It must supply version and beta headers and disable redirects and retries.
 */
export type AnthropicMessages = (
  entry: NamedModelEntry, body: unknown, signal?: AbortSignal,
) => Promise<Response>;

/** Credentials or a host-owned submission capability for a named model. */
export type Credential =
  | { readonly kind: 'api-key'; readonly apiKey: string }
  | { readonly kind: 'token'; readonly getToken: () => Promise<string> }
  | { readonly kind: 'anthropic-messages'; readonly send: AnthropicMessages }
  | { readonly kind: 'azure-token'; readonly binding: AzureCredential };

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
type NamedChatModel = ReturnType<typeof createChatOpenAi> | ChatAnthropic;

/**
 * What differs between the named providers. The provider's name for the user and its sign-in
 * account are `providerLabel` and `signInAccountOf` in `modelEntries.ts`, which the entry schema
 * reads too.
 */
export interface NamedProvider {
  /**
   * The chat model of `entry`; `effort` is the picked thinking level, absent for the provider's
   * own. `streaming` makes it a stream; otherwise it is one plain request/response.
   */
  create(
    entry: NamedModelEntry, credential: Credential, effort: string | undefined, streaming: boolean,
    policy?: InferencePolicy,
  ): NamedChatModel;
  /** The class option that sets a picker level. */
  effort(level: string): Partial<ChatOpenAI & ChatAnthropicInput>;
  /** Call options of every provider request; `strict` makes every tool's arguments schema-bound. */
  readonly callOptions: Record<string, unknown>;
  /**
   * Responses requires a terminal status on streams. Structured replies stream because the SDK
   * parses plain JSON replies itself and throws before the port can reject malformed text.
   */
  readonly responses?: true;
  /**
   * Whether the provider accepts a forced tool call (`any` or a named tool). Anthropic refuses it
   * (400 on its current models, thinking or not): a forced call goes as `auto`.
   */
  readonly forcedToolChoice: boolean;
  /** Maps each message of a request to the form the provider's class takes; absent, as is. */
  readonly message?: (message: BaseMessage) => BaseMessage;
  /**
   * How `withStructuredOutput` asks for a structured result: the output format's JSON text
   * (`jsonSchema`), strict where the class takes it (the Anthropic class throws on `strict`
   * there).
   */
  readonly structuredOutput: Pick<StructuredOutputMethodOptions, 'method' | 'strict'>;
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
  /**
   * The model count at debug and a failing listing's {@link providerErrorLine} at error; never a
   * key or an address.
   */
  readonly logger?: Logger;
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

/**
 * ChatGPT plan usage rejects a `system` input item and takes the system text as a developer
 * message; `ChatOpenAI` sends `developer` only for model names it reads as reasoning models.
 */
const asDeveloperMessage = (message: BaseMessage): BaseMessage => (
  SystemMessage.isInstance(message) ? new ChatMessage({ role: 'developer', content: message.content }) : message
);

/**
 * A status-error tool result as the provider-native `tool_result` block with `is_error: true`
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls#handling-errors-with-is_error),
 * the content path LangChain documents (https://docs.langchain.com/oss/javascript/langchain/messages):
 * `ChatAnthropic` drops `ToolMessage.status`. The trace states the Anthropic wire, where a rejected
 * result is a user `tool_result` block, until this mapping is deleted. Delete this when the guard
 * test in `anthropic-tool-error.test.ts` fails.
 */
const asNativeToolError = (message: BaseMessage): BaseMessage => (
  ToolMessage.isInstance(message) && message.status === 'error'
    ? new HumanMessage({ content: [{ type: 'tool_result', tool_use_id: message.tool_call_id, is_error: true, content: message.content }] })
    : message
);

function createOpenAi(
  entry: NamedModelEntry, credential: Credential, effort: string | undefined, streaming: boolean,
  policy?: InferencePolicy,
): NamedChatModel {
  const signedIn = isChatGptSignIn(entry);
  return createChatOpenAi({
    model: entry.model,
    // A function is asked for the token on every request: it rotates.
    apiKey: credential.kind === 'token' ? credential.getToken : apiKeyOf(credential, 'OpenAI'),
    configuration: { baseURL: withoutTrailingSlash(entry.url ?? OPENAI_BASE_URL) },
    useResponsesApi: true,
    // ChatGPT plan usage requires `store: false` (the client's zero-data-retention mode) and takes
    // no output cap (`maxTokens: -1` omits `max_output_tokens`).
    zdrEnabled: signedIn,
    maxTokens: signedIn ? -1 : entry.maxOutputTokens,
    streaming,
    ...(effort ? NAMED_PROVIDERS.openai.effort(effort) : {}),
  }, policy);
}

/** Discard Azure denial bodies and headers before the SDK turns them into provider diagnostics. */
function azureFetch(binding?: AzureCredential): typeof fetch {
  return async (input, init) => {
    const started = performance.now();
    const response = await globalThis.fetch(input, init);
    const { status } = response;
    if (status !== 401 && status !== 403) return response;
    foundryEvent(binding?.observe, 'inference', 'denied', started, status);
    await response.body?.cancel().catch(() => undefined);
    return Response.json({ error: { message: 'Azure inference access denied.' } }, { status });
  };
}

function createAzure(
  entry: NamedModelEntry, credential: Credential, effort: string | undefined, streaming: boolean,
  policy?: InferencePolicy,
): NamedChatModel {
  const delegated = credential.kind === 'azure-token' ? credential.binding : undefined;
  const interactive = isFoundrySignIn(entry);
  const delegatedResource = !!delegated && isFoundryEndpoint(entry.url ?? '')
    && isFoundryEndpoint(delegated.resource);
  if ((interactive || typeof self !== 'undefined') && !delegatedResource) {
    throw new ModelPortError('no_permission', 'Azure sign-in requires an authorized resource.');
  }
  const origin = (url: string) => {
    if (!URL.canParse(url)) return '';
    const parsed = new URL(url);
    return parsed.pathname === '/' && !parsed.search && !parsed.hash ? parsed.origin : withoutTrailingSlash(url);
  };
  const endpoint = (interactive || delegated) ? origin(entry.url ?? '') : withoutTrailingSlash(entry.url ?? '');
  if (delegated && (!endpoint.startsWith('https://') || !URL.canParse(endpoint) || new URL(endpoint).origin !== endpoint
    || endpoint !== origin(delegated.resource) || entry.model !== delegated.deployment)) {
    throw new ModelPortError('no_permission', 'Azure deployment is not authorized.');
  }
  const token = delegated && foundryTokenProvider(delegated);
  return createChatOpenAi({
    model: entry.model,
    apiKey: token ? () => token().catch(() => {
      throw new ModelPortError('no_permission', 'Azure credential unavailable.');
    }) : apiKeyOf(credential, `Model entry "${entry.id}"`),
    configuration: {
      baseURL: `${endpoint}${AZURE_V1_PATH}`,
      fetch: azureFetch(delegated),
      dangerouslyAllowBrowser: delegatedResource && typeof self !== 'undefined',
      ...(delegated ? { fetchOptions: { redirect: 'error' as const } } : {}),
    },
    useResponsesApi: true,
    maxTokens: entry.maxOutputTokens,
    streaming,
    ...(effort ? NAMED_PROVIDERS.azure.effort(effort) : {}),
  }, policy);
}

function hostedMessages(
  { url, ...entry }: NamedModelEntry, send: AnthropicMessages,
): Pick<ChatAnthropicInput, 'apiKey' | 'createClient'> {
  if (url !== undefined && url !== ANTHROPIC_BASE_URL && url !== `${ANTHROPIC_BASE_URL}/`) {
    throw new ModelPortError('no_permission', 'A custom Messages endpoint is not authorized.');
  }
  // Explicit empty keys prevent ambient credential lookup in both LangChain and the SDK.
  return {
    apiKey: '',
    createClient: () => new Anthropic({
      baseURL: ANTHROPIC_BASE_URL, apiKey: '', webhookKey: null,
      defaultHeaders: { authorization: null }, dangerouslyAllowBrowser: true,
      timeout: NO_REQUEST_TIMEOUT, ...SINGLE_SUBMISSION,
      fetch: async (target, init) => {
        if (String(target) !== `${ANTHROPIC_BASE_URL}/v1/messages` || init?.method !== 'POST'
          || typeof init.body !== 'string') throw new Error('Unexpected Messages request.');
        const body = parseJson(init.body);
        if (!isRecord(body)) throw new Error('Invalid Messages body.');
        return send(entry, body, init.signal ?? undefined);
      },
    }),
  };
}

function createAnthropic(
  entry: NamedModelEntry, credential: Credential, effort: string | undefined, streaming: boolean,
  policy?: InferencePolicy,
): NamedChatModel {
  const hosted = credential.kind === 'anthropic-messages';
  const retries = hosted ? 0 : policy?.submissionRetries;
  const picked = effort ? NAMED_PROVIDERS.anthropic.effort(effort) : {};
  return new ChatAnthropic({
    model: entry.model,
    ...(hosted ? hostedMessages(entry, credential.send)
      : { apiKey: apiKeyOf(credential, `Model entry "${entry.id}"`) }),
    anthropicApiUrl: withoutTrailingSlash(entry.url ?? ANTHROPIC_BASE_URL),
    maxTokens: entry.maxOutputTokens,
    streaming,
    ...(retries === undefined ? { maxRetries: 2 } : submissionPolicy(retries)),
    ...picked,
    // The SDK refuses a plain request whose output cap could run past ten minutes unless the
    // client sets a request timeout: none, as the generic lane has.
    clientOptions: {
      timeout: NO_REQUEST_TIMEOUT, ...picked.clientOptions,
      dangerouslyAllowBrowser: false,
      ...(retries === undefined ? {} : SINGLE_SUBMISSION),
    },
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
  return async (credential, url, { signal, logger } = {}) => {
    try {
      const models = await list(credential, url, signal);
      logger?.debug(`model-list provider=${provider} count=${models.length}`);
      return models;
    } catch (error) {
      const failure = toPortError(error, signal);
      logger?.error(providerErrorLine(provider, failure), undefined);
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
    apiKey: credential.kind === 'token' ? credential.getToken : apiKeyOf(credential, 'OpenAI'),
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
    callOptions: { strict: true },
    forcedToolChoice: true,
    responses: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
  },
  openai: {
    api: 'ChatOpenAI/responses',
    create: createOpenAi,
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    callOptions: { strict: true },
    forcedToolChoice: true,
    responses: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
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
    forcedToolChoice: false,
    message: asNativeToolError,
    // Automatic caching: the library sends it as the top-level `cache_control` parameter, which
    // caches the request up to its last cacheable block, so the static system and tools prefix is
    // read from the cache.
    callOptions: { cache_control: { type: 'ephemeral' }, strict: true },
    structuredOutput: { method: 'jsonSchema' },
    listModels: logged('anthropic', listAnthropic),
  },
};

/**
 * `entry` as a provider chat: the provider's own class, as is. `level` is the thinking level the
 * picker chose, else the entry's `effort`.
 * @throws `ModelPortError` `invalid_request` when the level is not one the entry offers.
 */
function createNamedChat(
  entry: NamedModelEntry, credential: Credential, level: string | undefined, policy: InferencePolicy,
): ProviderChat {
  const effort = level ?? entry.effort;
  if (effort !== undefined && !effortLevels(entry).includes(effort)) {
    throw new ModelPortError('invalid_request', `Thinking level "${effort}" is not offered for model entry "${entry.id}".`);
  }
  const provider = NAMED_PROVIDERS[entry.provider];
  const chatgpt = isChatGptSignIn(entry);
  const auth = credential.kind === 'azure-token' ? credential.kind : entry.auth ?? 'api-key';
  // Streamed only for text the user reads as it arrives (and a structured call where the provider
  // says so); the rest are plain requests. A ChatGPT sign-in requires a stream, so it streams
  // every call.
  const foreground = { submissionRetries: policy.submissionRetries };
  const streamed = provider.create(entry, credential, effort, true, foreground);
  const plain = chatgpt ? streamed : provider.create(entry, credential, effort, false, foreground);
  const synthesis = provider.responses && !chatgpt && policy.background
    ? provider.create(entry, credential, effort, false, policy)
    : plain;
  // The call options of the one resend after a provider refused strict.
  const { strict: _strict, ...lenientOptions } = provider.callOptions;
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: entry.provider, family: entry.model, version: `${provider.api}/${auth}` },
    wire: { lane: 'api-key', ...(effort ? { reasoningEffort: effort } : {}), maxOutputTokens: entry.maxOutputTokens },
    structuredOutput: provider.structuredOutput,
    request: (messages: readonly BaseMessage[], tools, toolChoice, mode) => ({
      model: mode.streamed || (mode.structured && provider.responses) ? streamed
        : mode.phase === 'synthesis' && tools.length > 0 ? synthesis : plain,
      messages: ownProviderState(messages, entry.id).map(chatgpt ? asDeveloperMessage : provider.message ?? ((message) => message)),
      options: mode.strict ? provider.callOptions : lenientOptions,
      // A provider that refuses a forced tool call gets `auto`.
      toolChoice: mode.forced && !provider.forcedToolChoice ? 'auto' : toolChoice,
    }),
    check: checkFinish,
    finishStream: provider.responses ? checkResponsesStream : undefined,
  };
}

/**
 * The model port over one named entry: the connection a turn runs on once the user picked the
 * entry.
 */
export function createNamedModelPort(
  entry: NamedModelEntry, credential: Credential, level: string | undefined,
  options: ProviderModelPortOptions, policy: InferencePolicy = {},
): ProviderModelPort {
  return new ProviderModelPort(createNamedChat(entry, credential, level, policy), options);
}
