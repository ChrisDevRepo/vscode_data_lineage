/**
 * The one provider kind: an OpenAI-compatible endpoint, spoken to by `@langchain/openai`'s standard
 * `ChatOpenAI` client over Chat Completions or Responses. Azure is a `/openai/v1/` base URL and
 * Anthropic its `/v1/` chat-completions URL; nothing here branches on a vendor. The client uses
 * the host's `globalThis.fetch` (VS Code patches it for proxy support; the plain client wraps it
 * with `validatedFetch` to reject non-JSON bodies), so no agent is injected; the retry is the SDK's
 * and the request timeout the entry's (see `createChatModel`). The key reaches only the client's `Authorization` header.
 */
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import type { OpenAiModelEntry } from './modelEntries';
import {
  ENTRY_KEY,
  ProviderModelPort,
  toPortError,
  NO_EVENT_STREAM,
  type ChatTool,
  type ProviderChat,
  type ProviderModelPortOptions,
} from '../model/providerModelPort';
import { ModelPortError } from '../model/modelPort';
import { isRecord } from '../../utils/isRecord';

/**
 * What the Responses client sends unless the entry's `requestBody` names the key: the response is
 * stored (a request continues from it by id) and carries its encrypted reasoning. The settings
 * schema names both for the user. `include` goes as the client's `include` call option;
 * `store: true` has no client option (it is the server's default), so it is the one default
 * written to the body.
 * @internal test seam: a test holds the schema's description to these values.
 */
export const RESPONSES_REQUEST_DEFAULTS = { store: true, include: ['reasoning.encrypted_content'] } as const;

/** Seconds one request may take when the entry sets no `requestTimeoutSeconds`: the OpenAI SDK's own default. */
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 600;

/** Why a 200 body of a plain request is no completion, or `undefined` when it is one. */
function replyFailure(text: string, apiType: OpenAiModelEntry['apiType']): ModelPortError | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  // The provider's own error envelope: the message the streamed path takes from the SDK's error.
  if (isRecord(body) && isRecord(body.error)) return toPortError(new Error(typeof body.error.message === 'string' ? body.error.message : ''), undefined);
  const completed = isRecord(body) && (apiType === 'responses'
    ? Array.isArray(body.output)
    : Array.isArray(body.choices) && body.choices.some((choice) => isRecord(choice) && isRecord(choice.message)));
  return completed ? undefined : new ModelPortError('unsupported_response', NO_EVENT_STREAM);
}

/**
 * The plain client's `fetch` (the SDK's documented hook). LangChain reads a plain body as a completion and
 * fails with its own `TypeError` on one that holds none, and never reads `error`. The body is read once,
 * here, and handed on as a new `Response`. A failing body is handed on as a body that errors with the port
 * error: the SDK's retry sees a thrown fetch as a connection fault and sends the request again, and a read
 * error reaches the caller as it is.
 */
function validatedFetch(apiType: OpenAiModelEntry['apiType']): typeof fetch {
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (!response.ok) return response;
    const text = await response.text();
    const failure = replyFailure(text, apiType);
    const { status, statusText, headers } = response;
    return new Response(failure ? new ReadableStream({ start: (controller) => controller.error(failure) }) : text, { status, statusText, headers });
  };
}

/**
 * The client for one entry. Its retry is the OpenAI SDK's own (`configuration.maxRetries`, set to 2
 * here, the SDK's default): connection errors, timeouts and 408/409/429/5xx, with backoff,
 * `retry-after`, and the turn's signal ending a pending wait. A request lasts at most the entry's
 * `requestTimeoutSeconds` ({@link DEFAULT_REQUEST_TIMEOUT_SECONDS} when absent): a plain request
 * is one response, so the timeout bounds the whole generation, and a timeout is retried. `maxRetries: 0` turns off LangChain's second layer,
 * which would also retry other 4xx. `organization` and `project` are `null` so ambient OpenAI env
 * vars never attach headers to another endpoint unless named in `requestHeaders`. The output cap is
 * the entry's `maxOutputTokens` alone: the client writes the cap key (`max_tokens`, or
 * `max_completion_tokens` for a reasoning model name, `max_output_tokens` on Responses) after
 * `requestBody`, which therefore names no cap. `streaming: false` is LangChain's plain request/response
 * mode (it also sets `disableStreaming`): the SDK retries a 5xx there, never inside a started stream.
 * That client alone carries `validatedFetch`, so a 200 body reaches LangChain only when it holds a completion.
 */
