/** Provider-neutral scripted fixture for deterministic production runtime contracts. */
import { z } from 'zod';
import {
  ToolRegistry,
  toolResult,
  type IToolRegistry,
  type RegisteredTool,
  type ToolControl,
} from '../../src/ai/tools/registry';
import type { PendingGate } from '../../src/ai/session/sessionPhase';
import { TurnEventSink, type TurnEvent } from '../../src/ai/runtime/turnEventSink';
import type {
  CompleteTextInput,
  GeneratedToolCall,
  ModelIdentity,
  SingleGenerationModelPort,
  ToolGenerationInput,
  ToolGenerationResult,
  ValidGeneratedToolCall,
} from '../../src/ai/model/modelPort';
import { StructuredOutputError } from '../../src/ai/providers/structuredOutput';
import { REJECTION_CODES } from '../../src/ai/support/rejectionCodes';
import { rejectionFromZodError } from '../../src/ai/support/toolErrorEnvelope';
import { type TurnTokenBudget } from '../../src/ai/support/tokenBudget';
import { shippedTurnBudget } from './turnBudget';
import { errorToolTurnResult, ModelPortError, modelToolCallMessage } from '../../src/ai/model/modelPort';

/** One queued provider generation replayed by {@link ScriptedModelPort} in script order. */
export interface ScriptedGeneration {
  /** Terminal provider status; defaults to `'completed'`. */
  readonly status?: 'completed' | 'cancelled' | 'error';
  /** Aggregate prose returned by the generation. */
  readonly text?: string;
  /** Ordered validated/rejected tool calls the provider emitted. */
  readonly toolCalls?: readonly GeneratedToolCall[];
  /** Raw provider finish reason; defaults to a clean `'stop'`/`'tool-calls'`. */
  readonly finishReason?: string;
  /** Incremental deltas pushed through `onTextDelta` when the caller subscribed. */
  readonly textDeltas?: readonly string[];
  /** User-safe error text for a `'error'` generation. */
  readonly error?: string;
}

const SCRIPTED_IDENTITY: ModelIdentity = {
  id: 'scripted-test-model',
  name: 'Scripted Test Model',
  vendor: 'test',
  family: 'scripted',
  version: '1',
};

/**
 * Replays a fixed queue of generations through the one-generation model-port contract.
 *
 * @remarks
 * Every request is retained on {@link requests} so a test can assert exactly which messages,
 * tool definitions, tool choice, and instruction context the graph projected onto the provider —
 * this is the surface that proves what a retry attempt does and does not replay.
 */
export class ScriptedModelPort implements SingleGenerationModelPort {
  public readonly id = 'scripted-test-port';
  public readonly identity: ModelIdentity = SCRIPTED_IDENTITY;
  /** Every request received, in call order. */
  public readonly requests: ToolGenerationInput[] = [];
  /** Every `completeText` request received, in call order. */
  public readonly textRequests: CompleteTextInput[] = [];
  private calls = 0;
  private textCalls = 0;

  /** Queued parsed payloads replayed by `generateStructured` (structured classification calls). */
  private readonly structuredScript: readonly unknown[];
  private structuredCalls = 0;

  public constructor(
    private readonly script: readonly ScriptedGeneration[],
    /**
     * Queued replies for `completeText` — the discovery-summary compose round, not tool-turn
     * generation.
     */
    private readonly textScript: readonly string[] = [],
    /** Queued parsed payloads for `generateStructured` — structured classification calls. */
    structuredScript: readonly unknown[] = [],
    /** Budget this scripted turn runs under; the shipped defaults unless a case sizes them. */
    public readonly budget: TurnTokenBudget = shippedTurnBudget(0),
  ) {
    this.structuredScript = structuredScript;
  }

  /** {@inheritDoc SingleGenerationModelPort.modelCalls} */
  public get modelCalls(): number {
    return this.calls;
  }

  /** Replays the next queued text-only reply, standing in for `ModelPort.completeText`. */
  public async completeText(input: CompleteTextInput): Promise<string> {
    this.textRequests.push(input);
    const reply = this.textScript[this.textCalls];
    this.textCalls += 1;
    if (reply === undefined) {
      throw new Error(`ScriptedModelPort: no completeText reply scripted for call #${this.textCalls}`);
    }
    return reply;
  }

  /**
   * Unused by the discovery-summary compose round this double supports; present only to satisfy
   * `ModelPort`.
   */
  public async generateStructured<T>(input: { schema: z.ZodType<T> }): Promise<T> {
    const reply = this.structuredScript[this.structuredCalls];
    this.structuredCalls += 1;
    if (reply === undefined) {
      throw new Error(`ScriptedModelPort: no structured reply scripted for call #${this.structuredCalls}`);
    }
    const parsed = input.schema.safeParse(reply);
    if (!parsed.success) {
      const code = REJECTION_CODES.invalidStructuredOutput;
      throw new StructuredOutputError(rejectionFromZodError(parsed.error, { code, input: reply, schema: input.schema }), code);
    }
    return parsed.data;
  }

