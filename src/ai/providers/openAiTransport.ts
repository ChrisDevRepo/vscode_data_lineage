/**
 * The generic OpenAI-compatible lane: a user-entered endpoint spoken to by `ChatOpenAI` over Chat
 * Completions or Responses (`namedProviders.ts` owns Azure, OpenAI and Anthropic). Plain requests
 * wrap the host's fetch in `validatedFetch` to reject non-JSON bodies. The SDK owns retries. The
 * key reaches only the client's `Authorization` header.
 */
import { classifyRateLimitError } from '@langchain/core/utils/async_caller';
import { AIMessage, SystemMessage, type AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { ChatOpenAI, type ChatOpenAICompletions, type ChatOpenAIResponses } from '@langchain/openai';
import { createBackgroundSynthesis, type BackgroundAccess } from './backgroundSynthesis';
import { hostHttpReason } from './hostHttpReason';
import type { hostOptions } from './hostRoutes';
import { EntryCompletions, EntryResponses } from './entryRequest';
import { entryBody, outputCap, thinkingLevel, type OpenAiModelEntry } from './modelEntries';
import {
  ENTRY_KEY,
  ProviderModelPort,
  toPortError,
  NO_EVENT_STREAM,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import { ModelPortError } from '../model/modelPort';
import { isRecord } from '../../utils/isRecord';
import { parseJson } from '../support/inputNormalization';
import { sanitizeProviderError } from '../support/text';
import { systemPromptHash } from '../observability/wireLog';
import type { HostEnvironment } from '../../ports';

/** Why a successful body of a plain request is no completion, if any. */
function replyFailure(text: string, apiType: OpenAiModelEntry['apiType'], apiKey?: string): ModelPortError | undefined {
  const body = parseJson(text);
  // The provider's own error envelope: the message the streamed path takes from the SDK's error.
  if (isRecord(body) && isRecord(body.error)) {
    return toPortError(new Error(typeof body.error.message === 'string' ? body.error.message : ''), undefined, undefined, undefined, apiKey);
  }
  const completed = isRecord(body) && (apiType === 'responses'
    ? Array.isArray(body.output)
    : Array.isArray(body.choices) && body.choices.some((choice) => isRecord(choice) && isRecord(choice.message)));
  return completed ? undefined : new ModelPortError('unsupported_response', NO_EVENT_STREAM);
}

/**
 * Defers body validation until the SDK consumes it, past its connection retry boundary. The SDK
 * skips parsing a 204, and 204/205 cannot carry a body, so those two are sent as 200 and the empty
 * body gets the same diagnostic as other replies.
 */
function validatedFetch(apiType: OpenAiModelEntry['apiType'], apiKey?: string, send?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await (send ?? globalThis.fetch)(input, init);
    if (!response.ok) return response;
    const { status } = response;
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const text = await response.text();
        const failure = replyFailure(text, apiType, apiKey);
        if (failure) throw failure;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: status === 204 || status === 205 ? 200 : status, headers });
  };
}

/** A redirect can resend the entire POST even with SDK retries disabled. */
export const NO_REDIRECT = { fetchOptions: { redirect: 'error' } } as const;
export const SINGLE_SUBMISSION = { maxRetries: 0, ...NO_REDIRECT } as const;

/** Explicit limits permit only a pre-execution throttling refusal with a retry interval. */
export function submissionPolicy(maxRetries: number) {
  return {
    maxRetries,
    onFailedAttempt(error: unknown) {
      if (!isRecord(error) || error.status !== 429 || !(error.headers instanceof Headers)
        || !error.headers.has('retry-after') || error.headers.get('x-should-retry') === 'false') throw error;
      const limit = classifyRateLimitError(error);
      if (limit?.action !== 'wait') throw error;
      error.retryAfterMs = limit.retryAfterMs;
    },
  };
}

/** Host policy for one authorized model. Background access is scoped to synthesis calls. */
export interface InferencePolicy {
  /** Where the host runs; anything other than `node` refuses keyed named-provider inference. */
  readonly environment?: HostEnvironment;
  readonly submissionRetries?: number;
  /** The thinking level of a named entry that sets none; absent: none (provider default). */
  readonly defaultEffort?: string;
  /** What the provider reports the model takes; `null`: none reported or unknown. */
  readonly capabilities?: ModelCapabilities | null;
  readonly background?: BackgroundAccess & { readonly statusReadRetries: number };
}

type Connection = string | ReturnType<typeof hostOptions>;
type ChatOpenAiOptions = NonNullable<ConstructorParameters<typeof ChatOpenAI>[0]>;

