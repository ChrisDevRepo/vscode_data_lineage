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
 * Responses lanes. A host-registered sign-in (`modelLanes.ts`) may require a stream, and then its
 * entry streams every call.
 */
import type { Logger } from '../../utils/log';
import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { ChatAnthropic, type ChatAnthropicInput } from '@langchain/anthropic';
import type { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import type { StructuredOutputMethodOptions } from '@langchain/core/language_models/base';
import { HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { ModelPortError } from '../model/modelPort';
import {
  ProviderModelPort,
  providerErrorLine,
  toPortError,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import type { HostEnvironment } from '../../ports';
import { isFoundrySignIn, type NamedModelEntry, type NamedProviderId } from './modelEntries';
import { foundryEvent, foundryTokenProvider, isFoundryEndpoint, type AzureCredential } from './foundryAuth';
import {
  checkFinish, checkResponsesStream, createChatOpenAi, NO_REQUEST_TIMEOUT, ownProviderState,
  SINGLE_SUBMISSION, submissionPolicy, type InferencePolicy,
} from './openAiTransport';

export type { AzureCredential } from './foundryAuth';

/**
 * The host sends one request the core built (method, URL, headers, body and cancellation travel
 * inside the standard `Request`) and returns the provider's `Response` unchanged. It authorizes the
 * viewer and model and adds the credentials and endpoint; the core passes only the routes of the
 * entry's provider ({@link NamedProvider.routes}). It must not follow redirects or retry. It takes
 * the origin from its own record of the entry and uses only the path of `request.url`.
 */
export type HostFetch = (entry: NamedModelEntry, request: Request) => Promise<Response>;

/** Credentials or a host-owned submission capability for a named model. */
export type Credential =
  | { readonly kind: 'api-key'; readonly apiKey: string }
  | { readonly kind: 'token'; readonly getToken: () => Promise<string> }
  | { readonly kind: 'host'; readonly send: HostFetch }
  | { readonly kind: 'azure-token'; readonly binding: AzureCredential };

/** A credential the core holds itself: a host-routed entry lists no models. */
export type OwnCredential = Exclude<Credential, { readonly kind: 'host' }>;

/** One model a provider's listing offers. */
export interface ListedModel {
  /** What the entry's `model` holds. */
  readonly id: string;
  readonly name: string;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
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
   * The chat model of `entry`, at its `effort` level (absent: the host's `defaultEffort`, else
   * `DEFAULT_EFFORT`). `streaming`
   * makes it a stream; otherwise it is one plain request/response.
   */
  create(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel;
  /**
   * The class option that sets the entry's thinking level; `capabilities` are what the provider
   * reports for the model, for a provider that reports them.
   */
  effort(level: string, capabilities?: ModelCapabilities | null): Partial<ChatOpenAI & ChatAnthropicInput>;
  /**
   * The model's capabilities as the provider's API reports them, for a provider that does; `null`
   * when it reports none or the lookup fails.
   */
  capabilities?(entry: NamedModelEntry, credential: Credential, logger?: Logger): Promise<ModelCapabilities | null>;
  /** The `METHOD /path` requests (from the base URL) a host may be sent for `entry`; no others. */
  routes(entry: NamedModelEntry): readonly string[];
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
  /**
   * The request carries the class call option `promptCacheKey`, one value per cacheable prefix, so
   * the provider groups the reuse of a prefix shared across hops and runs.
   */
  readonly promptCacheKey?: true;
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
  listModels?(credential: OwnCredential, url?: string, options?: ListOptions): Promise<readonly ListedModel[]>;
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
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** The thinking level of a named entry that sets none, when the host supplies no setting. */
export const DEFAULT_EFFORT = 'medium';

/** The entry's thinking level, else the host setting's, else the core default. */
const effortOf = (entry: NamedModelEntry, policy?: InferencePolicy) => entry.effort ?? policy?.defaultEffort ?? DEFAULT_EFFORT;

type OpenAiReasoningEffort = NonNullable<ChatOpenAI['reasoning']>['effort'];
type AnthropicEffort = NonNullable<NonNullable<ChatAnthropicInput['outputConfig']>['effort']>;

/** The credential's key; a provider that takes no sign-in token never receives one. */
function apiKeyOf(credential: Credential, subject: string): string {
  if (credential.kind !== 'api-key') throw new ModelPortError('invalid_request', `${subject} requires an API key.`);
  return credential.apiKey;
}

/** A host-routed client holds a placeholder key (the SDKs need one); the guard never sends it. */
const keyOf = (credential: Credential, subject: string) => (credential.kind === 'host' ? 'host-routed' : apiKeyOf(credential, subject));

/** The base URL as the SDKs join their paths to it. */
export const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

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

/**
 * The system instruction as the request's one cache breakpoint. Anthropic caches tools, then
 * system, then messages up to a breakpoint, so this entry holds the prefix every hop of a stage
 * shares; no top-level `cache_control` is sent, whose tail entry the next hop never matches (its
 * last messages differ).
 */
const cacheSystemPrefix = (message: BaseMessage): BaseMessage => (
  SystemMessage.isInstance(message) && typeof message.content === 'string'
    ? new SystemMessage({ content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] })
    : message
);

function createOpenAi(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  return createChatOpenAi({
    model: entry.model,
    // A function is asked for the token on every request: it rotates.
    apiKey: credential.kind === 'token' ? credential.getToken : keyOf(credential, 'OpenAI'),
    configuration: endpoint(entry, credential, OPENAI_BASE_URL),
    useResponsesApi: true,
    maxTokens: entry.maxOutputTokens,
    // A signed-in entry's own rules (zero data retention, no output cap) override the defaults.
    ...policy?.signIn?.chatOptions,
    streaming,
    ...NAMED_PROVIDERS.openai.effort(effortOf(entry, policy)),
  }, policy);
}

/**
 * The `fetch` of a client the host sends for: only the entry's provider routes reach it, without
 * credential headers.
 * @internal test seam: the route check is called without a client.
 */
export function hostedFetch(entry: NamedModelEntry, send: HostFetch, baseURL: string): typeof fetch {
  const routes = NAMED_PROVIDERS[entry.provider].routes(entry);
  return async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(baseURL) || !routes.includes(`${request.method} ${request.url.slice(baseURL.length)}`)) {
      throw new Error('Unexpected request.');
    }
    request.headers.delete('authorization');
    return send(entry, request);
  };
}

/** The client options of a host-routed entry: the host as `fetch`, the endpoint its own. */
const hostOptions = (entry: NamedModelEntry, send: HostFetch, baseURL: string) => (
  { baseURL, fetch: hostedFetch(entry, send, baseURL), dangerouslyAllowBrowser: true }
);

/** The client options of an entry's endpoint; a host-routed entry keeps the provider's `base`. */
function endpoint(entry: NamedModelEntry, credential: Credential, base: string) {
  const baseURL = withoutTrailingSlash(entry.url ?? base);
  if (credential.kind !== 'host') return { baseURL };
  if (baseURL !== base) throw new ModelPortError('no_permission', 'A custom endpoint is not authorized.');
  return hostOptions(entry, credential.send, baseURL);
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

function createAzure(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  const delegated = credential.kind === 'azure-token' ? credential.binding : undefined;
  const interactive = isFoundrySignIn(entry);
  const delegatedResource = !!delegated && isFoundryEndpoint(entry.url ?? '')
    && isFoundryEndpoint(delegated.resource);
  if (credential.kind !== 'host' && (interactive || policy?.environment !== 'node') && !delegatedResource) {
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
    }) : keyOf(credential, `Model entry "${entry.id}"`),
    configuration: credential.kind === 'host' ? hostOptions(entry, credential.send, `${endpoint}${AZURE_V1_PATH}`) : {
      baseURL: `${endpoint}${AZURE_V1_PATH}`,
      fetch: azureFetch(delegated),
      dangerouslyAllowBrowser: delegatedResource && policy?.environment === 'browser',
      ...(delegated ? { fetchOptions: { redirect: 'error' as const } } : {}),
    },
    useResponsesApi: true,
    maxTokens: entry.maxOutputTokens,
    streaming,
    ...NAMED_PROVIDERS.azure.effort(effortOf(entry, policy)),
  }, policy);
}

