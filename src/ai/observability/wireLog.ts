/**
 * Full-fidelity capture of what the language model receives and returns, plus sanitized provider
 * diagnostics for requests that fail before a response exists. Every record carries schema, table
 * and column names and SQL, so the sink exists only after the user enables AI trace logging for the
 * current extension-host session; that opt-in and the owner-only file are the privacy control.
 * `wire-request` always carries its messages (the prompts) and its `body` (the steering fields,
 * never the HTTP body); only the verbatim system text (`system`) and the `provider-raw` HTTP bodies
 * wait for the verbose switch. Free of `vscode` imports so every model port emits the same records.
 */
import { createHash } from 'node:crypto';
import type { ProviderErrorDiagnostic } from '../support/text';

/** One message part, shaped exactly as it sits on the wire. */
export type WirePart =
  | { readonly type: 'text'; readonly value: string }
  | {
      readonly type: 'tool-call';
      readonly callId: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'tool-result';
      readonly callId: string;
      readonly content: readonly WirePart[];
    };

/** One converted message as handed to the provider. */
export interface WireMessage {
  /** The role exactly as the wire spells it. */
  readonly role: string;
  /** Message content parts, shaped exactly as they sit on the wire. */
  readonly parts: readonly WirePart[];
}

/** Provider-reported token accounting for one generation; an absent field means not reported. */
export interface TokenUsage {
  /** Provider-reported prompt (input) token count; absent when not reported. */
  readonly inputTokens?: number;
  /** Provider-reported completion (output) token count; absent when not reported. */
  readonly outputTokens?: number;
  /** Provider-reported total token count; absent when not reported. */
  readonly totalTokens?: number;
  /** Reasoning tokens billed separately by reasoning models, when the provider itemizes them. */
  readonly reasoningTokens?: number;
  /** Prompt tokens served from the provider's cache, when the provider itemizes them. */
  readonly cachedTokens?: number;
}

/** Where a request goes: the VS Code language model API or a user-keyed endpoint. */
type WireLane = 'vscode-lm' | 'api-key';

/** The model behind a request, as far as the transport knows it; an absent field is unknown. */
export interface WireModelFacts {
  readonly vendor: string;
  /**
   * The entry's family; for Copilot Auto `auto` (Copilot routes the request, and its response names
   * no served model).
   */
  readonly family: string;
  readonly version: string;
  readonly lane?: WireLane;
  /** Reasoning effort the entry or the picker asked for. */
  readonly reasoningEffort?: string;
  /** Output cap the entry sets (`maxOutputTokens`). */
  readonly maxOutputTokens?: number;
}

/** One captured moment of a generation, before the port stamps it with its context. */
export type WireEvent =
  | ({
      readonly type: 'wire-request';
      /** The prompts as sent; always captured, since the trace itself is the user's opt-in. */
      readonly messages: readonly WireMessage[];
      /**
       * Tools offered on the request: the description's {@link systemPromptHash} always, and its
       * served text `description` on the first request of a trace to state that hash (the trace
       * writer drops the repeats, so the trace holds each distinct text once).
       */
      readonly tools: ReadonlyArray<{
        readonly name: string;
        readonly descriptionHash: string;
        readonly description?: string;
        readonly inputSchema: unknown;
        /** Whether the request asked for strict arguments on this tool; absent if not stated. */
        readonly strict?: boolean;
      }>;
      /** 1 when the request offers tools, 2 when it forces a call; absent without tools. */
      readonly toolMode?: number;
      /**
       * The request fields that steer the model, as the chat model's own `invocation_params` state
       * them: the port's `WIRE_BODY_FIELDS` (tool choice, reasoning, output format, sampling and
       * output cap).
       * Never a header or key; not the HTTP body, which is `provider-raw` and verbose only.
       */
      readonly body?: Readonly<Record<string, unknown>>;
      /** The verbatim system instruction, captured only while the trace runs verbose. */
      readonly system?: string;
      /** SHA-256 of the system instruction; present whenever one was sent. */
      readonly systemHash?: string;
      /**
       * Input window the request must fit (the turn's `maxInputTokens`; 0 when the model reports
       * none).
       */
      readonly maxInputTokens?: number;
      /** The request's `o200k_base` count times {@link tokenMargin}, rounded up. */
      readonly estimatedInputTokens?: number;
      /** The model's token margin the estimate used, start value or calibrated from usage. */
      readonly tokenMargin?: number;
      /**
       * The `o200k_base` count of each message in {@link messages} (its text and tool calls alone,
       * before the margin); counts only.
       */
      readonly messageTokens?: readonly number[];
      /**
       * The `o200k_base` count of the tools (or the structured result schema) JSON the request
       * offers, before the margin; 0 when none.
       */
      readonly toolTokens?: number;
    } & Partial<WireModelFacts>)
  | {
      readonly type: 'wire-response';
      readonly text: string;
      readonly toolCalls: ReadonlyArray<{
        readonly callId: string;
        readonly name: string;
        readonly input: unknown;
      }>;
      /**
       * The provider's stop reason; on vscode-lm the chat model's own stream end (`stop` or
       * `tool_calls`).
       */
      readonly finishReason?: string;
      readonly usage?: TokenUsage;
    }
  | {
      /** Sanitized provider failure paired with the request that did not produce a response. */
      readonly type: 'wire-error';
      readonly diagnostic: ProviderErrorDiagnostic;
    }
  | {
      /**
       * One completed generation, summarized; `finishReason` is `unknown` when the provider gave
       * no `finish_reason` (the stream may have been cut).
       */
      readonly type: 'generation';
      readonly modelId: string;
      readonly finishReason: string;
      readonly latencyMs: number;
      readonly usage?: TokenUsage;
      /**
       * True when the provider counted under 0.9 x the request's `o200k_base` count: it trimmed the
       * request.
       */
      readonly inputTruncated?: true;
    }
  | {
      /** One verbatim provider HTTP body, verbose only; request headers are never captured. */
      readonly type: 'provider-raw';
      readonly direction: 'request' | 'response';
      readonly url: string;
      readonly method?: string;
      readonly status?: number;
      /** Response media type, without exposing the response's other headers. */
      readonly contentType?: string;
      readonly body: unknown;
    };

