/**
 * Host side of the own chat panel. The controller handles the validated frames of the docked chat
 * view, runs each user turn through `LineageRuntime` on the `ai.models` entry the user picked, and
 * posts the turn's events to the view. It holds no model state beyond the selection and each
 * model's token margin; cross-turn memory is the session's own transcript.
 */
import { randomUUID } from 'node:crypto';
import type { ModelPickStore } from './modelPickStore';
import { CHAT_MODEL_GROUPS, NO_MODEL_MESSAGE, type ChatFollowup, type ChatModelGroup, type ChatToExtensionMsg, type ChatToWebviewMsg, type TurnEvent } from '../engine/shared/chatContract';
import { ModelPortError, type ModelPort } from '../ai/model/modelPort';
import { isClearCommand } from '../ai/agent/slashCommands';
import { expandNextQuestionSuggestions } from '../ai/prompting/followupSuggestions';
import { renderFullPlanMd, renderScopeCardMd } from '../ai/prompting/scopeSummaryRenderer';
import { expandShowGraphPreviewPrompt, NEXT_QUESTIONS_TRIGGER, SHOW_FULL_DESCRIPTION_TRIGGER } from '../ai/prompting/prompts';
import type { ProviderModelPortOptions } from '../ai/model/providerModelPort';
import type { AiTraceWriter } from '../ai/observability/aiTraceWriter';
import {
  effortLevels, isNamedEntry, parseModelEntries, signInAccountOf, thinkingLevel, type ModelEntry,
} from '../ai/providers/modelEntries';
import { createConfiguredModelPort, type ModelPortSources } from '../ai/providers/modelPortFactory';
import type { LmModelInfo } from '../ai/providers/vscodeLmTransport';
import type { LineageRuntime, LineageRuntimeRunInput } from '../ai/runtime/lineageRuntime';
import { TurnEventSink } from '../ai/runtime/turnEventSink';
import type { AiSession } from '../ai/session/session';
import { formatProviderErrorDiagnostic, sanitizeDescriptionForChat, turnStopLogFields, type TurnStop } from '../ai/support/text';
import { TokenMargin, calibrateTurnBudget } from '../ai/support/tokenBudget';
import { Logger, OUTPUT_POINTER, sanitizeForLog } from '../utils/log';
import { notifyError, notifyWarningOnce } from '../utils/notifications';
import type { SecretStore } from '../host/chatgptSignIn';
import { modelSignIn } from '../host/modelSignIn';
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
  return entry.auth === 'sign-in' && signInAccountOf(entry.provider) === 'chatgpt' ? 'chatgpt' : entry.provider;
}

/**
 * An input window as the picker writes it: thousands rounded to `K`, millions to `M` with one
 * decimal at most (921790 gives `922K`, 1000000 gives `1M`); `undefined` for a window that is not
 * positive, which is unknown.
 */
export function formatInputCapacity(tokens: number): string | undefined {
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens < 1_000) return String(Math.round(tokens));
  const thousands = Math.round(tokens / 1_000);
  return thousands < 1_000 ? `${thousands}K` : `${Number((tokens / 1_000_000).toFixed(1))}M`;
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

