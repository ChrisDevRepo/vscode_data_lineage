import { canonicalJson } from '../support/canonicalJson';
import { BUNDLED_OUTPUT_DEFINITIONS, type OutputDefinitions } from '../prompting/outputDefinitions';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type Graph from 'graphology';
import {
  modelAssistantMessage,
  modelUserMessage,
  type ModelMessage,
} from '../model/modelPort';
import type { DatabaseModel } from '../../engine/types';
import type { StoredConnectionInfo } from '../../engine/shared/bridgeContract';
import { getGlobalSingleton } from '../../utils/globalSingleton';
import type { SerializedFilterState } from '../../engine/projectStore';
import { ColumnStore } from '../../engine/columnStore';
import { AiMemoryManager } from '../session/memoryManager';
import { type ResultGraph, type AiOutputTemplates, type AiOutputSections, type AiOutputTemplateSet, type PresentationArtifact, type DiscoveryScopeArtifact, EMPTY_AI_TEMPLATES, EMPTY_AI_SECTIONS } from '../session/types';
import type { NavigationEngine } from '../sm/smBase';
import type { HopLogEntry, NavigationInitParams, ScopeSummary, SmResult } from '../sm/smTypes';
import type { SessionPhase, PendingGate } from '../session/sessionPhase';
import { ClassificationSchema, type ClassificationValue } from '../session/classification';
import { RepairDraftStore } from '../support/repairDraftStore';
import type { ToolRejection } from '../support/toolErrorEnvelope';
import { type Logger, sanitizeForLog, trunc } from '../../utils/log';
import type { PresentResultInput, PresentResultRepairAuthorization } from '../tools/presentResult';
import type { LmStage } from '../tools/toolPolicy';

/** Reviewable exploration proposal. It has no active engine authority until approval. */
export interface PendingExplorationProposal {
  /** Monotonic revision, incremented on every stored proposal and checked at activation. */
  readonly revision: number;
  /** Fully resolved exploration parameters the engine initializes from on approval. */
  readonly init: NavigationInitParams;
  /** Gate-locked mission-type classification carried with the proposal. */
  readonly classification: ClassificationValue;
  /** Serialized user filter snapshot the proposal's scope was computed against. */
  readonly activeFilter: SerializedFilterState | null;
  /** Post-filter scope snapshot rendered at the approval gate. */
  readonly summary: ScopeSummary;
  /** Catalog evidence for a user-designated start, captured when this revision was stored. */
  readonly ctStartEvidence?: { readonly origin: string; readonly model: DatabaseModel };
  /** The discovery-to-hop handoff memo composed for this exact revision; absent until attached. */
  readonly discoverySummary?: string;
}

/** Structural equality for two fully merged, validated exploration proposals. */
export function sameExplorationProposal(
  left: Omit<PendingExplorationProposal, 'revision' | 'discoverySummary'>,
  right: PendingExplorationProposal | Omit<PendingExplorationProposal, 'revision'>,
): boolean {
  const { ctStartEvidence: _leftEvidence, ...leftScope } = left;
  const { revision: _revision, discoverySummary: _discoverySummary, ctStartEvidence: _rightEvidence, ...rightScope } = right as PendingExplorationProposal;
  return canonicalJson(leftScope) === canonicalJson(rightScope);
}

/** Outcome of attempting to start or resume a navigation engine session. */
export type ExplorationActivationOutcome =
  | { kind: 'accepted'; engine: NavigationEngine }
  | { kind: 'rejected'; reason: string };

/** Count bound on retained discovery observations; a long walk cannot grow the set past it. */
const MAX_DISCOVERY_EVIDENCE_OBSERVATIONS = 24;
/** Count bound on each retained transcript, independent of how large any single turn is. */
const MAX_TRANSCRIPT_TURNS = 20;

/** Provider-neutral accepted discovery result eligible for cross-turn grounding. */
export interface DiscoveryEvidenceObservation {
  /** Name of the graph-owned tool that produced the result. */
  readonly toolName: string;
  /** The result value accepted as evidence. */
  readonly data: object;
}

/** Bounded accepted discovery evidence kept for cross-turn grounding, the result value as-is. */
export interface RetainedDiscoveryEvidence {
  /** Name of the graph-owned tool that produced the result. */
  readonly toolName: string;
  /** The result value accepted as evidence. */
  readonly result: object;
}

