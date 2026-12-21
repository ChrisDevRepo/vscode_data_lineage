import type { LifecycleReporter } from '../observability/lineageLifecycle';
import {
  AIMessage,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { ZodType } from 'zod';
import { REJECTION_CODES } from '../support/rejectionCodes';
import type { Fault, TextFault } from '../support/toolErrorEnvelope';
import { causeCodes, isTransportProviderError, type ProviderErrorDiagnostic, type TurnStop } from '../support/text';
import type { TurnTokenBudget } from '../support/tokenBudget';
import { isRecord } from '../../utils/isRecord';

/** LangChain's provider-neutral message hierarchy is the graph's sole history type. */
export type ModelMessage = BaseMessage;

/** Creates a user message in the graph's provider-neutral message format. */
export function modelUserMessage(text: string): HumanMessage {
  return new HumanMessage(text);
}

/** Creates an assistant message in the graph's provider-neutral message format. */
export function modelAssistantMessage(text: string): AIMessage {
  return new AIMessage(text);
}

/**
 * Creates an assistant message containing validated JSON-object tool calls.
 *
 * @throws {@link ModelPortError} when a call input is not a JSON object.
 * @internal
 */
export function modelToolCallMessage(
  calls: readonly {
    readonly callId: string;
    readonly toolName: string;
    readonly input: unknown;
  }[],
  text = '',
): AIMessage {
  return new AIMessage({
    content: text,
    tool_calls: calls.map((call) => ({
      id: call.callId,
      name: call.toolName,
      args: modelToolArgs(call.input),
      type: 'tool_call' as const,
    })),
  });
}

function modelToolArgs(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new ModelPortError(
      'invalid_request',
      'Tool-call input must be a JSON object.',
    );
  }
  return input;
}

/**
 * Creates the tool-result message paired with a preceding tool call.
 *
 * @param status - `'success'` for an executed call, `'error'` otherwise.
 * @param artifact - Machine-only facts on `ToolMessage.artifact`: kept for a reader needing the
 *   full structured record, never sent to the provider.
 */
export function modelToolResultMessage(
  callId: string,
  toolName: string,
  text: string,
  status: 'success' | 'error',
  artifact?: unknown,
): ToolMessage {
  return new ToolMessage({
    tool_call_id: callId,
    name: toolName,
    content: text,
    status,
    ...(artifact !== undefined ? { artifact } : {}),
  });
}

/** Stable error categories exposed by provider-neutral model ports. */
export type ModelPortErrorCode =
  | 'cancelled'
  | 'no_permission'
  | 'blocked'
  | 'model_not_found'
  | 'invalid_request'
  | 'unsupported_response'
  /** The provider cut the reply at the request's output cap. */
  | 'output_limit'
  | 'provider_error';

/**
 * Bounded provider-neutral error safe to retain in graph state. `cause` keeps the provider
 * exception; `sanitizeProviderErrorDiagnostic` walks it for the connection `code` (`ECONNRESET`,
 * `ETIMEDOUT`) that transport classification keys off. Sinks sanitize before emitting, so the raw
 * exception never reaches a log or the UI.
 */
export class ModelPortError extends Error {
  public constructor(
    public readonly code: ModelPortErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'ModelPortError';
  }
}

/** The port-level cancellation error every model boundary raises. */
export function cancelledError(): ModelPortError {
  return new ModelPortError('cancelled', 'Language model request was cancelled.');
}

/**
 * Whether a thrown value is a port-level cancellation (code `'cancelled'`). The one predicate
 * callers above the port use; signal and transport aborts go through `isCancellationOutcome`
 * (`support/cancellation.ts`).
 */
export function isPortCancellation(error: unknown): boolean {
  return error instanceof ModelPortError && error.code === 'cancelled';
}

/** Model-facing context used to audit which instruction fragments reached a generation. */
export interface InstructionContext {
  /** Which generation shape the audit describes — structured, converse (tool-capable), or text. */
  readonly kind: 'structured' | 'converse' | 'text';
  /** Approved engine analysis mode: `'bb'` whole-object exploration or `'ct'` column trace. */
  readonly analysisMode?: 'bb' | 'ct';
  /** Locked question classification in force for the turn. */
  readonly classification?: 'business' | 'technical' | 'both';
  /** Origin columns being traced; present only in `'ct'` mode. */
  readonly targetColumns?: readonly string[];
  /** Shipped output-template keys rendered into the instruction. */
  readonly templateKeys: readonly string[];
  /** Memory section identifiers included in the prompt context. */
  readonly memorySections: readonly string[];
  /** Names of tools offered to this generation; empty for structured and text kinds. */
  readonly toolNames: readonly string[];
  /** Identifier of the structured-output contract, present for structured generations. */
  readonly schemaId?: string;
}

