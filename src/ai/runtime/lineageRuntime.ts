import type { RuntimeSecurity } from '../providers/traceSecurity';
import { canonicalJson } from '../support/canonicalJson';
import { observeTurn, type LineageLifecycleEvent, type ObservedTurn } from '../observability/lineageLifecycle';
import { sha256 } from '../support/sha256';
import type { Logger } from '../../utils/log';
import type { HostEnvironment } from '../../ports';
import type { AgentFailureDetail, PausedTurn, TurnSegment } from '../host/agentRuntime';
import { AgentRuntime } from '../host/agentRuntime';
import type { ModelPort } from '../model/modelPort';
import type { AiTraceWriter } from '../observability/aiTraceWriter';
import type { AiSession } from '../session/session';
import type { IToolRegistry } from '../tools/registry';
import type { TurnEventSink, TurnResultStatus } from './turnEventSink';
import type { SaveCommittedHop } from './turnCheckpoint';
import type { DiscoveryFollowupTrigger, GateDecision } from '../agent/state';
import type { SyntheticRejectionTrace } from '../agent/toolAttempt';
import { REJECTION_CODES } from '../support/rejectionCodes';

/** Immutable request identity and input for one lineage turn. */
interface LineageRuntimeRequest {
  /** Request identifier, used in log and trace correlation. */
  readonly id: string;
  /** Prompt sent to the model for this turn. */
  readonly prompt: string;
  /** Explicit post-discovery action supplied by the host. */
  readonly executionTrigger?: DiscoveryFollowupTrigger;
}

/** Request-scoped dependencies required to execute one lineage turn. */
export interface LineageRuntimeRunInput {
  /** The exact request model, already wrapped as a provider-neutral port. */
  readonly model: ModelPort;
  readonly request: LineageRuntimeRequest;
  /** Event sink that receives this turn's events and its one terminal result. */
  readonly sink: TurnEventSink;
  /** Optional abort signal cancelling the turn. */
  readonly signal?: AbortSignal;
  /**
   * Awaited after each accepted finding; a rejection stops the turn without retry. The host checks
   * cancellation at commit and clears protected progress on disposal.
   */
  readonly saveCommittedHop?: SaveCommittedHop;
}

/** Terminal runtime outcome and generation accounting for one lineage turn. */
export type LineageRuntimeResult = {
  /** The request model port's `modelCalls` at turn end (port generations, not provider retries). */
  readonly modelCalls: number;
} & (
  | { readonly outcome: Exclude<TurnResultStatus, 'error'> }
  /** An error outcome always carries its rendered stop. */
  | { readonly outcome: 'error'; readonly failure: AgentFailureDetail }
);

export type { TurnSegment };
export type SegmentResult = LineageRuntimeResult | (PausedTurn & { readonly modelCalls: number });

/** Long-lived dependencies used to construct request-scoped lineage turns. */
export interface LineageRuntimeDeps {
  /** Session accessor for the {@link AiSession} singleton. */
  readonly getSession: () => AiSession;
  /**
   * Builds the turn's direct-dispatch registry for its model and cancel signal; `turn` carries the
   * ids that end the registry's log lines.
   */
  readonly createRegistry: (
    model: ModelPort,
    signal: AbortSignal | undefined,
    turn: { readonly turnId: string; readonly requestId: string },
  ) => IToolRegistry;
  readonly logger?: Logger;
  /** Receives content-free events per turn independently of file tracing. */
  readonly observer?: (event: LineageLifecycleEvent) => void;
  /** Optional trace writer receiving this runtime's lifecycle and tool records. */
  readonly traceWriter?: AiTraceWriter;
  /** Capture the current mount at turn start, before a later approval can clear its preview. */
  readonly capturePreviewClear?: () => (() => void) | undefined;
  readonly environment: HostEnvironment;
  readonly security?: RuntimeSecurity;
}

/**
 * Single production facade for lineage turns: owns turn setup and active-request
 * coordination, while the outer LangGraph owns phase/hop routing and `AgentRuntime` owns
 * interrupt/resume and the one terminal event.
 */
export class LineageRuntime {
  /** The turn in flight; the chat host runs one turn at a time. */
  private activeRun: { readonly runtime: AgentRuntime; readonly completed: Promise<void> } | undefined;

  public constructor(private readonly deps: LineageRuntimeDeps) {}

