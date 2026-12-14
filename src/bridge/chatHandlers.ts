/**
 * Host side of the own chat panel. The controller handles the validated frames of the docked chat
 * view, runs each user turn through `LineageRuntime` on the `ai.models` entry the user picked, and
 * posts the turn's events to the view. It holds no model state beyond the selection and each
 * model's token margin; cross-turn memory is the session's own transcript.
 */
import type { ModelPickStore } from './modelPickStore';
import { stripFocusNodeLinks } from '../engine/shared/bridgeContract';
import { CHAT_MODEL_GROUPS, ChatIdSchema, NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE, type ChatFollowup, type ChatModelGroup, type ChatToExtensionMsg, type ChatToWebviewMsg, type TurnEvent } from '../engine/shared/chatContract';
import { ModelPortError, type ModelPort } from '../ai/model/modelPort';
import { canonicalJson } from '../ai/support/canonicalJson';
import { isClearCommand } from '../ai/agent/slashCommands';
import { renderFullPlanMd, renderScopeCardMd } from '../ai/prompting/scopeSummaryRenderer';
import { expandShowGraphPreviewPrompt, SHOW_FULL_DESCRIPTION_TRIGGER } from '../ai/prompting/prompts';
import type { ProviderModelPortOptions } from '../ai/model/providerModelPort';
import type { AiTraceWriter } from '../ai/observability/aiTraceWriter';
import {
  effortLevels, isChatGptSignIn, isNamedEntry, parseModelEntries, thinkingLevel, type ModelEntry,
} from '../ai/providers/modelEntries';
import { createConfiguredModelPort, type ModelPortSources } from '../ai/providers/modelPortFactory';
import type { LineageRuntime, LineageRuntimeRunInput, SegmentResult, TurnSegment } from '../ai/runtime/lineageRuntime';
import { TurnEventSink, type ChatDiagnostics } from '../ai/runtime/turnEventSink';
import type { AiSession } from '../ai/session/session';
import { formatProviderErrorDiagnostic, turnStopLogFields, type TurnStop } from '../ai/support/text';
import type { TurnSettings } from '../configCore';
import { TokenMargin, calibrateTurnBudget } from '../ai/support/tokenBudget';
import { Logger, sanitizeForLog } from '../utils/log';
import { createNotices } from '../utils/notifications';
import type { Notifier } from '../ports';
import { followupButtons, runTraceRequest } from './followupButtons';

/** Window in which streamed text deltas are merged into one frame. */
const TEXT_BATCH_MS = 75;

/** A trigger as the user may type it: case and spacing do not matter. */
const normalizeTrigger = (value: string): string => value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');

/** One model the picker offers and a turn runs on: an API entry or a live VS Code model. */
interface ModelChoice {
  readonly id: string;
  /** The display name, told apart from a same-named model by its `[id]`; the list sorts by it. */
  readonly name: string;
  /** The picker text: the name and, in brackets, the known thinking level and input capacity. */
  readonly label: string;
  /** The picker group: the source the model comes from. */
  readonly group: ChatModelGroup;
  /** The input window the turn budget is sized from; an API entry's own, else the model's. */
  readonly maxInputTokens: number;
  /** The thinking levels the picker offers for a named provider's entry. */
  readonly efforts?: readonly string[];
  /** The level the next turn uses: the user's pick for this model, else the entry's default. */
  readonly effort?: string;
}

/**
 * The picker group of an `ai.models` entry: its named provider, an OpenAI entry that signs in under
 * ChatGPT, any other entry under Other endpoints.
 */
function entryGroup(entry: ModelEntry): ChatModelGroup {
  if (!isNamedEntry(entry)) return 'api-key';
  return isChatGptSignIn(entry) ? 'chatgpt' : entry.provider;
}

const COMPACT_TOKENS = new Intl.NumberFormat('en', { notation: 'compact' });

/**
 * An input window as the picker writes it, in compact notation (921790 gives `922K`, 1000000 gives
 * `1M`); `undefined` for a window that is not positive, which is unknown.
 */