/** Provider-neutral tool metadata supplied to a tool-capable generation. */
export interface ModelToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodType;
}

/** Provider-neutral tool-selection policy for one generation. */
export type ModelToolChoice =
  | 'auto'
  | 'required'
  | 'none'
  | { readonly type: 'tool'; readonly toolName: string };

/** Input contract for one tool-capable model generation. */
export interface ToolGenerationInput {
  /** Provider-neutral conversation history for this generation, oldest first. */
  readonly messages: readonly ModelMessage[];
  /** Optional system instruction prepended ahead of `messages`. */
  readonly system?: string;
  readonly tools: readonly ModelToolDefinition[];
  /** Optional policy narrowing which tools the model may call. */
  readonly toolChoice?: ModelToolChoice;
  readonly signal?: AbortSignal;
  /** Graph phase label carried into diagnostics and trace records. */
  readonly phase: string;
  /** Optional audit context naming which instruction fragments reached this generation. */
  readonly instructionContext?: InstructionContext;
  /** Optional streaming callback invoked with each incremental text fragment. */
  readonly onTextDelta?: (text: string) => void;
}

/**
 * A registered tool call ready for argument validation at its execution boundary.
 * @internal
 */
export interface ValidGeneratedToolCall {
  readonly valid: true;
  /** Provider call identifier, echoed into the paired tool-result message. */
  readonly callId: string;
  /** Registry tool name to dispatch. */
  readonly toolName: string;
  /** Transport-decoded arguments, preserved for the receiving tool's schema admission. */
  readonly input: unknown;
}

/** A provider tool call rejected before dispatch. */
export interface InvalidGeneratedToolCall {
  readonly valid: false;
  /** Provider call identifier exactly as the provider emitted it. */
  readonly callId: string;
  /** Tool name as the provider spelled it; it may name no registered tool. */
  readonly toolName: string;
  /**
   * The payload as the provider sent it. Retry-budget guards compare a follow-up by fingerprint
   * (never retained) to tell a genuine repair from an unproductive resend. Never dispatched,
   * replayed or logged raw.
   */
  readonly input?: unknown;
  /**
   * Rejection category: tool-call notation in text, unknown tool, or a call of a reply the
   * transcript cannot record whole.
   */
  readonly code:
    | typeof REJECTION_CODES.toolCallNotation
    | typeof REJECTION_CODES.unknownTool
    | typeof REJECTION_CODES.duplicateCallId
    | typeof REJECTION_CODES.replyNotRecorded
    | typeof REJECTION_CODES.callNotRecorded;
  /** The faults its rejection states: the notation found per path, else the code's own fault. */
  readonly faults: readonly TextFault<typeof REJECTION_CODES.toolCallNotation>[] | readonly (Fault<typeof REJECTION_CODES.unknownTool> | Fault<typeof REJECTION_CODES.duplicateCallId> | Fault<typeof REJECTION_CODES.replyNotRecorded> | Fault<typeof REJECTION_CODES.callNotRecorded>)[];
  /** Paths of the offending fields that rejected the input, when known. */
  readonly issuePaths?: readonly string[];
}

/** Validation result for a provider-emitted tool call. */
export type GeneratedToolCall =
  | ValidGeneratedToolCall
  | InvalidGeneratedToolCall;

/** Ordered content item returned by a tool-capable generation. */
export type ToolGenerationContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly call: GeneratedToolCall };

/** Stable metadata copied from the exact model selected for the request. */
export interface ModelIdentity {
  /** Model identifier as the hosting platform reports it. */
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  /** Model family the platform groups it under. */
  readonly family: string;
  readonly version: string;
}

/** Terminal result of a single tool-capable generation. */
export type ToolGenerationResult =
  | {
      readonly status: 'completed';
      /**
       * The model's turn as the provider returned it (text, every call with its arguments, provider
       * metadata), appended unchanged. A call whose input is no JSON object is filed apart by
       * LangChain, so the caller appends the message only when it holds every call as sent.
       * {@link text} and {@link toolCalls} are views of it (`toolCalls` adds each call's outcome).
       */
      readonly message: AIMessage;
      /** The message carries replayable provider state outside its standard content blocks. */
      readonly hasProviderState?: true;
      readonly content: readonly ToolGenerationContent[];
      readonly text: string;
      readonly toolCalls: readonly GeneratedToolCall[];
      readonly finishReason: string;
    }
  | {
      readonly status: 'cancelled';
      readonly content: readonly [];
      readonly text: '';
      readonly toolCalls: readonly [];
    }
  | {
      readonly status: 'error';
      readonly content: readonly [];
      readonly text: '';
      readonly toolCalls: readonly [];
      /**
       * Source, code and sanitized chain of the failure, decided once by
       * {@link classifyTurnStop}.
       */
      readonly turnStop: TurnStop;
    };