/** The Anthropic SDK client of an endpoint, for the chat class (its `options`) and the lookup. */
function anthropicClient(apiKey: string, connection: ReturnType<typeof endpoint>, options: ClientOptions = {}): Anthropic {
  return new Anthropic({ ...options, apiKey, webhookKey: null, ...connection });
}

function createAnthropic(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  const retries = policy?.submissionRetries;
  // Eagerly: a refused endpoint fails the port, not its first request.
  const connection = endpoint(entry, credential, ANTHROPIC_BASE_URL);
  const apiKey = keyOf(credential, `Model entry "${entry.id}"`);
  const level = NAMED_PROVIDERS.anthropic.effort(effortOf(entry, policy), policy?.capabilities);
  return new ChatAnthropic({
    model: entry.model,
    apiKey,
    createClient: (options) => anthropicClient(apiKey, connection, options),
    maxTokens: entry.maxOutputTokens,
    streaming,
    ...(retries === undefined ? { maxRetries: 2 } : submissionPolicy(retries)),
    ...level,
    // The SDK refuses a plain request whose output cap could run past ten minutes unless the
    // client sets a request timeout: none, as the generic lane has.
    clientOptions: {
      timeout: NO_REQUEST_TIMEOUT, ...level.clientOptions,
      dangerouslyAllowBrowser: false,
      ...(retries === undefined ? {} : SINGLE_SUBMISSION),
    },
  });
}

