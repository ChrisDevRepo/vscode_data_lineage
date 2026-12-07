/**
 * The one provider kind: an OpenAI-compatible endpoint, spoken to by `@langchain/openai`'s standard
 * `ChatOpenAI` client over Chat Completions or Responses. Azure is a `/openai/v1/` base URL and
 * Anthropic its `/v1/` chat-completions URL; nothing here branches on a vendor. The client uses
 * the host's `globalThis.fetch` (VS Code patches it for proxy support; the plain client wraps it
 * with `validatedFetch` to reject non-JSON bodies), so no agent is injected; the retry is the SDK's and
 * no request timeout is set (see `createChatModel`). The key reaches only the client's
 * `Authorization` header.
 */
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { thinkingLevel, type OpenAiModelEntry } from './modelEntries';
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

type ChatOpenAiOptions = NonNullable<ConstructorParameters<typeof ChatOpenAI>[0]>;

/**
 * A `ChatOpenAI` client with the retry and header rules every OpenAI-class client here shares. Its
 * retry is the OpenAI SDK's own: connection errors, timeouts and 408/409/429/5xx, with backoff,
 * `retry-after`, and the turn's signal ending a pending wait. LangChain builds the SDK client with
 * retries off, so `configuration.maxRetries` restores the SDK's default of 2; `maxRetries: 0` turns
 * off LangChain's second layer, which would also retry other 4xx. `organization` and `project` are
 * `null` so ambient OpenAI env vars never attach headers to another endpoint.
 */
export function createChatOpenAi({ configuration, ...options }: ChatOpenAiOptions): ChatOpenAI {
  return new ChatOpenAI({
    ...options,
    configuration: { maxRetries: 2, organization: null, project: null, ...configuration },
    maxRetries: 0,
  });
}

/**
 * The client for one entry. No request timeout is set (the SDK aborts at once on 0, so its longest
 * timer stands in): a plain request is one response whose length a local model's generation sets,
 * so only the turn's signal ends a stalled call. The output cap is the entry's `maxOutputTokens`
 * alone: the client writes the cap key (`max_tokens`, or `max_completion_tokens` for a reasoning
 * model name, `max_output_tokens` on Responses) after `requestBody`, which therefore names no cap.
 * `streaming: false` is LangChain's plain request/response mode (it also sets `disableStreaming`):
 * the SDK retries a 5xx there, never inside a started stream. That client alone carries
 * `validatedFetch`, so a 200 body reaches LangChain only when it holds a completion.
 */
function createChatModel(entry: OpenAiModelEntry, apiKey: string, requestBody: Record<string, unknown>, streaming: boolean): ChatOpenAI {
  const responses = entry.apiType === 'responses';
  return createChatOpenAi({
    model: entry.model,
    apiKey,
    configuration: {
      baseURL: entry.url,
      timeout: NO_REQUEST_TIMEOUT,
      ...(entry.requestHeaders ? { defaultHeaders: entry.requestHeaders } : {}),
      ...(streaming ? {} : { fetch: validatedFetch(entry.apiType) }),
    },
    useResponsesApi: responses,
    // `store: false` is the client's zero-data-retention mode (`zdrEnabled`); the replayed input
    // is the same as with the body key alone (pinned by the store:false replay tests).
    zdrEnabled: responses && entry.requestBody?.store === false,
    streaming,
    // The Responses wire carries the output cap and a non-strict tool schema.
    ...(entry.apiType === 'responses' ? { supportsStrictToolCalling: false } : {}),
    maxTokens: entry.maxOutputTokens,
    modelKwargs: requestBody,
  });
}

/** The SDK's longest timer (about 24 days): no request timeout in practice. */
const NO_REQUEST_TIMEOUT = 2 ** 31 - 1;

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

/** Whether a chunk's metadata ends the generation on the provider's content filter (Chat Completions `finish_reason`, Responses `incomplete_details.reason`). */
function isContentFilter(metadata: Record<string, unknown> | undefined): boolean {
  const incomplete = metadata?.incomplete_details;
  return metadata?.finish_reason === 'content_filter'
    || (typeof incomplete === 'object' && incomplete !== null && (incomplete as { reason?: unknown }).reason === 'content_filter');
}

/**
 * Ends the turn on a chunk whose metadata names a provider failure or a vendor safety refusal
 * (`blockedFinish`, a `finish_reason` besides `content_filter` that also ends it); resending the
 * flagged text only repeats it.
 */
export function checkFinish(metadata: Record<string, unknown> | undefined, blockedFinish?: string): void {
  // A choice that finished with `error` is the provider's failure, whatever it streamed before.
  if (metadata?.finish_reason === 'error') {
    throw new ModelPortError('provider_error', 'Provider ended the generation with finish_reason error.');
  }
  if (isContentFilter(metadata) || (blockedFinish !== undefined && metadata?.finish_reason === blockedFinish)) {
    throw new ModelPortError('blocked', 'Model declined to respond.');
  }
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
 * `entry` as a provider chat: `ChatOpenAI` as is, with the entry's request mapping; the thinking
 * level is a `requestBody` key like any other.
 * @internal test seam: tests pass call options such as `response_format` to the chat it returns.
 */
export function createOpenAiChat(entry: OpenAiModelEntry, apiKey: string): ProviderChat {
  const { verbosity, body } = splitRequestBody(entry);
  const level = thinkingLevel(entry.requestBody);
  // Streamed only for text the user reads as it arrives; tool and structured calls are plain requests.
  const models = { streamed: createChatModel(entry, apiKey, body, true), plain: createChatModel(entry, apiKey, body, false) };
  return {
    id: `provider:${entry.id}`,
    identity: { id: entry.id, name: entry.name, vendor: 'openai-compatible', family: entry.model, version: entry.apiType },
    wire: { lane: 'api-key', ...(level ? { reasoningEffort: level } : {}), maxOutputTokens: entry.maxOutputTokens },
    request(messages, tools, toolChoice, { streamed, structured }) {
      const chat = streamed ? models.streamed : models.plain;
      const forced = toolChoice !== undefined && toolChoice !== 'auto' && toolChoice !== 'none';
      // Chat Completions has no forced form every compatible endpoint accepts, so forced requests
      // go as `auto` and graph feedback handles a turn without a call. Responses sends its
      // `allowed_tools` form only when the entry sets `forcedToolChoice`.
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
          ...(request.previousResponseId ? { previous_response_id: request.previousResponseId } : {}),
        },
      };
    },
    check: (chunk) => checkFinish(chunk.response_metadata),
  };
}

/** The model port over one entry: the connection a turn runs on once the user picked the entry. */
export function createProviderModelPort(entry: OpenAiModelEntry, apiKey: string, options: ProviderModelPortOptions): ProviderModelPort {
  return new ProviderModelPort(createOpenAiChat(entry, apiKey), options);
}