/** One canonical user/final-assistant exchange retained in a bounded transcript. */
type TranscriptTurn = readonly [
  { readonly role: 'user'; readonly content: string },
  { readonly role: 'assistant'; readonly content: string },
];

/** Appends one exchange and evicts the oldest ones past the count bound. */
function appendTurn(
  turns: TranscriptTurn[], user: string, assistant: string, label: string, logger?: Logger,
): void {
  turns.push([{ role: 'user', content: user }, { role: 'assistant', content: assistant }]);
  while (turns.length > MAX_TRANSCRIPT_TURNS) {
    turns.shift();
    logger?.debug(`[${label}] oldest transcript turn evicted — turnsRemaining=${turns.length} cap=${MAX_TRANSCRIPT_TURNS}`);
  }
}

function transcriptMessages(turns: readonly TranscriptTurn[]): ModelMessage[] {
  return turns.flatMap(([user, assistant]) => [
    modelUserMessage(user.content),
    modelAssistantMessage(assistant.content),
  ]);
}

/**
 * Encapsulates the state and lifecycle of a single AI-driven lineage investigation.
 *
 * @remarks
 * Sessions are strictly isolated to prevent cross-project or cross-user context leakage.
 */
export class AiSession {
  /** Unique session identifier for log correlation and telemetry. */
  public id: string;
  private providerScope?: { readonly id: string };

  /** Opaque model access scope for the current chat, rotated when the session ID changes. */
  public get providerSession(): object {
    if (this.providerScope?.id !== this.id) this.providerScope = { id: this.id };
    return this.providerScope;
  }

/**
 * Exploration approved in this chat, or `null` before the first approval. Minted in
 * {@link activatePendingExploration} and cleared by {@link resetExploration}; tells bookmarked
 * runs apart when they share one chat session id.
 */
  public explorationRunId: string | null = null;
  /** Count of explorations approved in this chat; the suffix that makes each run id unique. */
  private explorationCounter = 0;
  /** Orchestrates short-term narrative and long-term technical memory. */
  public readonly memory: AiMemoryManager;

  /** The current database model (nodes/edges) extracted from DDL. */
  public model: DatabaseModel | null = null;
  /** Topology-only graph used for AI navigation. */
  public graph: Graph | null = null;
  public filter: SerializedFilterState | null = null;
  /** The name or ID of the language model active for the current turn. */
  public modelName?: string;
/**
 * Webview GUI snapshot, validated at the bridge against `UiStateSnapshotSchema` in
 * [`bridgeContract.ts`](../engine/shared/bridgeContract.ts). Readers stay defensive: non-bridge
 * writers may seed it.
 */
  public uiState: unknown = null;
/** Webview render-state snapshot, validated at the bridge against `RenderStateSnapshotSchema`. */
  public renderState: unknown = null;
  public graphMode: 'full' | 'overview' = 'full';
  /** \>0 when the render limit was exceeded (from webview). */
  public renderLimitHit = 0;
  public parseRulesLabel = 'built-in rules';
  /** Human-readable label for the data source origin (filename or server/db). */
  public sourceLabel = 'N/A';
  /** Statistics from the last SQL parsing run. */
  public parseStats: { resolvedEdges: number; parsedRefs: number; droppedRefs: number } | null = null;
  public projectName: string | null = null;
  /** Persistent identifier for the current project. */
  public currentProjectId: string | null = null;
  /** Indicates if the session is connected to a live database (enables Stats). */
  public isDbSession = false;
  /** Reconnect information for the installed model, if the source is a live database. */
  public modelConnectionInfo?: StoredConnectionInfo;
  /** Cache for column-level metadata and profiling results. */
  public columnStore: ColumnStore;