export function formatInputCapacity(tokens: number): string | undefined {
  return Number.isFinite(tokens) && tokens > 0 ? COMPACT_TOKENS.format(tokens) : undefined;
}

/**
 * The picker text of a model: `name`, then its known thinking level and input capacity in
 * brackets (`Sonnet (Medium · 200K input)`). The window is the input window, not the model's
 * total context. An unknown value is left out, and with none known there are no brackets.
 */
function pickerLabel(name: string, effort: string | undefined, maxInputTokens: number): string {
  const capacity = formatInputCapacity(maxInputTokens);
  const known = [effort && effort.charAt(0).toUpperCase() + effort.slice(1), capacity && `${capacity} input`].filter(Boolean);
  return known.length > 0 ? `${name} (${known.join(' · ')})` : name;
}

/** The chat surface: the docked pane of the graph webview. */
export interface ChatView {
  /** Sends a frame to the view's webview. */
  post(msg: ChatToWebviewMsg): void;
}

/** One language model the host lists, as the picker offers it. */
export interface LiveModel {
  /** Id the model is offered under: the reserved prefix, vendor and model id. */
  readonly selectionId: string;
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  /** The input window the model reports. */
  readonly maxInputTokens: number;
}

/** What the controller needs from the host. */
export interface ChatHostDeps {
  /** Optional protected progress writer. The host owns authorization and retention. */
  readonly saveCommittedHop?: LineageRuntimeRunInput['saveCommittedHop'];
  readonly runtime: Pick<LineageRuntime, 'run' | 'resumeGate'> & Partial<Pick<LineageRuntime, 'runSegment'>>;
  readonly getSession: () => AiSession;
  /** Defaults to true. Disable offers and shortcuts when session state cannot persist. */
  readonly sessionFollowups?: boolean;
  /** Current `ai.models`, the key store and the sign-in token source; read afresh per use. */
  readonly modelSources: () => ModelPortSources;
  /**
   * The language models VS Code lists and each `vscode-lm` entry resolved to; `undefined` until
   * first loaded.
   */
  readonly lmCatalog?: () => readonly LiveModel[] | undefined;
  /** The model the user picked, kept across sessions. */
  readonly picks: ModelPickStore;
  /** The `ai.*` numeric settings that size a turn. */
  readonly turnSettings: () => TurnSettings;
  /**
   * Runs the host's guided model command the view asked for: Add AI Model, or the Manage AI Models
   * menu. Omit for a read-only catalog. Model and effort selection remain available.
   */
  readonly runModelCommand?: (command: Extract<ChatToExtensionMsg, { type: 'chat.modelCommand' }>['command']) => PromiseLike<unknown>;
  readonly logger: Logger;
  readonly notifier: Notifier;
  /** Viewer-facing guidance for chat errors and notices. */
  readonly diagnostics?: ChatDiagnostics;
  readonly traceWriter?: AiTraceWriter;
  /**
   * The port factory; replaced only by tests.
   * @internal
   */
  readonly createPort?: (
    sources: ModelPortSources,
    options: ProviderModelPortOptions & { readonly entryId?: string },
  ) => Promise<ModelPort>;
}

type ChatRequest = Omit<LineageRuntimeRunInput['request'], 'id'>;

interface TurnOwner {
  revision?: number;
  ownsSession(): boolean;
  ownsCatalog(): boolean;
}

interface ActiveTurn {
  currentModel?: () => boolean;
  recovery?: { offerId: string; modelId: string; resume(): void };
  readonly owner: TurnOwner;
  readonly view: ChatView | undefined;
  readonly turnId: string;
  readonly abort: AbortController;
  pendingGateId?: string;
  pendingText: string;
  flushTimer?: ReturnType<typeof setTimeout>;
  finish(): void;
  readonly done: Promise<void>;
}

/** Runs chat turns for the attached view. */
export class ChatController {
  private view: ChatView | undefined;
  /** A host segment owns one invocation. Only Stop may arrive from its attached view. */
  private ready: boolean | 'segment' = false;
  private turn: ActiveTurn | undefined;
  private held?: TurnOwner;
  /** A catalog refresh can change the displayed default but cannot retarget an ID-less request. */
  private implicitModelId?: string;
  /** Each model entry's token margin, calibrated from its usage and kept for the session. */
  private readonly tokenMargins = new Map<string, TokenMargin>();

