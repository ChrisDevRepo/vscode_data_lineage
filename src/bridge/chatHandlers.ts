/**
 * Host side of the chat panel: runs each user turn through `LineageRuntime` on the picked
 * `ai.models` entry and posts the turn's events to the view. Holds only the selection and per-model
 * token margins; cross-turn memory is the session transcript.
 */
import { ModelPickStore } from './modelPickStore';
import { stripFocusNodeLinks } from '../engine/shared/bridgeContract';
import { ChatIdSchema, NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE, type ChatFollowup, type ChatToHostMsg, type HostToChatMsg, type TurnEvent } from '../engine/shared/chatContract';
import { ModelPortError, type ModelPort } from '../ai/model/modelPort';
import { canonicalJson } from '../ai/support/canonicalJson';
import { isClearCommand } from '../ai/agent/slashCommands';
import { renderFullPlanMd, renderScopeCardMd } from '../ai/prompting/scopeSummaryRenderer';
import { SHOW_FULL_DESCRIPTION_TRIGGER } from '../ai/prompting/prompts';
import type { AiTraceWriter } from '../ai/observability/aiTraceWriter';
import { isNamedEntry, parseModelEntries, thinkingLevel, type ModelEntryRead } from '../ai/providers/modelEntries';
import { laneCommands, liveLaneOf, pickerGroups, type ModelLane } from '../ai/providers/modelLanes';
import {
  canUseModelEntry,
  createConfiguredModelPort,
  type ConfiguredModelPortOptions,
  type ModelPortSources,
} from '../ai/providers/modelPortFactory';
import type { LineageRuntime, LineageRuntimeRunInput, SegmentResult, TurnSegment } from '../ai/runtime/lineageRuntime';
import { TurnEventSink, type ChatDiagnostics } from '../ai/runtime/turnEventSink';
import type { AiSession } from '../ai/session/session';
import { describeTurnStopToast, providerErrorMarkdown, formatProviderErrorDiagnostic, turnStopLogFields, type TurnStop } from '../ai/support/text';
import type { TurnSettings } from '../configCore';
import { TokenMargin, calibrateTurnBudget } from '../ai/support/tokenBudget';
import { Logger, sanitizeForLog } from '../utils/log';
import { createNotices } from '../utils/notifications';
import type { ChatView, Notifier } from '../ports';
import { discoveryFollowupRequest, followupButtons } from './followupButtons';

/** Window in which streamed text deltas are merged into one frame. */
const TEXT_BATCH_MS = 75;

/** A trigger as the user may type it: case and spacing do not matter. */
const normalizeTrigger = (value: string): string => value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');

/** One model the picker offers and a turn runs on: an API entry or a live lane's model. */
interface ModelChoice {
  readonly id: string;
  /** The display name; the picker sorts by it. */
  readonly name: string;
  /** The picker text: the name and, in brackets, the thinking level an own entry sets. */
  readonly label: string;
  /** The source the model comes from. */
  readonly group: string;
  /** The input window a VS Code model reports, for the turn budget; 0 for an own model. */
  readonly maxInputTokens: number;
}

/**
 * Picker text: `name` plus the thinking level an own entry sets, e.g. `My model (Medium)`. VS Code
 * applies the user's level and context size to its models itself and reports neither, only the
 * largest input a model can take, so their names stand alone.
 */
function pickerLabel(name: string, effort: string | undefined): string {
  return effort ? `${name} (${effort.charAt(0).toUpperCase()}${effort.slice(1)})` : name;
}

