/** Runs the production runtime with a simulated gate policy and writes ignored diagnostic files. */
import { runtimeSecurityFromEnvironment } from '../../src/ai/providers/traceSecurity';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelPort } from '../../src/ai/model/modelPort';
import type { AiTraceWriter } from '../../src/ai/observability/aiTraceWriter';
import { LineageRuntime, type LineageRuntimeRunInput } from '../../src/ai/runtime/lineageRuntime';
import { TurnEventSink, type TurnEvent } from '../../src/ai/runtime/turnEventSink';
import type { AiSession } from '../../src/ai/session/session';
import { syncGraphState, type FilterChangedState } from '../../src/bridge/syncGraphState';
import type { StoredAiRun } from '../../src/ai/session/runStore';
import type { NavigationEngine } from '../../src/ai/sm/smBase';
import { buildAiToolRegistry } from '../../src/ai/tools/toolProvider';
import { DEFAULT_CONFIG } from '../../src/engine/types';
import { Logger, type LogChannel } from '../../src/utils/log';
import { cardCorrection } from './cardCheck';
import { approvalWorkload, type CardReceipt, type GateRoundPolicy, type StatedCard } from './gatePolicy';

/** The answer of a run with no `--gate` list: every card is approved. */
const APPROVE: GateRoundPolicy = { kind: 'approve' };

type GateEvent = Extract<TurnEvent, { type: 'gate' }>;

/** Everything one headless turn needs; nothing here is VS Code specific. */
export interface HarnessTurnOptions extends Omit<LineageRuntimeRunInput['request'], 'id'> {
  readonly session: AiSession;
  /** The lane's model port, supplied by its scripted or HTTP transport. */
  readonly model: ModelPort;
  /** Directory the post-run artifacts are written to; created if absent. */
  readonly runDir: string;
  readonly logger: LogChannel;
  readonly requestId?: string;
  /**
   * The run's gate rounds: card *N* is answered by `gate[N]`; a card past the list is held
   * unanswered.
   *
   * @remarks
   * A run-level policy, not a human-in-the-loop decision: the harness has no human to ask, and a
   * lane that silently varied its answer between otherwise-identical runs would make them
   * incomparable. Absent, every card is approved.
   */
  readonly gate?: readonly GateRoundPolicy[];
  /**
   * Cards the run's earlier turns answered: this turn's first card reads `gate[gateOffset]`, so
   * the list continues across follow-ups.
   */
  readonly gateOffset?: number;
  /**
   * The card this turn is expected to show, asked per card with whether a round answers it and how
   * many declared Changes the turn has sent. A card that differs gets one Change before its answer;
   * absent or `null`, cards are answered as shown.
   */
  readonly statedCard?: (answered: boolean, changes: number) => StatedCard | null;
  readonly signal?: AbortSignal;
  /** Session trace sink; when present the runtime writes lifecycle and tool records to it. */
  readonly traceWriter?: AiTraceWriter;
  /**
   * The `filter-changed` buffer of the screen the user has open, applied to the session before the
   * turn by the bridge's own `syncGraphState` (the `filter-changed` handler's body).
   */
  readonly uiState?: FilterChangedState;
  /**
   * Parsed `--stored-run` buffer. Resolved by `lineage_get_screen_state` only for the bookmark id
   * found at `uiState.screenState.bookmark.id`, matching how a real save keys one run per bookmark.
   */
  readonly storedRun?: StoredAiRun;
}

/** One gate round, the decision applied to its card, and that card as it was answered. */
interface HarnessGateDecision extends CardReceipt {
  readonly gateId: string;
  readonly gate: string;
  /** Index of the round in the gate list. */
  readonly policyIndex: number;
  /** The round's decision; `refine` when a correction left no card to apply it to. */
  readonly decision: GateRoundPolicy['kind'];
  /** The refine instruction sent, present only when `decision` is `'refine'`. */
  readonly instruction?: string;
}