  /** Executes one request with its request-selected model. */
  public async run(input: LineageRuntimeRunInput): Promise<LineageRuntimeResult> {
    return observeTurn(this.deps.observer, input, turn => {
      const session = this.deps.getSession();
      return session.withOutputTemplates(() => this.runTurn(session, turn));
    }, undefined, this.deps.logger);
  }

  /** Run until completion, approval, or a host-selected boundary between committed findings. */
  public async runSegment(input: LineageRuntimeRunInput, segment: TurnSegment): Promise<SegmentResult> {
    if (!segment.binding || !segment.threadId) throw new Error('Missing turn authority.');
    const session = this.deps.getSession();
    const binding = sha256(canonicalJson([segment.binding, input.request, input.model.identity, session.filter]));
    return observeTurn(this.deps.observer, input, turn =>
      session.withOutputTemplates(() => this.runTurn(session, turn, { ...segment, binding })), sha256(segment.threadId),
      this.deps.logger);
  }

  private runTurn(session: AiSession, input: ObservedTurn): Promise<LineageRuntimeResult>;
  private runTurn(session: AiSession, input: ObservedTurn, segment: TurnSegment): Promise<SegmentResult>;
  private async runTurn(session: AiSession, input: ObservedTurn, segment?: TurnSegment): Promise<SegmentResult> {
    const requestKey = segment?.threadId ?? `${session.id}:${input.request.id}`;

    const startedAt = performance.now();
    const runFingerprint = sha256(requestKey);
    // The catalog the accepted turn runs on; a segment host may bind it while claiming the turn.
    let catalog: AiSession['model'] | undefined;
    const beginTurn = () => {
      session.beginTurnState();
      session.modelName = input.model.identity.name;
      segment?.onAccepted?.();
      catalog = session.model;
      if (!segment?.resume) void this.writeLifecycle({
        type: 'turn-start',
        requestId: input.request.id,
        runFingerprint,
        sessionFingerprint: sha256(session.id),
        modelFingerprint: sha256(input.model.identity.id),
        ...(this.deps.traceWriter?.isVerbose() ? { prompt: input.request.prompt } : {}),
      });
    };
    if (!segment) beginTurn();
    let phase = 'turn';
    let toolSequence = 0;
    const eventObserver = input.sink.addObserver((event, sequence) => {
      if (event.type === 'status') phase = event.phase;
      else if (event.type === 'gate') phase = event.gate;
      this.writeEvent(
        input.request.id,
        runFingerprint,
        sequence,
        event,
        elapsedMs(startedAt),
      );
    });
    const registry = this.deps.createRegistry(input.model, input.signal, { turnId: requestKey, requestId: input.request.id });
    const traceWriter = this.deps.traceWriter;
    const instrumentedRegistry = traceWriter
      ? instrumentRegistry(registry, {
          writer: traceWriter,
          requestId: input.request.id,
          runFingerprint,
          currentPhase: () => phase,
          nextSequence: () => ++toolSequence,
        })
      : registry;
    const traceSyntheticRejection: SyntheticRejectionTrace | undefined = traceWriter
      ? (rejection): void => {
          void traceWriter.write({
            type: 'tool',
            requestId: input.request.id,
            runFingerprint,
            seq: ++toolSequence,
            phase,
            ...(rejection.callId ? { callId: rejection.callId } : {}),
            toolName: rejection.toolName,
            status: rejection.status ?? 'rejected',
            rejectionCode: rejection.code,
            durationMs: 0,
          }).catch(() => {});
        }
      : undefined;
    const runtime = new AgentRuntime({
      threadId: requestKey,
      reportLifecycle: input.reportLifecycle,
      segment: segment && { ...segment, onAccepted: beginTurn },
      hopProgress: input.saveCommittedHop && {
        binding: segment?.binding ?? runFingerprint,
        save: input.saveCommittedHop,
      },
      getSession: () => session,
      model: input.model,
      registry: instrumentedRegistry,
      sink: input.sink,
      signal: input.signal,
      environment: this.deps.environment,
      security: this.deps.security,
      priorMessages: session.getDiscoveryHistory(),
      logger: this.deps.logger?.forTurn(requestKey, input.request.id),
      traceSyntheticRejection,
      clearPreview: this.deps.capturePreviewClear?.(),
    });
    let completeRun!: () => void;
    const completed = new Promise<void>((resolve) => { completeRun = resolve; });
    const activeRun = { runtime, completed };
    this.activeRun = activeRun;

    try {
      const outcome = await runtime.run(input.request.prompt, input.request.executionTrigger);
      if (typeof outcome === 'object') return { ...outcome, modelCalls: input.model.modelCalls };
      const failure = runtime.lastFailureDetail;
      // Serial append chain: awaiting the terminal record makes earlier records durable before the
      // turn settles, so a host that exits right after the turn keeps the trace tail.
      await this.writeLifecycle({
        type: 'turn-terminal',
        requestId: input.request.id,
        runFingerprint,
        status: outcome,
        ...(failure?.stop ? { reason: failure.stop } : {}),
        modelCalls: input.model.modelCalls,
        durationMs: elapsedMs(startedAt),
      });
      // Only an error close records a failure, and every error close records one.
      return failure ? { outcome: 'error', modelCalls: input.model.modelCalls, failure }
        : { outcome: outcome === 'cancelled' ? 'cancelled' : 'ok', modelCalls: input.model.modelCalls };
    } finally {
      // Another catalog was bound mid-turn: drop what the turn's still-running nodes wrote since.
      if (catalog !== undefined && session.model !== catalog) {
        session.resetExploration();
        session.clearDiscoveryTranscript();
      }
      eventObserver.dispose();
      completeRun();
      if (this.activeRun === activeRun) this.activeRun = undefined;
    }
  }