const positiveInt = (value: number | null | undefined) => (value && value > 0 ? value : undefined);

/**
 * `list` as a logged listing: the debug log gets the provider and the model count; a failure is a
 * port error, on the error log as every provider failure is, and thrown to the caller.
 */
export function logged(
  provider: NamedProviderId,
  list: (credential: OwnCredential, url: string | undefined, signal: AbortSignal | undefined) => Promise<readonly ListedModel[]>,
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

const LOOKUP_TIMEOUT_MS = 10_000;
const modelCapabilities = new Map<string, ModelCapabilities | null>();

/**
 * The capabilities of an Anthropic model from its Models API, read once per model and session. A
 * failed lookup is the same as none reported (and not kept): the model then gets no thinking
 * level, and the port's warning says so. The request gives up after {@link LOOKUP_TIMEOUT_MS}, so
 * it holds a turn at most 10 s; the debug line names only the status.
 */
async function capabilitiesOf(entry: NamedModelEntry, credential: Credential, logger?: Logger): Promise<ModelCapabilities | null> {
  const known = modelCapabilities.get(entry.model);
  if (known !== undefined) return known;
  const client = anthropicClient(keyOf(credential, 'Anthropic'), endpoint(entry, credential, ANTHROPIC_BASE_URL));
  try {
    const { capabilities } = await client.models.retrieve(entry.model, {}, { maxRetries: 0, timeout: LOOKUP_TIMEOUT_MS });
    modelCapabilities.set(entry.model, capabilities);
    return capabilities;
  } catch (error) {
    const status = error instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : error instanceof Anthropic.APIError ? error.status ?? 'error' : 'error';
    logger?.debug(`model-capabilities lookup failed model=${entry.model} status=${status}`);
    return null;
  }
}

async function listAnthropic(credential: Credential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new Anthropic({ apiKey: apiKeyOf(credential, 'Anthropic'), baseURL: withoutTrailingSlash(url ?? ANTHROPIC_BASE_URL) });
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ limit: 1000 }, { signal })) {
    const maxInputTokens = positiveInt(model.max_input_tokens);
    const maxOutputTokens = positiveInt(model.max_tokens);
    models.push({
      id: model.id,
      name: model.display_name,
      ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    });
  }
  return models;
}

/** OpenAI's list is ids only. A signed-in account lists through its lane. */
async function listOpenAi(credential: Credential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new OpenAI({
    apiKey: apiKeyOf(credential, 'OpenAI'),
    baseURL: withoutTrailingSlash(url ?? OPENAI_BASE_URL),
    organization: null,
    project: null,
  });
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ signal })) models.push({ id: model.id, name: model.id });
  return models;
}

