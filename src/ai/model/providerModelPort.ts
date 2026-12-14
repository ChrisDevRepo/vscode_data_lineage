import type { LifecycleReporter } from '../observability/lineageLifecycle';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { StructuredOutputMethodOptions } from '@langchain/core/language_models/base';
import { AIMessage, AIMessageChunk, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  type CompleteTextInput,
  type GeneratedToolCall,
  type InvalidGeneratedToolCall,
  type GenerateStructuredInput,
  type ModelPort,
  type ModelIdentity,
  ModelPortError,
  type ModelToolChoice,
  type ModelToolDefinition,
  type ToolGenerationContent,
  type ToolGenerationInput,
  type ToolGenerationResult,
  cancelledError,
  cancelledToolTurnResult,
  errorToolTurnResult,
  isPortCancellation,
  type ModelPortErrorCode,
} from './modelPort';
import {
  systemPromptHash,
  type TokenUsage,
  type WireEvent,
  type WireMessage,
  type WireModelFacts,
  type WirePart,
  type WireRecord,
} from '../observability/wireLog';
import { toModelJsonSchema } from '../tools/jsonSchema';
import {
  sanitizeProviderError,
  sanitizeProviderErrorDiagnostic,
} from '../support/text';
import { countableText, rawTokens } from '../support/tokenCount';
import { REJECTION_CODES } from '../support/rejectionCodes';
import type { TurnTokenBudget } from '../support/tokenBudget';
import { coerceStringifiedArguments, parseJson } from '../support/inputNormalization';
import { toolCallNotationFault } from '../support/toolCallNotation';
import { isRecord } from '../../utils/isRecord';
import { safeIdentifier } from '../support/logIdentifier';
import { type Logger, sanitizeForLog, trunc } from '../../utils/log';
import {
  STRUCTURED_OUTPUT_FORMAT_DESCRIPTION,
  STRUCTURED_OUTPUT_TOOL,
  STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
  StructuredOutputError,
  type StructuredOutputErrorCode,
} from '../providers/structuredOutput';
import { makeRejection, rejectionFromZodError, type Fault } from '../support/toolErrorEnvelope';

/** One tool offered on a generation, in the OpenAI function form every chat model takes. */
export interface ChatTool {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    /** JSON Schema object of the tool input ({@link toModelJsonSchema}). */
    readonly parameters: Record<string, unknown>;
  };
}

/** A provider message, optionally wrapped by the structured-output runnable. */
type ProviderReply = BaseMessage | { readonly raw: BaseMessage };

/**
 * How a chat model returns a structured result (LangChain's `withStructuredOutput` options):
 * `functionCalling`, one call of the structured-output tool, or `jsonSchema`, JSON text in the
 * output format the request sets.
 */
type StructuredOutputOptions = Pick<StructuredOutputMethodOptions, 'method' | 'strict'>;

/** A chat model as the port calls it: a reply as one stream or one plain request/response. */
interface ProviderRunnable {
  stream(messages: BaseMessage[], options?: Record<string, unknown>): Promise<AsyncIterable<ProviderReply>>;
  invoke(messages: BaseMessage[], options?: Record<string, unknown>): Promise<ProviderReply>;
}

/** A provider's chat model and its two public ways to offer tools and a structured result. */
interface ProviderChatModel extends ProviderRunnable {
  bindTools(tools: ChatTool[]): ProviderRunnable;
  withStructuredOutput(
    schema: Record<string, unknown>,
    config: StructuredOutputOptions & { name: string; includeRaw: true },
  ): ProviderRunnable;
}

/** One generation as its provider takes it; the port binds the tools or the structured result. */
interface ProviderRequest {
  readonly model: ProviderChatModel;
  /** The conversation as the provider sends it, system instruction first. */
  readonly messages: BaseMessage[];
  /** Call options of this generation beyond the port's own (`signal`, `callbacks`). */
  readonly options?: Record<string, unknown>;
  /**
   * The tool choice as the provider takes it; read when the port binds tools or a
   * structured-output tool.
   */
  readonly toolChoice?: unknown;
}

/** The named output schema the port binds through LangChain's `withStructuredOutput`. */
interface ProviderStructuredOutput {
  readonly name: string;
  /** The tool description, in the form {@link ProviderChat.structuredSchema} names. */
  readonly description: string;
  readonly schema: Record<string, unknown>;
  /** The contract's identifier, named in the strict-resend debug line. */
  readonly schemaId?: string;
}

/** One generation: the transcript, the tools offered and how the reply is read. */
interface GenerationRequest {
  readonly history: readonly BaseMessage[];
  readonly system?: string;
  readonly tools: readonly ChatTool[];
  readonly choice?: ModelToolChoice;
  readonly signal?: AbortSignal;
  readonly onTextDelta?: (text: string) => void;
  readonly phase?: string;
  readonly structured?: ProviderStructuredOutput;
  /** False after a provider refused the strict schema: the retry runs without it. */
  readonly strict?: boolean;
}