/** One JSONL line: a captured event plus the generation it belongs to. */
export type WireRecord = WireEvent & {
  /** Request identifier shared with lifecycle and tool records. */
  readonly requestId: string;
  /** 1-based model-call index within the port, matching `[AI] usage call=N`. */
  readonly generation: number;
  /** Graph phase, when the calling layer knows one. */
  readonly phase?: string;
};

/** The per-generation measurement row. */
export type GenerationRecord = Extract<WireRecord, { readonly type: 'generation' }>;

/** One verbatim provider HTTP body, emitted only while the trace runs verbose. */
export type ProviderRawRecord = Extract<WireRecord, { readonly type: 'provider-raw' }>;

/**
 * Digests a system instruction into the stable identifier the trace records; hex, not base64, so
 * the trace-security guard never reads it as key material.
 */
export function systemPromptHash(system: string): string {
  return createHash('sha256').update(system, 'utf8').digest('hex');
}

/** Serializes trace content without throwing or truncating; unrepresentable parts get markers. */
export function safeTraceStringify(value: unknown): string {
  try {
    return JSON.stringify(toJsonSafeValue(value, new Set<object>())) ?? 'null';
  } catch (error) {
    return JSON.stringify({
      serializationFailure: error instanceof Error ? error.name : 'Error',
    });
  }
}

/**
 * Rewrites a value into a JSON-safe shape. `ancestors` holds only the objects on the current path,
 * so a shared reference serializes in full and only a true cycle becomes `[Circular]`.
 */
function toJsonSafeValue(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'bigint') return `[BigInt:${value.toString()}]`;
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'number'
    || typeof value === 'boolean'
    || value === undefined
  ) {
    return value;
  }
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  if (typeof value !== 'object') return String(value);
  if (ancestors.has(value)) return '[Circular]';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => toJsonSafeValue(entry, ancestors));
    }

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? '[Invalid Date]' : value.toISOString();
    }
    if (value instanceof Map) {
      return {
        '[Map]': [...value.entries()].map(([key, entry]) => [
          toJsonSafeValue(key, ancestors),
          toJsonSafeValue(entry, ancestors),
        ]),
      };
    }
    if (value instanceof Set) {
      return { '[Set]': [...value].map((entry) => toJsonSafeValue(entry, ancestors)) };
    }

    const result: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch (error) {
      return `[Unserializable:${error instanceof Error ? error.name : 'Error'}]`;
    }
    for (const key of keys) {
      try {
        result[key] = toJsonSafeValue((value as Record<string, unknown>)[key], ancestors);
      } catch (error) {
        result[key] = `[Unserializable:${error instanceof Error ? error.name : 'Error'}]`;
      }
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}
