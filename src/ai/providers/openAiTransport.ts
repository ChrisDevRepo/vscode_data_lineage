/**
 * The generic OpenAI-compatible lane: a user-entered endpoint spoken to by `@langchain/openai`'s
 * standard `ChatOpenAI` client over Chat Completions or Responses (`namedProviders.ts` owns Azure,
 * OpenAI and Anthropic). The client uses the host's `globalThis.fetch`. Plain requests wrap it in
 * `validatedFetch` to reject non-JSON bodies. The SDK owns retries.
 * The key reaches only the client's `Authorization` header.
 */
import { classifyRateLimitError } from '@langchain/core/utils/async_caller';
import { AIMessage, type AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { ChatOpenAI, type ChatOpenAIResponses } from '@langchain/openai';
import { createBackgroundSynthesis, type BackgroundAccess } from './backgroundSynthesis';
import { thinkingLevel, type OpenAiModelEntry } from './modelEntries';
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
import type { HostEnvironment } from '../../ports';

/** Why a successful body of a plain request is no completion, if any. */
function replyFailure(text: string, apiType: OpenAiModelEntry['apiType']): ModelPortError | undefined {
  const body = parseJson(text);
  // The provider's own error envelope: the message the streamed path takes from the SDK's error.
  if (isRecord(body) && isRecord(body.error)) return toPortError(new Error(typeof body.error.message === 'string' ? body.error.message : ''), undefined);
  const completed = isRecord(body) && (apiType === 'responses'
    ? Array.isArray(body.output)
    : Array.isArray(body.choices) && body.choices.some((choice) => isRecord(choice) && isRecord(choice.message)));
  return completed ? undefined : new ModelPortError('unsupported_response', NO_EVENT_STREAM);
}

/**
 * Defer body validation until the SDK consumes it, after the SDK's connection retry boundary.
 * The SDK skips parsing a 204, and 204 and 205 cannot carry a body. Use a body-bearing status on
 * the parsing response for those two so the empty body gets the same diagnostic as other replies.
 */
function validatedFetch(apiType: OpenAiModelEntry['apiType']): typeof fetch {
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (!response.ok) return response;
    const { status } = response;
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const text = await response.text();
        const failure = replyFailure(text, apiType);
        if (failure) throw failure;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: status === 204 || status === 205 ? 200 : status, headers });
  };
}

/** A redirect can resend the entire POST even with SDK retries disabled. */
export const SINGLE_SUBMISSION = { maxRetries: 0, fetchOptions: { redirect: 'error' } } as const;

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
  /** Where the host runs; `browser` refuses an Azure endpoint the host did not authorize. */
  readonly environment?: HostEnvironment;
  readonly submissionRetries?: number;
  /** The thinking level of a named entry that sets none; absent: `medium`. */
  readonly defaultEffort?: string;
  /** What the provider reports the model takes; `null`: none reported or unknown. */
  readonly capabilities?: ModelCapabilities | null;
  readonly background?: BackgroundAccess & { readonly statusReadRetries: number };
}

type ChatOpenAiOptions = NonNullable<ConstructorParameters<typeof ChatOpenAI>[0]>;

/**
 * A `ChatOpenAI` client with the retry and header rules every OpenAI-class client here shares. By
 * default the OpenAI SDK retries connection errors, timeouts and 408/409/429/5xx, with backoff,
 * `retry-after`, and the turn's signal ending a pending wait. LangChain builds the SDK client with
 * retries off, so `configuration.maxRetries` restores the SDK's default of 2; `maxRetries: 0` turns
 * off LangChain's second layer, which would also retry other 4xx. No request timeout is set (the
 * SDK aborts at once on 0, so its longest timer stands in): a plain request is one response whose
 * length the generation sets, so only the turn's signal ends a stalled call. `organization` and
 * `project` are `null` so ambient OpenAI env vars never attach headers to another endpoint.
 */
export function createChatOpenAi(
  { configuration, ...options }: ChatOpenAiOptions, policy: InferencePolicy = {},
): ChatOpenAI | ChatOpenAIResponses {
  const { background } = policy;
  const retries = policy.submissionRetries;
  const client = {
    ...options,
    configuration: {
      timeout: NO_REQUEST_TIMEOUT, organization: null, project: null,
      dangerouslyAllowBrowser: false, ...configuration,
      ...(!background && retries === undefined ? { maxRetries: 2 } : SINGLE_SUBMISSION),
    },
    ...(retries === undefined ? { maxRetries: 0 } : submissionPolicy(retries)),
  };
  return background
    ? createBackgroundSynthesis(client, background, background.statusReadRetries)
    : new ChatOpenAI(client);
}

/**
 * The client for one entry. The output cap is the entry's `maxOutputTokens` alone: the client
 * writes the cap key (`max_tokens`, or `max_completion_tokens` for a reasoning model name,
 * `max_output_tokens` on Responses) after `requestBody`, which therefore names no cap.
 * `streaming: false` is LangChain's plain request/response mode (it also sets `disableStreaming`):
 * the SDK retries a 5xx there, never inside a started stream. That client alone carries
 * `validatedFetch`, so a 200 body reaches LangChain only when it holds a completion.
 */