/**
 * How a generation is requested: `streamed` when the user reads its text as it arrives (the rest is
 * one plain request/response); `structured` when it asks for the structured result; `forced` when
 * the model must call a tool or return the structured result. `strict` asks for schema-bound tool
 * arguments and structured result; `false` on the one resend after a provider refused them.
 */
interface ProviderRequestMode {
  /** Internal routing only. Never sent as a provider parameter. */
  readonly phase?: string;
  readonly streamed: boolean;
  readonly structured: boolean;
  readonly forced: boolean;
  /**
   * Identifies the request's cacheable prefix: a hash of the phase, the system text and the served
   * tool names. Equal for every hop and run of one prefix; a provider that groups cache reuse by a
   * key sends it.
   */
  readonly prefixKey: string;
  readonly strict: boolean;
}

/**
 * The model behind a port: a LangChain chat model and the one place that maps a generation to its
 * provider's request. The model owns the wire and its stream; the port owns error mapping, wire
 * capture and the usage budget.
 */
export interface ProviderChat {
  /** Port identifier derived from the model. */
  readonly id: string;
  readonly identity: ModelIdentity;
  /**
   * Lane, effort and output cap the `wire-request` record states beside the identity; absent where
   * unknown.
   */
  readonly wire?: Pick<WireModelFacts, 'lane' | 'reasoningEffort' | 'maxOutputTokens'>;
  /** How the port asks for a structured result; absent for `functionCalling`. */
  readonly structuredOutput?: StructuredOutputOptions;
  /**
   * The schema form the class's `withStructuredOutput` takes: `function`, the OpenAI function
   * `{ name, description, parameters }`; absent, the schema with the description at its root.
   */
  readonly structuredSchema?: 'function';
  /**
   * Maps a generation to the provider's request: the chat model, the messages it takes and the tool
   * choice as the provider takes it. `toolChoice` is `'auto'`, `'any'` (a tool call is required),
   * `'none'` or the one tool the model must call (the structured-output tool for a structured
   * result); absent when the request binds no tools.
   */
  request(
    messages: readonly BaseMessage[],
    tools: readonly ChatTool[],
    toolChoice: string | undefined,
    mode: ProviderRequestMode,
  ): ProviderRequest;
  /** Throws the {@link ModelPortError} of a chunk that ends generation as a provider failure. */
  check?(chunk: AIMessageChunk): void;
  /** Validates the protocol's terminal status after a streamed reply's chunks have joined. */
  finishStream?(message: AIMessageChunk): void;
}

/**
 * Marks a message with the entry that produced it; a later request replays only provider state it
 * owns.
 */
export const ENTRY_KEY = 'entryId';

/** What a port reports to: logs, wire capture and the turn's token budget. */
export interface ProviderModelPortOptions {
  /** Wait for a user action on the same live turn after a status read fails repeatedly. */
  readonly pauseSynthesis?: (signal?: AbortSignal) => Promise<void>;
  /**
   * Output-channel logger: debug lines per call, and a provider's failure
   * ({@link providerErrorLine}) at error level; the failure also reaches the trace and the chat.
   */
  readonly logger?: Logger;
  /** Native request identifier shared by wire and runtime lifecycle records. */
  readonly requestId?: string;
  /**
   * Debug wire sink, supplied only when session trace logging is enabled. Unlike
   * the {@link logger} it carries model content (prompts, tool payloads, SQL), so it never
   * reaches the output channel and is absent unless the user opted in.
   */
  readonly wireLog?: (record: WireRecord) => void;
  /**
   * Whether the active trace captures the verbatim system instruction as its own field. Off by
   * default, so the `wire-request` `system` field carries the prompt's hash only. This does
   * **not** make the trace prompt-free: a provider may carry the system instruction inside
   * the message array, which is recorded with `messages[]` either way, deliberately, since the
   * message array makes a bad turn reconstructable from the trace alone. The privacy control
   * is the opt-in plus the owner-only file mode, not partial redaction.
   */
  readonly traceVerbose?: boolean;
  /**
   * Token budget resolved from this model's window and the workspace settings.
   * Its `tokenMargin` is the port's one margin: counts read it and each reply's usage calibrates
   * it.
   */
  readonly budget: TurnTokenBudget;
}

/**
 * Request-scoped model port over one {@link ProviderChat}. LangChain `BaseMessage` instances are
 * the only history representation; the port performs no model selection, fallback, tool execution
 * or lifecycle routing.
 */
export class ProviderModelPort implements ModelPort {
  /** Request-scoped adapter identifier derived from the selected model ID. */
  public readonly id: string;

  public readonly identity: ModelIdentity;

  /** Number of native provider requests attempted through this port. */
  public modelCalls = 0;

  /** {@inheritDoc SingleGenerationModelPort.budget} */
  public readonly budget: TurnTokenBudget;

  public constructor(
    private readonly chat: ProviderChat,
    private readonly options: ProviderModelPortOptions,
  ) {
    this.budget = options.budget;
    this.id = chat.id;
    this.identity = chat.identity;
    const { id, vendor, family, version } = this.identity;
    this.options.logger?.debug(`model id=${id} vendor=${vendor} family=${family} version=${version}`
      + (chat.wire?.reasoningEffort ? ` effort=${chat.wire.reasoningEffort}` : ''));
  }