  private readonly sessionFollowups: boolean;

  public constructor(private readonly deps: ChatHostDeps) {
    this.sessionFollowups = deps.sessionFollowups ?? true;
  }

  /**
   * Attaches the view; disposing the handle detaches it and ends the chat it showed: the turn is
   * aborted and the session reset, so a held approval proposal never outlives its card.
   */
  public attachView(view: ChatView): { dispose(): void } {
    if (this.view && !this.turn) this.retireProposal();
    this.ready = false;
    this.stopTurn();
    this.view = view;
    this.implicitModelId = undefined;
    return {
      dispose: () => {
        if (this.view !== view) return;
        this.view = undefined;
        this.ready = false;
        this.deps.logger.debug(`[Chat] view closed — ending the chat${this.turn ? ` (aborting turn ${this.turn.turnId})` : ''}`);
        this.resetSession().catch((error: unknown) => this.deps.logger.error('Chat reset on view close', error));
      },
    };
  }

  /** Aborts a running turn; wired to extension shutdown. */
  public dispose(): void {
    this.turn?.abort.abort();
  }

  /** Refresh the catalog and invalidate recovery if the bound model or grant changed. */
  public refresh(): void {
    if (this.turn?.currentModel && !this.turn.currentModel()) this.turn.abort.abort();
    if (this.ready !== 'segment') this.post(this.stateMsg());
  }

  /**
   * Run one host-authorized invocation on a fresh controller with an attached view.
   * Reuse the original session id, model pick, message and server thread id. Map the
   * displayed gate id to the protected checkpoint and invalidate it on Stop.
   * A pause leaves the composer busy. Rejected handoffs throw without ending the turn.
   */
  public async runSegment(
    message: Extract<ChatToExtensionMsg, { type: 'chat.send' }>,
    segment: TurnSegment,
  ): Promise<SegmentResult> {
    if (!this.view || this.ready || this.turn || !this.deps.runtime.runSegment) {
      throw new Error('Expected a fresh chat view and a runtime supporting segments.');
    }
    if (isClearCommand(message.text)) throw new Error('Start a new chat outside a turn.');
    this.ready = 'segment';
    return this.runTurn({ prompt: message.text }, message.modelId, undefined, segment);
  }

