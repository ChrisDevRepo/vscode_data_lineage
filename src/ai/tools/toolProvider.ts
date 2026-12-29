/**
 * Canonical AI tool registry and handlers: the Zod boundary between untrusted LM tool input and
 * the engine. Read-only tools wrap functions in [`tools.ts`](./tools.ts); mutating tools live in
 * `handlers/`. This module owns their shared services, registry binding, cancellation and effect
 * serialization.
 */
import type Graph from 'graphology';
import { type AiSession } from '../session/session';
import { Logger, trunc, sanitizeForLog, LOG_TRUNC_JSON, LOG_TRUNC_REJECTION, type LogChannel } from '../../utils/log';
import {
  getContext, searchObjects, getObjectDetail,
  runAnalysis, searchDdl, getScopeBundle,
  getNeighborColumns, getPath, getGraphPreviewScope, edgesAmong,
} from '../tools/tools';
import {
  parseToolInput,
  GetScopeBundleModelSchema,
  GetNeighborColumnsInputSchema,
  SearchObjectsInputSchema,
  GetObjectDetailInputSchema,
  DetectGraphPatternsInputSchema,
  SearchDdlInputSchema,
  GetContextInputSchema,
  GetScreenStateInputSchema,
  GetPathInputSchema,
  CreateGraphPreviewInputSchema,
} from '../tools/toolSchemas';
import type { DatabaseModel, ExtensionConfig } from '../../engine/types';
import { countShownNodes } from '../../engine/shared/modelFilters';
import { getAllowedLmToolNames, type LmStage } from '../tools/toolPolicy';
import type { z } from 'zod';
import { filterRegistry, ToolRegistry, toolResult, type IToolRegistry, type ToolCallContext, type ToolResult } from '../tools/registry';
import { TOOL_DEFS, type ToolName } from '../tools/toolDefs';
import { isConsentGateRejection, makeRejection, NoProjectLoadedError } from '../support/toolErrorEnvelope';
import { type TurnTokenBudget } from '../support/tokenBudget';
import { buildLiveRun, type StoredRunReader } from '../session/runStore';
import { appliedBookmarkNodeIds, presentRunRecall, presentScreenState } from './screenStatePresenter';
import { logNormalizations, normalizeNodeIds } from '../support/inputNormalization';
import type { AiViewPreviewMessage, ToolServices } from './handlers/toolServices';
import { getModelNodeMap } from '../support/graphUtils';
import type { PreviewDelivery } from '../support/chatAnswer';
import { executeStartExploration, handOffToEntry } from './handlers/startExploration';
import { executePruneCurrent, executeSubmitFindings } from './handlers/submitFindings';
import { executePresentResult } from './handlers/presentResult';
import { buildPreviewMetadata, cappedAcceptedIds, orderAndAssemble } from './presentResult';
import type { ModelPort } from '../model/modelPort';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { HAS_ADJACENT_SEARCH_WORKER } from '../support/searchWorker';

/** The active result panel as the host hands it over: reveal it, send it one validated preview. */
interface ResultPanel {
  reveal(): void;
  /** Resolves true only after a confirmed render. */
  send(message: AiViewPreviewMessage, logger: Logger, signal?: AbortSignal): PromiseLike<boolean>;
}
/** The sidebar's analysis thresholds and the `dataLineageViz.maxNodes` bound. */
export type AnalysisHostConfig = Pick<ExtensionConfig, 'analysis' | 'maxNodes'>;

/**
 * Retry-messaging group for a rejection code, shared by the `[Reject]` debug line and the
 * chat-facing retry line in `graph.ts` so they cannot disagree. No "scope limit" group: a budget
 * refusal is a control outcome, except a follow-up's, which counts as a `correction`.
 */
export type RejectionChatGroup = 'column_mapping' | 'source_selection' | 'answer_format' | 'backend_fault' | 'correction';