  /** Runs one tool-capable generation and validates emitted calls against the supplied tools. */
  public async generateToolTurn(input: ToolGenerationInput, report?: LifecycleReporter): Promise<ToolGenerationResult> {
    if (input.signal?.aborted) return cancelledToolTurnResult();

    const namedTool = typeof input.toolChoice === 'object'
      ? input.toolChoice.toolName
      : undefined;
    const definitions = input.toolChoice === 'none'
      ? []
      : namedTool
        ? input.tools.filter((tool) => tool.name === namedTool)
        : [...input.tools];
    const definitionsByName = new Map(
      definitions.map((definition) => [definition.name, definition]),
    );

    const startedAt = Date.now();
    try {
      this.modelCalls += 1;
      const { message, toolCalls: emittedCalls, finishReason, usage, fitFields } = await this.collectGeneration({
        history: input.messages,
        system: input.system,
        tools: toChatTools(definitions),
        choice: input.toolChoice,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
        phase: input.phase,
      }, report);
      const text = message.text;
      const content: ToolGenerationContent[] = text ? [{ type: 'text', text }] : [];
      const toolCalls: GeneratedToolCall[] = [];
      for (const { id: callId, name: toolName, args } of emittedCalls) {
        const definition = definitionsByName.get(toolName);
        let call: GeneratedToolCall;
        if (!definition) {
          call = rejectedCall(callId, toolName, args);
        } else {
          const decodedArgs = this.decodeStringifiedArguments(toolName, args, toModelJsonSchema(definition.inputSchema));
          call = { valid: true, callId, toolName, input: decodedArgs };
        }
        toolCalls.push(call);
        content.push({ type: 'tool-call', call });
      }

      if (content.length === 0) {
        this.options.logger?.debug(
          `empty-generation phase=${input.phase} call=${this.modelCalls}`,
        );
      }

      this.options.logger?.debug(
        `usage phase=${input.phase} outcome=${finishReason} call=${this.modelCalls}`
        + ` observed_parts=${content.length} observed_text_chars=${text.length}`
        + ` tool_calls=${toolCalls.length} duration_ms=${Date.now() - startedAt}`
        + fitFields + usageFields(usage),
      );
      return {
        status: 'completed',
        message,
        content,
        text,
        toolCalls,
        finishReason,
      };
    } catch (error) {
      if (input.signal?.aborted || isPortCancellation(error)) {
        return cancelledToolTurnResult();
      }
      return errorToolTurnResult(error, sanitizeProviderErrorDiagnostic(error, input.phase));
    }
  }