  /** Handles one validated frame from the view. */
  public async receive(msg: ChatToExtensionMsg): Promise<void> {
    const { logger } = this.deps;
    if (this.ready === 'segment' && msg.type !== 'chat.cancel') return;
    switch (msg.type) {
      case 'chat.ready': {
        const view = this.view;
        if (this.ready && !this.turn) this.retireProposal();
        this.ready = false;
        // A recreated view has no active transcript or approval card. Settle that turn before
        // exposing the composer again, while keeping the completed discovery exchanges.
        const stopping = this.stopTurn();
        if (stopping) {
          await stopping.done;
          if (this.view !== view) return;
        }
        this.ready = true;
        this.post({ type: 'chat.history', messages: this.deps.getSession().getDiscoveryTranscript() });
        this.post(this.stateMsg());
        return;
      }
      case 'chat.send':
        if (!this.ready) {
          logger.debug('[Chat] send rejected — the view has not sent ready');
        } else if (isClearCommand(msg.text)) {
          // A host command, not a prompt: the same path as the New chat button, even mid-turn.
          await this.newChat();
        } else if (this.turn) {
          logger.debug('[Chat] send rejected — a turn is already running');
        } else {
          void this.runTurn({ prompt: msg.text }, msg.modelId);
        }
        return;
      case 'chat.followup': {
        const turn = this.turn;
        if (turn?.recovery) {
          const { offerId, modelId, resume } = turn.recovery;
          if (msg.offerId === offerId && msg.modelId === modelId && this.ownsTurn(turn)) {
            if (turn.currentModel?.()) resume();
            else turn.abort.abort();
          }
          return;
        }
        const offer = this.sessionFollowups && this.ready && !this.turn && runTraceRequest(this.deps.getSession(), msg.offerId);
        if (offer) void this.runTurn(offer.request, msg.modelId, offer.text);
        else logger.debug('[Chat] deeper analysis rejected — no matching idle discovery offer');
        return;
      }
      case 'chat.cancel':
        if (this.turn?.turnId !== msg.turnId) {
          logger.debug(`[Chat] cancel rejected — no running turn ${msg.turnId}`);
          return;
        }
        this.turn.abort.abort();
        return;
      case 'chat.gate':
        this.decideGate(msg);
        return;
      case 'chat.newChat':
        await this.newChat();
        return;
      case 'chat.modelCommand':
        if (!this.deps.runModelCommand) return;
        Promise.resolve(this.deps.runModelCommand(msg.command)).catch((error: unknown) => logger.error('Chat model command', error));
        return;
      case 'chat.selectEffort':
        if (!this.choices().find((candidate) => candidate.id === msg.modelId)?.efforts?.includes(msg.effort)) {
          logger.debug(`[Chat] thinking level rejected — entry ${msg.modelId} does not offer ${msg.effort}`);
          return;
        }
        logger.info(`[Chat] thinking level changed ${this.deps.picks.effortOf(msg.modelId) ?? 'default'} -> ${msg.effort}`);
        logger.debug(`[Chat] thinking level of entry ${msg.modelId} set to ${msg.effort}`);
        this.deps.picks.selectEffort(msg.modelId, msg.effort);
        this.refresh();
        return;
      case 'chat.selectModel':
        if (!this.choices().some((candidate) => candidate.id === msg.modelId)) {
          logger.debug(`[Chat] model selection rejected — unknown entry ${msg.modelId}`);
          return;
        }
        this.deps.picks.selectModel(msg.modelId);
        this.refresh();
        return;
    }
  }

  /** A completed turn can leave a proposal for a typed reply in the same view. */
  private retireProposal(): void {
    const held = this.held;
    this.held = undefined;
    if (!held?.ownsSession()) return;
    const session = this.deps.getSession();
    if (session.pendingExploration && session.pendingExploration.revision === held.revision) session.cancelPendingExploration();
  }

  /** A catalog can be replaced in place on the same session, including during port creation. */
  private ownsTurn(turn: ActiveTurn): boolean {
    if (this.turn === turn && turn.view === this.view && turn.owner.ownsCatalog()) return true;
    turn.abort.abort();
    return false;
  }

  /** Keep the existing invocation suspended. The provider operation never crosses the bridge. */
  private async waitForResume(turn: ActiveTurn, modelId: string, sink: TurnEventSink): Promise<void> {
    const { signal } = turn.abort;
    if (!this.ownsTurn(turn) || !turn.currentModel?.() || sink.terminalStatus) turn.abort.abort();
    signal.throwIfAborted();
    await new Promise<void>((resolve) => {
      const finish = () => {
        turn.recovery = undefined;
        signal.removeEventListener('abort', finish);
        resolve();
      };
      turn.recovery = { offerId: crypto.randomUUID(), modelId, resume: finish };
      signal.addEventListener('abort', finish, { once: true });
      sink.status('synthesizing', 'The connection timed out. Your analysis may still be running.');
      this.post(this.stateMsg());
    });
    signal.throwIfAborted();
    this.post(this.stateMsg());
    sink.status('synthesizing', 'Preparing your summary…');
  }

  private decideGate(msg: Extract<ChatToExtensionMsg, { type: 'chat.gate' }>): void {
    const turn = this.turn;
    if (turn?.turnId !== msg.turnId || turn.pendingGateId !== msg.gateId
      || !this.ownsTurn(turn) || turn.abort.signal.aborted) {
      this.deps.logger.debug(`[Chat] gate decision rejected — turn=${msg.turnId} gate=${msg.gateId} is not pending`);
      return;
    }
    turn.pendingGateId = undefined;
    const decision = msg.decision === 'approve'
      ? { kind: 'approve' as const }
      : msg.decision === 'refine'
        ? { kind: 'refine' as const, refine: { instruction: msg.text } }
        : { kind: 'cancel' as const };
    // Resolves when the turn ends, so it is not awaited here.
    this.deps.runtime.resumeGate(msg.gateId, decision)
      .then((resumed) => {
        if (!resumed) this.deps.logger.debug(`[Chat] gate ${msg.gateId} had no owning run`);
      })
      .catch((error: unknown) => this.deps.logger.error('Chat gate decision', error));
  }

