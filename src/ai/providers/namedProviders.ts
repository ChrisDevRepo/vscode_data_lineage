/**
 * The named providers: Azure AI Foundry / Azure OpenAI and OpenAI (`ChatOpenAI` on the Responses
 * API) and Anthropic (`ChatAnthropic`), each through its own LangChain class. One table keyed by
 * provider holds what differs: how the model is built, how the host's level maps to the class
 * option, and the provider's model listing. Keys reach only the class's credential option.
 *
 * Retries: `ChatOpenAI` uses the SDK's retries. `ChatAnthropic` builds its SDK client with retries
 * off, so LangChain retries (`maxRetries: 2`; never a 4xx other than 408/429). Only text the user
 * reads as it arrives streams; a plain request keeps the retry for a connection reset or 5xx, and
 * a started stream is never retried. A structured call is plain too, except on the Responses lanes.
 * The Anthropic capabilities lookup is retried by the same caller policy as that generation.
 */
import { sanitizeForLog, type Logger } from '../../utils/log';
import { isRecord } from '../../utils/isRecord';
import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { ChatAnthropic, type ChatAnthropicInput } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import type { StructuredOutputMethodOptions } from '@langchain/core/language_models/base';
import { HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { AsyncCaller } from '@langchain/core/utils/async_caller';
import { cancelledError, ModelPortError } from '../model/modelPort';
import { sha256 } from '../support/sha256';
import {
  ProviderModelPort,
  providerErrorLine,
  toPortError,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import type { HostEnvironment, HostFetch } from '../../ports';
import {
  ANTHROPIC_VERSION_HEADER, ANTHROPIC_VERSION, ANTHROPIC_ADAPTIVE_THINKING,
  ANTHROPIC_BETA_HEADER, ANTHROPIC_THINKING_BINDING_BETA, anthropicBetas, anthropicStrictSchemaRefused,
} from './anthropicProtocol';
import { azureEndpoint, effortOf, levelOf, outputCap, type NamedModelEntry, type NamedProviderId } from './modelEntries';
import { AZURE_V1_PATH, OPENAI_BASE_URL, ANTHROPIC_BASE_URL, hostRoutes } from './hostRoutes';
import {
  checkFinish, checkResponsesStream, createChatOpenAi, hasOpenAiReasoning, NO_REDIRECT, NO_REQUEST_TIMEOUT,
  ownProviderState, SINGLE_SUBMISSION, submissionPolicy, type InferencePolicy,
} from './openAiTransport';

/** The host's HTTP reason before the SDK adds diagnostic text. */
function hostHttpReason(error: unknown): string | undefined {
  if (!(error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) || !error.status) return;
  const reason = error instanceof Anthropic.APIError ? error.apiMessage
    : isRecord(error.error) ? error.error.message : undefined;
  return typeof reason === 'string' && reason.trim() ? `${error.status} ${reason}` : undefined;
}

type ApiKeyCredential = { readonly kind: 'api-key'; readonly apiKey: string; readonly fetch?: typeof fetch };

/** A stored key or a host-owned submission capability for a named model. */
export type Credential = ApiKeyCredential | { readonly kind: 'host'; readonly send: HostFetch };

/** One model a provider's listing offers. */
export interface ListedModel {
  /** What the entry's `requestBody.model` holds. */
  readonly id: string;
  readonly name: string;
  /** The model's own output maximum, listed for an API that requires a cap. */
  readonly maxOutputTokens?: number;
}

/** The chat model of a named entry. */
type NamedChatModel = ReturnType<typeof createChatOpenAi> | ChatAnthropic;

/** The class options, wire format and capabilities of a named provider. */
interface NamedProvider {
  /** Settings for a resource endpoint the user supplies. */
  readonly endpoint?: typeof azureEndpoint;
  /** Prompt for a provider that identifies models by deployment. */
  readonly modelPrompt?: string;
  /**
   * The chat model of `entry` at its level (none in `requestBody`: the host's `defaultEffort`,
   * else `DEFAULT_EFFORT`). `streaming` makes it a stream; otherwise one plain request/response.
   */
  create(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel;
  /**
   * The class option of a thinking level; `capabilities` are what the provider
   * reports for the model, for a provider that reports them.
   */
  effort(level: string | undefined, capabilities?: ModelCapabilities | null): Partial<ChatOpenAI & ChatAnthropicInput>;
  /**
   * The model's capabilities as the provider's API reports them, for a provider that does; `null`
   * when it reports none. A failed lookup rejects with a port error.
   */
  capabilities?(
    entry: NamedModelEntry, credential: Credential, session: object, logger?: Logger,
    environment?: HostEnvironment, options?: CapabilityLookupOptions,
  ): Promise<ModelCapabilities | null>;
  /**
   * The provider's cache reads the tools and system as a prefix, measured: the chat declares
   * `stablePrefixCache`. Absent until measured.
   */
  readonly stablePrefixCache?: true;
  /** Whether provider-specific error wording indicates a rejected strict tool schema. */
  readonly strictSchemaRefused?: (message: string) => boolean;
  /** Native call options for function tools; `strict` makes their arguments schema-bound. */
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
   * `<class>/<api>/api-key`.
   */
  readonly api: string;
  /**
   * The models the provider's API lists; absent where it offers none (Azure: type the deployment
   * name).
   */
  listModels?(credential: ApiKeyCredential, url?: string, options?: ListOptions): Promise<readonly ListedModel[]>;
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

/** The origin of a host-routed Azure request without `url`: only its path reaches the host. */
const HOST_ROUTED_ORIGIN = 'https://host.invalid';

type OpenAiReasoningEffort = NonNullable<ChatOpenAI['reasoning']>['effort'];
type AnthropicEffort = NonNullable<NonNullable<ChatAnthropicInput['outputConfig']>['effort']>;

/** A host-routed client holds a placeholder key (the SDKs need one); the guard never sends it. */
const keyOf = (credential: Credential) => credential.kind === 'host' ? 'host-routed' : credential.apiKey;

/** The base URL as the SDKs join their paths to it. */
const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/** Canonical base URL without trailing slash, matching WHATWG `Request.url`. */
const canonicalBaseUrl = (url: string) => withoutTrailingSlash(new URL(url).href);

function assertKeyedEnvironment(credential: Credential, environment: HostEnvironment | undefined): void {
  if (credential.kind !== 'host' && environment !== 'node') {
    throw new ModelPortError('no_permission', 'Browser inference requires a host-authorized transport.');
  }
}

/**
 * A status-error tool result as the Anthropic `tool_result` block with `is_error: true`
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls#handling-errors-with-is_error),
 * the content path LangChain documents:
 * https://docs.langchain.com/oss/javascript/langchain/messages.
 * `ChatAnthropic` drops `ToolMessage.status`, so the trace states the Anthropic wire. Delete this
 * when the guard test in `anthropic-tool-error.test.ts` fails.
 */
const asNativeToolError = (message: BaseMessage): BaseMessage => (
  ToolMessage.isInstance(message) && message.status === 'error'
    ? new HumanMessage({ content: [{ type: 'tool_result', tool_use_id: message.tool_call_id, is_error: true, content: message.content }] })
    : message
);

/**
 * The system instruction as the request's one cache breakpoint: the prefix every hop of a stage
 * shares. No top-level `cache_control`, whose tail entry the next hop never matches.
 */
const cacheSystemPrefix = (message: BaseMessage): BaseMessage => (
  SystemMessage.isInstance(message) && typeof message.content === 'string'
    ? new SystemMessage({ content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] })
    : message
);

/**
 * The class option of the host's level, for an entry that states none; the entry's own goes in
 * `modelKwargs` as written. The class sends its option only for a reasoning-model name.
 */
function hostLevel(entry: NamedModelEntry, policy?: InferencePolicy): Pick<ChatOpenAI, 'reasoning'> {
  const level = levelOf(entry) === undefined ? effortOf(entry, policy) : undefined;
  if (level === undefined) return {};
  const { reasoning } = entry.requestBody;
  return { reasoning: { ...(isRecord(reasoning) ? reasoning : {}), ...NAMED_PROVIDERS[entry.provider].effort(level).reasoning } };
}

function createOpenAi(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  return createChatOpenAi({
    model: entry.model,
    apiKey: keyOf(credential),
    configuration: endpoint(entry, credential, OPENAI_BASE_URL),
    useResponsesApi: true,
    streaming,
    modelKwargs: entry.requestBody,
    ...hostLevel(entry, policy),
  }, policy);
}

/**
 * The `fetch` of a client the host sends for: only the entry's provider routes reach it, without
 * credential headers.
 * @internal test seam: the route check is called without a client.
 */
export function hostedFetch(entry: NamedModelEntry, send: HostFetch, baseURL: string): typeof fetch {
  const routes = hostRoutes(entry);
  const canonical = canonicalBaseUrl(baseURL);
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!request.url.startsWith(`${canonical}/`) ||
        !routes.includes(`${request.method} ${request.url.slice(url.origin.length)}`)) {
      throw new Error('Unexpected request.');
    }
    request.headers.delete('authorization');
    request.headers.delete('x-api-key');
    return send(entry, request);
  };
}

/** The client options of a host-routed entry: the host as `fetch`, the endpoint its own. */
const hostOptions = (entry: NamedModelEntry, send: HostFetch, baseURL: string) => (
  { baseURL, fetch: hostedFetch(entry, send, baseURL), dangerouslyAllowBrowser: true }
);

/** The client options of a stored key: the host's `fetch` when it supplies one. */
const keyedOptions = ({ fetch }: ApiKeyCredential, baseURL: string) => ({ baseURL, ...(fetch && { fetch }) });

/** The client options of an entry's endpoint; a host-routed entry keeps the provider's `base`. */
function endpoint(entry: NamedModelEntry, credential: Credential, base: string) {
  const baseURL = canonicalBaseUrl(entry.url ?? base);
  if (credential.kind !== 'host') return keyedOptions(credential, baseURL);
  if (baseURL !== canonicalBaseUrl(base)) throw new ModelPortError('no_permission', 'A custom endpoint is not authorized.');
  return hostOptions(entry, credential.send, baseURL);
}

function createAzure(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  const baseURL = `${withoutTrailingSlash(entry.url ?? (credential.kind === 'host' ? HOST_ROUTED_ORIGIN : ''))}${AZURE_V1_PATH}`;
  return createChatOpenAi({
    model: entry.model,
    apiKey: keyOf(credential),
    configuration: credential.kind === 'host'
      ? hostOptions(entry, credential.send, baseURL)
      : keyedOptions(credential, baseURL),
    useResponsesApi: true,
    streaming,
    modelKwargs: entry.requestBody,
    ...hostLevel(entry, policy),
  }, policy);
}

/** The Anthropic SDK client of an endpoint, for the chat class (its `options`) and the lookup. */
function anthropicClient(apiKey: string, connection: ReturnType<typeof endpoint>, options: ClientOptions = {}): Anthropic {
  return new Anthropic({
    ...NO_REDIRECT, ...options, apiKey, webhookKey: null, ...connection,
    fetchOptions: { ...options.fetchOptions, ...NO_REDIRECT.fetchOptions },
    defaultHeaders: { [ANTHROPIC_VERSION_HEADER]: ANTHROPIC_VERSION, ...options.defaultHeaders },
  });
}

/**
 * The LangChain retry policy of a call made from this process: the host's explicit
 * `submissionRetries` (a throttling refusal with a retry interval only), else the default of two
 * retries with the caller's own rules. The SDK's retries stay off under both.
 */
const retryPolicyOf = (retries: number | undefined) => (
  retries === undefined ? { maxRetries: 2 } : submissionPolicy(retries)
);

function createAnthropic(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  const retries = policy?.submissionRetries;
  // Eagerly: a refused endpoint fails the port, not its first request.
  const connection = endpoint(entry, credential, ANTHROPIC_BASE_URL);
  const apiKey = keyOf(credential);
  const level = NAMED_PROVIDERS.anthropic.effort(effortOf(entry, policy), policy?.capabilities);
  // The client spreads `invocationKwargs` over its own parameters, so the entry's `output_config`
  // goes as the class option, which also holds the answer format; its fields win over the host's.
  const { output_config: written, ...rest } = entry.requestBody;
  const outputConfig = { ...level.outputConfig, ...(isRecord(written) ? written : {}) } as ChatAnthropicInput['outputConfig'] & object;
  return new ChatAnthropic({
    model: entry.model,
    apiKey,
    createClient: (options) => anthropicClient(apiKey, connection, options),
    streaming,
    ...retryPolicyOf(retries),
    ...level,
    ...(Object.keys(outputConfig).length > 0 ? { outputConfig } : {}),
    // With `betas` the class sends its own beta header, which replaces the client's.
    ...(isRecord(written) && written.task_budget ? { betas: anthropicBetas(level.thinking, true) } : {}),
    // Without `max_tokens` in the entry none is sent, not a default cap of the class.
    invocationKwargs: { max_tokens: undefined, ...rest },
    // The SDK refuses a plain request whose output cap could run past ten minutes unless the
    // client sets a request timeout: none, as the generic lane has.
    clientOptions: {
      timeout: NO_REQUEST_TIMEOUT, ...level.clientOptions,
      dangerouslyAllowBrowser: false,
      ...(retries === undefined ? {} : SINGLE_SUBMISSION),
      fetchOptions: { ...level.clientOptions?.fetchOptions, ...NO_REDIRECT.fetchOptions },
    },
  });
}

const positiveInt = (value: number | null | undefined) => (value && value > 0 ? value : undefined);

/**
 * `list` as a logged listing: the debug log gets the provider and the model count; a failure is a
 * port error, on the error log as every provider failure is, and thrown to the caller.
 */
function logged(
  provider: NamedProviderId,
  list: (credential: ApiKeyCredential, url: string | undefined, signal: AbortSignal | undefined) => Promise<readonly ListedModel[]>,
): NonNullable<NamedProvider['listModels']> {
  return async (credential, url, { signal, logger } = {}) => {
    try {
      const models = await list(credential, url, signal);
      logger?.debug(`model-list provider=${provider} count=${models.length}`);
      return models;
    } catch (error) {
      const failure = toPortError(error, signal, undefined, undefined, credential.apiKey);
      logger?.error(providerErrorLine(provider, failure, undefined, credential.apiKey), undefined);
      throw failure;
    }
  };
}

const LOOKUP_TIMEOUT_MS = 10_000;
type CapabilityLookups = Map<string, Promise<ModelCapabilities | null>>;
const sessionCapabilities = new WeakMap<object, Map<HostFetch | string, CapabilityLookups>>();

/** Ends one turn's wait for the shared lookup; the lookup runs on for the other turns. */
const WAITER = new AsyncCaller({ maxRetries: 0, onFailedAttempt: (error) => { throw error; } });

function awaiting(lookup: Promise<ModelCapabilities | null>, signal?: AbortSignal): Promise<ModelCapabilities | null> {
  if (!signal) return lookup;
  return WAITER.callWithOptions({ signal }, () => lookup).catch((error: unknown) => {
    throw signal.aborted ? cancelledError() : error;
  });
}

/** What a turn brings to the lookup besides the entry. */
interface CapabilityLookupOptions {
  /** The host's `submissionRetries`; omit it for the default of the generation. */
  readonly submissionRetries?: number;
  /** Ends this turn's wait; the lookup shared by the session goes on. */
  readonly signal?: AbortSignal;
}

/**
 * Read Anthropic model capabilities once per authorized provider route and chat session.
 * A failed lookup expires immediately and prevents submission. It is retried by the retry policy of
 * the generation that follows it: the host's `submissionRetries` when set, else the default; a host
 * route sends it once, as it sends each request ({@link HostFetch}). Each attempt gives up after
 * {@link LOOKUP_TIMEOUT_MS} and the debug line names only the final status. An aborted
 * `options.signal` ends that turn's wait at once, not the shared lookup.
 */
function capabilitiesOf(
  entry: NamedModelEntry, credential: Credential, session: object, logger?: Logger,
  environment?: HostEnvironment, options: CapabilityLookupOptions = {},
): Promise<ModelCapabilities | null> {
  assertKeyedEnvironment(credential, environment);
  // A turn stopped before this call (while its key was read) neither starts nor joins a lookup.
  if (options.signal?.aborted) return Promise.reject(cancelledError());
  const connection = endpoint(entry, credential, ANTHROPIC_BASE_URL);
  const grant = credential.kind === 'host' ? credential.send : sha256(credential.apiKey);
  // The host chooses the actual endpoint and key from its record for this entry.
  const route = JSON.stringify([
    connection.baseURL, entry.model, credential.kind === 'host' ? entry.id : null,
  ]);
  const grants = sessionCapabilities.get(session) ?? new Map<HostFetch | string, CapabilityLookups>();
  const lookups: CapabilityLookups = grants.get(grant) ?? new Map();
  sessionCapabilities.set(session, grants);
  grants.set(grant, lookups);
  const known = lookups.get(route);
  if (known) return awaiting(known, options.signal);

  const client = anthropicClient(keyOf(credential), connection);
  // As the generation: a host sends each submission once (`createNamedChat`).
  const caller = new AsyncCaller(retryPolicyOf(credential.kind === 'host' ? 0 : options.submissionRetries));
  const pending = caller.call(() => client.models.retrieve(entry.model, {}, { maxRetries: 0, timeout: LOOKUP_TIMEOUT_MS })).then(
    ({ capabilities }) => capabilities,
    (error: unknown) => {
      lookups.delete(route);
      const status = error instanceof Anthropic.APIConnectionTimeoutError ? 'timeout'
        : error instanceof Anthropic.APIError ? error.status ?? 'error' : 'error';
      logger?.debug(`model-capabilities lookup failed model=${sanitizeForLog(entry.model)} status=${status}`);
      throw toPortError(error, undefined, undefined, credential.kind === 'host' ? hostHttpReason(error) : undefined, credential.kind === 'api-key' ? credential.apiKey : undefined);
    },
  );
  lookups.set(route, pending);
  return awaiting(pending, options.signal);
}

async function listAnthropic(credential: ApiKeyCredential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = anthropicClient(
    credential.apiKey, keyedOptions(credential, withoutTrailingSlash(url ?? ANTHROPIC_BASE_URL)),
  );
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ limit: 1000 }, { signal })) {
    const maxOutputTokens = positiveInt(model.max_tokens);
    models.push({
      id: model.id,
      name: model.display_name,
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    });
  }
  return models;
}