/** What the controller needs from the host. */
export interface ChatHostDeps {
  readonly runtime: Pick<LineageRuntime, 'run' | 'runSuggestions' | 'resumeGate'>;
  readonly getSession: () => AiSession;
  /** Current `ai.models` and SecretStorage; read afresh per use. */
  readonly modelSources: () => ModelPortSources & { readonly secrets: SecretStore };
  /**
   * The language models VS Code lists and each `vscode-lm` entry resolved to; `undefined` until
   * first loaded.
   */
  readonly lmCatalog: () => readonly LmModelInfo[] | undefined;
  /** The model the user picked, kept across sessions. */
  readonly picks: ModelPickStore;
  /** The `ai.*` numeric settings that size a turn. */
  readonly turnSettings: () => {
    readonly discoveryNodeCap: number;
    readonly discoveryTokenBudget: number;
    readonly maxRounds: number;
    readonly maxTraceColumns: number;
  };
  /**
   * Runs the host's guided model command the view asked for: Add AI Model, or the Manage AI Models
   * menu.
   */
  readonly runModelCommand: (command: Extract<ChatToExtensionMsg, { type: 'chat.modelCommand' }>['command']) => PromiseLike<unknown>;
  readonly logger: Logger;
  readonly showErrorMessage: (message: string) => unknown;
  readonly showWarningMessage: (message: string) => unknown;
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

interface ActiveTurn {
  readonly turnId: string;
  readonly abort: AbortController;
  pendingGate?: { readonly gateId: string; readonly classes: readonly string[] };
  pendingText: string;
  flushTimer?: ReturnType<typeof setTimeout>;
  finish(): void;
  readonly done: Promise<void>;
}

/** Runs chat turns for the attached view. */
export class ChatController {
  private view: ChatView | undefined;
  /** Whether the view has sent `chat.ready`; a prompt from a view that has not is rejected. */
  private ready = false;
  private turn: ActiveTurn | undefined;
  /** Each model entry's token margin, calibrated from its usage and kept for the session. */
  private readonly tokenMargins = new Map<string, TokenMargin>();

  public constructor(private readonly deps: ChatHostDeps) {}