  /** Delivers a consent decision to the running turn and resolves once that turn ends. */
  public async resumeGate(gateId: string, decision: GateDecision): Promise<boolean> {
    const active = this.activeRun;
    if (!active || !active.runtime.resumeGate(gateId, decision)) return false;
    await active.completed;
    return true;
  }

  private writeLifecycle(
    record: Parameters<NonNullable<LineageRuntimeDeps['traceWriter']>['write']>[0],
  ): Promise<void> {
    return (this.deps.traceWriter?.write(record) ?? Promise.resolve()).catch(() => {});
  }

  private writeEvent(
    requestId: string,
    runFingerprint: string,
    sequence: number,
    event: Parameters<NonNullable<LineageRuntimeDeps['traceWriter']>['writeTurnEvent']>[3],
    elapsed: number,
  ): void {
    if (!this.deps.traceWriter) return;
    void this.deps.traceWriter
      .writeTurnEvent(requestId, runFingerprint, sequence, event, elapsed)
      .catch(() => {});
  }
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

interface RegistryInstrumentation {
  readonly writer: AiTraceWriter;
  readonly requestId: string;
  readonly runFingerprint: string;
  readonly currentPhase: () => string;
  readonly nextSequence: () => number;
}

function instrumentRegistry(
  registry: IToolRegistry,
  instrumentation: RegistryInstrumentation,
): IToolRegistry {
  return {
    register: (tool) => registry.register(tool),
    getTools: () => registry.getTools(),
    get: (name) => registry.get(name),
    has: (name) => registry.has(name),
    invoke: async (name, payload, callId, context) => {
      const startedAt = performance.now();
      const sequence = instrumentation.nextSequence();
      const base = {
        type: 'tool' as const,
        requestId: instrumentation.requestId,
        runFingerprint: instrumentation.runFingerprint,
        seq: sequence,
        phase: instrumentation.currentPhase(),
        ...(callId ? { callId } : {}),
        toolName: name,
      };
      try {
        const result = await registry.invoke(name, payload, callId, context);
        const { rejection } = result;
        const issuePaths = rejection?.issuePaths ?? [];
        void instrumentation.writer.write({
          ...base,
          status: rejection
            ? (result.control?.kind === 'gate' ? 'gate' : 'rejected')
            : 'accepted',
          ...(rejection ? { rejectionCode: rejection.code } : {}),
          ...(issuePaths.length > 0 ? { issuePaths } : {}),
          durationMs: elapsedMs(startedAt),
        }).catch(() => {});
        return result;
      } catch (error) {
        void instrumentation.writer.write({
          ...base,
          status: 'dispatch_error',
          rejectionCode: REJECTION_CODES.toolExecutionError,
          durationMs: elapsedMs(startedAt),
        }).catch(() => {});
        throw error;
      }
    },
  };
}