function createChatModel(entry: OpenAiModelEntry, apiKey: string, requestBody: Record<string, unknown>, streaming: boolean): ChatOpenAI {
  const responses = entry.apiType === 'responses';
  return new ChatOpenAI({
    model: entry.model,
    apiKey,
    configuration: {
      baseURL: entry.url,
      maxRetries: 2,
      timeout: (entry.requestTimeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS) * 1000,
      organization: null,
      project: null,
      ...(entry.requestHeaders ? { defaultHeaders: entry.requestHeaders } : {}),
      ...(streaming ? {} : { fetch: validatedFetch(entry.apiType) }),
    },
    useResponsesApi: responses,
    // `store: false` is the client's zero-data-retention mode (`zdrEnabled`); the replayed input
    // is the same as with the body key alone (pinned by the store:false replay tests).
    zdrEnabled: responses && !storesResponses(entry),
    streaming,
    maxRetries: 0,
    // The Responses wire carries the output cap and a non-strict tool schema.
    ...(entry.apiType === 'responses' ? { supportsStrictToolCalling: false } : {}),
    maxTokens: entry.maxOutputTokens,
    modelKwargs: {
      ...(responses && storesResponses(entry) ? { store: RESPONSES_REQUEST_DEFAULTS.store } : {}),
      ...requestBody,
    },
  });
}

/** Whether a Responses entry's responses are stored: `requestBody.store` false turns it off. */
function storesResponses(entry: OpenAiModelEntry): boolean {
  return entry.requestBody?.store !== false;
}

type Verbosity = 'low' | 'medium' | 'high';

const isVerbosity = (value: unknown): value is Verbosity => value === 'low' || value === 'medium' || value === 'high';

/**
 * The entry's `requestBody` split into the verbosity, which goes to the client as its `verbosity`
 * call option, and the rest, which is the client's `modelKwargs`. The client writes `text`
 * (Responses) after `modelKwargs`, so a `text` there would replace the `text.format` of a
 * structured request. On Responses only a `text` that holds nothing but its verbosity moves; any
 * other `text` stays in the body.
 */
