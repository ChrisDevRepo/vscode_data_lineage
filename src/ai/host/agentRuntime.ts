/** Runs one graph locally or returns a native interrupt to a trusted host for later resumption. */
import { Command, GraphRecursionError, INTERRUPT, isInterrupted } from '@langchain/langgraph';
import {
  modelUserMessage,
  isPortCancellation,
  ModelPortError,
  classifyTurnStop,
  type ModelMessage,
  type ModelPort,
} from '../model/modelPort';
import { isCancellationOutcome } from '../support/cancellation';
import { describeTurnStop, sanitizeProviderErrorDiagnostic, type TurnStop } from '../support/text';
import type { Logger } from '../../utils/log';
import type { HostEnvironment } from '../../ports';
import type { TurnEventSink, TurnResultStatus } from '../runtime/turnEventSink';
import type { AiSession } from '../session/session';
import { PendingGateSchema, type PendingGate } from '../session/sessionPhase';
import { buildAgentGraph, createNavigationEngine, turnRecursionLimit, type AgentGraphDeps } from '../agent/graph';
import {
  GateDecisionSchema,
  type AgentStateType,
  type AgentStateUpdate,
  type DiscoveryFollowupTrigger,
  type GateDecision,
} from '../agent/state';

export { type GateDecision } from '../agent/state';

/** Diagnostic detail behind a non-`ok` {@link TurnResultStatus}. */
export interface AgentFailureDetail {
  /** Chat text of the stop, rendered once by {@link describeTurnStop}. */
  readonly message: string;
  /** Source, code and phase of the stop; the content-free fields the error log line carries. */
  readonly turnStop: TurnStop;
  /** Engine stop reason when the turn ended on a stop rather than a hard failure. */
  readonly stop?: string;
}

/** Only a trusted host can issue a turn, authorize its revision and supply protected storage. */
export interface TurnSegment extends NonNullable<AgentGraphDeps['segment']> {
  /** Unique server turn. Bind viewer, source revision and scope before accessing storage. */
  readonly threadId: string;
  /** Fires after admission or a successful claim, before restoration and model work. */
  readonly onAccepted?: () => void;
  readonly resume?: {
    readonly checkpointId: string;
    readonly decision?: GateDecision;
    /** Atomically consume this revision, rejecting stale, unauthorized or cancelled work. */
    readonly claim: () => Promise<boolean>;
  };
}

/** A checkpoint handle, never the saved prompt, engine or session. */
export interface PausedTurn {
  readonly outcome: 'paused';
  readonly checkpointId: string;
  readonly gate?: PendingGate;
}

/** Construction dependencies for {@link AgentRuntime}. */
export interface AgentRuntimeDeps extends AgentGraphDeps {
  readonly segment?: TurnSegment;
  /** LangGraph thread id for this request; a fresh value per turn, never reused across turns. */
  readonly threadId: string;
  /** Hop limit for the turn; defaults to the turn budget's `ai.maxRounds` value. */
  readonly maxRounds?: number;
  /**
   * Prior-turn discovery conversation, oldest first. Carried in `messages` after the cached
   * `system` prefix so prompt caching holds; empty on the first turn.
   */
  readonly priorMessages?: readonly ModelMessage[];
  /** Where the host runs; `browser` waits for a gate decision inside the graph. */
  readonly environment: HostEnvironment;
}

/** Production LangGraph runtime facade used by the host. */
export class AgentRuntime {
  private readonly segment?: TurnSegment;
  private readonly waitInGraph: boolean;
  private readonly security: AgentRuntimeDeps['security'];
  private readonly threadId: string;
  private readonly getSession: () => AiSession;
  private readonly sink: TurnEventSink;
  private readonly signal: AbortSignal | undefined;
  /** Effective per-turn hop limit: `deps.maxRounds`, else the budget's `ai.maxRounds`. */
  public readonly maxRounds: number;
  /** Diagnostic detail behind the most recent non-`ok` {@link close}. */
  public lastFailureDetail: AgentFailureDetail | undefined;
  private readonly priorMessages: readonly ModelMessage[];
  private readonly logger: Logger | undefined;
  /** The turn's model; its display name labels a quoted provider message. */
  private readonly model: ModelPort;
  private readonly graph: ReturnType<typeof buildAgentGraph>['graph'];
  /**
   * Awaited before {@link close} on every cancellation path: LangGraph's abort race rejects
   * `graph.invoke` while a node still runs, and a mutating tool's effect must finish first.
   */
  private readonly settleRunningNodes: () => Promise<void>;
  private readonly pendingGates = new Map<string, (d: GateDecision) => void>();
  /** The `/trace` question open when the turn started; the graph takes it from the session. */
  private openTrace: AiSession['openTrace'] = null;