  /** The active state machine controlling the exploration loop (hop-by-hop). */
  public stateMachine: NavigationEngine | null = null;
  /** Latest AI/user-refined proposal awaiting approval; never an active RuntimeFrame. */
  public pendingExploration: PendingExplorationProposal | null = null;
  private proposalRevisionCounter = 0;
  public resultGraph: ResultGraph | null = null;
/** Latest discovery scope from `lineage_get_scope_bundle`; backs {@link settleDiscoveryTurn}. */
  public discoveryScopeArtifact: DiscoveryScopeArtifact | null = null;
  /** Latest validated presentation, retained for graph replay without another model call. */
  public presentationArtifact: PresentationArtifact | null = null;
  /** Exact LangGraph tool stage; the dispatcher must not infer it from the session phase. */
  public activeLmStage: LmStage | null = null;
/** Last `present_result` description, re-posted to the webview so it survives a panel reveal. */
  public get lastPresentResultDescription(): string | null { return this.presentationArtifact?.aiMetadata.description ?? null; }
/** Last `present_result` headline, shown in chat so the answer is visible without the overlay. */
  public get lastPresentResultSummary(): string | null { return this.presentationArtifact?.aiMetadata.summary ?? null; }
/**
 * Set on a successful `present_result` in the current turn and reset at turn start, so a graph is
 * announced only when one was built.
 */
  private _presentResultCalledThisTurn = false;
  /** Whether a `present_result` call succeeded in the current turn. */
  public get presentResultCalledThisTurn(): boolean { return this._presentResultCalledThisTurn; }
  private _presentResultAutoDispatched = false;
  /** Whether the successful presentation was auto-dispatched to the webview panel this turn. */
  public get presentResultAutoDispatched(): boolean { return this._presentResultAutoDispatched; }
  /** Number of `present_result` tool invocations observed in the current turn. */
  private _presentResultAttemptCountThisTurn = 0;
  /** Count of `present_result` invocations observed in the current turn. */
  public get presentResultAttemptCountThisTurn(): number { return this._presentResultAttemptCountThisTurn; }
  /** Held full `present_result` draft for narrow patch-only synthesis repair. */
  public readonly presentResultRepairDraft = new RepairDraftStore<
    PresentResultInput,
    PresentResultRepairAuthorization
  >();

/** Why the current synthesis rendered held text without a preview step; `null` when clean. */
  private _synthesisRenderDegradedReason: string | null = null;

  /** Records that a synthesis terminal path rendered the held text without a render step. */
  public markSynthesisRenderDegraded(reason: string): void {
    this._synthesisRenderDegradedReason = reason;
  }

/**
 * Clears a degraded mark set by a preview delivery. The latest present's outcome decides, so a
 * later successful post supersedes an earlier failed one.
 */
  public clearPreviewDeliveryDegraded(): void {
    if (this._synthesisRenderDegradedReason === 'preview_post_failed'
      || this._synthesisRenderDegradedReason === 'preview_dispatch') {
      this._synthesisRenderDegradedReason = null;
    }
  }

  /** Peeks the render-degraded reason without clearing it; the synthesis chat line reads it. */
  public get synthesisRenderDegradedReason(): string | null {
    return this._synthesisRenderDegradedReason;
  }

  private readonly _closingNotices = new Map<string, string>();

/** Queues a notice for the turn's closing markdown, once per `key`. */
  public queueClosingNotice(key: string, notice: string): void {
    if (!this._closingNotices.has(key)) this._closingNotices.set(key, notice);
  }

  /** Returns the queued notices as markdown paragraphs in queue order, and clears the queue. */
  public takeClosingNotices(): string {
    const notices = [...this._closingNotices.values()].map(notice => `\n\n${notice}`).join('');
    this._closingNotices.clear();
    return notices;
  }

/**
 * Origin node of the most recent discovery walk (2+ nodes or 2+ detail reads). Seeds
 * `lineage_start_exploration` from the SM-offer pill. Cleared in {@link resetExploration}.
 */
  public lastDiscoveryOrigin: string | null = null;

/** Node count of the most recent discovery walk; the SM-offer pill renders at 2 or more. */
  public lastDiscoveryWalkCount = 0;

/**
 * User's verbatim discovery-turn prompt, lifted into `mission_brief` and `discoverySummary` after
 * approval. Cleared in {@link resetExploration}.
 */
  public lastDiscoveryQuestion: string | null = null;

/**
 * Verbatim prompt of the current text turn. `start_exploration` anchors the canonical question to
 * it, not the model's paraphrase. Discovery buttons use {@link lastDiscoveryQuestion}.
 */
  public currentTurnPrompt: string | null = null;