  private stopTurn(): ActiveTurn | undefined {
    const turn = this.turn;
    if (turn && !turn.abort.signal.aborted && turn.owner.ownsCatalog()) {
      turn.owner.revision ??= this.deps.getSession().pendingExploration?.revision;
    }
    turn?.abort.abort();
    return turn;
  }

  /** Ends the turn before starting a fresh chat session. */
  private async resetSession(): Promise<boolean> {
    const turn = this.stopTurn();
    if (turn) {
      await turn.done;
      const session = this.deps.getSession();
      // Closing the panel clears both catalog references before the old turn drains.
      if (!turn.owner.ownsSession() || session.pendingExploration) return false;
      if (!turn.owner.ownsCatalog() && (session.model || session.graph)) return false;
    }
    this.held = undefined;
    this.deps.getSession().beginChatSession();
    return true;
  }

  private async newChat(): Promise<void> {
    const view = this.view;
    if (!await this.resetSession() || view !== this.view) return;
    this.post({ type: 'chat.history', messages: [] });
    this.post(this.stateMsg());
  }

  private runTurn(request: ChatRequest, modelId?: string, acceptedFollowup?: string): Promise<void>;
  private runTurn(request: ChatRequest, modelId: string | undefined, acceptedFollowup: undefined, segment: TurnSegment): Promise<SegmentResult>;
  private async runTurn(
    request: ChatRequest, modelId?: string, acceptedFollowup?: string, segment?: TurnSegment,
  ): Promise<SegmentResult | void> {
    const { logger, getSession } = this.deps;
    const requestId = segment?.threadId ?? crypto.randomUUID();
    if (this.held && !this.held.ownsCatalog()) this.retireProposal();
    const session = getSession();
    const { id, model, graph } = session;
    const ownsSession = () => getSession() === session && session.id === id;
    const ownsCatalog = () => ownsSession() && session.model === model && session.graph === graph;
    const owner = { ownsSession, ownsCatalog, revision: session.pendingExploration?.revision };
    const turnId = `${id}:${requestId}`;
    if (segment) ChatIdSchema.parse(turnId);
    const turnLogger = logger.forTurn(turnId, requestId);
    let finish!: () => void;
    const turn: ActiveTurn = {
      turnId,
      view: this.view,
      owner,
      abort: new AbortController(),
      pendingText: '',
      finish: () => finish(),
      done: new Promise<void>((resolve) => { finish = resolve; }),
    };
    this.turn = turn;
    const choices = this.choices();
    const state = this.stateMsg(acceptedFollowup, choices);
    const expected = modelId ?? this.implicitModelId;
    const entry = choices.find(choice => choice.id === state.selectedModelId);
    if (!segment) this.post(state);
    const sink = new TurnEventSink((event) => this.onEvent(turn, event), this.deps.diagnostics);
    // Session-local shortcuts cannot replace a bound prompt on a fresh invocation.
    const followupSession = this.sessionFollowups && !segment ? session : undefined;
    let failure: unknown;
    let stop: TurnStop | undefined;
    // The message the chat shows for the failed turn, for the error line.
    let shown: string | undefined;
    try {
      if (followupSession && normalizeTrigger(request.prompt) === normalizeTrigger(SHOW_FULL_DESCRIPTION_TRIGGER)) {
        const description = followupSession.lastPresentResultDescription;
        sink.stream(description
          ? stripFocusNodeLinks(description)
          : '_No AI preview description is currently cached for this session._');
        sink.result('ok');
        return;
      }
      if (!entry) throw new ModelPortError('invalid_request', this.deps.runModelCommand ? NO_MODEL_MESSAGE : NO_AVAILABLE_MODELS);
      if (entry.id !== expected) {
        throw new ModelPortError('invalid_request', 'The selected model changed. Check the model picker and send again.');
      }
      turnLogger.debug(`[Chat] turn model=${entry.id}${entry.effort !== undefined ? ` effort=${entry.effort}` : ''}`);
      const trace = this.deps.traceWriter?.isEnabled() ? this.deps.traceWriter : undefined;
      const sources = this.portSources(entry, segment ? undefined : turn);
      const port = await (this.deps.createPort ?? createConfiguredModelPort)(sources, {
        ...(turn.currentModel && { pauseSynthesis: () => this.waitForResume(turn, entry.id, sink) }),
        entryId: entry.id,
        requestId,
        logger: turnLogger,
        wireLog: trace && ((record) => { void trace.write(record).catch(() => {}); }),
        traceVerbose: trace?.isVerbose(),
        budget: calibrateTurnBudget(entry.maxInputTokens, { ...this.deps.turnSettings(), tokenMargin: this.tokenMargin(entry.id) }),
      });
      if (!this.ownsTurn(turn) || turn.abort.signal.aborted) {
        if (segment) throw new Error('Turn no longer authorized.');
        sink.result('cancelled');
        return { outcome: 'cancelled', modelCalls: 0 };
      }
      const prompt = followupSession ? expandShowGraphPreviewPrompt(request.prompt, followupSession) : request.prompt;
      const input = {
        model: port,
        request: { id: requestId, ...request, prompt },
        ...(this.deps.saveCommittedHop && { saveCommittedHop: this.deps.saveCommittedHop }),
        sink,
        signal: turn.abort.signal,
      };
      // A stale caller must never reset the composer or replace an accepted turn's preview.
      const result = segment
        ? await this.deps.runtime.runSegment!(input, {
          ...segment,
          binding: segment.binding && JSON.stringify([segment.binding, id]),
          onAccepted: () => {
            this.post(state);
            segment.onAccepted?.();
          },
        })
        : await this.deps.runtime.run(input);
      if (result.outcome === 'paused') {
        if (result.gate) {
          sink.gate({ gateId: crypto.randomUUID(), gate: result.gate.gate, summary: result.gate.detail });
        }
        return result;
      }
      turnLogger.info(`chat turn terminal status=${result.outcome} modelCalls=${result.modelCalls}`);
      // The runtime ends a failed turn by its result, not by a throw; the stop it reports is the
      // failure to log.
      stop = result.outcome === 'error' ? result.failure.turnStop : undefined;
      shown = result.outcome === 'error' ? result.failure.message : undefined;
      return result;
    } catch (error) {
      if (segment) throw error;
      if (turn.abort.signal.aborted) {
        sink.result('cancelled');
        return;
      }
      failure = error;
      shown = error instanceof ModelPortError ? error.message : 'The assistant could not complete the request.';
      sink.fail(shown);
    } finally {
      this.flushText(turn);
      if (sink.terminalStatus === 'error' && this.ownsTurn(turn)) {
        // The error line stands alone in the Output channel: the stop's fields (source, code,
        // phase, tool, field paths, the redacted external message of a provider or network stop)
        // and the model entry. The message the chat shows can name catalog objects, so it and the
        // sanitized cause chain go to debug; a provider's own failure line comes from the port.
        createNotices(this.deps.notifier).notifyError(
          turnLogger,
          `Chat turn failed${stop ? ` ${turnStopLogFields(stop)}` : ''}${entry ? ` model=${entry.id}` : ''}`,
          `Data Lineage: the assistant could not finish${sink.diagnostics ? ` — ${sink.diagnostics.pointer}` : ''}.`,
          failure,
        );
        if (shown) turnLogger.debug(`Chat turn failed — userMessage="${sanitizeForLog(shown)}"`);
        if (stop?.diagnostic) turnLogger.debug(`Chat turn failed — ${formatProviderErrorDiagnostic(stop.diagnostic)}`);
      }
      if (ownsCatalog() && !turn.abort.signal.aborted) owner.revision = session.pendingExploration?.revision;
      this.held = session.pendingExploration ? owner : undefined;
      if (!this.ready || !ownsCatalog() || turn.abort.signal.aborted) this.retireProposal();
      this.turn = undefined;
      if (!segment || sink.terminalStatus) this.post(this.stateMsg());
      turn.finish();
    }
  }