/**
 * Explicit membership for the non-fallback groups. Unlisted codes resolve to `correction`, so an
 * unmapped code never reaches the user as a raw machine string. Session/state codes, transport
 * artifacts, budget guards and control-flow markers are absent on purpose: they say nothing about
 * the model's accuracy.
 *
 * - `column_mapping`: the CT column-recording guards.
 * - `source_selection`: routing and prune-topology guards.
 * - `answer_format`: structural/schema violations of the tool envelope.
 * - `backend_fault`: a backend state or exception no model reply can correct; the run ends on it.
 */
const REJECTION_GROUPS: Readonly<Record<string, Exclude<RejectionChatGroup, 'correction'>>> = {
  [REJECTION_CODES.outColNotTracked]: 'column_mapping',
  [REJECTION_CODES.outColNotOnNode]: 'column_mapping',
  [REJECTION_CODES.contributorColNotOnSource]: 'column_mapping',
  [REJECTION_CODES.writesToNamesReader]: 'column_mapping',
  [REJECTION_CODES.prunedContributor]: 'column_mapping',
  [REJECTION_CODES.routeValidationFailed]: 'source_selection',
  [REJECTION_CODES.validation]: 'answer_format',
  [REJECTION_CODES.evidenceIdUnknown]: 'answer_format',
  [REJECTION_CODES.sectionTextRequired]: 'answer_format',
  [REJECTION_CODES.invalidInput]: 'answer_format',
  [REJECTION_CODES.ctFieldForbiddenInBb]: 'answer_format',
  [REJECTION_CODES.missingField]: 'answer_format',
  [REJECTION_CODES.emptyStructuredOutput]: 'answer_format',
  [REJECTION_CODES.missingRequiredToolCall]: 'answer_format',
  [REJECTION_CODES.toolCallNotation]: 'answer_format',
  [REJECTION_CODES.engineCrash]: 'backend_fault',
  [REJECTION_CODES.invalidStatus]: 'backend_fault',
  [REJECTION_CODES.noActiveSession]: 'backend_fault',
  [REJECTION_CODES.toolExecutionError]: 'backend_fault',
};

/** Maps a rejection code to its retry group (default `correction`); {@link REJECTION_GROUPS}. */
export function classifyRejectionCode(code: string): RejectionChatGroup {
  return REJECTION_GROUPS[code] ?? 'correction';
}

/**
 * Binds read-tool handlers and supplies shared services to mutating tools via {@link ToolServices}.
 */
class ToolHandler implements ToolServices {
  public readonly logger: Logger;

  constructor(
    public readonly getSession: () => AiSession,
    outputChannel: LogChannel,
    private readonly getPanel: () => ResultPanel | undefined,
    private readonly analysisConfig: () => AnalysisHostConfig,
    public readonly getStoredRun: StoredRunReader | undefined,
    public readonly textModel: Pick<ModelPort, 'completeText'> | undefined,
    public readonly signal: AbortSignal | undefined,
    public readonly budget: TurnTokenBudget,
    private readonly authorName: string,
    turn?: { readonly turnId: string; readonly requestId: string },
  ) {
    const logger = Logger.create(outputChannel, 'AI');
    this.logger = turn ? logger.forTurn(turn.turnId, turn.requestId) : logger;
  }

  /**
   * Reveals the panel and posts one preview: `no_panel`, `delivered` or `post_failed` (no
   * confirmed render). A transport throw propagates. A schema drop is only logged; the AI host's
   * failed-render notice is the one user-visible notice.
   */
  public async deliverPreview(message: AiViewPreviewMessage): Promise<PreviewDelivery> {
    const panel = this.getPanel();
    if (!panel) return 'no_panel';
    panel.reveal();
    return (await panel.send(message, this.logger, this.signal)) ? 'delivered' : 'post_failed';
  }

  public requireModel(): DatabaseModel {
    const m = this.getSession().model;
    if (!m) throw new NoProjectLoadedError();
    return m;
  }

  public requireGraph(): Graph {
    const g = this.getSession().graph;
    if (!g) throw new NoProjectLoadedError();
    return g;
  }