  /** What the user wrote for a `/trace` the AI answered in text; the next turn takes both. */
  public openTrace: { readonly text: string; readonly question: string } | null = null;

/**
 * The discovery turn's final chat answer (Markdown), recorded by {@link settleDiscoveryTurn}. Lets
 * the post-approval summary cite the headline finding. Cleared in {@link resetExploration}.
 */
  public lastDiscoveryAnswer: string | null = null;
  /** Count-bounded canonical user/final-assistant discovery turns. */
  private discoveryTranscript: TranscriptTurn[] = [];
  /** Answered follow-ups on the finished analysis; they end with it. */
  private followUpTranscript: TranscriptTurn[] = [];
  /** Bounded accepted tool evidence, independent of provider-native transcript shapes. */
  private discoveryEvidence: RetainedDiscoveryEvidence[] = [];

/**
 * Mission type inferred at end of discovery; selects synthesis subsections (`business` omits
 * Technical, `technical` renders only technical, `both` renders both). `undefined` until resolved.
 */
  public classification?: ClassificationValue;
  /** Replace the entire resolved set on reload so labels and definitions track the same file. */
  public templateSet: AiOutputTemplateSet;
  private turnTemplates?: { readonly snapshot: AiOutputTemplateSet };

  private get currentTemplates(): AiOutputTemplateSet {
    return this.turnTemplates?.snapshot ?? this.templateSet;
  }

  /** Pin one immutable revision across this session's active turn, including gate waits. */
  public async withOutputTemplates<T>(run: () => Promise<T>): Promise<T> {
    const turn = { snapshot: this.templateSet };
    this.turnTemplates = turn;
    try {
      return await run();
    } finally {
      if (this.turnTemplates === turn) this.turnTemplates = undefined;
    }
  }

  /** Shared wording for stage prompts and the active tool schema. */
  public get outputDefinitions(): OutputDefinitions {
    return this.currentTemplates.definitions;
  }
  /** YAML-loaded instructions for report generation. */
  public get outputTemplates(): AiOutputTemplates { return this.currentTemplates.templates; }
  /** Section labels declared by the capture recipes; synthesis serves the active angle's list. */
  public get outputSections(): AiOutputSections { return this.currentTemplates.sections; }

  /** Sequential log of tool calls and results for the current exploration. */
  public hopLog: HopLogEntry[] = [];

/**
 * UI/telemetry mirror of `engine.getHopDiagnostics().hop`. The NavigationEngine is the source of
 * truth; never branch control flow on this field.
 */
  public hopCount = 0;
/** Monotonic id the host runtime increments at each turn start. */
  public currentRoundId = 0;
  /** Round id in which start_exploration last succeeded (or was attempted). null when reset. */
  public startExplorationRoundId: number | null = null;

/**
 * FSM phase, persisted across chat turns; LangGraph routes on `phase.kind`. Transition only through
 * the `enter*` methods, never by assignment.
 */
  public phase: SessionPhase = { kind: 'idle' };

  constructor(templates?: AiOutputTemplates, sections?: AiOutputSections) {
    this.id = this.generateId();
    this.memory = new AiMemoryManager();
    this.columnStore = new ColumnStore();
    this.templateSet = {
      templates: templates ?? { ...EMPTY_AI_TEMPLATES },
      sections: sections ?? EMPTY_AI_SECTIONS,
      definitions: BUNDLED_OUTPUT_DEFINITIONS,
    };
  }