  /** Generates a schema-constrained result through the chat model's structured-output pipeline. */
  public async generateStructured<T>(input: GenerateStructuredInput<T>, report?: LifecycleReporter): Promise<T> {
    if (input.signal?.aborted) throw cancelledError();
    this.modelCalls += 1;
    const outputSchema = toModelJsonSchema(input.schema);
    // A `jsonSchema` lane answers in reply text: its format description and rejections name no
    // tool call.
    const jsonReply = this.chat.structuredOutput?.method === 'jsonSchema';
    const { toolCalls, message } = await this.collectGeneration({
      history: input.messages,
      system: input.system,
      tools: [],
      signal: input.signal,
      phase: input.phase,
      structured: { name: STRUCTURED_OUTPUT_TOOL, description: jsonReply ? STRUCTURED_OUTPUT_FORMAT_DESCRIPTION : STRUCTURED_OUTPUT_TOOL_DESCRIPTION, schema: outputSchema, schemaId: input.instructionContext?.schemaId },
    }, report);
    const hasExtraCalls = jsonReply
      ? toolCalls.length > 0 || message.response_metadata.normalized_finish_reason === 'tool_call'
      : toolCalls.length > 1;
    if (hasExtraCalls) {
      throw structuredError({ code: REJECTION_CODES.invalidStructuredOutput, variant: jsonReply ? undefined : 'multiple' });
    }
    const [call] = toolCalls;
    // The full reply must be JSON; LangChain's output parser also accepts Markdown fences.
    const payload = jsonReply ? parseJson(message.text)
      : call?.name === STRUCTURED_OUTPUT_TOOL ? call.args : undefined;
    if (payload === undefined) {
      throw structuredError({ code: REJECTION_CODES.invalidStructuredOutput, variant: jsonReply ? 'no_json' : 'missing' });
    }
    const decoded = jsonReply && !isRecord(payload) ? payload
      : this.decodeStringifiedArguments(STRUCTURED_OUTPUT_TOOL, payload, outputSchema);
    const notation = toolCallNotationFault(decoded);
    if (notation) {
      throw new StructuredOutputError(makeRejection({ code: REJECTION_CODES.invalidStructuredOutput, faults: notation.faults, hintGroup: 'each' }), REJECTION_CODES.invalidStructuredOutput);
    }
    const parsed = input.schema.safeParse(decoded);
    if (parsed.success) return parsed.data;
    if (isRecord(payload) && Object.keys(payload).length === 0) {
      throw structuredError({ code: REJECTION_CODES.emptyStructuredOutput, variant: jsonReply ? 'json' : 'call' });
    }
    throw new StructuredOutputError(rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidStructuredOutput, input: decoded, schema: input.schema }), REJECTION_CODES.invalidStructuredOutput);
  }

  /** Decodes JSON-string array/object arguments against the tool's schema and logs each decode. */
  private decodeStringifiedArguments(toolName: string, args: unknown, jsonSchema: unknown): unknown {
    const decoded = coerceStringifiedArguments(args, jsonSchema);
    if (decoded.paths.length > 0) {
      this.options.logger?.debug(
        `tool-input-decoded tool=${toolName} paths=${trunc(sanitizeForLog(decoded.paths.join(',')), 200)}`,
      );
    }
    return decoded.value;
  }

  /** Completes text without exposing tools. */
  public async completeText(input: CompleteTextInput, report?: LifecycleReporter): Promise<string> {
    if (input.signal?.aborted) throw cancelledError();
    this.modelCalls += 1;
    const { message, toolCalls } = await this.collectGeneration({
      history: input.messages,
      system: input.system,
      tools: [],
      choice: 'none',
      signal: input.signal,
      phase: input.phase,
    }, report);
    if (toolCalls.length > 0) {
      throw new ModelPortError(
        'unsupported_response',
        'Text completion returned a tool call.',
      );
    }
    return message.text.trim();
  }

  private async collectGeneration(params: GenerationRequest, report?: LifecycleReporter): Promise<{
    message: AIMessageChunk;
    /**
     * The message's tool calls, in the provider's order; the ID is empty on a call the provider
     * gave none.
     */
    toolCalls: readonly IdentifiedToolCall[];
    finishReason: 'tool-calls' | 'stop' | 'unknown';
    /** Provider-reported usage of the generation; absent when none. */
    usage?: TokenUsage;
    /** The request's window fit as the `[AI] usage` line states it. */
    fitFields: string;
  }> {
    const { history, system, tools, choice, signal, onTextDelta, phase, structured, strict = true } = params;
    const wireLog = this.options.wireLog;
    const generation = this.modelCalls;
    let requestEmitted = false;
    const systemFields = wireLog && system
      ? {
          systemHash: systemPromptHash(system),
          ...(this.options.traceVerbose ? { system } : {}),
        }
      : {};
    const { vendor, family, version } = this.identity;
    const modelFacts = { vendor, family, version, ...this.chat.wire };
    const emitWire = wireLog && ((event: WireEvent) => {
      if (event.type === 'wire-request') requestEmitted = true;
      wireLog({
        ...(event.type === 'wire-request' ? { ...event, ...modelFacts, ...fit, ...systemFields } : event),
        requestId: this.options.requestId ?? 'unknown',
        generation,
        phase,
      });
    });
    const startedAt = Date.now();
    let message = new AIMessageChunk({ content: '' });
    const sentMessages = system ? [new SystemMessage(system), ...history] : history;
    // Counted as countTokens counts (message text and call arguments), so the margin's ratio
    // scales the trace estimate and the switch counts to the provider's tokens. Each message is
    // counted alone (a held text is encoded once, never again per request) plus one token per join;
    // the session margin absorbs the few tokens a join can merge or split.
    const toolTokens = structured || tools.length > 0 ? rawTokens(JSON.stringify(structured ?? tools)) : 0;
    const requestTokens = messageTokens(sentMessages).reduce((sum, count) => sum + count, Math.max(0, sentMessages.length - 1)) + toolTokens;
    const fit = {
      maxInputTokens: this.budget.modelWindowTokens,
      estimatedInputTokens: Math.ceil(requestTokens * this.budget.tokenMargin.value),
      tokenMargin: this.budget.tokenMargin.value,
      toolTokens,
    };
    const fitFields = ` max_output_tokens=${this.chat.wire?.maxOutputTokens ?? 'n/a'} window=${fit.maxInputTokens || 'n/a'}`
      + ` estimated_input_tokens=${fit.estimatedInputTokens} margin=${Math.round(fit.tokenMargin * 1000) / 1000}`;
    let carriedStrict = false;
    let received = false;
    try {
      const requiresTool = choice === 'required' || typeof choice === 'object';
      if (typeof choice === 'object' && !tools.some((tool) => tool.function.name === choice.toolName)) {
        throw new ModelPortError('invalid_request', `Required tool is not available: ${choice.toolName}.`);
      }
      if (requiresTool && tools.length === 0) {
        throw new ModelPortError('invalid_request', 'Required tool mode requires at least one tool.');
      }
      const request = this.chat.request(
        sentMessages,
        tools,
        structured?.name ?? (tools.length > 0 || requiresTool ? toToolChoice(choice) : undefined),
        {
          phase, streamed: onTextDelta !== undefined, structured: structured !== undefined,
          forced: structured !== undefined || requiresTool, strict,
          prefixKey: systemPromptHash(JSON.stringify([
            phase ?? '', systemPromptHash(system ?? ''), structured ? [structured.name] : tools.map((tool) => tool.function.name),
          ])),
        },
      );
      const configured: StructuredOutputOptions = this.chat.structuredOutput ?? { method: 'functionCalling' };
      const structuredOutput: StructuredOutputOptions = strict ? configured : { method: configured.method };
      const offersTool = structured ? structuredOutput.method === 'functionCalling' : tools.length > 0;
      carriedStrict = (offersTool && request.options?.strict === true)
        || (structured !== undefined && structuredOutput.strict === true);
      const model = structured
        ? request.model.withStructuredOutput(
          this.chat.structuredSchema === 'function'
            ? { name: structured.name, description: structured.description, parameters: structured.schema }
            : { ...structured.schema, description: structured.description },
          { name: structured.name, includeRaw: true, ...structuredOutput },
        )
        : tools.length > 0 ? request.model.bindTools([...tools]) : request.model;
      const callOptions = {
        ...request.options,
        ...(offersTool ? { tool_choice: request.toolChoice } : {}),
        signal,
        ...(emitWire ? { callbacks: [wireRequestCapture(emitWire, tools)] } : {}),
      };
      // Only text the user reads as it arrives is streamed: `request` returns the chat's streaming
      // model for it (`streamed`), its plain one otherwise. A plain request lets the SDK's retry
      // cover a connection reset or provider 5xx; a stream that has started is never retried.
      report?.({
        type: 'dispatch', kind: structured ? 'structured' : offersTool ? 'tools' : 'text',
        strict: carriedStrict,
      });
      const reply = onTextDelta
        ? await model.stream(request.messages, callOptions)
        : [await model.invoke(request.messages, callOptions)];
      let completeCalls: ReturnType<typeof readReply>['calls'];
      for await (const value of reply) {
        if (signal?.aborted) throw cancelledError();
        const { chunk, calls } = readReply(value);
        completeCalls = calls ?? completeCalls;
        received = true;
        // Joined before the check, so a chunk the check refuses still reaches the failure's usage
        // line. A complete message is the whole reply: joining it would merge its calls that share
        // an ID.
        message = calls ? chunk : message.concat(chunk);
        this.chat.check?.(chunk);
        const delta = chunk.text;
        if (delta) onTextDelta?.(delta);
      }
      if (signal?.aborted) throw cancelledError();
      if (!received) throw new ModelPortError('unsupported_response', NO_EVENT_STREAM);
      if (completeCalls === undefined) this.chat.finishStream?.(message);
      message.response_metadata = { ...message.response_metadata, [ENTRY_KEY]: this.identity.id };
      // Streamed chunks keep the provider's call order and every call. LangChain files a call apart
      // from `tool_calls` when its text cannot be completed to JSON, and completes a cut text into
      // `tool_calls`; the chunks carry the text as streamed. A text that is no JSON stays that
      // text, and the receiving boundary rejects the call by its ID instead of the turn failing. A
      // call the provider sent with no ID has the empty one, and the attempt counts an empty ID as
      // held by no message: it rejects that call for itself, as any call the transcript cannot
      // record.
      const toolCalls: IdentifiedToolCall[] = (completeCalls ?? (message.tool_call_chunks ?? []).map((chunk) => ({
        id: chunk.id,
        name: chunk.name ?? '',
        args: parseStreamedArguments(chunk.args),
      }))).map((call) => ({ id: call.id ?? '', name: call.name, args: call.args }));
      const providerFinish = message.response_metadata.finish_reason;
      const finishReason = observedFinishReason(message.response_metadata, toolCalls.length);
      const usage = toUsage(message.usage_metadata);
      emitWire?.({
        type: 'wire-response',
        text: message.text,
        toolCalls: toolCalls.map((call) => ({ callId: call.id, name: call.name, input: call.args })),
        finishReason: typeof providerFinish === 'string' ? providerFinish : undefined,
        usage,
      });
      if (finishReason === 'length' || (finishReason === 'unknown' && toolCalls.length === 0 && !message.text.trim())) {
        throw incompleteReplyError(finishReason, this.chat.wire?.maxOutputTokens);
      }
      const truncated = usage?.inputTokens !== undefined && usage.inputTokens > 0
        && this.budget.tokenMargin.observe(usage.inputTokens, requestTokens, toolTokens);
      if (truncated) {
        this.options.logger?.debug(
          `input-truncated phase=${phase ?? 'unknown'} call=${generation}`
          + ` input_tokens=${usage.inputTokens} request_o200k_tokens=${requestTokens}${fitFields}`,
        );
      }
      emitWire?.({
        type: 'generation',
        modelId: this.identity.id,
        finishReason,
        latencyMs: Date.now() - startedAt,
        ...(usage ? { usage } : {}),
        ...(truncated ? { inputTruncated: true } : {}),
      });
      return { message, toolCalls, finishReason, usage, fitFields };
    } catch (error) {
      const failure = toPortError(error, signal);
      const cancelled = signal?.aborted || isPortCancellation(failure);
      // The strict fallback answers an explicit schema refusal before any reply part arrives.
      const cause = failure.cause;
      const providerCode = providerCodeOf(failure);
      const refused = !cancelled && !received && strict && carriedStrict && isRecord(cause)
        && cause.status === 400
        && (providerCode === 'invalid_json_schema' || providerCode === 'invalid_function_parameters'
          || isStrictGrammarRefusal(failure.message));
      if (!cancelled && !refused) {
        this.options.logger?.error(providerErrorLine(this.identity.vendor, failure, this.identity.id), undefined);
        const finish = message.response_metadata.finish_reason;
        this.options.logger?.debug(
          `usage phase=${phase ?? 'unknown'} outcome=failed call=${generation} code=${failure.code}`
          + ` finish=${typeof finish === 'string' && finish !== '' ? safeIdentifier(finish, { replacement: '_', maxLength: 40, fallback: 'unknown' }) : 'none'}`
          + ` duration_ms=${Date.now() - startedAt}${fitFields}${usageFields(toUsage(message.usage_metadata))}`,
        );
      }
      if (emitWire && requestEmitted && !cancelled) {
        emitWire({
          type: 'wire-error',
          diagnostic: sanitizeProviderErrorDiagnostic(failure, phase ?? 'unknown'),
        });
      }
      if (refused) {
        report?.({ type: 'strict-refusal' });
        this.options.logger?.debug(
          `strict-fallback lane=${this.chat.wire?.lane ?? 'n/a'} vendor=${this.identity.vendor} phase=${phase ?? 'unknown'}`
          + ` schema=${structured?.schemaId ?? 'tools'} status=400 provider_code=${providerCodeForLog(failure)}`,
        );
        return this.collectGeneration({ ...params, strict: false }, report);
      }
      throw failure;
    }
  }
}