  public logAndReturn(toolName: ToolName, data: object, input?: unknown): ToolResult {
    const sess = this.getSession();
    const result = toolResult(data);
    const { text: json, rejection } = result;
    const chars = json.length;
    const preview = trunc(sanitizeForLog(json), LOG_TRUNC_JSON);

    if (input !== undefined) {
      const inputJson = trunc(sanitizeForLog(JSON.stringify(input)), LOG_TRUNC_JSON);
      this.logger.debug(`Invoking ${toolName} — input: ${inputJson}`);
    }

    // The hop log is the chat turn's record.
    sess.hopLog.push({ tool: toolName, input: input, output: data, timestamp: new Date().toISOString() });
    if (rejection) {
      const hintPart = rejection.hint ? ` hint=${trunc(sanitizeForLog(rejection.hint), LOG_TRUNC_REJECTION)}` : '';
      const paths = rejection.issuePaths ?? [];
      const pathPart = paths.length > 0 ? ` issuePaths=${paths.join(',')}` : '';
      const isGate = isConsentGateRejection(rejection.code);
      const label = isGate ? '[Gate]' : '[Reject]';
      const groupPart = isGate ? '' : ` group=${classifyRejectionCode(rejection.code)}`;
      const reasonPart = ` reason=${sanitizeForLog(rejection.reason)}`;
      this.logger.debug(`${label} tool=${toolName}${groupPart} code=${rejection.code}${reasonPart}${hintPart}${pathPart}`);
    } else {
      this.logger.debug(`${toolName} → ${chars} chars: ${preview}`);
    }
    return result;
  }

  /** The {@link LmStage} of the model call in flight (never inferred from the phase). */
  private deriveLmStage(sess: AiSession): LmStage {
    if (!sess.activeLmStage) throw new Error('Tool called outside a model-call stage');
    return sess.activeLmStage;
  }