  private generateId(): string {
    return `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  }

  private resetPresentResultLifecycle(): void {
    this.presentationArtifact = null;
    this.clearFollowUps();
    this.resetPresentResultTurnState();
  }

/**
 * Resets every turn-scoped `present_result` field. The cross-turn `presentationArtifact` survives:
 * completed-phase follow-ups reuse it.
 */
  private resetPresentResultTurnState(): void {
    this._presentResultCalledThisTurn = false;
    this._presentResultAutoDispatched = false;
    this._presentResultAttemptCountThisTurn = 0;
    this.presentResultRepairDraft.clear();
    this._synthesisRenderDegradedReason = null;
  }

/**
 * Clears exploration state while keeping environment metadata. Phase changes go through
 * {@link enterIdle}; callers must not touch `phase` directly.
 */
  public resetExploration(): void {
    this.memory.reset();
    this.stateMachine = null;
    this.explorationRunId = null;
    this.pendingExploration = null;
    this.resultGraph = null;
    this.discoveryScopeArtifact = null;
    this.resetPresentResultLifecycle();
    this.hopCount = 0;
    this.hopLog = [];
    this.startExplorationRoundId = null;
    this.enterIdle();
    this.classification = undefined;
    this.lastDiscoveryOrigin = null;
    this.lastDiscoveryWalkCount = 0;
    this.lastDiscoveryQuestion = null;
    this.lastDiscoveryAnswer = null;
  }

/**
 * Per-turn bookkeeping. `resetExploration` skips some exit paths (a synthesis abort's bare
 * `fail()` in `graph.ts`), so this is the guaranteed clear: `LineageRuntime` calls it at turn
 * start for `run` and on segment acceptance for `runSegment`.
 */
  public beginTurnState(): void {
    this.resetPresentResultTurnState();
    this._closingNotices.clear();
  }

  /** Enters the exact tool-policy stage for one model call. */
  public enterLmStage(stage: LmStage): void {
    this.activeLmStage = stage;
  }

  /** Clears the tool-policy stage after the owning model call settles. */
  public leaveLmStage(): void {
    this.activeLmStage = null;
  }

  /** Stores one canonical scope artifact captured by the current turn. */
  public storeDiscoveryScope(artifact: DiscoveryScopeArtifact): void {
    this.discoveryScopeArtifact = artifact;
  }

/**
 * Settles the post-discovery offers. A scope of 2+ nodes, else a detail walk of 2+ objects, becomes
 * the recorded discovery. A turn that read the catalog without walking a scope drops the stored
 * scope: it answered about something that scope does not show. A direct answer changes neither.
 *
 * @param detailWalk - The turn's multi-object detail walk, or `null`.
 * @param readCatalog - Whether the turn accepted any tool observation.
 */
  public settleDiscoveryTurn(
    question: string,
    answer: string,
    detailWalk: { readonly origin: string; readonly walkCount: number } | null,
    readCatalog: boolean,
  ): void {
    const scope = readCatalog && this.discoveryScopeArtifact?.roundId === this.currentRoundId ? this.discoveryScopeArtifact : null;
    const walk = scope && scope.nodeIds.length >= 2
      ? { origin: scope.origin, walkCount: scope.nodeIds.length }
      : detailWalk;
    if (walk) {
      this.lastDiscoveryOrigin = walk.origin;
      this.lastDiscoveryWalkCount = walk.walkCount;
      this.lastDiscoveryQuestion = question;
      this.lastDiscoveryAnswer = answer;
    }
    if (readCatalog && !(scope && scope.nodeIds.length >= 2)) this.discoveryScopeArtifact = null;
  }

/** Whether an idle session has the discovery context needed to offer deeper analysis. */
  public smOfferAvailable(): this is this & {
    lastDiscoveryOrigin: string;
    lastDiscoveryQuestion: string;
    lastDiscoveryAnswer: string;
  } {
    return this.phase.kind === 'idle'
      && Boolean(this.lastDiscoveryOrigin)
      && this.lastDiscoveryWalkCount >= 2
      && Boolean(this.lastDiscoveryQuestion)
      && Boolean(this.lastDiscoveryAnswer);
  }

/**
 * Whether the idle offer can also render the on-demand preview: a scope walked this turn and no
 * `present_result` this turn.
 */
  public previewOfferAvailable(): boolean {
    return this.smOfferAvailable()
      && this.discoveryScopeArtifact !== null
      && !this.presentResultCalledThisTurn;
  }

/**
 * Appends canonical conversation text and accepted discovery evidence. Provider-native tool calls
 * and `tool` messages are never kept. Oldest entries are evicted first on their count bounds, each
 * eviction logged via `logger`. No token bound applies: a history too large for the model is the
 * provider's error.
 *
 * @param turnMessages - Canonical user/assistant messages from the completed discovery turn.
 * @param observations - Graph-owned tool observations eligible for cross-turn grounding.
 * @param logger - Debug sink for evictions; the session holds no logger of its own.
 */
  public appendDiscoveryTurn(
    turnMessages: readonly ModelMessage[],
    observations: readonly DiscoveryEvidenceObservation[] = [],
    logger?: Logger,
  ): void {
    let user: string | null = null;
    let assistant: string | null = null;
    for (const message of turnMessages) {
      if (
        HumanMessage.isInstance(message)
        && typeof message.content === 'string'
        && user === null
      ) user = message.content;
      if (
        AIMessage.isInstance(message)
        && typeof message.content === 'string'
        && user !== null
      ) assistant = message.content;
    }
    if (user !== null && assistant !== null) {
      appendTurn(this.discoveryTranscript, user, assistant, 'Discovery', logger);
    }
    for (const observation of observations) {
      this.discoveryEvidence.push({ toolName: observation.toolName, result: observation.data });
      while (this.discoveryEvidence.length > MAX_DISCOVERY_EVIDENCE_OBSERVATIONS) {
        const evicted = this.discoveryEvidence.shift();
        logger?.debug(`[Discovery] oldest evidence observation evicted — tool=${evicted ? trunc(sanitizeForLog(evicted.toolName), 64) : '(unknown)'} remaining=${this.discoveryEvidence.length}`);
      }
    }
  }

  /**
   * Returns prior canonical conversation plus one bounded provider-neutral evidence projection.
   *
   * @returns The accumulated prior-turn messages, oldest first; empty on the first turn.
   */
  public getDiscoveryHistory(): ModelMessage[] {
    const transcript = transcriptMessages(this.discoveryTranscript);
    const evidence = this.renderDiscoveryEvidence();
    return evidence
      ? [...transcript, modelUserMessage(evidence)]
      : transcript;
  }

  /** Whether the last retained exchange carries this discovery question and answer. */
  public hasLatestDiscoveryExchange(question: string, answer: string): boolean {
    const exchange = this.discoveryTranscript.at(-1);
    return exchange?.[0].content === question && exchange[1].content === answer;
  }

  /** Retained user/assistant exchanges as display text, oldest first; no evidence projection. */
  public getDiscoveryTranscript(): Array<{ role: 'user' | 'assistant'; text: string }> {
    return this.discoveryTranscript.flatMap((turn) => turn.map(({ role, content }) => ({ role, text: content })));
  }

  /**
   * Clears discovery memory and follow-ups on model/project (re)load and on a new chat; never on SM
   * start.
   */
  public clearDiscoveryTranscript(): void {
    this.discoveryTranscript = [];
    this.discoveryEvidence = [];
    this.openTrace = null;
    this.clearFollowUps();
  }

  /** Keeps one answered follow-up, as the user read it, for the next follow-up request. */
  public appendFollowUpTurn(question: string, answer: string, logger?: Logger): void {
    appendTurn(this.followUpTranscript, question, answer, 'FollowUp', logger);
  }

  /** Earlier follow-ups on the finished analysis, oldest first; for a follow-up request only. */
  public getFollowUpHistory(): ModelMessage[] {
    return transcriptMessages(this.followUpTranscript);
  }

  /** Drops the follow-ups when a new discovery starts or their analysis ends. */
  public clearFollowUps(): void {
    this.followUpTranscript = [];
  }

  /** Renders the accepted-evidence projection without provider call ids or transcript roles. */
  private renderDiscoveryEvidence(): string {
    if (this.discoveryEvidence.length === 0) return '';
    return JSON.stringify({ kind: 'accepted_discovery_evidence', observations: this.discoveryEvidence });
  }

/** Stores the end-of-discovery classification; Zod-validated at the boundary. */
  public setClassification(value: ClassificationValue): void {
    this.classification = ClassificationSchema.parse(value);
  }

/**
 * Returns the gate-locked classification that active and synthesis model calls require. A missing
 * one after approval is corrupted state: fail before instruction-plan compilation rather than guess
 * `business`, leaving model call and engine state unchanged.
 *
 * @throws When no classification has been approved for the current exploration.
 */
  public requireLockedClassification(): ClassificationValue {
    if (!this.classification) {
      throw new Error('AiSession: active exploration requires a locked classification.');
    }
    return ClassificationSchema.parse(this.classification);
  }

/**
 * Transitions into `awaiting_gate`: the next user turn must resolve the consent gate (yes, no or
 * redirect). Discovery context is kept because the post-approval summary composition reads it.
 */
  public enterGate(gate: PendingGate): void {
    this.phase = { kind: 'awaiting_gate', gate };
  }

  /** Trusted saver projection for a consent interrupt or a clean dispatch between findings. */
  public turnCheckpoint(binding: string) {
    const common = {
      binding, id: this.id, round: this.currentRoundId, explorationCounter: this.explorationCounter,
      transcript: this.discoveryTranscript, evidence: this.discoveryEvidence, notices: [...this._closingNotices],
    };
    if (this.pendingExploration) {
      const { ctStartEvidence, ...proposal } = this.pendingExploration;
      if (ctStartEvidence && ctStartEvidence.model !== this.model) throw new Error('Stale proposal catalog.');
      return { ...common, kind: 'gate' as const, proposal, ...(ctStartEvidence ? { ctOrigin: ctStartEvidence.origin } : {}) };
    }
    if (!this.stateMachine || !this.explorationRunId) throw new Error('Missing approved exploration.');
    return { ...common, kind: 'hop' as const, engine: this.stateMachine.toCheckpoint(),
      classification: this.requireLockedClassification(), runId: this.explorationRunId };
  }

  /** Rebuild from the authorized catalog. Credentials and tools stay host-owned. */
  public restoreTurn(saved: ReturnType<AiSession['turnCheckpoint']>, createEngine: () => NavigationEngine): void {
    if (!this.model || !this.graph || this.phase.kind !== 'idle') throw new Error('Resume requires a fresh loaded session.');
    if (saved.kind === 'gate') {
      this.pendingExploration = { ...saved.proposal,
        ...(saved.ctOrigin ? { ctStartEvidence: { origin: saved.ctOrigin, model: this.model } } : {}) };
      this.proposalRevisionCounter = saved.proposal.revision;
    } else {
      const engine = createEngine();
      engine.restoreCheckpoint(saved.engine);
      this.setClassification(saved.classification);
      engine.classification = this.classification;
      engine.publishMemoryTo(this.memory);
      this.stateMachine = engine;
      this.explorationRunId = saved.runId;
      this.enterExploring();
    }
    this.id = saved.id;
    this.currentRoundId = saved.round;
    this.explorationCounter = saved.explorationCounter;
    this.discoveryTranscript = saved.transcript;
    this.discoveryEvidence = saved.evidence;
    for (const [key, notice] of saved.notices) this._closingNotices.set(key, notice);
  }

  /** Replaces the reviewable proposal without creating or publishing an exploration engine. */
  public storePendingExploration(
    proposal: Omit<PendingExplorationProposal, 'revision'>,
  ): void {
    this.pendingExploration = {
      ...proposal,
      revision: ++this.proposalRevisionCounter,
    };
  }

/**
 * Attaches the composed discovery-handoff memo to the proposal at `revision`. A no-op once the
 * proposal has moved past `revision` (refined mid-composition); the caller then omits the memo.
 */
  public attachDiscoverySummary(revision: number, text: string): void {
    if (this.pendingExploration && this.pendingExploration.revision === revision) {
      this.pendingExploration = { ...this.pendingExploration, discoverySummary: text };
    }
  }

/**
 * Cancels proposal review or a stopped turn without discarding a presented result. Only a presented
 * result keeps the follow-up phase; a walk result never shown returns the session to `idle`.
 */
  public cancelPendingExploration(): void {
    this.pendingExploration = null;
    if (this.presentationArtifact) this.enterCompleted();
    else {
      // A stopped synthesis has no preview for the next approval to replace.
      if (this.phase.kind === 'exploring') this.resultGraph = null;
      this.enterIdle();
    }
  }

/**
 * Validates, constructs and publishes the exact proposal reviewed at the gate, atomically. The
 * factory runs only after the revision check passes.
 */
  public activatePendingExploration(
    expectedRevision: number,
    factory: (proposal: PendingExplorationProposal) => NavigationEngine | ToolRejection,
  ): ExplorationActivationOutcome {
    const proposal = this.pendingExploration;
    if (!proposal) return { kind: 'rejected', reason: 'missing_pending_proposal' };
    if (proposal.revision !== expectedRevision) {
      return { kind: 'rejected', reason: `stale_proposal_revision:${expectedRevision}->${proposal.revision}` };
    }
    if (proposal.init.analysisMode === 'ct' && proposal.ctStartEvidence && proposal.ctStartEvidence.model !== this.model) {
      return { kind: 'rejected', reason: 'stale_ct_start_catalog' };
    }
    const built = factory(proposal);
    if ('code' in built) return { kind: 'rejected', reason: built.code };
    const priorMemory = this.memory.toJSON();
    try {
      const classification = ClassificationSchema.parse(proposal.classification);
      built.publishMemoryTo(this.memory);
      // A new exploration replaces any earlier result; it never extends it.
      this.resultGraph = null;
      this.resetPresentResultLifecycle();
      this.stateMachine = built;
      this.explorationCounter += 1;
      this.explorationRunId = `${this.id}:e${this.explorationCounter}`;
      this.classification = classification;
      this.pendingExploration = null;
      this.enterExploring();
      return { kind: 'accepted', engine: built };
    } catch (err) {
      this.memory.restoreFromJSON(priorMemory);
      return { kind: 'rejected', reason: err instanceof Error ? err.message : String(err) };
    }
  }

/** Transitions into `exploring`; called on fresh SM start and on gate-approved resume. */
  public enterExploring(): void {
    this.phase = { kind: 'exploring' };
    this._presentResultCalledThisTurn = false;
    this._presentResultAutoDispatched = false;
    this.presentResultRepairDraft.clear();
  }

  /** Transitions into `idle`: no exploration active, the next turn enters discovery. */
  public enterIdle(): void {
    this.phase = { kind: 'idle' };
  }

/**
 * Transitions into `completed`; the next user turn routes through follow-up refinement. Call only
 * once `present_result` committed the presentation.
 */
  public enterCompleted(): void {
    this.phase = { kind: 'completed' };
  }

/**
 * Starts a new chat as one atomic session-owned transition: {@link resetExploration} plus
 * {@link clearDiscoveryTranscript}. `AiMemoryManager` is reset only through `resetExploration`.
 */
  public beginChatSession(): void {
    this.id = this.generateId();
    this.resetExploration();
    this.clearDiscoveryTranscript();
  }

/**
 * Clears the single-shot `present_result` guard for the follow-up turn. It persists from synthesis
 * into the completed phase so the chat host can stream the summary; `followUpNode` resets it.
 */
  public clearPresentResultFlag(): void {
    this._presentResultCalledThisTurn = false;
    this._presentResultAutoDispatched = false;
  }

  /** Counts one `present_result` call at handler entry. */
  public beginPresentResultAttempt(): void {
    this._presentResultAttemptCountThisTurn += 1;
  }

  /** Commits a validated presentation (artifact and single-shot success flags). */
  public commitPresentResultSuccess(
    artifact: PresentationArtifact,
    autoDispatched = false,
  ): void {
    this.presentationArtifact = artifact;
    this._presentResultCalledThisTurn = true;
    this._presentResultAutoDispatched = autoDispatched;
    this.presentResultRepairDraft.clear();
  }

/**
 * Maps state-machine output to the `ResultGraph` contract. Body fields (`description`, `summary`,
 * `title`, ...) carry forward from the prior `resultGraph` so a re-store never blanks a result.
 */
  public storeSmResult(fullResult: SmResult): void {
    const sourceMode = this.stateMachine?.columnAspect ? 'column_trace' : 'blackboard';

    const prior = this.resultGraph;
    this.resultGraph = {
      nodeIds: fullResult.fullNodes.map(n => n.id),
      edges: fullResult.edges,
      source: sourceMode,
      originNodeId: fullResult.originNodeId,
      notes: prior?.notes,
      suggested_sections: fullResult.suggested_sections,
      node_states: fullResult.node_states,
      description: prior?.description,
      summary: prior?.summary,
      title: prior?.title,
      intro: prior?.intro,
      closing: prior?.closing,
      sections: prior?.sections,
      sectionsRunId: prior?.sectionsRunId,
      ...(fullResult.columnAspect ? {
        columnAspect: {
          edges: fullResult.columnAspect.edges,
          target_columns: fullResult.columnAspect.target_columns,
          },
      } : {}),
    };
  }

/**
 * Committed report sections a further render of this run may keep instead of resending. Requires an
 * approved exploration and a run still rendering. A discovery-turn render has no run id and
 * never retains.
 *
 * @returns The retainable sections, or `null` when this render must author its own.
 */
  public retainableReportSections(): NonNullable<ResultGraph['sections']> | null {
    const sections = this.resultGraph?.sections;
    if (!sections?.length || !this.explorationRunId) return null;
    return this.resultGraph?.sectionsRunId === this.explorationRunId ? sections : null;
  }

/** Mirrors the engine hop count into {@link hopCount} for UI/telemetry. */
  public setHopCount(count: number): void {
    this.hopCount = count;
  }
}

const GLOBAL_SESSION_KEY = '__DATA_LINEAGE_VIZ_AI_SESSION__';

/** The global `AiSession` singleton on `globalThis`, so state spans entry points and tests. */
export function getSession(): AiSession {
  return getGlobalSingleton(GLOBAL_SESSION_KEY, () => new AiSession());
}