function createChatModel(
  entry: OpenAiModelEntry, apiKey: string, requestBody: Record<string, unknown>,
  streaming: boolean, retries?: number,
): ChatOpenAI | ChatOpenAIResponses {
  const responses = entry.apiType === 'responses';
  return createChatOpenAi({
    model: entry.model,
    apiKey,
    configuration: {
      baseURL: entry.url,
      ...(entry.requestHeaders ? { defaultHeaders: entry.requestHeaders } : {}),
      ...(streaming ? {} : { fetch: validatedFetch(entry.apiType) }),
    },
    useResponsesApi: responses,
    // `store: false` is the client's zero-data-retention mode (`zdrEnabled`); the replayed input
    // is the same as with the body key alone (pinned by the store:false replay tests).
    zdrEnabled: responses && entry.requestBody?.store === false,
    streaming,
    // The Responses wire carries the output cap and a non-strict tool schema.
    ...(responses ? { supportsStrictToolCalling: false } : {}),
    maxTokens: entry.maxOutputTokens,
    modelKwargs: requestBody,
  }, { submissionRetries: retries });
}

/** The SDK's longest timer (about 24 days): no request timeout in practice. */
export const NO_REQUEST_TIMEOUT = 2 ** 31 - 1;

type Verbosity = 'low' | 'medium' | 'high';

const isVerbosity = (value: unknown): value is Verbosity => value === 'low' || value === 'medium' || value === 'high';

/**
 * The entry's `requestBody` split into the verbosity, which goes to the client as its `verbosity`
 * call option, and the rest, which is the client's `modelKwargs`. The client writes `text`
 * (Responses) after `modelKwargs`, so a `text` there would replace the `text.format` of a
 * structured request. On Responses only a `text` that holds nothing but its verbosity moves; any
 * other `text` stays in the body. A null sampling value explicitly omits that parameter.
 */
function splitRequestBody(entry: OpenAiModelEntry): { readonly verbosity?: Verbosity; readonly body: Record<string, unknown> } {
  const body = Object.fromEntries(Object.entries(entry.requestBody ?? {}).filter(
    ([key, value]) => value !== null || (key !== 'temperature' && key !== 'top_p'),
  ));
  const without = (key: string) => Object.fromEntries(Object.entries(body).filter(([name]) => name !== key));
  if (entry.apiType === 'responses') {
    const { text } = body;
    return isRecord(text) && Object.keys(text).length === 1 && isVerbosity(text.verbosity) ? { verbosity: text.verbosity, body: without('text') } : { body };
  }
  return isVerbosity(body.verbosity) ? { verbosity: body.verbosity, body: without('verbosity') } : { body };
}

function responseMetadata(message: BaseMessage): Record<string, unknown> {
  return message.response_metadata as Record<string, unknown>;
}

function isOwnTurn(message: BaseMessage, entryId: string): boolean {
  return responseMetadata(message)[ENTRY_KEY] === entryId;
}

/**
 * The messages one request sends: an assistant turn another endpoint produced loses its provider
 * state (reasoning, response items, ids), which only that endpoint can resolve.
 */
export function ownProviderState(messages: readonly BaseMessage[], entryId: string): BaseMessage[] {
  return messages.map((message) => (
    AIMessage.isInstance(message) && !isOwnTurn(message, entryId)
      ? new AIMessage({ content: message.content, tool_calls: message.tool_calls, name: message.name })
      : message
  ));
}

/**
 * The messages one request sends, as {@link ownProviderState} leaves them. A Responses entry
 * whose `requestBody` sets `store: true` sends only what follows the last of its own responses and
 * names that response, as the request continues it.
 */
function projectMessages(
  messages: readonly BaseMessage[],
  entry: OpenAiModelEntry,
): { readonly messages: BaseMessage[]; readonly previousResponseId?: string } {
  const projected = ownProviderState(messages, entry.id);
  if (entry.apiType !== 'responses' || entry.requestBody?.store !== true) return { messages: projected };
  let last = messages.length - 1;
  while (last >= 0 && !(AIMessage.isInstance(messages[last]) && isOwnTurn(messages[last], entry.id))) last -= 1;
  const id: unknown = last >= 0 ? responseMetadata(messages[last]).id : undefined;
  return typeof id === 'string' && id && last < messages.length - 1
    ? { messages: projected.slice(last + 1), previousResponseId: id }
    : { messages: projected };
}

/** Stops on a provider failure or refusal, using the refusal text when the model supplies it. */
export function checkFinish(message: AIMessageChunk): void {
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
    throw new ModelPortError('blocked', sanitizeProviderError(reason || 'Model declined to respond.'));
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
export function createOpenAiChat(entry: OpenAiModelEntry, apiKey: string, retries?: number): ProviderChat {
  const { verbosity, body } = splitRequestBody(entry);
  const level = thinkingLevel(entry.requestBody);
  // Streamed only for text the user reads as it arrives; tool and structured calls are plain
  // requests.
  const models = {
    streamed: createChatModel(entry, apiKey, body, true, retries),
    plain: createChatModel(entry, apiKey, body, false, retries),
  };
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: 'openai-compatible', family: entry.model, version: entry.apiType },
    wire: { lane: 'api-key', ...(level ? { reasoningEffort: level } : {}), maxOutputTokens: entry.maxOutputTokens },
    // The description is served once, as the function description; the parameters are the
    // schema alone.
    structuredSchema: 'function',
    request(messages, _tools, toolChoice, { streamed, forced }) {
      const request = projectMessages(messages, entry);
      return {
        model: streamed ? models.streamed : models.plain,
        messages: request.messages,
        // A generic endpoint has no forced form every compatible server accepts, so a forced
        // request goes as `auto` and graph feedback handles a turn without a call, unless the entry
        // sets `forcedToolChoice`.
        toolChoice: forced && !entry.forcedToolChoice ? 'auto' : toolChoice,
        options: {
          ...(verbosity ? { verbosity } : {}),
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
  entry: OpenAiModelEntry, apiKey: string, options: ProviderModelPortOptions, retries?: number,
): ProviderModelPort {
  return new ProviderModelPort(createOpenAiChat(entry, apiKey, retries), options);
}
