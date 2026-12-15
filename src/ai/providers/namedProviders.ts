/**
 * The named providers: Azure AI Foundry / Azure OpenAI and OpenAI (`ChatOpenAI` on the Responses
 * API; Azure on its OpenAI-compatible v1 route) and Anthropic (`ChatAnthropic`), each spoken to
 * through its own LangChain class with the options that class offers (thinking level, tool binding,
 * structured output, usage). One table keyed by provider holds what differs: how the model is built
 * from an entry and a credential, how a picker level maps to the class option, and the provider's
 * model listing. Keys reach only the class's credential option.
 *
 * By default the SDK retries for `ChatOpenAI`. `ChatAnthropic` builds its
 * SDK client with retries off, so LangChain's own caller retries there (`maxRetries: 2`, the SDK
 * default; it never retries a 4xx other than 408/429). Only text the user reads as it arrives
 * streams; a tool call is one plain request, so the retry covers a connection reset or a 5xx there
 * (a stream that has started is never retried). A structured call is plain too, except on the
 * Responses lanes.
 */
import type { Logger } from '../../utils/log';
import { isRecord } from '../../utils/isRecord';
import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { ChatAnthropic, type ChatAnthropicInput } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import OpenAI from 'openai';
import type { StructuredOutputMethodOptions } from '@langchain/core/language_models/base';
import { HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { ModelPortError } from '../model/modelPort';
import { sha256 } from '../support/sha256';
import {
  ProviderModelPort,
  providerErrorLine,
  toPortError,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import type { HostEnvironment } from '../../ports';
import { azureEndpoint, type NamedModelEntry, type NamedProviderId } from './modelEntries';
import {
  checkFinish, checkResponsesStream, createChatOpenAi, hasOpenAiReasoning, NO_REQUEST_TIMEOUT, ownProviderState,
  SINGLE_SUBMISSION, submissionPolicy, type InferencePolicy,
} from './openAiTransport';

/**
 * The host sends one request the core built (method, URL, headers, body and cancellation travel
 * inside the standard `Request`) and returns the provider's `Response` unchanged. It authorizes the
 * viewer and model and adds the credentials and endpoint; the core passes only the routes of the
 * entry's provider ({@link NamedProvider.routes}). It must not follow redirects or retry. It takes
 * the origin from its own record of the entry and uses only the path of `request.url`.
 * When the service cannot return a response, reject with
 * `new ModelPortError('provider_error', message)` to end the turn with a viewer-safe reason.
 * Return HTTP errors as responses.
 */
export type HostFetch = (entry: NamedModelEntry, request: Request) => Promise<Response>;

/** The host's HTTP reason before the SDK adds diagnostic text. */
function hostHttpReason(error: unknown): string | undefined {
  if (!(error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) || !error.status) return;
  const reason = error instanceof Anthropic.APIError ? error.apiMessage
    : isRecord(error.error) ? error.error.message : undefined;
  return typeof reason === 'string' && reason.trim() ? `${error.status} ${reason}` : undefined;
}

type ApiKeyCredential = { readonly kind: 'api-key'; readonly apiKey: string };

/** A stored key or a host-owned submission capability for a named model. */
export type Credential = ApiKeyCredential | { readonly kind: 'host'; readonly send: HostFetch };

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

/** The class options, wire format and capabilities of a named provider. */
interface NamedProvider {
  /** Settings for a resource endpoint the user supplies. */
  readonly endpoint?: typeof azureEndpoint;
  /** Prompt for a provider that identifies models by deployment. */
  readonly modelPrompt?: string;
  /** Local library profile limits, looked up without a request to the provider. */
  profileLimits(model: string, credential: ApiKeyCredential): Pick<ListedModel, 'maxInputTokens' | 'maxOutputTokens'>;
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
   * when it reports none. A failed lookup rejects with a port error.
   */
  capabilities?(
    entry: NamedModelEntry, credential: Credential, session: object, logger?: Logger,
  ): Promise<ModelCapabilities | null>;
  /** The `METHOD /path` requests (from the base URL) a host may be sent for `entry`; no others. */
  routes(entry: NamedModelEntry): readonly string[];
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

/**
 * Azure's OpenAI-compatible v1 route: Responses lives at `<endpoint>/openai/v1/responses` with the
 * deployment as `model`; the deployments route (`AzureChatOpenAI`) serves no Responses.
 */
const AZURE_V1_PATH = '/openai/v1';
/** The origin of a host-routed Azure request without `url`: only its path reaches the host. */
const HOST_ROUTED_ORIGIN = 'https://host.invalid';
const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** The thinking level of a named entry that sets none, when the host supplies no setting. */
export const DEFAULT_EFFORT = 'medium';

/** The entry's thinking level, else the host setting's, else the core default. */
const effortOf = (entry: NamedModelEntry, policy?: InferencePolicy) => entry.effort ?? policy?.defaultEffort ?? DEFAULT_EFFORT;

type OpenAiReasoningEffort = NonNullable<ChatOpenAI['reasoning']>['effort'];
type AnthropicEffort = NonNullable<NonNullable<ChatAnthropicInput['outputConfig']>['effort']>;

/** A host-routed client holds a placeholder key (the SDKs need one); the guard never sends it. */
const keyOf = (credential: Credential) => credential.kind === 'host' ? 'host-routed' : credential.apiKey;

/** The base URL as the SDKs join their paths to it. */
const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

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
    apiKey: keyOf(credential),
    configuration: endpoint(entry, credential, OPENAI_BASE_URL),
    useResponsesApi: true,
    maxTokens: entry.maxOutputTokens,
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

function createAzure(entry: NamedModelEntry, credential: Credential, streaming: boolean, policy?: InferencePolicy): NamedChatModel {
  if (credential.kind !== 'host' && policy?.environment !== 'node') {
    throw new ModelPortError('no_permission', 'Browser inference requires a host-authorized transport.');
  }
  const baseURL = `${withoutTrailingSlash(entry.url ?? (credential.kind === 'host' ? HOST_ROUTED_ORIGIN : ''))}${AZURE_V1_PATH}`;
  return createChatOpenAi({
    model: entry.model,
    apiKey: keyOf(credential),
    configuration: credential.kind === 'host'
      ? hostOptions(entry, credential.send, baseURL)
      : { baseURL },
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
  const apiKey = keyOf(credential);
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
      const failure = toPortError(error, signal);
      logger?.error(providerErrorLine(provider, failure), undefined);
      throw failure;
    }
  };
}

const LOOKUP_TIMEOUT_MS = 10_000;
type CapabilityLookups = Map<string, Promise<ModelCapabilities | null>>;
const sessionCapabilities = new WeakMap<object, Map<HostFetch | string, CapabilityLookups>>();

/**
 * Read Anthropic model capabilities once per authorized provider route and chat session.
 * A failed lookup expires immediately and prevents submission. The request gives up
 * after {@link LOOKUP_TIMEOUT_MS} and the debug line names only the status.
 */
function capabilitiesOf(
  entry: NamedModelEntry, credential: Credential, session: object, logger?: Logger,
): Promise<ModelCapabilities | null> {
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
  if (known) return known;

  const client = anthropicClient(keyOf(credential), connection);
  const pending = client.models.retrieve(entry.model, {}, { maxRetries: 0, timeout: LOOKUP_TIMEOUT_MS }).then(
    ({ capabilities }) => capabilities,
    (error: unknown) => {
      lookups.delete(route);
      const status = error instanceof Anthropic.APIConnectionTimeoutError ? 'timeout'
        : error instanceof Anthropic.APIError ? error.status ?? 'error' : 'error';
      logger?.debug(`model-capabilities lookup failed model=${entry.model} status=${status}`);
      throw toPortError(error, undefined, undefined, credential.kind === 'host' ? hostHttpReason(error) : undefined);
    },
  );
  lookups.set(route, pending);
  return pending;
}

async function listAnthropic(credential: ApiKeyCredential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new Anthropic({ apiKey: credential.apiKey, baseURL: withoutTrailingSlash(url ?? ANTHROPIC_BASE_URL) });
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

/** OpenAI's list is ids only. */
async function listOpenAi(credential: ApiKeyCredential, url: string | undefined, signal: AbortSignal | undefined): Promise<readonly ListedModel[]> {
  const client = new OpenAI({
    apiKey: credential.apiKey,
    baseURL: withoutTrailingSlash(url ?? OPENAI_BASE_URL),
    organization: null,
    project: null,
  });
  const models: ListedModel[] = [];
  for await (const model of client.models.list({ signal })) models.push({ id: model.id, name: model.id });
  return models;
}

const openAiProfileLimits: NamedProvider['profileLimits'] = (model, { apiKey }) => (
  new ChatOpenAI({ model, apiKey }).profile
);

/** The named providers, keyed by the entry's `provider`. */
export const NAMED_PROVIDERS: Readonly<Record<NamedProviderId, NamedProvider>> = {
  azure: {
    api: 'ChatOpenAI/responses/azure-v1',
    create: createAzure,
    endpoint: azureEndpoint,
    modelPrompt: 'Name of the model deployment in Azure AI Foundry',
    profileLimits: openAiProfileLimits,
    routes: () => ['POST /responses'],
    effort: (level) => ({ reasoning: { effort: level as OpenAiReasoningEffort } }),
    // Azure requires sequential function calls with strict tool schemas.
    callOptions: { strict: true, parallel_tool_calls: false },
    forcedToolChoice: true,
    responses: true,
    structuredOutput: { method: 'jsonSchema', strict: true },
  },
  openai: {
    api: 'ChatOpenAI/responses',
    create: createOpenAi,
    profileLimits: openAiProfileLimits,
    routes: () => ['POST /responses'],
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
    profileLimits: (model, { apiKey }) => new ChatAnthropic({ model, apiKey }).profile,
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
      ...(capabilities?.effort.supported && capabilities.effort[level as AnthropicEffort]?.supported
        ? { outputConfig: { effort: level as AnthropicEffort } } : {}),
    }),
    capabilities: capabilitiesOf,
    strictSchemaRefused: (message) => (
      /compiled grammar is too large|reduce the number of strict tools/i.test(message)
    ),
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
    : provider.effort(requested, policy.capabilities).outputConfig?.effort) ?? undefined;
  if (effort !== requested) logger?.warn(`thinking level not sent: entry=${entry.id} model=${entry.model} (the model takes none, or its capabilities are unknown)`);
  // Responses can normalize an omitted `strict` to true. Opt out explicitly on the lenient resend.
  const { strict: _strict, ...lenientOptions } = provider.callOptions;
  if (provider.responses) lenientOptions.strict = false;
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: entry.provider, family: entry.model, version: `${provider.api}/api-key` },
    wire: { lane: 'api-key', reasoningEffort: effort, maxOutputTokens: entry.maxOutputTokens },
    structuredOutput: provider.structuredOutput,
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