/** The named providers, keyed by the entry's `provider`. */
export const NAMED_PROVIDERS: Readonly<Record<NamedProviderId, NamedProvider>> = {
  azure: {
    api: 'ChatOpenAI/responses/azure-v1',
    create: createAzure,
    routes: () => ['POST /responses'],
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    callOptions: { strict: true },
    forcedToolChoice: true,
    promptCacheKey: true,
    responses: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
  },
  openai: {
    api: 'ChatOpenAI/responses',
    create: createOpenAi,
    routes: () => ['POST /responses'],
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    callOptions: { strict: true },
    forcedToolChoice: true,
    promptCacheKey: true,
    responses: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
    listModels: logged('openai', listOpenAi),
  },
  anthropic: {
    api: 'ChatAnthropic/messages',
    create: createAnthropic,
    routes: ({ model }) => ['POST /v1/messages', `GET /v1/models/${encodeURIComponent(model)}`],
    // The entry's effort is adaptive thinking. A later call in the turn changes the
    // prompt and tools, so a thinking block signed earlier is another conversation:
    // drop that block and continue. The beta header is what makes the drop legal.
    // Each part only where the model's capabilities say it takes it: some models take the level
    // without adaptive thinking, others neither.
    effort: (level, capabilities) => ({
      ...(capabilities?.thinking.types.adaptive.supported ? {
        thinking: {
          type: 'adaptive' as const,
          block_binding: { prefix_mismatch_behavior: 'drop_block' as const },
        },
        clientOptions: { defaultHeaders: { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } },
      } : {}),
      ...(capabilities?.effort.supported && (capabilities.effort as unknown as Record<string, { supported: boolean } | null>)[level]?.supported
        ? { outputConfig: { effort: level as AnthropicEffort } } : {}),
    }),
    capabilities: capabilitiesOf,
    forcedToolChoice: false,
    message: (message) => cacheSystemPrefix(asNativeToolError(message)),
    callOptions: { strict: true },
    structuredOutput: { method: 'jsonSchema' },
    listModels: logged('anthropic', listAnthropic),
  },
};

/**
 * `entry` as a provider chat: the provider's own class, as is, at the level it sends.
 */
function createNamedChat(entry: NamedModelEntry, credential: Credential, inference: InferencePolicy, logger?: Logger): ProviderChat {
  // A host sends each submission once, and polls no background status.
  const policy = credential.kind === 'host' ? { ...inference, submissionRetries: 0, background: undefined } : inference;
  const provider = NAMED_PROVIDERS[entry.provider];
  const { signIn } = policy;
  const auth = credential.kind === 'azure-token' ? credential.kind : entry.auth ?? 'api-key';
  // Streamed only for text the user reads as it arrives (and a structured call where the provider
  // says so); the rest are plain requests. A sign-in requires a stream, so it streams every call.
  const { background: _background, ...foreground } = policy;
  const streamed = provider.create(entry, credential, true, foreground);
  const plain = signIn ? streamed : provider.create(entry, credential, false, foreground);
  const synthesis = provider.responses && !signIn && policy.background
    ? provider.create(entry, credential, false, policy)
    : plain;
  // An OpenAI-class client sends no level for a model name it does not know as a reasoning model,
  // so its own request is the source of the level the trace states.
  const requested = effortOf(entry, policy);
  const params = provider.responses ? (streamed as ChatOpenAI).invocationParams() : undefined;
  const effort = (params ? ('reasoning' in params ? params.reasoning?.effort : undefined)
    : provider.effort(requested, policy.capabilities).outputConfig?.effort) ?? undefined;
  if (effort !== requested) logger?.warn(`thinking level not sent: entry=${entry.id} model=${entry.model} (the model takes none, or its capabilities are unknown)`);
  // The call options of the one resend after a provider refused strict.
  const { strict: _strict, ...lenientOptions } = provider.callOptions;
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: entry.provider, family: entry.model, version: `${provider.api}/${auth}` },
    wire: { lane: 'api-key', reasoningEffort: effort, maxOutputTokens: entry.maxOutputTokens },
    structuredOutput: provider.structuredOutput,
    request: (messages: readonly BaseMessage[], tools, toolChoice, mode) => ({
      model: mode.streamed || (mode.structured && provider.responses) ? streamed
        : mode.phase === 'synthesis' && tools.length > 0 ? synthesis : plain,
      messages: ownProviderState(messages, entry.id).map(signIn?.message ?? provider.message ?? ((message) => message)),
      options: {
        ...(mode.strict ? provider.callOptions : lenientOptions),
        ...(provider.promptCacheKey ? { promptCacheKey: mode.prefixKey } : {}),
      },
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
  entry: NamedModelEntry, credential: Credential, options: ProviderModelPortOptions,
  policy: InferencePolicy & { readonly environment: HostEnvironment },
): ProviderModelPort {
  return new ProviderModelPort(createNamedChat(entry, credential, policy, options.logger), options);
}