  constructor(deps: AgentRuntimeDeps) {
    this.segment = deps.segment;
    this.security = deps.security;
    this.threadId = deps.threadId;
    this.getSession = deps.getSession;
    this.sink = deps.sink;
    this.signal = deps.signal;
    this.maxRounds = deps.maxRounds ?? deps.model.budget.exploration.maxRounds;
    this.priorMessages = deps.priorMessages ?? [];
    this.logger = deps.logger;
    this.model = deps.model;
    // Browser pages and workers lack the async context used by native interrupt().
    this.waitInGraph = !deps.segment && deps.environment === 'browser';
    const { graph, settleRunningNodes } = buildAgentGraph(
      deps, this.waitInGraph ? gate => this.waitForGateDecision(gate) : undefined,
    );
    this.graph = graph;
    this.settleRunningNodes = settleRunningNodes;
  }

  /** Only the latest pending native interrupt may advance. Never replay a failed model call. */
  private async prepareSegment(config: { configurable: { thread_id: string } }, segment: TurnSegment) {
    const saved = await this.graph.getState(config);
    const { resume } = segment;
    if (!resume) {
      if (saved.createdAt) throw new Error('Turn already exists.');
      return;
    }
    const state: AgentStateType = saved.values;
    const handoff = state.handoff;
    if (!handoff || handoff.binding !== segment.binding || saved.config.configurable?.checkpoint_id !== resume.checkpointId
      || saved.tasks.length !== 1 || saved.tasks[0].interrupts.length !== 1
      || (handoff.kind === 'gate') !== (resume.decision !== undefined)) throw new Error('Stale turn checkpoint.');
    const decision = resume.decision === undefined ? true : GateDecisionSchema.parse(resume.decision);
    if (this.signal?.aborted || !await resume.claim()) throw new Error('Turn no longer authorized.');
    return { handoff, decision };
  }

  /** Runs one prompt, retaining approval callbacks only for the in-process host. */
  public async run(
    prompt: string, executionTrigger: 'free_text' | DiscoveryFollowupTrigger = 'free_text',
  ): Promise<TurnResultStatus | PausedTurn> {
    const session = this.getSession();
    this.openTrace = session.openTrace;
    const config = {
      configurable: { thread_id: this.threadId },
      callbacks: [],
      signal: this.signal,
      ...(this.segment ? { durability: 'sync' as const } : {}),
    };
    const resume = this.segment && await this.prepareSegment(config, this.segment);
    try {
      this.segment?.onAccepted?.();
      if (resume) session.restoreTurn(resume.handoff, () => createNavigationEngine(session, this.logger));
      else session.currentRoundId += 1;
      session.currentTurnPrompt = executionTrigger === 'free_text' ? prompt : null;
      let input: AgentStateUpdate | Command = resume ? new Command({ resume: resume.decision }) : (this.priorMessages.length > 0
        ? { prompt, executionTrigger, messages: [...this.priorMessages, modelUserMessage(prompt)] }
        : { prompt, executionTrigger });

      for (;;) {
        this.security?.assertExternalTracingDisabled?.();
        // An in-place approval cannot resize this invocation after scoping or refinement.
        const scope = this.waitInGraph ? session.model?.nodes.length
          : session.pendingExploration?.summary.scopeCount ?? session.stateMachine?.scopeSize;
        const recursionLimit = turnRecursionLimit(this.maxRounds, scope ?? 0);
        const result = await this.graph.invoke(input as never, { ...config, recursionLimit });
        if (this.signal?.aborted) {
          await this.settleRunningNodes();
          return this.close('cancelled');
        }
        const interruptPayload = extractInterruptPayload(result);
        if (interruptPayload !== null) {
          if (this.segment) {
            const saved = await this.graph.getState(config);
            if (this.signal?.aborted) return this.close('cancelled');
            const checkpointId = saved.config.configurable?.checkpoint_id;
            const state: AgentStateType = saved.values;
            if (!state.handoff || typeof checkpointId !== 'string') throw new Error('Missing turn checkpoint.');
            return { outcome: 'paused', checkpointId,
              ...(state.handoff.kind === 'gate' ? { gate: PendingGateSchema.parse(interruptPayload) } : {}) };
          }
          const decision = await this.waitForGateDecision(interruptPayload);
          input = new Command({ resume: decision });
          continue;
        }

        const state = result as {
          outcome?: TurnResultStatus | null;
          error?: TurnStop | null;
          activeStop?: string | null;
        };
        if (state.error) return this.close('error', state.error, { stop: state.activeStop ?? undefined });
        // `fail` writes `outcome: 'error'` together with its `TurnStop`; one without is a graph
        // bug.
        if (state.outcome === 'error') throw new Error('Graph ended in error without a TurnStop.');
        return this.close(state.outcome ?? 'ok');
      }
    } catch (err) {
      if (isCancellationOutcome(err, this.signal) || isPortCancellation(err)) {
        this.logger?.info('turn aborted — closed as cancelled');
        await this.settleRunningNodes();
        return this.close('cancelled');
      }
      // The error line is the chat host's; a thrown text or stack can echo content: debug only.
      if (!(err instanceof ModelPortError)) this.logger?.debug(`LangGraph turn failed — ${err instanceof Error ? err.stack : String(err)}`);
      const stop = classifyTurnStop(err, sanitizeProviderErrorDiagnostic(err, 'turn'));
      return this.close('error', err instanceof GraphRecursionError ? { ...stop, code: 'recursion_limit' } : stop);
    }
  }