/**
 * The client of the API the caller chose, with the retry and header rules every OpenAI-class
 * client here shares. The SDK retries connection errors, timeouts and 408/409/429/5xx with
 * backoff and `retry-after`; the turn's signal ends a pending wait. LangChain builds the SDK
 * client with retries off, so `configuration.maxRetries` restores the SDK's default of 2, and
 * `maxRetries: 0` turns off LangChain's second layer, which would also retry other 4xx. No
 * request timeout is set: a plain request is one response whose length the generation sets, so
 * only the turn's signal ends a stalled call. Node's `fetch` has a limit of its own (300 s without
 * headers), so a Node host supplies one without it (`ModelPortSources.keyedFetch`). `ChatOpenAI`
 * itself picks Responses for some model names, so Chat Completions has its own class.
 * `organization` and `project` are `null` so ambient OpenAI env vars never attach headers to
 * another endpoint.
 */
export function createChatOpenAi(
  { configuration, ...options }: ChatOpenAiOptions, policy: InferencePolicy = {},
): ChatOpenAI | ChatOpenAICompletions | ChatOpenAIResponses {
  const { background } = policy;
  const retries = policy.submissionRetries;
  const client = {
    ...options,
    // `store: false` is the client's zero-data-retention mode (`zdrEnabled`): it replays each item
    // without its output-only fields.
    zdrEnabled: options.useResponsesApi === true && options.modelKwargs?.store === false,
    configuration: {
      timeout: NO_REQUEST_TIMEOUT, organization: null, project: null,
      dangerouslyAllowBrowser: false, ...configuration,
      ...(!background && retries === undefined ? { maxRetries: 2 } : SINGLE_SUBMISSION),
      fetchOptions: { ...configuration?.fetchOptions, ...NO_REDIRECT.fetchOptions },
    },
    ...(retries === undefined ? { maxRetries: 0 } : submissionPolicy(retries)),
  };
  if (background) return createBackgroundSynthesis(client, background, background.statusReadRetries);
  return options.useResponsesApi
    ? new ChatOpenAI({ ...client, responses: new EntryResponses(client) })
    : new EntryCompletions(client);
}

/**
 * The client for one entry. `requestBody` goes as `modelKwargs`, cap included; no cap option is
 * set, so without one in it no cap is sent. `streaming: false` is
 * LangChain's plain mode (`disableStreaming`); the SDK retries a 5xx there, never inside a started
 * stream. Only this client carries `validatedFetch`, so a 200 body reaches LangChain only when it
 * holds a completion.
 */
function createChatModel(
  entry: OpenAiModelEntry, connection: Connection, requestBody: Record<string, unknown>,
  streaming: boolean, retries?: number, send?: typeof fetch,
): ReturnType<typeof createChatOpenAi> {
  const responses = entry.apiType === 'responses';
  const hosted = typeof connection !== 'string';
  const apiKey = hosted ? undefined : connection;
  const transport = hosted ? connection.fetch : send;
  return createChatOpenAi({
    model: entry.model,
    apiKey: apiKey ?? 'host-routed',
    configuration: {
      ...(hosted ? connection : { baseURL: entry.url, defaultHeaders: entry.requestHeaders }),
      ...(streaming ? transport && { fetch: transport } : { fetch: validatedFetch(entry.apiType, apiKey, transport) }),
    },
    useResponsesApi: responses,
    streaming,
    // The Responses wire carries a non-strict tool schema.
    ...(responses ? { supportsStrictToolCalling: false } : {}),
    modelKwargs: requestBody,
  }, { submissionRetries: retries });
}

/** The SDK aborts at once on a 0 timeout, so its longest timer (about 24 days) stands in. */
export const NO_REQUEST_TIMEOUT = 2 ** 31 - 1;

function responseMetadata(message: BaseMessage): Record<string, unknown> {
  return message.response_metadata as Record<string, unknown>;
}

function isOwnTurn(message: BaseMessage, entryId: string): boolean {
  return responseMetadata(message)[ENTRY_KEY] === entryId;
}

const FOREIGN_THINKING_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning']);

/**
 * The messages one request sends: an assistant turn another endpoint produced loses its provider
 * state (reasoning, response items, ids), which only that endpoint can resolve.
 */
export function ownProviderState(messages: readonly BaseMessage[], entryId: string): BaseMessage[] {
  return messages.map((message) => {
    if (!AIMessage.isInstance(message) || isOwnTurn(message, entryId)) return message;
    const content = Array.isArray(message.content)
      ? message.content.filter(block => !(isRecord(block) && FOREIGN_THINKING_TYPES.has(String(block.type))))
      : message.content;
    return new AIMessage({ content, tool_calls: message.tool_calls, name: message.name });
  });
}

/**
 * A stored Responses turn can continue its last response when the system instruction matches.
 * Replay when it changes because the stored input contains the previous instruction.
 */