  /** Replays the next queued generation, incrementing the physical-call counter exactly once. */
  public async generateToolTurn(input: ToolGenerationInput): Promise<ToolGenerationResult> {
    const step = this.script[this.calls];
    this.calls += 1;
    this.requests.push(input);
    if (!step) {
      throw new Error(`ScriptedModelPort: no generation scripted for provider call #${this.calls}`);
    }
    if (input.onTextDelta) {
      for (const delta of step.textDeltas ?? []) input.onTextDelta(delta);
    }
    if (step.status === 'cancelled') {
      return { status: 'cancelled', content: [], text: '', toolCalls: [] };
    }
    if (step.status === 'error') {
      const message = step.error ?? 'scripted provider error';
      return errorToolTurnResult(new ModelPortError('provider_error', message), { phase: input.phase, name: 'Error', message });
    }
    const toolCalls = step.toolCalls ?? [];
    const text = step.text ?? '';
    return {
      status: 'completed',
      message: modelToolCallMessage(
        toolCalls.map((call) => ({
          callId: call.callId,
          toolName: call.toolName,
          input: call.input !== null && typeof call.input === 'object' && !Array.isArray(call.input) ? call.input : {},
        })),
        text,
      ),
      content: [],
      text,
      toolCalls,
      finishReason: step.finishReason ?? (toolCalls.length > 0 ? 'tool-calls' : 'stop'),
    };
  }
}

/** Builds a schema-valid provider tool call that reaches registry dispatch. */
export function validCall(callId: string, toolName: string, input: unknown): ValidGeneratedToolCall {
  return { valid: true, callId, toolName, input };
}

/** One dispatch observed by {@link scriptedRegistry}. */
export interface RecordedInvocation {
  readonly toolName: string;
  readonly input: unknown;
}

/** Declarative registry entry: a fixed result value, or one derived from the dispatched input. */
export interface ScriptedTool {
  readonly name: string;
  /** The value the handler returns (served as JSON text), or a function of the dispatched input. */
  readonly data: object | ((input: unknown) => object);
  /** The gate, reroute or refusal the result carries, as the tool that owns it declares it. */
  readonly control?: ToolControl;
  readonly progressLabel?: string;
  readonly effect?: RegisteredTool['effect'];
  /** Thrown instead of returning, to exercise the dispatcher's failure envelope. */
  readonly thrown?: unknown;
}

const GATE: PendingGate = { gate: 'confirm_sm_start', classes: [], nodeIds: [], detail: 'review revision 1', proposalRevision: 1 };

/**
 * A `lineage_start_exploration` result pausing at the consent gate of revision 1, as the tool
 * declares it.
 */
export const GATE_TOOL = {
  data: { code: 'action_required', reason: GATE.detail, detail: GATE },
  control: { kind: 'gate', gate: GATE },
} satisfies Pick<ScriptedTool, 'data' | 'control'>;

/**
 * Builds a real {@link ToolRegistry} whose handlers are scripted and whose dispatches are recorded.
 *
 * @remarks
 * The production registry is used unchanged so lookup, duplicate-name guarding, and dispatch stay
 * authoritative; only the bound handlers are test-owned.
 * @param tools - Ordered tool entries to register.
 * @returns The registry plus the live ordered dispatch log.
 */
export function scriptedRegistry(tools: readonly ScriptedTool[]): {
  registry: IToolRegistry;
  invocations: RecordedInvocation[];
} {
  const registry = new ToolRegistry();
  const invocations: RecordedInvocation[] = [];
  for (const tool of tools) {
    const registered: RegisteredTool = {
      name: tool.name,
      inputSchema: z.object({}).passthrough(),
      modelDescription: `Scripted ${tool.name}`,
      ...(tool.progressLabel ? { progressLabel: tool.progressLabel } : {}),
      ...(tool.effect ? { effect: tool.effect } : {}),
      execute: (input: unknown) => {
        invocations.push({ toolName: tool.name, input });
        if (tool.thrown !== undefined) throw tool.thrown;
        return toolResult(typeof tool.data === 'function' ? tool.data(input) : tool.data, tool.control);
      },
    };
    registry.register(registered);
  }
  return { registry, invocations };
}

/** Builds a real turn sink plus the ordered event log it produced. */
export function collectingSink(): { sink: TurnEventSink; events: TurnEvent[] } {
  const events: TurnEvent[] = [];
  return { sink: new TurnEventSink((event) => { events.push(event); }), events };
}