export interface ChatHostDeps {
  /** Optional progress writer; the host owns authorization and retention. */
  readonly saveCommittedHop?: LineageRuntimeRunInput['saveCommittedHop'];
  readonly runtime: Pick<LineageRuntime, 'run' | 'resumeGate'> & Partial<Pick<LineageRuntime, 'runSegment'>>;
  readonly getSession: () => AiSession;
  /** Defaults to true. Disable offers and shortcuts when session state cannot persist. */
  readonly sessionFollowups?: boolean;
  /** Current model catalog and credential source, read afresh per use. */
  readonly modelSources: () => ModelPortSources;
  /** Persist the user's model pick across sessions. Omit for an in-memory selection. */
  readonly picks?: ModelPickStore;
  /** The `ai.*` numeric settings that size a turn. */
  readonly turnSettings: () => TurnSettings;
  /** The host's name for a setting key, in the refusal text that points the user to a setting. */
  readonly settingName?: (key: string) => string;
  /**
   * Runs a guided model command from the view: `add`, `manage` or a lane-declared command.
   * Omit for a read-only catalog; model selection stays available.
   */
  readonly runModelCommand?: (command: string) => PromiseLike<unknown>;
  readonly logger: Logger;
  /** Shows toasts; absent: a notice is only logged. */
  readonly notifier?: Notifier;
  /** Whether a failed turn also raises a toast beside its chat message. Defaults to true. */
  readonly failedTurnToast?: boolean;
  /** Viewer-facing guidance for chat errors and notices. */
  readonly diagnostics?: ChatDiagnostics;
  readonly traceWriter?: AiTraceWriter;
  /**
   * The port factory; replaced only by tests.
   * @internal
   */
  readonly createPort?: (
    sources: ModelPortSources,
    options: ConfiguredModelPortOptions,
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
  private reportedSetting?: string;
  /** A catalog refresh can change the displayed default but cannot retarget an ID-less request. */
  private implicitModelId?: string;
  /** Each model entry's token margin, calibrated from its usage and kept for the session. */
  private readonly tokenMargins = new Map<string, TokenMargin>();

  private readonly sessionFollowups: boolean;
  private readonly picks: ModelPickStore;

  public constructor(private readonly deps: ChatHostDeps) {
    this.sessionFollowups = deps.sessionFollowups ?? true;
    this.picks = deps.picks ?? new ModelPickStore();
  }

  /**
   * Attaches the view. Disposing the handle detaches it and ends the chat: the turn is aborted and
   * the session reset, so a held approval proposal never outlives its card.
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
   * Runs one host-authorized invocation on a fresh controller with an attached view, reusing the
   * session id, model pick, message and server thread id. The displayed gate id maps to the
   * protected checkpoint and is invalidated on Stop. A pause leaves the composer busy; a rejected
   * handoff throws without ending the turn.
   */
  public async runSegment(
    message: Extract<ChatToHostMsg, { type: 'chat.send' }>,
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
  public async receive(msg: ChatToHostMsg): Promise<void> {
    const { logger } = this.deps;
    if (this.ready === 'segment' && msg.type !== 'chat.cancel') return;
    switch (msg.type) {
      case 'chat.ready': {
        const view = this.view;
        if (this.ready && !this.turn) this.retireProposal();
        this.ready = false;
        // A recreated view has no transcript or approval card: settle the running turn before the
        // composer reopens. Completed discovery exchanges are kept.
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
          // A host command, not a prompt: same path as the New chat button, even mid-turn.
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
        const offer = this.sessionFollowups && this.ready && !this.turn
          && discoveryFollowupRequest(this.deps.getSession(), msg.offerId);
        if (offer) void this.runTurn(offer.request, msg.modelId, offer.text);
        else logger.debug('[Chat] follow-up rejected — no matching idle discovery offer');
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
        if (msg.command !== 'add' && msg.command !== 'manage' && !laneCommands(this.lanes()).has(msg.command)) {
          logger.debug(`[Chat] model command rejected — undeclared ${msg.command}`);
          return;
        }
        Promise.resolve(this.deps.runModelCommand(msg.command)).catch((error: unknown) => logger.error('Chat model command', error));
        return;
      case 'chat.selectModel':
        if (!this.choices().some((candidate) => candidate.id === msg.modelId)) {
          logger.debug(`[Chat] model selection rejected — unknown entry ${msg.modelId}`);
          return;
        }
        this.picks.selectModel(msg.modelId);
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

  private decideGate(msg: Extract<ChatToHostMsg, { type: 'chat.gate' }>): void {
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
    let failure: unknown;
    let stop: TurnStop | undefined;
    // The message the chat shows for the failed turn, for the error line.
    let shown: string | undefined;
    try {
      if (this.sessionFollowups && !segment
        && normalizeTrigger(request.prompt) === normalizeTrigger(SHOW_FULL_DESCRIPTION_TRIGGER)) {
        const description = session.lastPresentResultDescription;
        sink.stream(description
          ? stripFocusNodeLinks(description)
          : '_No AI preview description is currently cached for this session._');
        sink.result('ok');
        return;
      }
      if (!entry) throw new ModelPortError('invalid_request',
        state.readOnlyCatalog ? NO_AVAILABLE_MODELS : state.live?.emptyNotice ?? NO_MODEL_MESSAGE);
      if (entry.id !== expected) {
        throw new ModelPortError('invalid_request', 'The selected model changed. Check the model picker and send again.');
      }
      this.implicitModelId = entry.id;
      turnLogger.debug(`[Chat] turn model=${entry.id}`);
      const trace = this.deps.traceWriter?.isEnabled() ? this.deps.traceWriter : undefined;
      const sources = this.portSources(entry, segment ? undefined : turn);
      const port = await (this.deps.createPort ?? createConfiguredModelPort)(sources, {
        ...(turn.currentModel && { pauseSynthesis: () => this.waitForResume(turn, entry.id, sink) }),
        entryId: entry.id,
        providerSession: session.providerSession,
        signal: turn.abort.signal,
        requestId,
        logger: turnLogger,
        onThinking: () => { sink.thinking(); },
        wireLog: trace && ((record) => { void trace.write(record).catch(() => {}); }),
        traceVerbose: trace?.isVerbose(),
        budget: calibrateTurnBudget(entry.maxInputTokens, { ...this.deps.turnSettings(), tokenMargin: this.tokenMargin(entry.id), settingName: this.deps.settingName }),
      });
      if (!this.ownsTurn(turn) || turn.abort.signal.aborted) {
        if (segment) throw new Error('Turn no longer authorized.');
        sink.result('cancelled');
        return { outcome: 'cancelled', modelCalls: 0 };
      }
      const input = {
        model: port,
        request: { id: requestId, ...request },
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
      // The runtime reports a failed turn in its result, not by throwing.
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
      shown = error instanceof ModelPortError ? providerErrorMarkdown(error.message) : 'The assistant could not complete the request.';
      sink.fail(shown);
    } finally {
      this.flushText(turn);
      if (sink.terminalStatus === 'error' && this.ownsTurn(turn)) {
        // The log line carries the stop fields, the error text and the model entry. The shown
        // message can name catalog objects, so it and the sanitized cause chain go to debug only.
        const pointer = sink.diagnostics?.pointer;
        // Without a stop the turn never reached the model, so no sender is named.
        const toastMessage = stop
          ? describeTurnStopToast(stop, pointer)
          : `${failure instanceof ModelPortError ? 'Data Lineage: The model request could not start' : 'Data Lineage internal error'}${pointer ? ` — ${pointer}` : ''}.`;
        const notifier = this.deps.failedTurnToast === false ? undefined : this.deps.notifier;
        const line = `Chat turn failed${stop ? ` ${turnStopLogFields(stop)}` : ''}${entry ? ` model=${entry.id}` : ''}`;
        // A failure the port wrote on its error line repeats here at debug only.
        if (stop?.logged) {
          turnLogger.debug(line);
          notifier?.error(toastMessage);
        } else {
          createNotices(notifier).notifyError(turnLogger, line, toastMessage, failure);
        }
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

  private post(msg: HostToChatMsg): void {
    if (this.ready) this.view?.post(msg);
  }

  /** The lanes the host registers with its current sources. */
  private lanes(): readonly ModelLane[] {
    return this.deps.modelSources().lanes ?? [];
  }

  /** Names each settings entry that cannot be offered and why, once per change of the setting. */
  private reportInvalidEntries(invalid: ModelEntryRead['invalid'], setting: string): void {
    if (setting === this.reportedSetting) return;
    this.reportedSetting = setting;
    const text = invalid.map(({ name, issues }) => `"${name}" is not offered (${issues.join('; ')})`).join('. ');
    createNotices(this.deps.notifier).notifyWarningOnce(
      this.deps.logger,
      'A model in the settings is not offered: its entry is incomplete or in an older format',
      `Data Lineage: ${this.deps.settingName?.('ai.models') ?? 'ai.models'}: ${text}.`,
    );
  }

  /**
   * Picker entries: the live lane's models while a lane is active, otherwise the `ai.models`
   * entries. Duplicate names get an `[id]` suffix. Invalid entries of the settings are named only
   * while the settings supply the models.
   */
  private choices(): ModelChoice[] {
    const sources = this.deps.modelSources();
    const lanes = sources.lanes ?? [];
    const live = liveLaneOf(lanes, sources.provider);
    const { entries, invalid } = parseModelEntries(sources.models, !!sources.hostFetch);
    const catalog = live?.catalog();
    // The settings entries are not used while a live lane, such as Copilot, supplies the models.
    if (invalid.length === 0) this.reportedSetting = undefined;
    else if (!live) this.reportInvalidEntries(invalid, JSON.stringify(sources.models));
    // `shown` is the level the picker text names; `tag` tells a same-named model apart
    // (`Name [tag]`).
    const offered = [
      ...(live ? [] : entries.filter(entry => canUseModelEntry(entry, sources)).map((entry) => ({
        id: entry.id,
        name: entry.name,
        group: isNamedEntry(entry) ? entry.provider : 'api-key',
        maxInputTokens: 0,
        shown: thinkingLevel(entry.requestBody),
        tag: entry.id,
      }))),
      ...(catalog ?? []).filter((model) => !model.secondary || model.selectionId === this.picks.modelFor(true)).map((model) => ({
        id: model.selectionId,
        name: model.name,
        group: live!.group(model),
        maxInputTokens: model.maxInputTokens,
        shown: undefined,
        tag: model.id,
      })),
    ];
    const groupOrder = new Map(pickerGroups(lanes).map(({ id, order }) => [id, order]));
    const nameCounts = new Map<string, number>();
    for (const { name } of offered) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return offered.map(({ shown, tag, ...choice }) => {
      const name = (nameCounts.get(choice.name) ?? 0) > 1 ? `${choice.name} [${tag}]` : choice.name;
      return { ...choice, name, label: pickerLabel(name, shown) };
    }).sort((a, b) => groupOrder.get(a.group)! - groupOrder.get(b.group)! || a.name.localeCompare(b.name, 'en'));
  }

  /** The sources of a turn on `choice`, with its authorization bound to the selected catalog. */
  private portSources(choice: ModelChoice, turn?: ActiveTurn): ModelPortSources {
    const sources = { ...this.deps.modelSources(), readOnlyCatalog: !this.deps.runModelCommand };
    const authorize = sources.authorizeSynthesis;
    if (!turn || sources.asyncSynthesis !== true || !authorize) return sources;
    const selected = (catalog: ModelPortSources) =>
      parseModelEntries(catalog.models, !!catalog.hostFetch).entries.find(candidate => candidate.id === choice.id && canUseModelEntry(candidate, catalog));
    const original = selected(sources);
    if (!original || !isNamedEntry(original)) return sources;
    const binding = canonicalJson(original);
    const currentModel = () => {
      const catalog = this.deps.modelSources();
      return catalog.asyncSynthesis === true && !liveLaneOf(catalog.lanes ?? [], catalog.provider)
        && catalog.authorizeSynthesis === authorize && turn.owner.ownsCatalog()
        && (this.picks.modelFor(false) ?? this.implicitModelId) === choice.id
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

  private stateMsg(acceptedFollowup?: string, choices = this.choices()): Extract<HostToChatMsg, { type: 'chat.state' }> {
    const { modelSources } = this.deps;
    const { provider, lanes = [] } = modelSources();
    const live = liveLaneOf(lanes, provider);
    const saved = this.picks.modelFor(live !== undefined);
    this.picks.prune(choices, live);
    const picked = choices.find(choice => choice.id === saved);
    const selected = picked ?? choices[0];
    this.implicitModelId = picked?.id ?? this.implicitModelId ?? selected?.id;
    return {
      type: 'chat.state',
      provider: provider ?? 'api-key',
      ...(live && { live: { label: live.label, emptyNotice: live.emptyNotice } }),
      groups: [...pickerGroups(lanes)],
      ...(!this.deps.runModelCommand && { readOnlyCatalog: true }),
      models: choices.map(({ id, label, group }) => ({ id, name: label, group })),
      selectedModelId: selected?.id ?? '',
      busy: this.turn !== undefined,
      turnId: this.turn?.turnId,
      ...(acceptedFollowup !== undefined ? { acceptedFollowup } : {}),
      followups: this.followups(),
    };
  }
}