function projectMessages(
  messages: readonly BaseMessage[],
  entry: OpenAiModelEntry,
): {
  readonly messages: BaseMessage[];
  readonly previousResponseId?: string;
  readonly systemInstructionHash?: string;
} {
  const projected = ownProviderState(messages, entry.id);
  if (entry.apiType !== 'responses' || entry.requestBody.store !== true) return { messages: projected };
  const first = messages[0];
  const instruction = first && SystemMessage.isInstance(first) ? first.text : '';
  const systemInstructionHash = systemPromptHash(instruction);
  let last = messages.length - 1;
  while (last >= 0 && !(AIMessage.isInstance(messages[last]) && isOwnTurn(messages[last], entry.id))) last -= 1;
  const previous = last >= 0 ? responseMetadata(messages[last]) : undefined;
  const id = previous?.id;
  if (typeof id === 'string' && id && last < messages.length - 1
      && previous?.systemInstructionHash === systemInstructionHash) {
    return { messages: projected.slice(last + 1), previousResponseId: id, systemInstructionHash };
  }
  return { messages: projected, systemInstructionHash };
}

/** Stops on a provider failure or refusal, using the refusal text when the model supplies it. */
export function checkFinish(message: AIMessageChunk, apiKey?: string): void {
  const {
    finish_reason: finish, normalized_finish_reason: normalized, incomplete_details: incomplete, status,
  } = message.response_metadata;
  if (finish === 'error' || normalized === 'error') {
    throw new ModelPortError('provider_error', 'Provider ended the generation with finish_reason error.');
  }
  const { refusal } = message.additional_kwargs;
  if (typeof refusal === 'string' || finish === 'refusal' || finish === 'content_filter'
    || normalized === 'refusal' || normalized === 'content_filter'
    || (isRecord(incomplete) && incomplete.reason === 'content_filter')) {
    const reason = typeof refusal === 'string' ? refusal
      : message.contentBlocks.find(block => block.type === 'refusal')?.refusal;
    throw new ModelPortError('blocked', sanitizeProviderError(reason || 'Model declined to respond.', apiKey));
  }
  if (status !== undefined && status !== 'completed' && !(status === 'incomplete' && normalized === 'length')) {
    throw new ModelPortError('provider_error', 'The Responses reply did not complete successfully.');
  }
}

/** Responses streams publish their status with the terminal event, after the last output item. */
export function checkResponsesStream(message: AIMessageChunk): void {
  const { status } = message.response_metadata;
  if (status !== 'completed' && status !== 'incomplete') {
    throw new ModelPortError('provider_error', 'The Responses stream ended without a terminal event.');
  }
}

/** Whether OpenAI-compatible metadata carries replayable reasoning outside content blocks. */
export function hasOpenAiReasoning(message: AIMessage): boolean {
  const { reasoning, reasoning_content: reasoningContent } = message.additional_kwargs;
  return Boolean(reasoning || reasoningContent);
}

/**
 * `entry` as a provider chat: `ChatOpenAI` as is, with the entry's request mapping; the thinking
 * level is a `requestBody` key like any other.
 * @internal test seam: tests pass call options such as `response_format` to the chat it returns.
 */
export function createOpenAiChat(entry: OpenAiModelEntry, connection: Connection, retries?: number, send?: typeof fetch): ProviderChat {
  const body = entryBody(entry);
  const level = thinkingLevel(entry.requestBody);
  // Streamed only for text the user reads as it arrives; tool and structured calls are plain
  // requests.
  const models = {
    streamed: createChatModel(entry, connection, body, true, retries, send),
    plain: createChatModel(entry, connection, body, false, retries, send),
  };
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: 'openai-compatible', family: entry.model, version: entry.apiType },
    apiKey: typeof connection === 'string' ? connection : undefined,
    errorMessage: typeof connection === 'string' ? undefined : hostHttpReason,
    wire: { lane: 'api-key', ...(level ? { reasoningEffort: level } : {}), maxOutputTokens: outputCap(entry.requestBody) },
    // The description is served once, as the function description; the parameters are the
    // schema alone.
    structuredSchema: 'function',
    request(messages, _tools, toolChoice, { streamed, forced }) {
      const request = projectMessages(messages, entry);
      return {
        model: streamed ? models.streamed : models.plain,
        messages: request.messages,
        systemInstructionHash: request.systemInstructionHash,
        // A generic endpoint has no forced form every compatible server accepts, so a forced
        // request goes as `auto` and graph feedback handles a turn without a call, unless the entry
        // sets `forcedToolChoice`.
        toolChoice: forced && !entry.forcedToolChoice ? 'auto' : toolChoice,
        options: {
          ...(request.previousResponseId ? { previous_response_id: request.previousResponseId } : {}),
        },
      };
    },
    check: checkFinish,
    hasProviderState: hasOpenAiReasoning,
    finishStream: entry.apiType === 'responses' ? checkResponsesStream : undefined,
  };
}

/** The model port over one entry: the connection a turn runs on once the user picked the entry. */
export function createProviderModelPort(
  entry: OpenAiModelEntry, connection: Connection, options: ProviderModelPortOptions, retries?: number, send?: typeof fetch,
): ProviderModelPort {
  return new ProviderModelPort(createOpenAiChat(entry, connection, retries, send), options);
}