function splitRequestBody(entry: OpenAiModelEntry): { readonly verbosity?: Verbosity; readonly body: Record<string, unknown> } {
  const body = entry.requestBody ?? {};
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

function isOwnTurn(message: BaseMessage, entry: OpenAiModelEntry): boolean {
  return responseMetadata(message)[ENTRY_KEY] === entry.id;
}

/**
 * The messages one request sends. An assistant turn another endpoint produced loses its provider
 * state (reasoning, response items, ids), which only that endpoint can resolve. A Responses entry
 * that stores its responses sends only what follows the last of its own responses and names that
 * response, as the request continues it.
 */
function projectMessages(
  messages: readonly BaseMessage[],
  entry: OpenAiModelEntry,
): { readonly messages: BaseMessage[]; readonly previousResponseId?: string } {
  const projected = messages.map((message) => (
    AIMessage.isInstance(message) && !isOwnTurn(message, entry)
      ? new AIMessage({ content: message.content, tool_calls: message.tool_calls, name: message.name })
      : message
  ));
  if (entry.apiType !== 'responses' || !storesResponses(entry)) return { messages: projected };
  let last = messages.length - 1;
  while (last >= 0 && !(AIMessage.isInstance(messages[last]) && isOwnTurn(messages[last], entry))) last -= 1;
  const id: unknown = last >= 0 ? responseMetadata(messages[last]).id : undefined;
  return typeof id === 'string' && id && last < messages.length - 1
    ? { messages: projected.slice(last + 1), previousResponseId: id }
    : { messages: projected };
}

/** Whether a chunk's metadata ends the generation on the provider's content filter (Chat Completions `finish_reason`, Responses `incomplete_details.reason`). */
function isContentFilter(metadata: Record<string, unknown> | undefined): boolean {
  const incomplete = metadata?.incomplete_details;
  return metadata?.finish_reason === 'content_filter'
    || (typeof incomplete === 'object' && incomplete !== null && (incomplete as { reason?: unknown }).reason === 'content_filter');
}

type WireToolChoice = NonNullable<Parameters<ChatOpenAI['bindTools']>[1]>['tool_choice'];

/**
 * Maps a non-suppressed tool choice to its wire form. Only Responses entries reach this with a
 * forced choice (`'any'` or a tool name); the Responses client drops string `'any'`, so a
 * required call goes as `allowed_tools` with mode `required`.
 */
function wireToolChoice(choice: string | undefined, tools: readonly ChatTool[]): WireToolChoice {
  if (choice !== 'any') return choice;
  return {
    type: 'allowed_tools',
    mode: 'required',
    tools: tools.map((tool) => ({ type: 'function', name: tool.function.name })),
  } as unknown as WireToolChoice;
}

/**
 * The entry's effort as the request body's own key, after `requestBody`: `reasoning_effort` on
 * Chat Completions, `reasoning.effort` on Responses beside the user's other `reasoning` keys.
 * `ChatOpenAI` has no option that sends it for a model name outside `o*`, `gpt-5*` and `gpt-6*`:
 * it drops its `reasoning` option for any other name (`_getReasoningParams`), so the body
 * carries it.
 */
function withEffort(
  entry: OpenAiModelEntry,
  body: Record<string, unknown>,
  effort: string | undefined,
): Record<string, unknown> {
  if (!effort) return body;
  if (entry.apiType === 'chat-completions') return { ...body, reasoning_effort: effort };
  return { ...body, reasoning: { ...(isRecord(body.reasoning) ? body.reasoning : {}), effort } };
}

/**
 * `entry` as a provider chat: `ChatOpenAI` as is, with the entry's request mapping. `effort`
 * overrides the entry's own `reasoningEffort` for its requests.
 * @internal test seam: tests pass call options such as `response_format` to the chat it returns.
 */
export function createOpenAiChat(entry: OpenAiModelEntry, apiKey: string, effort = entry.reasoningEffort): ProviderChat {
  const { verbosity, body: entryBody } = splitRequestBody(entry);
  const body = withEffort(entry, entryBody, effort);
  // Streamed only for text the user reads as it arrives; tool and structured calls are plain requests.
  const models = { streamed: createChatModel(entry, apiKey, body, true), plain: createChatModel(entry, apiKey, body, false) };
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: 'openai-compatible', family: entry.model, version: entry.apiType },
    wire: { lane: 'api-key', ...(effort ? { reasoningEffort: effort } : {}), maxOutputTokens: entry.maxOutputTokens },
    request(messages, tools, toolChoice, { streamed, structured }) {
      const chat = streamed ? models.streamed : models.plain;
      const forced = toolChoice !== undefined && toolChoice !== 'auto' && toolChoice !== 'none';
      // Chat Completions has no forced form every compatible endpoint accepts, so forced requests
      // go as `auto` and graph feedback handles a turn without a call. Responses keeps its
      // `allowed_tools` form unless `forcedToolChoice` is false.
      const sentChoice = forced && (entry.apiType === 'chat-completions' || !entry.forcedToolChoice)
        ? 'auto'
        : wireToolChoice(toolChoice, tools);
      const request = projectMessages(messages, entry);
      const model = structured
        ? chat.withStructuredOutput(
          { name: structured.name, description: structured.description, parameters: structured.schema },
          { name: structured.name, method: 'functionCalling', includeRaw: true },
        )
        : tools.length > 0 ? chat.bindTools([...tools], { tool_choice: sentChoice }) : chat;
      return {
        model,
        messages: request.messages,
        options: {
          ...(structured ? { tool_choice: sentChoice } : {}),
          ...(verbosity ? { verbosity } : {}),
          ...(entry.apiType === 'responses' ? { include: [...RESPONSES_REQUEST_DEFAULTS.include] } : {}),
          ...(request.previousResponseId ? { previous_response_id: request.previousResponseId } : {}),
        },
      };
    },
    check(chunk) {
      // A choice that finished with `error` is the provider's failure, whatever it streamed before.
      if (chunk.response_metadata?.finish_reason === 'error') {
        throw new ModelPortError('provider_error', 'Provider ended the generation with finish_reason error.');
      }
      // A vendor safety refusal ends the turn: resending the flagged text only repeats it.
      if (isContentFilter(chunk.response_metadata)) throw new ModelPortError('blocked', 'Model declined to respond.');
    },
  };
}

/** The model port over one entry: the connection a turn runs on once the user picked the entry. */
export function createProviderModelPort(
  entry: OpenAiModelEntry,
  apiKey: string,
  options: ProviderModelPortOptions & { readonly effort?: string },
): ProviderModelPort {
  const { effort, ...portOptions } = options;
  return new ProviderModelPort(createOpenAiChat(entry, apiKey, effort), portOptions);
}