/** Terminal outcome plus everything observable about the turn that produced it. */
export interface HarnessTurnResult {
  readonly outcome: Awaited<ReturnType<LineageRuntime['run']>>;
  readonly events: readonly TurnEvent[];
  /** Concatenated streamed deltas — the user-visible answer. */
  readonly text: string;
  readonly gates: readonly HarnessGateDecision[];
  /** A card with no declared round was held open; the caller judges it. */
  readonly unansweredCard: boolean;
  /**
   * The card no declared round answered. `unansweredCard` is false when its correction left none.
   */
  readonly heldCard?: CardReceipt;
  /** Absolute paths of the artifacts written, keyed by artifact name. */
  readonly artifacts: Readonly<Record<string, string>>;
}

function writeArtifact(
  runDir: string,
  artifacts: Record<string, string>,
  name: string,
  content: string,
): void {
  const path = join(runDir, name);
  writeFileSync(path, content, 'utf8');
  artifacts[name] = path;
}

/**
 * Executes one turn and dumps `sm-state.json`, `answer.md`, `present-result.json`,
 * `final-snapshot.json`, `hop-log.json`.
 *
 * @param options - Session, model port, prompt, run directory, and gate policy.
 * @returns The terminal outcome plus the observed events, answer text, and artifact paths.
 */