/**
 * A reply as the chunk the port reads: a streamed chunk is joined; a complete message (a plain
 * request's reply, or the `raw` of a structured one) is the whole reply and also gives its calls as
 * LangChain parsed them: a call whose text is no JSON is
 * filed apart and keeps that text. They go back in the order the provider sent them, which the
 * message keeps beside them (Chat Completions `additional_kwargs.tool_calls`, Responses
 * `response_metadata.output`).
 */
function readReply(reply: ProviderReply): { readonly chunk: AIMessageChunk; readonly calls?: Array<{ id?: string; name: string; args: unknown }> } {
  const message = 'raw' in reply ? reply.raw : reply;
  if (AIMessageChunk.isInstance(message)) return { chunk: message };
  const { content, tool_calls: valid = [], invalid_tool_calls: invalid = [], usage_metadata, response_metadata, additional_kwargs, id } = message as AIMessage;
  const sent = [additional_kwargs.tool_calls, response_metadata.output]
    .flatMap((items) => (Array.isArray(items) ? items : []))
    .flatMap((item: unknown) => (isRecord(item) ? [item.call_id ?? item.id] : []));
  const position = (call: { readonly id?: string }) => { const at = sent.indexOf(call.id); return at < 0 ? sent.length : at; };
  const calls = [
    ...valid,
    ...invalid.map((call) => ({ id: call.id, name: call.name ?? '', args: parseStreamedArguments(call.args) })),
  ].sort((first, second) => position(first) - position(second));
  return { chunk: new AIMessageChunk({ content, tool_calls: valid, usage_metadata, response_metadata, additional_kwargs, id }), calls };
}