  private onEvent(turn: ActiveTurn, event: TurnEvent): void {
    if (!this.ownsTurn(turn) || (turn.abort.signal.aborted && event.type !== 'terminal')) return;
    if (event.type === 'text') {
      turn.pendingText += event.delta;
      turn.flushTimer ??= setTimeout(() => this.flushText(turn), TEXT_BATCH_MS);
      return;
    }
    this.flushText(turn);
    if (event.type === 'gate') {
      turn.pendingGateId = event.gateId;
      const session = this.deps.getSession();
      // A finished analysis is replaced when the user approves a new one.
      const replacesAnalysis = session.resultGraph != null;
      // The card and full plan come from the held proposal, not the model-facing `summary`.
      const proposal = session.pendingExploration;
      turn.owner.revision = proposal?.revision;
      const shown: TurnEvent = proposal
        ? {
          ...event,
          summary: renderScopeCardMd(proposal),
          fullPlan: { markdown: renderFullPlanMd(proposal), objects: proposal.summary.scopeCount },
        }
        : event;
      this.post({
        type: 'chat.event',
        turnId: turn.turnId,
        event: shown,
        ...(replacesAnalysis ? { replacesAnalysis } : {}),
      });
      return;
    }
    if (event.type === 'terminal') turn.pendingGateId = undefined;
    this.post({ type: 'chat.event', turnId: turn.turnId, event });
  }