export async function runHarnessTurn(options: HarnessTurnOptions): Promise<HarnessTurnResult> {
  mkdirSync(options.runDir, { recursive: true });
  if (options.uiState !== undefined) syncGraphState(options.session, { type: 'filter-changed', uiState: options.uiState });
  const bookmarkId = options.uiState?.screenState?.bookmark?.id;
  const storedRun = options.storedRun;
  const requestId = options.requestId ?? randomUUID();
  const events: TurnEvent[] = [];
  const gates: HarnessGateDecision[] = [];
  const answering: Promise<void>[] = [];
  /** Waits for the card a correction revises: next gate event, or `null` at turn end. */
  let revisedCard: ((gate: GateEvent | null) => void) | null = null;
  let unansweredCard = false;
  let heldCard: CardReceipt | undefined;
  let text = '';
  let engine: NavigationEngine | null = null;

  const runtime = new LineageRuntime({
    environment: 'node',
    security: runtimeSecurityFromEnvironment(() => process.env),
    getSession: () => options.session,
    createRegistry: (model, signal) => buildAiToolRegistry(
      () => options.session,
      options.logger,
      () => undefined,
      {
        analysisConfig: () => DEFAULT_CONFIG,
        model,
        budget: model.budget,
        authorName: model.identity.name,
        signal,
        ...(storedRun ? { getStoredRun: (id: string) => (id === bookmarkId ? storedRun : undefined) } : {}),
      },
    ),
    // Without a logger the graph's `deps.logger` is undefined, so toolAttempt.ts log calls
    // are optional-chained away and rejection codes are counted in run.json but never written to
    // host.log.
    logger: Logger.create(options.logger, 'AI'),
    ...(options.traceWriter ? { traceWriter: options.traceWriter } : {}),
  });

  const sink = new TurnEventSink((event) => {
    events.push(event);
    if (event.type === 'text') text += event.delta;
    if (!engine && options.session.stateMachine) {
      engine = options.session.stateMachine;
    }
    if (event.type === 'terminal') revisedCard?.(null);
    if (event.type !== 'gate') return;
    if (revisedCard) {
      revisedCard(event);
      return;
    }
    answering.push(answerCard(event));
  });

  /**
   * Resolves a gate without awaiting it: `resumeGate` settles only after the owning turn reaches
   * its terminal state, and this runs inside that turn, so awaiting would deadlock the turn that
   * is waiting for the decision being made.
   */
  const resume = (gateId: string, decision: Parameters<LineageRuntime['resumeGate']>[1]): void => {
    void runtime.resumeGate(gateId, decision).catch((error: unknown) => {
      options.logger.error(`[harness] gate resume failed: ${String(error)}`);
    });
  };

  /**
   * Answers a card with the next declared round. A card that is not the stated one gets one Change
   * first, as a user corrects it; the round then answers the card that came back.
   */
  async function answerCard(event: GateEvent): Promise<void> {
    const policyIndex = (options.gateOffset ?? 0) + gates.length;
    const round = options.gate === undefined ? APPROVE : options.gate[policyIndex];
    const shown = options.session.pendingExploration;
    if (!shown) throw new Error(`gate ${event.gate} raised with no pending proposal`);
    let gateId = event.gateId;
    let actual = approvalWorkload(shown);
    let open = true;
    const changes = gates.filter((gate) => gate.decision === 'refine').length;
    const stated = options.statedCard?.(round !== undefined, changes);
    const wrong = stated ? cardCorrection(stated, actual) : null;
    if (wrong) {
      const revised = new Promise<GateEvent | null>((resolve) => { revisedCard = resolve; });
      options.logger.info(`[harness] gate ${event.gate} is not the stated card (${wrong.fields.join(', ')}) — sending the Change: ${wrong.instruction}`);
      resume(gateId, { kind: 'refine', refine: { instruction: wrong.instruction } });
      const card = await revised;
      revisedCard = null;
      const pending = options.session.pendingExploration;
      open = Boolean(card && pending);
      if (card && pending) {
        gateId = card.gateId;
        actual = approvalWorkload(pending);
      }
    }
    const receipt: CardReceipt = { approval: { actual }, ...(wrong ? { correction: { ...wrong, revised: open } } : {}) };
    if (!round) {
      // `hold` ends the turn with the card open, as a user who leaves it: the caller sees
      // `unansweredCard`.
      heldCard = receipt;
      unansweredCard = open;
      options.logger.info(`[harness] gate ${event.gate} has no declared round ${policyIndex + 1} — held unanswered`);
      if (open) resume(gateId, { kind: 'hold' });
      return;
    }
    const decision = open ? round.kind : 'refine';
    const instruction = !open ? wrong!.instruction : round.kind === 'refine' ? round.instruction : undefined;
    gates.push({ gateId, gate: event.gate, policyIndex, decision, ...(instruction !== undefined ? { instruction } : {}), ...receipt });
    options.logger.info(`[harness] gate ${event.gate} round ${policyIndex + 1} → ${decision}${instruction !== undefined ? `: ${instruction}` : ''}`);
    // A correction that left no card was the last answer: nothing is left to resume.
    if (!open) return;
    resume(gateId, round.kind === 'approve'
      ? { kind: 'approve' }
      : round.kind === 'refine' ? { kind: 'refine', refine: { instruction: round.instruction } } : { kind: 'cancel' });
  }

  options.logger.info(`[harness] turn start request=${requestId} model=${options.model.identity.id}`);
  const outcome = await runtime.run({
    model: options.model,
    request: { id: requestId, prompt: options.prompt, executionTrigger: options.executionTrigger },
    sink,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  await Promise.all(answering);
  // A post-run read catches an engine published by a node that emitted no further event.
  if (!engine && options.session.stateMachine) {
    engine = options.session.stateMachine;
  }
  options.logger.info(
    `[harness] turn terminal outcome=${outcome.outcome} modelCalls=${outcome.modelCalls}`,
  );

  const artifacts: Record<string, string> = {};
  writeArtifact(options.runDir, artifacts, 'answer.md', text);
  writeArtifact(options.runDir, artifacts, 'hop-log.json', JSON.stringify(options.session.hopLog, null, 2));
  // Absent rather than empty when the phase never ran: `sm-state.json` missing means "no
  // exploration happened", which a `{}` placeholder would hide behind a file that looks like a
  // failed one.
  if (engine) {
    writeArtifact(options.runDir, artifacts, 'sm-state.json', JSON.stringify(engine.toJSON(), null, 2));
  }
  if (options.session.presentationArtifact) {
    writeArtifact(
      options.runDir,
      artifacts,
      'present-result.json',
      JSON.stringify(options.session.presentationArtifact, null, 2),
    );
  }

  // No result graph means no final graph, not an empty one: the file is absent.
  if (options.session.resultGraph) {
    writeArtifact(
      options.runDir,
      artifacts,
      'final-snapshot.json',
      JSON.stringify({
        nodes: options.session.resultGraph.nodeIds,
        columnEdges: options.session.stateMachine?.columnAspect?.edges ?? null,
      }, null, 2),
    );
  }

  return {
    outcome,
    events,
    text,
    gates,
    unansweredCard,
    ...(heldCard ? { heldCard } : {}),
    artifacts,
  };
}