/** The provider-reported token counts as the `[AI] usage` line states them. */
function usageFields(usage: TokenUsage | undefined): string {
  return usage
    ? ` input_tokens=${usage.inputTokens ?? 'n/a'} output_tokens=${usage.outputTokens ?? 'n/a'}`
      + ` total_tokens=${usage.totalTokens ?? 'n/a'} reasoning_tokens=${usage.reasoningTokens ?? 'n/a'}`
      + ` cached_tokens=${usage.cachedTokens ?? 'n/a'} cache_write_tokens=${usage.cacheWriteTokens ?? 'n/a'}`
    : ' (provider usage unavailable)';
}

/**
 * The fit estimate counts message text and tool calls. At capture, a structured result
 * can have empty message text even though the wire carries its serialized content.
 */
const messageTokens = (messages: readonly BaseMessage[], wire?: readonly WireMessage[]): number[] =>
  messages.map((message, index) => {
    const text = countableText(message);
    if (text || !wire) return rawTokens(text);
    return rawTokens(wire[index].parts.map(part => part.type === 'text' ? part.value : '').join(''));
  });

/**
 * Captures the request as the model sends it: `handleChatModelStart` runs before the HTTP request
 * (`awaitHandlers`), with the messages the provider takes, the call options and the model's own
 * `invocation_params`, so the trace states the wire, not a re-derivation of it.
 */