/** OpenAI's list is ids only. */
async function listOpenAi(credential: ApiKeyCredential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new OpenAI({
    ...NO_REDIRECT,
    apiKey: credential.apiKey,
    ...keyedOptions(credential, withoutTrailingSlash(url ?? OPENAI_BASE_URL)),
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
    endpoint: azureEndpoint,
    modelPrompt: 'Name of the model deployment in Azure AI Foundry',
    effort: (level) => level === undefined ? {} : { reasoning: { effort: level as OpenAiReasoningEffort } },
    // Azure requires sequential function calls with strict tool schemas.
    callOptions: { strict: true, parallel_tool_calls: false },
    forcedToolChoice: true,
    responses: true,
    stablePrefixCache: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
  },
  openai: {
    api: 'ChatOpenAI/responses',
    create: createOpenAi,
    effort: (level) => level === undefined ? {} : { reasoning: { effort: level as OpenAiReasoningEffort } },
    callOptions: { strict: true },
    forcedToolChoice: true,
    responses: true,
    stablePrefixCache: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
    listModels: logged('openai', listOpenAi),
  },
  anthropic: {
    api: 'ChatAnthropic/messages',
    create: createAnthropic,
    // The entry's effort is adaptive thinking. A later call in the turn changes the prompt and
    // tools, so a thinking block signed earlier is another conversation: drop that block and
    // continue. The beta header makes the drop legal. Each part only where the model's
    // capabilities take it (some models take the level without adaptive thinking).
    effort: (level, capabilities) => ({
      ...(capabilities?.thinking.types.adaptive.supported ? {
        thinking: ANTHROPIC_ADAPTIVE_THINKING,
        clientOptions: { defaultHeaders: { [ANTHROPIC_BETA_HEADER]: ANTHROPIC_THINKING_BINDING_BETA } },
      } : {}),
      ...(level && capabilities?.effort.supported && capabilities.effort[level as AnthropicEffort]?.supported
        ? { outputConfig: { effort: level as AnthropicEffort } } : {}),
    }),
    capabilities: capabilitiesOf,
    strictSchemaRefused: anthropicStrictSchemaRefused,
    forcedToolChoice: false,
    message: (message) => cacheSystemPrefix(asNativeToolError(message)),
    callOptions: { strict: true },
    structuredOutput: { method: 'jsonSchema' },
    listModels: logged('anthropic', listAnthropic),
  },
};

/** `entry` as a provider chat: the provider's own class, at the level it sends. */
function createNamedChat(entry: NamedModelEntry, credential: Credential, inference: InferencePolicy, logger?: Logger): ProviderChat {
  assertKeyedEnvironment(credential, inference.environment);
  // A host sends each submission once, and polls no background status.
  const policy = credential.kind === 'host' ? { ...inference, submissionRetries: 0, background: undefined } : inference;
  const provider = NAMED_PROVIDERS[entry.provider];
  // Streamed only for text the user reads as it arrives (and a structured call where the provider
  // says so); the rest are plain requests.
  const { background: _background, ...foreground } = policy;
  const streamed = provider.create(entry, credential, true, foreground);
  const plain = provider.create(entry, credential, false, foreground);
  const synthesis = provider.responses && policy.background
    ? provider.create(entry, credential, false, policy)
    : plain;
  // An OpenAI-class client sends no level for a model name it does not know as a reasoning model,
  // so its own request is the source of the level the trace states.
  const requested = effortOf(entry, policy);
  const params = provider.responses ? (streamed as ChatOpenAI).invocationParams() : undefined;
  const effort = (params ? ('reasoning' in params ? params.reasoning?.effort : undefined)
    : levelOf(entry) ?? provider.effort(requested, policy.capabilities).outputConfig?.effort) ?? undefined;
  if (requested !== undefined && effort !== requested) logger?.warn(`thinking level not sent: entry=${sanitizeForLog(entry.id)} model=${sanitizeForLog(entry.model)} (the model takes none, or its capabilities are unknown)`);
  // Responses can normalize an omitted `strict` to true. Opt out explicitly on the lenient resend.
  const { strict: _strict, ...lenientOptions } = provider.callOptions;
  if (provider.responses) lenientOptions.strict = false;
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: entry.provider, family: entry.model, version: `${provider.api}/api-key` },
    apiKey: credential.kind === 'api-key' ? credential.apiKey : undefined,
    wire: { lane: 'api-key', ...(effort ? { reasoningEffort: effort } : {}), maxOutputTokens: outputCap(entry.requestBody) },
    structuredOutput: provider.structuredOutput,
    stablePrefixCache: provider.stablePrefixCache,
    request: (messages: readonly BaseMessage[], tools, toolChoice, mode) => ({
      model: mode.streamed || (mode.structured && provider.responses) ? streamed
        : mode.phase === 'synthesis' && tools.length > 0 ? synthesis : plain,
      messages: ownProviderState(messages, entry.id).map(provider.message ?? ((message) => message)),
      options: tools.length > 0 && !mode.structured
        ? (mode.strict ? provider.callOptions : lenientOptions)
        : undefined,
      // A provider that refuses a forced tool call gets `auto`.
      toolChoice: mode.forced && !provider.forcedToolChoice ? 'auto' : toolChoice,
    }),
    check: checkFinish,
    hasProviderState: provider.responses ? hasOpenAiReasoning : undefined,
    strictSchemaRefused: provider.strictSchemaRefused,
    errorMessage: credential.kind === 'host' ? hostHttpReason : undefined,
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