  public resumeGate(gateId: string, decision: GateDecision): boolean {
    const resume = this.pendingGates.get(gateId);
    if (!resume) return false;
    this.pendingGates.delete(gateId);
    resume(decision);
    return true;
  }

  private async waitForGateDecision(payload: unknown): Promise<GateDecision> {
    const gate = PendingGateSchema.parse(payload);
    const gateId = crypto.randomUUID();
    const abort = () => this.resumeGate(gateId, { kind: 'cancel' });
    try {
      return await new Promise<GateDecision>((resolve) => {
        this.pendingGates.set(gateId, resolve);
        if (this.signal?.aborted) {
          abort();
          return;
        }
        this.signal?.addEventListener('abort', abort, { once: true });
        if (!this.sink.gate({ gateId, gate: gate.gate, summary: gate.detail })) abort();
      });
    } finally {
      this.pendingGates.delete(gateId);
      this.signal?.removeEventListener('abort', abort);
    }
  }

  /**
   * Claims the turn's terminal. An error close always carries its `TurnStop`, rendered once here.
   */
  private close(
    ...[status, error, detail]: [status: 'ok' | 'cancelled'] | [status: 'error', error: TurnStop, detail?: { readonly stop?: string }]
  ): TurnResultStatus {
    let claimed: boolean;
    let sinkFailure: { readonly cause: unknown } | undefined;
    const message = error && describeTurnStop(error, this.model.identity.name, this.sink.diagnostics?.location);
    try {
      claimed = message ? this.sink.fail(message) : this.sink.result(status);
    } catch (cause) {
      claimed = true;
      sinkFailure = { cause };
    }
    if (!claimed) return this.sink.terminalStatus ?? status;

    this.lastFailureDetail = error && message
      ? { message, turnStop: error, stop: detail?.stop }
      : undefined;
    if (status === 'cancelled' || status === 'error') {
      const sess = this.getSession();
      if (sess.phase.kind === 'exploring') sess.cancelPendingExploration();
      // The turn did not finish, so the same text is still read as the answer.
      if (this.openTrace) sess.openTrace = this.openTrace;
    }
    if (sinkFailure) throw sinkFailure.cause;
    return status;
  }
}

/** Reads the gate payload from a compiled-graph interrupt using the official LangGraph helpers. */
function extractInterruptPayload(output: unknown): unknown | null {
  if (!isInterrupted(output)) return null;
  const interrupts = output[INTERRUPT];
  return interrupts.length > 0 ? (interrupts[0].value ?? null) : null;
}