function wireRequestCapture(emitWire: (event: WireEvent) => void, tools: readonly ChatTool[]): BaseCallbackHandler {
  const handler = BaseCallbackHandler.fromMethods({
    handleChatModelStart: (_llm, [sent], _runId, _parentRunId, extra) => {
      const params = isRecord(extra?.invocation_params) ? extra.invocation_params : {};
      const body = Object.fromEntries(WIRE_BODY_FIELDS.filter((field) => params[field] !== undefined).map((field) => [field, params[field]]));
      const definitions: ReadonlyArray<{ name: string; description: string; parameters: unknown; strict?: boolean }> = Array.isArray(params.tools)
        ? params.tools.flatMap((tool: unknown) => {
            if (!isRecord(tool)) return [];
            const definition = isRecord(tool.function) ? tool.function : tool;
            return typeof definition.name === 'string' && typeof definition.description === 'string'
              ? [{ name: definition.name, description: definition.description, parameters: definition.parameters ?? definition.input_schema, ...(typeof definition.strict === 'boolean' ? { strict: definition.strict } : {}) }]
              : [];
          })
        : tools.map(({ function: tool }) => tool);
      const messages = sent.map(toWireMessage);
      emitWire({
        type: 'wire-request',
        messages,
        messageTokens: messageTokens(sent, messages),
        tools: definitions.map((tool) => ({
          name: tool.name,
          descriptionHash: systemPromptHash(tool.description),
          description: tool.description,
          inputSchema: tool.parameters,
          ...(tool.strict === undefined ? {} : { strict: tool.strict }),
        })),
        toolMode: definitions.length > 0 ? (isRecord(extra?.options) && extra.options.tool_choice === 'auto' ? 1 : 2) : undefined,
        ...(Object.keys(body).length > 0 ? { body } : {}),
      });
    },
  });
  handler.awaitHandlers = true;
  return handler;
}

/**
 * The body fields a trace states: the ones that steer sampling, output length, output format,
 * reasoning and tool use, never a header.
 */
const WIRE_BODY_FIELDS = [
  'tool_choice', 'reasoning_effort', 'reasoning', 'text', 'output_config', 'thinking',
  'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
] as const;

const WIRE_ROLES: Readonly<Record<string, string>> = { human: 'user', ai: 'assistant' };

function toWirePart(value: unknown): WirePart {
  return { type: 'text', value: typeof value === 'string' ? value : JSON.stringify(value) };
}

/** The request as the trace states it: role and parts per message, never a header. */
function toWireMessage(message: BaseMessage): WireMessage {
  const content = typeof message.content === 'string' ? [message.content] : message.content.map((part) => (
    typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : part
  ));
  if (ToolMessage.isInstance(message)) {
    return { role: 'tool', parts: [{ type: 'tool-result', callId: message.tool_call_id, content: content.map(toWirePart) }] };
  }
  return {
    role: WIRE_ROLES[message.getType()] ?? message.getType(),
    parts: [
      ...content.filter((part) => part !== '').map(toWirePart),
      ...(AIMessage.isInstance(message) ? message.tool_calls ?? [] : []).map((call) => (
        { type: 'tool-call' as const, callId: call.id ?? '', name: call.name, input: call.args }
      )),
    ],
  };
}

/** The usage a generation reports; absent when it reports none. */
function toUsage(usage: AIMessageChunk['usage_metadata']): TokenUsage | undefined {
  if (!usage) return undefined;
  const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const present = Object.entries({
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    totalTokens: count(usage.total_tokens),
    reasoningTokens: count(usage.output_token_details?.reasoning),
    cachedTokens: count(usage.input_token_details?.cache_read),
    cacheWriteTokens: count(usage.input_token_details?.cache_creation),
  }).filter(([, value]) => value !== undefined);
  return present.length > 0 ? Object.fromEntries(present) as TokenUsage : undefined;
}

/** The tools in the form a chat model takes. */
function toChatTools(definitions: readonly ModelToolDefinition[]): ChatTool[] {
  return definitions.map(({ name, description, inputSchema }) => ({ type: 'function', function: { name, description, parameters: toModelJsonSchema(inputSchema) } }));
}

/**
 * The finish the trace states. A provider that saw a stream to its end reports a `finish_reason`;
 * LangChain's `normalized_finish_reason` is `length` for a reply cut at the output cap on either
 * API. Without a finish the stream may have been cut, so the call count alone must not name one.
 */
function observedFinishReason(metadata: Record<string, unknown>, toolCallCount: number): 'tool-calls' | 'stop' | 'length' | 'unknown' {
  const finish = metadata.finish_reason;
  if (typeof finish !== 'string' || finish === '') return 'unknown';
  if (metadata.normalized_finish_reason === 'length') return 'length';
  return toolCallCount > 0 ? 'tool-calls' : 'stop';
}

/**
 * The provider error of a reply cut at the output cap, or of one with no text, no call and no
 * finish, which is how a cut stream ends on a lane that passes no finish reason. `cap` is the
 * request's output cap; no model reply can correct either, so the turn stops at once.
 */