  public getContext(input: unknown) {
    const parsed = parseToolInput(GetContextInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_get_context', parsed.error, input);
    const sess = this.getSession();
    const ctx = getContext(this.requireModel(), sess.filter, sess.projectName, appliedBookmarkNodeIds(sess.uiState));
    return this.logAndReturn('lineage_get_context', ctx, input);
  }

  public getScreenState(input: unknown) {
    const parsed = parseToolInput(GetScreenStateInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_get_screen_state', parsed.error, input);
    const sess = this.getSession();
    const model = this.requireModel();
    const getDdl = (id: string) => sess.columnStore.getDdl(id);
    const liveRun = sess.phase.kind === 'completed'
      ? buildLiveRun(sess.presentationArtifact)
      : undefined;
    const previewIds = sess.resultGraph?.nodeIds;
    const { target, ids } = parsed.data;
    if (target !== 'screen') {
      const nodeMap = getModelNodeMap(model);
      return this.logAndReturn('lineage_get_screen_state', presentRunRecall({
        uiState: sess.uiState,
        getStoredRun: this.getStoredRun,
        liveRun,
        previewIds,
        target,
        ids,
        getDdl,
        isInModel: id => nodeMap.has(id),
        onIdNormalized: (raw, canonical) => this.logger.debug(`get_screen_state id resolved raw=${sanitizeForLog(raw)} resolved=${sanitizeForLog(canonical)}`),
        hasPendingProposal: sess.pendingExploration !== null,
      }), input);
    }
    const bookmarkIds = appliedBookmarkNodeIds(sess.uiState);
    const screen = presentScreenState({
      uiState: sess.uiState,
      renderState: sess.renderState,
      graphMode: sess.graphMode,
      visibleNodes: countShownNodes(model, sess.filter, bookmarkIds),
      bookmarkEdges: bookmarkIds && edgesAmong(model, bookmarkIds),
      totalNodes: model.nodes.length,
      getStoredRun: this.getStoredRun,
      liveRun,
      previewIds,
      getDdl,
      pending: sess.pendingExploration?.summary,
    });
    return this.logAndReturn('lineage_get_screen_state', screen, input);
  }

  public searchObjects(input: unknown, registry: IToolRegistry) {
    const parsed = parseToolInput(SearchObjectsInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_search_objects', parsed.error, input);
    const { query, schemas } = parsed.data;
    const allowed = getAllowedLmToolNames(this.deriveLmStage(this.getSession()));
    const offered = filterRegistry(registry, allowed);
    return this.logAndReturn('lineage_search_objects', searchObjects(this.requireModel(), offered, query, schemas, this.getSession().filter, msg => this.logger.debug(msg)), input);
  }

  public getPath(input: unknown) {
    const parsed = parseToolInput(GetPathInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_get_path', parsed.error, input);
    return this.logAndReturn('lineage_get_path', getPath(this.requireModel(), this.getSession().filter, parsed.data), input);
  }

  /** Shows the validated scope as the AI graph preview in the graph view. */
  public async createGraphPreview(input: unknown) {
    const parsed = parseToolInput(CreateGraphPreviewInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_create_graph_preview', parsed.error, input);
    const model = this.requireModel();
    const scope = getGraphPreviewScope(model, this.getSession().filter, parsed.data);
    if (!('nodeIds' in scope)) return this.logAndReturn('lineage_create_graph_preview', scope, input);
    const { name, summary, layout_direction } = parsed.data;
    const { highlight_groups, sections, notes } = scope.view;
    const { badges, description } = orderAndAssemble(sections, {
      nodeMap: getModelNodeMap(model),
      getDdl: id => this.getSession().columnStore.getDdl(id),
    });
    const delivery = await this.deliverPreview({
      type: 'ai-view-preview',
      name,
      nodeIds: scope.nodeIds,
      // The view metadata leaves out what the preview does not set (a null summary or layout).
      aiMetadata: buildPreviewMetadata(
        { summary: summary ?? undefined, description, layout_direction: layout_direction ?? undefined, highlight_groups, badges, notes: notes.map(n => ({ nodeId: n.node_id, text: n.caption })) },
        { modelName: this.authorName },
      ),
    });
    if (delivery === 'no_panel') throw new NoProjectLoadedError();
    if (delivery === 'post_failed') {
      this.logger.warn('AI preview post failed');
      return this.logAndReturn('lineage_create_graph_preview', makeRejection({ fault: { code: REJECTION_CODES.toolExecutionError, variant: 'preview_refused' } }), input);
    }
    return this.logAndReturn('lineage_create_graph_preview', { name, nodes: scope.nodes, edges: scope.edges }, input);
  }

  /**
   * Stores a walked scope (`origin`, `nodes`, `edges`) as the turn's discovery scope, in the
   * discover stage only.
   */
  private storeScopeWhenDiscovering(
    sess: AiSession,
    scope: { origin: string; nodes: ReadonlyArray<{ id: string }>; edges: Array<[string, string, string]> },
  ): void {
    if (this.deriveLmStage(sess).kind !== 'discover') return;
    sess.storeDiscoveryScope({ roundId: sess.currentRoundId, origin: scope.origin, nodeIds: scope.nodes.map(node => node.id), edges: scope.edges });
  }

  public getScopeBundle(input: unknown): ToolResult {
    const parsed = parseToolInput(GetScopeBundleModelSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_get_scope_bundle', parsed.error, input);
    const sess = this.getSession();
    // Neither a follow-up nor a held card can open an exploration from a lookup.
    const answerOnly = this.deriveLmStage(sess).kind === 'completed' ? 'follow_up' : sess.phase.kind === 'awaiting_gate' && 'card_open';
    const bundle = getScopeBundle(this.requireModel(), this.requireGraph(), sess.filter, parsed.data, this.budget, answerOnly, sess.columnStore, msg => this.logger.debug(msg));
    if ('nodes' in bundle) this.storeScopeWhenDiscovering(sess, bundle);
    const result = this.logAndReturn('lineage_get_scope_bundle', bundle, input);
    // Over-budget scope is too large inline: a discovery turn walks it hop by hop instead.
    return !answerOnly && result.rejection?.code === REJECTION_CODES.overDiscoveryBudget ? { ...result, control: { kind: 'reroute' } } : result;
  }

  public startExploration(input: unknown, servedSchema: z.ZodType, binding: ToolCallContext['ctStartBinding']) {
    return this.deriveLmStage(this.getSession()).kind === 'completed'
      ? handOffToEntry(input, this, servedSchema)
      : executeStartExploration(input, this, servedSchema, binding);
  }

  public submitFindings(input: unknown, servedSchema: z.ZodType) {
    return executeSubmitFindings(input, this, servedSchema);
  }

  public presentResult(input: unknown) {
    return executePresentResult(input, this);
  }

  public getObjectDetail(input: unknown) {
    const sess = this.getSession();
    const parsed = parseToolInput(GetObjectDetailInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_get_object_detail', parsed.error, input);
    const { id } = parsed.data;
    return this.logAndReturn('lineage_get_object_detail', getObjectDetail(this.requireModel(), id, sess.columnStore, msg => this.logger.debug(msg)), input);
  }

  public runAnalysis(input: unknown) {
    const parsed = parseToolInput(DetectGraphPatternsInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_detect_graph_patterns', parsed.error, input);
    const { analysis, maxNodes } = this.analysisConfig();
    return this.logAndReturn('lineage_detect_graph_patterns', runAnalysis(this.requireModel(), this.getSession().filter, parsed.data.type, analysis, maxNodes), input);
  }

  public async searchDdl(input: unknown, workerUrl?: URL) {
    const parsed = parseToolInput(SearchDdlInputSchema, input);
    if (!parsed.ok) return this.logAndReturn('lineage_search_ddl', parsed.error, input);
    return this.logAndReturn('lineage_search_ddl', await searchDdl(this.requireModel(), parsed.data.query, this.getSession().columnStore, msg => this.logger.debug(msg), this.signal, workerUrl), input);
  }

  /**
   * Pruning-verification affordance: columns and FKs (no DDL) for direct in-scope neighbors of the
   * focus. `NavigationEngine.validateNeighborIds` enforces scope, so this is no backdoor for
   * out-of-scope exploration.
   */
  public getNeighborColumns(input: unknown) {
    const sess = this.getSession();
    const engine = sess.stateMachine;
    if (!engine) {
      return this.logAndReturn('lineage_get_neighbor_columns', makeRejection({ fault: { code: REJECTION_CODES.noActiveSession } }), input);
    }

    const parsed = parseToolInput(GetNeighborColumnsInputSchema, input);
    // Accepted ids ride the rejection as check facts, owned by `engine.scopeNeighborIds`.
    const acceptedIds = (path: string) => {
      const { ids: neighbors, omitted } = cappedAcceptedIds(engine.scopeNeighborIds());
      return neighbors.length > 0 ? { path, accepts: neighbors, ...(omitted > 0 ? { omitted } : {}) } : undefined;
    };
    if (!parsed.ok) {
      // The call never reaches the id check, so the type fault carries the ids for its example.
      const check = acceptedIds('ids.0');
      return this.logAndReturn('lineage_get_neighbor_columns', check ? { ...parsed.error, detail: { checks: [check] } } : parsed.error, input);
    }

    const model = this.requireModel();
    const nodeMap = getModelNodeMap(model);
    const { input: { ids }, normalizations } = normalizeNodeIds(parsed.data, ['ids.*'], nodeMap, model.identifierCaseSensitive);
    logNormalizations(this.logger, 'get_neighbor_columns', normalizations);
    const invalidIds = engine.validateNeighborIds(ids);
    if (invalidIds.length > 0) {
      const invalidSet = new Set(invalidIds);
      const invalidAt = ids.flatMap((id, index) => (invalidSet.has(id) ? [index] : []));
      return this.logAndReturn('lineage_get_neighbor_columns', makeRejection({
        code: REJECTION_CODES.outOfScopeOrNotNeighbor,
        faults: invalidAt.map(index => ({ code: REJECTION_CODES.outOfScopeOrNotNeighbor, path: ['ids', index], typed: false })),
        detail: { invalid_ids: invalidIds },
        checks: [acceptedIds(`ids.${invalidAt[0]}`)].flatMap(check => check ?? []),
      }), input);
    }

    return this.logAndReturn('lineage_get_neighbor_columns', getNeighborColumns(model, ids, sess.columnStore), input);
  }

}

type ToolExecutor = (input: unknown, context?: ToolCallContext) => ToolResult | Promise<ToolResult>;

/**
 * The schema the model was served for a call of `name`; a dispatch without one is a runtime
 * wiring fault.
 */
function requireServedSchema(name: ToolName, context?: ToolCallContext): z.ZodType {
  if (!context?.servedSchema) throw new Error(`${name} dispatched without the schema served for the call`);
  return context.servedSchema;
}

/**
 * Builds the shared {@link ToolRegistry}, the single dispatch surface (`invoke`) for names,
 * handlers, ordering and labels.
 *
 * @param getPanel - Accessor for the active webview panel (`present_result` posts to it).
 * @param host - `model` supplies the text completion for the discovery-handoff memo; `signal`
 *   cancels dispatch; `authorName` is the display name the graph preview credits; `turn` stamps
 *   every log line with the turn's ids. `isolatedDdlSearch` is a trusted module worker URL
 *   (browsers, or `scripts/build-search-worker.mjs` in single-file Node builds); omitting it uses
 *   the adjacent Node worker or disables browser search, and `false` disables the tool.
 */
export function buildAiToolRegistry(
  getSession: () => AiSession,
  outputChannel: LogChannel,
  getPanel: () => ResultPanel | undefined,
  host: { readonly isolatedDdlSearch?: URL | false; getStoredRun?: StoredRunReader; model?: Pick<ModelPort, 'completeText'>; signal?: AbortSignal; budget: TurnTokenBudget; analysisConfig: () => AnalysisHostConfig; authorName: string; turn?: { readonly turnId: string; readonly requestId: string } },
): ToolRegistry {
  const handler = new ToolHandler(getSession, outputChannel, getPanel, host.analysisConfig, host.getStoredRun, host.model, host.signal, host.budget, host.authorName, host.turn);

  const registry = new ToolRegistry();
  const worker = host.isolatedDdlSearch ?? (HAS_ADJACENT_SEARCH_WORKER ? undefined : false);
  const dispatch = {
    lineage_get_context: (input) => handler.getContext(input),
    lineage_get_screen_state: (input) => handler.getScreenState(input),
    lineage_search_objects: (input) => handler.searchObjects(input, registry),
    lineage_get_scope_bundle: (input) => handler.getScopeBundle(input),
    lineage_start_exploration: (input, context) => handler.startExploration(input, requireServedSchema('lineage_start_exploration', context), context?.ctStartBinding),
    lineage_submit_findings: (input, context) => handler.submitFindings(input, requireServedSchema('lineage_submit_findings', context)),
    lineage_prune_current: (input) => executePruneCurrent(input, handler),
    lineage_present_result: (input) => handler.presentResult(input),
    lineage_get_object_detail: (input) => handler.getObjectDetail(input),
    lineage_detect_graph_patterns: (input) => handler.runAnalysis(input),
    lineage_search_ddl: worker === false ? undefined : (input) => handler.searchDdl(input, worker),
    lineage_get_neighbor_columns: (input) => handler.getNeighborColumns(input),
    lineage_get_path: (input) => handler.getPath(input),
    lineage_create_graph_preview: (input) => handler.createGraphPreview(input),
  } satisfies Record<ToolName, ToolExecutor | undefined>;

  let effectQueue: Promise<void> = Promise.resolve();
  for (const def of TOOL_DEFS) {
    const execute = dispatch[def.name];
    if (!execute) continue;
    registry.register({
      ...def,
      execute: async (input: unknown, context?: ToolCallContext) => {
        const invoke = async (): Promise<ToolResult> => {
          host.signal?.throwIfAborted();
          const result = await execute(input, context);
          host.signal?.throwIfAborted();
          return result;
        };
        if (def.effect === 'read') return invoke();

        let release!: () => void;
        const previous = effectQueue;
        effectQueue = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        try {
          return await invoke();
        } finally {
          release();
        }
      },
    });
  }
  return registry;
}