  private flushText(turn: ActiveTurn): void {
    clearTimeout(turn.flushTimer);
    turn.flushTimer = undefined;
    if (turn.pendingText === '' || !this.ownsTurn(turn) || turn.abort.signal.aborted) return;
    const delta = turn.pendingText;
    turn.pendingText = '';
    this.post({ type: 'chat.event', turnId: turn.turnId, event: { type: 'text', delta } });
  }

  private post(msg: ChatToWebviewMsg): void {
    if (this.ready) this.view?.post(msg);
  }

  /**
   * What the picker offers: in `vscode-lm` mode only live VS Code models; in `api-key` mode only
   * the `ai.models` entries. Duplicate display names get bracketed disambiguation (`Name [id]`);
   * each text then ends with the known thinking level and input capacity. An invalid entry is
   * named in one warning and not offered.
   */
  private choices(): ModelChoice[] {
    const sources = this.deps.modelSources();
    const mode = sources.provider;
    const { entries, invalid } = parseModelEntries(sources.models);
    const catalog = mode === 'api-key' ? undefined : this.deps.lmCatalog?.();
    if (invalid.length > 0) {
      createNotices(this.deps.notifier).notifyWarningOnce(
        this.deps.logger,
        'Chat model entries',
        `Data Lineage: ai.models entry ${invalid.map((entry) => `"${entry.name}"`).join(', ')} is invalid and is not offered.`,
      );
    }
    // `shown` is the level the picker text names; `tag` tells a same-named model apart
    // (`Name [tag]`).
    const offered = [
      ...(mode === 'vscode-lm' ? [] : entries.map((entry) => {
        const efforts = effortLevels(entry);
        const picked = this.deps.picks.effortOf(entry.id);
        const effort = picked !== undefined && efforts.includes(picked) ? picked : 'effort' in entry ? entry.effort : undefined;
        return {
          id: entry.id,
          name: entry.name,
          group: entryGroup(entry),
          maxInputTokens: entry.maxInputTokens,
          // A generic entry carries its level in `requestBody`; a named provider's is switched
          // here.
          shown: 'requestBody' in entry ? thinkingLevel(entry.requestBody) : effort,
          tag: entry.id,
          ...(efforts.length > 0 ? { efforts, ...(effort !== undefined ? { effort } : {}) } : {}),
        };
      })),
      ...(catalog ?? []).map(({ selectionId, id, name, vendor, maxInputTokens }) => ({
        id: selectionId,
        name,
        group: vendor === 'copilot' ? 'copilot' as const : 'vscode-byok' as const,
        maxInputTokens,
        shown: undefined,
        tag: id,
      })),
    ];
    const nameCounts = new Map<string, number>();
    for (const { name } of offered) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return offered.map(({ shown, tag, ...choice }) => {
      const name = (nameCounts.get(choice.name) ?? 0) > 1 ? `${choice.name} [${tag}]` : choice.name;
      return { ...choice, name, label: pickerLabel(name, shown, choice.maxInputTokens) };
    }).sort((a, b) => CHAT_MODEL_GROUPS.indexOf(a.group) - CHAT_MODEL_GROUPS.indexOf(b.group) || a.name.localeCompare(b.name, 'en'));
  }