function incompleteReplyError(finish: 'length' | 'unknown', cap: number | undefined): ModelPortError {
  const limit = cap === undefined ? 'the output limit' : `the output limit of ${cap} tokens`;
  const advice = 'Pick a model with a larger output limit.';
  return finish === 'length'
    ? new ModelPortError('output_limit', `Provider ended the generation at ${limit} (finish_reason length). ${advice}`)
    : new ModelPortError('provider_error', `Provider ended the generation with no text, no tool call and no finish_reason, as a reply cut at ${limit} does. ${advice}`);
}

/** The streamed arguments as JSON, the text itself when not valid JSON, `{}` when none streamed. */
function parseStreamedArguments(text: string | undefined): unknown {
  if (!text) return {};
  const parsed = parseJson(text);
  return parsed === undefined ? text : parsed;
}

/**
 * A tool call with its provider call ID, empty when the provider sent none; `args` is the input
 * exactly as streamed.
 */
interface IdentifiedToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

/** A provider call that names no offered tool, rejected before dispatch. */
function rejectedCall(callId: string, toolName: string, input: unknown): InvalidGeneratedToolCall {
  const code = REJECTION_CODES.unknownTool;
  return { valid: false, callId, toolName, input, code, faults: [{ code }] };
}

/** The failure of a structured-output generation: the rejection its fault's row states. */
function structuredError(fault: Fault<StructuredOutputErrorCode>): StructuredOutputError {
  return new StructuredOutputError(makeRejection({ fault }), fault.code);
}

/**
 * A required call is `'any'` at every tool count. The transport writes the form that API
 * takes. A caller that names a tool still sends that name.
 */
function toToolChoice(choice: ModelToolChoice | undefined): 'auto' | 'any' | 'none' | string {
  if (choice === 'required') return 'any';
  if (choice === 'none') return 'none';
  if (typeof choice === 'object') return choice.toolName;
  return 'auto';
}

/**
 * The port error text for a provider reply that holds nothing to read: no event stream, or no
 * completion in a plain body.
 */
export const NO_EVENT_STREAM = 'Provider reply carried no event stream.';

function failureCode(error: unknown): ModelPortErrorCode {
  const status = isRecord(error) ? error.status : undefined;
  if (status === 401 || status === 403) return 'no_permission';
  return status === 404 ? 'model_not_found' : 'provider_error';
}

/**
 * One failure as a port error: cancellation by the signal, else a redacted message and the cause.
 * `code` is the provider's own classification when it has one; else the HTTP status names it.
 */
export function toPortError(error: unknown, signal: AbortSignal | undefined, code?: ModelPortErrorCode): ModelPortError {
  if (signal?.aborted) return cancelledError();
  if (error instanceof ModelPortError) return error;
  if (error instanceof Error && error.name === 'AbortError') return cancelledError();
  // The SDK wraps errors from credential callbacks in its own error type.
  if (error instanceof Error && error.cause instanceof ModelPortError) return error.cause;
  const named = code ?? failureCode(error);
  const text = error instanceof Error ? error.message : '';
  return new ModelPortError(named, sanitizeProviderError(text) || `Language model request failed (${named}).`, error);
}

/** The provider's error code, or its category if it supplied no code. */
function providerCodeOf(failure: ModelPortError): string | undefined {
  const cause = isRecord(failure.cause) ? failure.cause : {};
  return [cause.code, cause.errorCode, cause.type].find((value): value is string => typeof value === 'string' && value !== '');
}

/**
 * A provider refuses the compiled grammar of an over-large set of strict tools (Anthropic: "The
 * compiled grammar is too large … reduce the number of strict tools", a 400 with no
 * schema-specific code). It is a strict refusal like a schema rejection: the one lenient resend
 * drops `strict`, so the tools are no longer grammar-bound and the request fits; the boundary Zod
 * schemas still validate every tool argument, so correctness is unchanged.
 */
function isStrictGrammarRefusal(message: string): boolean {
  return /compiled grammar is too large|reduce the number of strict tools/i.test(message);
}

function providerCodeForLog(failure: ModelPortError): string {
  const code = providerCodeOf(failure);
  return code === undefined ? 'n/a' : safeIdentifier(code, { replacement: '_', maxLength: 64, fallback: 'unknown' });
}

/**
 * The one line that states a provider's failure for the output channel: provider, entry, HTTP
 * status, the provider's own error code (`code`, else Anthropic's `errorCode`, else `type`) and
 * its message, redacted as every provider error text is. `entry` is absent for a model listing.
 */
export function providerErrorLine(provider: string, failure: ModelPortError, entry?: string): string {
  const cause = isRecord(failure.cause) ? failure.cause : {};
  return `provider-error provider=${provider}${entry === undefined ? '' : ` entry=${safeIdentifier(entry, { replacement: '_', maxLength: 128, fallback: 'unknown' })}`}`
    + ` status=${typeof cause.status === 'number' ? cause.status : 'n/a'} port_code=${failure.code}`
    + ` provider_code=${providerCodeForLog(failure)}`
    + ` message=${JSON.stringify(sanitizeProviderError(failure.message))}`;
}