/** Input contract for one schema-constrained generation. */
export interface GenerateStructuredInput<T> {
  /** Provider-neutral conversation history for this generation. */
  readonly messages: readonly ModelMessage[];
  /** Optional system instruction prepended ahead of `messages`. */
  readonly system?: string;
  /** Zod schema the model output must parse against; the parsed value is the returned result. */
  readonly schema: ZodType<T>;
  readonly signal?: AbortSignal;
  /** Optional graph phase label for diagnostics. */
  readonly phase?: string;
  readonly instructionContext?: InstructionContext;
}

/** Input contract for one text-only completion. */
export interface CompleteTextInput {
  /** Provider-neutral conversation history for this completion. */
  readonly messages: readonly ModelMessage[];
  /** Optional system instruction prepended ahead of `messages`. */
  readonly system?: string;
  readonly signal?: AbortSignal;
  /** Optional graph phase label for diagnostics. */
  readonly phase?: string;
  readonly instructionContext?: InstructionContext;
}

/** Request-scoped model port that permits exactly one tool-capable generation at a time. */
export interface SingleGenerationModelPort {
  /** Request-scoped port identifier derived from the wrapped model. */
  readonly id: string;
  /** Metadata copied from the exact model this port wraps. */
  readonly identity: ModelIdentity;
  /**
   * Generations started through this port: one per generate or complete call. The lenient
   * strict-schema resend and SDK transport retries are not counted.
   */
  readonly modelCalls: number;
  /**
   * Token budget this request runs under, fixed when the turn built the port. The window belongs
   * to the exact model the port wraps, so a superseded turn keeps its own model's window and caps.
   */
  readonly budget: TurnTokenBudget;
  /**
   * The provider behind this port caches the tools and the system instruction as a prefix, and the
   * adapter declares it. The active stage then ends its system with the capture recipe; a port
   * without the declaration keeps the recipe at the head of each hop's user message.
   */
  readonly stablePrefixCache?: true;
  /** Runs one tool-capable generation and validates emitted calls against the supplied tools. */
  generateToolTurn(input: ToolGenerationInput, report?: LifecycleReporter): Promise<ToolGenerationResult>;
}

/** Full provider-neutral model boundary used by the lineage runtime. */
export interface ModelPort extends SingleGenerationModelPort {
  /** Runs one schema-constrained generation and returns the parsed value. */
  generateStructured<T>(input: GenerateStructuredInput<T>, report?: LifecycleReporter): Promise<T>;
  /** Runs one text-only completion and returns its concatenated text. */
  completeText(input: CompleteTextInput, report?: LifecycleReporter): Promise<string>;
}

/** Creates the canonical cancellation result for a tool-capable generation. */
export function cancelledToolTurnResult(): ToolGenerationResult {
  return {
    status: 'cancelled',
    content: [],
    text: '',
    toolCalls: [],
  };
}

/**
 * Creates the canonical provider-error result without retaining raw provider output.
 *
 * @param error - The thrown value, classified once by {@link classifyTurnStop}.
 * @param diagnostic - Its sanitized chain, as the caller's sink already redacted it.
 */
export function errorToolTurnResult(error: unknown, diagnostic: ProviderErrorDiagnostic): ToolGenerationResult {
  return {
    status: 'error',
    content: [],
    text: '',
    toolCalls: [],
    turnStop: classifyTurnStop(error, diagnostic),
  };
}

/**
 * Classifies a turn-ending error once, by class, keeping the error untouched (the
 * `DbConnectionError`/`describeConnectionError` split; the text is added by `describeTurnStop`).
 * Every provider failure reaches the runtime as a {@link ModelPortError}: a transport code on its
 * chain makes it a network error, `unsupported_response` rejected model replies, `invalid_request`
 * a malformed request of Data Lineage. Any other throw is Data Lineage's own code: internal.
 */
export function classifyTurnStop(error: unknown, diagnostic: ProviderErrorDiagnostic): TurnStop {
  const base = { phase: diagnostic.phase, diagnostic };
  if (!(error instanceof ModelPortError)) return { ...base, source: 'internal', code: diagnostic.code ?? diagnostic.name };
  if (isTransportProviderError(diagnostic)) return { ...base, source: 'network', code: causeCodes(diagnostic)[0] ?? error.code };
  if (error.code === 'unsupported_response') {
    return { ...base, source: 'model_replies', code: error.code, detail: `(${error.message.replace(/\.$/, '')})` };
  }
  if (error.code === 'invalid_request') return { ...base, source: 'internal', code: error.code, detail: error.message };
  return { ...base, source: 'provider', code: error.code };
}