  /** The sources of a turn on `choice`: entries and keys, the sign-in token and the level. */
  private portSources(choice: ModelChoice, turn?: ActiveTurn): ModelPortSources {
    const sources = { ...this.deps.modelSources(), readOnlyCatalog: !this.deps.runModelCommand,
      effort: () => choice.effort };
    const authorize = sources.authorizeSynthesis;
    if (!turn || sources.asyncSynthesis !== true || !authorize) return sources;
    const selected = (catalog: ModelPortSources) =>
      parseModelEntries(catalog.models).entries.find(candidate => candidate.id === choice.id);
    const original = selected(sources);
    if (!original || !isNamedEntry(original)) return sources;
    const binding = canonicalJson(original);
    const effort = this.deps.picks.effortOf(choice.id);
    const currentModel = () => {
      const catalog = this.deps.modelSources();
      return catalog.asyncSynthesis === true && catalog.provider === 'api-key'
        && catalog.authorizeSynthesis === authorize && turn.owner.ownsCatalog()
        && (this.deps.picks.get().model ?? this.implicitModelId) === choice.id
        && this.deps.picks.effortOf(choice.id) === effort
        && canonicalJson(selected(catalog)) === binding;
    };
    turn.currentModel = currentModel;
    return { ...sources, authorizeSynthesis: async model => {
      if (!currentModel()) return 'denied';
      const grant = await authorize(model);
      return this.ownsTurn(turn) && currentModel() ? grant : 'denied';
    } };
  }

  /** The token margin of model entry `id`, created at the start value on its first turn. */
  private tokenMargin(id: string): TokenMargin {
    let margin = this.tokenMargins.get(id);
    if (!margin) this.tokenMargins.set(id, margin = new TokenMargin());
    return margin;
  }

  /** Only a suspended summary may offer an action during a live turn. */
  private followups(): ChatFollowup[] {
    const recovery = this.turn?.recovery;
    if (recovery) return [{ label: 'Resume', prompt: '', offerId: recovery.offerId }];
    return this.turn || !this.sessionFollowups ? [] : followupButtons(this.deps.getSession());
  }

  private stateMsg(acceptedFollowup?: string, choices = this.choices()): Extract<ChatToWebviewMsg, { type: 'chat.state' }> {
    const { picks, lmCatalog, modelSources } = this.deps;
    const { provider } = modelSources();
    const saved = picks.get().model;
    this.implicitModelId = saved ?? this.implicitModelId ?? choices[0]?.id;
    picks.prune(choices, provider === 'vscode-lm' && lmCatalog?.() === undefined);
    const selected = choices.find(choice => choice.id === saved) ?? choices[0];
    return {
      type: 'chat.state',
      provider,
      ...(!this.deps.runModelCommand && { readOnlyCatalog: true }),
      models: choices.map(({ id, label, group, efforts, effort }) => ({ id, name: label, group, ...(efforts ? { efforts: [...efforts], ...(effort !== undefined ? { effort } : {}) } : {}) })),
      selectedModelId: selected?.id ?? '',
      busy: this.turn !== undefined,
      turnId: this.turn?.turnId,
      ...(acceptedFollowup !== undefined ? { acceptedFollowup } : {}),
      followups: this.followups(),
    };
  }
}