  /**
   * Attaches the view; disposing the handle detaches it and ends the chat it showed: the turn is
   * aborted and the session reset, so a held approval proposal never outlives its card.
   */
  public attachView(view: ChatView): { dispose(): void } {
    this.view = view;
    this.ready = false;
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

  /** Re-sends the composer state after `ai.models` changed. */
  public refresh(): void {
    this.post(this.stateMsg());
  }

  /** Handles one validated frame from the view. */
  public async receive(msg: ChatToExtensionMsg): Promise<void> {
    const { logger } = this.deps;
    switch (msg.type) {
      case 'chat.ready':
        this.ready = true;
        this.post({ type: 'chat.history', messages: this.deps.getSession().getDiscoveryTranscript() });
        this.post(this.stateMsg());
        return;
      case 'chat.send':
        if (!this.ready) {
          logger.debug('[Chat] send rejected — the view has not sent ready');
        } else if (isClearCommand(msg.text)) {
          // A host command, not a prompt: the same path as the New chat button, even mid-turn.
          await this.newChat();
        } else if (this.turn) {
          logger.debug('[Chat] send rejected — a turn is already running');
        } else {
          void this.runTurn({ prompt: msg.text });
        }
        return;
      case 'chat.followup': {
        const offer = this.ready && !this.turn && runTraceRequest(this.deps.getSession(), msg.offerId);
        if (offer) void this.runTurn(offer.request, offer.text);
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
        this.post(this.stateMsg());
        return;
      case 'chat.selectModel':
        if (!this.choices().some((candidate) => candidate.id === msg.modelId)) {
          logger.debug(`[Chat] model selection rejected — unknown entry ${msg.modelId}`);
          return;
        }
        this.deps.picks.selectModel(msg.modelId);
        this.post(this.stateMsg());
        return;
    }
  }

  private decideGate(msg: Extract<ChatToExtensionMsg, { type: 'chat.gate' }>): void {
    const turn = this.turn;
    const pending = turn?.pendingGate;
    if (turn?.turnId !== msg.turnId || pending?.gateId !== msg.gateId) {
      this.deps.logger.debug(`[Chat] gate decision rejected — turn=${msg.turnId} gate=${msg.gateId} is not pending`);
      return;
    }
    turn.pendingGate = undefined;
    const decision = msg.decision === 'approve'
      ? { kind: 'approve' as const, classes: [...pending.classes] }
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

  /**
   * Aborts a running turn, waits for it to end, then starts a fresh session (memory, state machine,
   * gate, results, transcript).
   */
  private async resetSession(): Promise<void> {
    if (this.turn) {
      this.turn.abort.abort();
      await this.turn.done;
    }
    this.deps.getSession().beginChatSession();
  }

  private async newChat(): Promise<void> {
    await this.resetSession();
    this.post({ type: 'chat.history', messages: [] });
    this.post(this.stateMsg());
  }

  private async runTurn(request: Omit<LineageRuntimeRunInput['request'], 'id'>, acceptedFollowup?: string): Promise<void> {
    const { logger, getSession } = this.deps;
    const requestId = randomUUID();
    const turnId = `${getSession().id}:${requestId}`;
    const turnLogger = logger.forTurn(turnId, requestId);
    let finish!: () => void;
    const turn: ActiveTurn = {
      turnId,
      abort: new AbortController(),
      pendingText: '',
      finish: () => finish(),
      done: new Promise<void>((resolve) => { finish = resolve; }),
    };
    this.turn = turn;
    this.post(this.stateMsg(acceptedFollowup));
    const sink = new TurnEventSink((event) => this.onEvent(turn, event));
    const entry = this.selectedChoice();
    const session = getSession();
    const trigger = normalizeTrigger(request.prompt);
    let failure: unknown;
    let stop: TurnStop | undefined;
    // The message the chat shows for the failed turn, for the error line.
    let shown: string | undefined;
    try {
      if (trigger === normalizeTrigger(SHOW_FULL_DESCRIPTION_TRIGGER)) {
        sink.stream(session.lastPresentResultDescription
          ? sanitizeDescriptionForChat(session.lastPresentResultDescription)
          : '_No AI preview description is currently cached for this session._');
        sink.result('ok');
        return;
      }
      if (!entry) throw new ModelPortError('invalid_request', NO_MODEL_MESSAGE);
      turnLogger.debug(`[Chat] turn model=${entry.id}${entry.effort !== undefined ? ` effort=${entry.effort}` : ''}`);
      const trace = this.deps.traceWriter?.isEnabled() ? this.deps.traceWriter : undefined;
      const port = await (this.deps.createPort ?? createConfiguredModelPort)(this.portSources(entry), {
        entryId: entry.id,
        requestId,
        debugLog: (message) => turnLogger.debug(message),
        errorLog: (message) => turnLogger.error(message, undefined),
        wireLog: trace && ((record) => { void trace.write(record).catch(() => {}); }),
        traceVerbose: trace?.isVerbose(),
        budget: calibrateTurnBudget(entry.maxInputTokens, { ...this.deps.turnSettings(), tokenMargin: this.tokenMargin(entry.id) }),
      });
      // Next questions read compact facts on the tool-free suggestion path.
      const suggestions = trigger === normalizeTrigger(NEXT_QUESTIONS_TRIGGER) && session.phase.kind === 'completed';
      const result = await (suggestions ? this.deps.runtime.runSuggestions : this.deps.runtime.run).call(this.deps.runtime, {
        model: port,
        request: { id: requestId, ...request, prompt: suggestions ? expandNextQuestionSuggestions(session) : expandShowGraphPreviewPrompt(request.prompt, session) },
        sink,
        signal: turn.abort.signal,
      });
      turnLogger.info(`[${getSession().id}] chat turn terminal status=${result.outcome} modelCalls=${result.modelCalls}`);
      // The runtime ends a failed turn by its result, not by a throw; the stop it reports is the
      // failure to log.
      stop = result.outcome === 'error' ? result.failure.turnStop : undefined;
      shown = result.outcome === 'error' ? result.failure.message : undefined;
    } catch (error) {
      failure = error;
      shown = error instanceof ModelPortError ? error.message : 'The assistant could not complete the request.';
      sink.fail(shown);
    } finally {
      this.flushText(turn);
      if (sink.terminalStatus === 'error') {
        // The error line stands alone in the Output channel: the stop's fields (source, code,
        // phase, tool, field paths, the redacted external message of a provider or network stop)
        // and the model entry. The message the chat shows can name catalog objects, so it and the
        // sanitized cause chain go to debug; a provider's own failure line comes from the port.
        notifyError(
          turnLogger,
          `Chat turn failed${stop ? ` ${turnStopLogFields(stop)}` : ''}${entry ? ` model=${entry.id}` : ''}`,
          `Data Lineage: the assistant could not finish — ${OUTPUT_POINTER}.`,
          failure,
          undefined,
          this.deps.showErrorMessage,
        );
        if (shown) turnLogger.debug(`Chat turn failed — userMessage="${sanitizeForLog(shown)}"`);
        if (stop?.diagnostic) turnLogger.debug(`Chat turn failed — ${formatProviderErrorDiagnostic(stop.diagnostic)}`);
      }
      this.turn = undefined;
      this.post(this.stateMsg());
      turn.finish();
    }
  }

  private onEvent(turn: ActiveTurn, event: TurnEvent): void {
    if (event.type === 'text') {
      turn.pendingText += event.delta;
      turn.flushTimer ??= setTimeout(() => this.flushText(turn), TEXT_BATCH_MS);
      return;
    }
    this.flushText(turn);
    if (event.type === 'gate') {
      turn.pendingGate = { gateId: event.gateId, classes: event.classes ?? [] };
      const session = this.deps.getSession();
      // A finished analysis is replaced when the user approves a new one.
      const replacesAnalysis = session.resultGraph != null;
      // The card and full plan come from the held proposal, not the model-facing `summary`.
      const proposal = session.pendingExploration;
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
    if (event.type === 'terminal') turn.pendingGate = undefined;
    this.post({ type: 'chat.event', turnId: turn.turnId, event });
  }

  private flushText(turn: ActiveTurn): void {
    clearTimeout(turn.flushTimer);
    turn.flushTimer = undefined;
    if (turn.pendingText === '') return;
    const delta = turn.pendingText;
    turn.pendingText = '';
    this.post({ type: 'chat.event', turnId: turn.turnId, event: { type: 'text', delta } });
  }

  private post(msg: ChatToWebviewMsg): void {
    this.view?.post(msg);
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
    const catalog = mode === 'api-key' ? undefined : this.deps.lmCatalog();
    if (invalid.length > 0) {
      notifyWarningOnce(
        this.deps.logger,
        'Chat model entries',
        `Data Lineage: ai.models entry ${invalid.map((entry) => `"${entry.name}"`).join(', ')} is invalid and is not offered.`,
        undefined,
        this.deps.showWarningMessage,
      );
    }
    // `shown` is the level the picker text names; `tag` tells a same-named model apart (`Name [tag]`).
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
          // A generic entry carries its level in `requestBody`; a named provider's is switched here.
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

  /**
   * The model the next turn runs on: the saved pick while it is offered, else the first entry of
   * the displayed list. A saved pick that is no longer offered is deleted first; a saved live
   * model stays while the catalog has not loaded.
   */
  private selectedChoice(choices: readonly ModelChoice[] = this.choices()): ModelChoice | undefined {
    const { picks, lmCatalog, modelSources } = this.deps;
    picks.prune(choices, lmCatalog() === undefined && modelSources().provider === 'vscode-lm');
    return choices.find((choice) => choice.id === picks.get().model) ?? choices[0];
  }

  /** The sources of a turn on `choice`: entries and keys, the sign-in token and the level. */
  private portSources(choice: ModelChoice): ModelPortSources {
    const sources = this.deps.modelSources();
    const signIn = modelSignIn(sources.secrets, this.deps.logger);
    return { ...sources, token: (entry) => signIn.token(entry), effort: () => choice.effort };
  }

  /** The token margin of model entry `id`, created at the start value on its first turn. */
  private tokenMargin(id: string): TokenMargin {
    let margin = this.tokenMargins.get(id);
    if (!margin) this.tokenMargins.set(id, margin = new TokenMargin());
    return margin;
  }

  /** The follow-up buttons for the session as it stands; none while a turn runs. */
  private followups(): ChatFollowup[] {
    return this.turn ? [] : followupButtons(this.deps.getSession());
  }

  private stateMsg(acceptedFollowup?: string): ChatToWebviewMsg {
    const choices = this.choices();
    const selected = this.selectedChoice(choices);
    return {
      type: 'chat.state',
      provider: this.deps.modelSources().provider,
      models: choices.map(({ id, label, group, efforts, effort }) => ({ id, name: label, group, ...(efforts ? { efforts: [...efforts], ...(effort !== undefined ? { effort } : {}) } : {}) })),
      selectedModelId: selected?.id ?? '',
      busy: this.turn !== undefined,
      turnId: this.turn?.turnId,
      ...(acceptedFollowup !== undefined ? { acceptedFollowup } : {}),
      followups: this.followups(),
    };
  }
}
