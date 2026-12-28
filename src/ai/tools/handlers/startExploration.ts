/**
 * Executes the approval-gated `lineage_start_exploration` lifecycle. Proposal validation and
 * preview construction stay local; cancellation and effect serialization stay in the registry
 * wrapper.
 */
import type { z } from 'zod';
import { NavigationEngine } from '../../sm/smBase';
import { sameExplorationProposal } from '../../session/session';
import { DEFAULT_EXPLORATION_QUESTION, type DepthIntent } from '../../sm/smTypes';
import { depthSidesDiffer, directionFromDepth, type DepthSideValue } from '../../../engine/shared/explorationDepthContract';
import { sanitizeForLog, trunc } from '../../../utils/log';
import { schemaKey } from '../../../utils/sql';
import { parseToolInput, WHOLE_CHAIN_DEPTH, type StartExplorationFreshProviderInputSchema, type StartExplorationHandoffProviderInputSchema, type StartExplorationRefineProviderInputSchema } from '../toolSchemas';
import { PendingGateSchema } from '../../session/sessionPhase';
import { renderScopeSummaryMd } from '../../prompting/scopeSummaryRenderer';
import { redactMissionBriefForLog } from '../../support/missionBriefDiagnostics';
import {
  evaluateBbTargetColumnsRule,
  evaluateAlreadyStartedRule,
  evaluateParallelStartRule,
  resolveCanonicalQuestion,
} from '../../interaction/rules/startExplorationRules';
import { bindCtStartClaim, currentCtStartBinding, resolveCtExplicitOrigin, type CtStartBinding } from '../../interaction/rules/ctStartBinding';
import { resolveModelNodeId } from '../../../engine/shared/nodeIdResolution';
import type { ToolResult } from '../registry';
import type { ToolServices } from './toolServices';
import { getModelNodeMap } from '../../support/graphUtils';
import { composeDiscoverySummaryText } from './discoverySummary';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { checkScopeAdmission } from '../../support/tokenBudget';
import { makeRejection, CT_START_CLARIFICATION } from '../../support/toolErrorEnvelope';

/** The one place the model's whole-chain level count becomes the engine's `'all'`. */
const engineLevels = (levels: number | 'all'): number | 'all' => (levels === WHOLE_CHAIN_DEPTH ? 'all' : levels);

/**
 * A completed follow-up's `lineage_start_exploration`: it opens no gate. The call hands its origin
 * and goal to `sm_entry`, which writes the full proposal, so the user meets the one normal
 * approval card.
 */
export function handOffToEntry(input: unknown, s: ToolServices, servedSchema: z.ZodType): ToolResult {
  const loggedInput = redactMissionBriefForLog(input);
  const parsed = parseToolInput(servedSchema, input);
  if (!parsed.ok) return s.logAndReturn('lineage_start_exploration', parsed.error, loggedInput);
  const { origin, mission_brief: missionBrief, startObjectSpans } = parsed.data as z.output<typeof StartExplorationHandoffProviderInputSchema>;
  s.logger.debug(`[Follow-up] new trace handed to entry origin=${sanitizeForLog(origin)}`);
  const result = s.logAndReturn('lineage_start_exploration', { handed_off: true }, loggedInput);
  return { ...result, control: { kind: 'reroute', entry: { origin, missionBrief, startObjectSpans } } };
}

/**
 * Validates an exploration proposal, then opens its approval gate or resumes an approved one.
 *
 * @param servedSchema - The schema the model was served for this call (fresh or refine); the
 *   input is parsed against it and a rejection names its fields.
 */
export async function executeStartExploration(input: unknown, s: ToolServices, servedSchema: z.ZodType, binding?: CtStartBinding): Promise<ToolResult> {
  const loggedInput = redactMissionBriefForLog(input);
  const sess = s.getSession();
  const m = s.requireModel();
  const identifierKey = (value: string): string => schemaKey(value, m.identifierCaseSensitive);
  const g = s.requireGraph();

  // Stop retains accepted findings on the engine, but idle sessions can begin a new walk.
  const prior = sess.stateMachine;
  const preCheckLive = sess.phase.kind !== 'idle' && !!prior && prior.status !== 'complete';
  const isRefining = sess.pendingExploration !== null
    && sess.phase.kind === 'awaiting_gate';
  const alreadyStarted = evaluateAlreadyStartedRule(preCheckLive, isRefining);
  if (alreadyStarted) {
    return s.logAndReturn('lineage_start_exploration', alreadyStarted, loggedInput);
  }

  const parsed = parseToolInput(servedSchema, input);
  if (!parsed.ok) return s.logAndReturn('lineage_start_exploration', parsed.error, loggedInput);
  // The served schema is the fresh or the refine one; a refine call alone carries its revision.
  const data = parsed.data as z.output<typeof StartExplorationFreshProviderInputSchema> | z.output<typeof StartExplorationRefineProviderInputSchema>;
  const isRefineCall = 'proposalRevision' in data;
  if (data.mission_brief) {
    s.logger.debug(`[Mission] provenance=tool_payload len=${data.mission_brief.length}`);
  }

  const revision = sess.pendingExploration?.revision;
  if (isRefining && (!isRefineCall || data.proposalRevision !== revision)) {
    return s.logAndReturn('lineage_start_exploration', makeRejection({
      fault: { code: REJECTION_CODES.staleProposalRevision, variant: 'stale', path: ['proposalRevision'], facts: { revision }, typed: false },
      reasonGroup: 'plain',
    }), loggedInput);
  }

  const parallelViolation = evaluateParallelStartRule(sess.startExplorationRoundId, sess.currentRoundId);
  if (parallelViolation && !isRefining) {
    return s.logAndReturn('lineage_start_exploration', parallelViolation, loggedInput);
  }
  if (sess.phase.kind === 'completed' && prior && prior.status === 'complete') {
    s.logger.debug(`[Proposal] completed result preserved during replacement review origin=${sanitizeForLog(data.origin ?? '')}`);
  }
  const activeFilter = isRefining
    ? structuredClone(sess.pendingExploration!.activeFilter)
    : sess.filter;

  const engine = new NavigationEngine(m, g, s.logger, {
    activeFilter,
    outputDefinitions: () => sess.outputDefinitions,
  }, sess.columnStore);

  const pendingInit = sess.pendingExploration?.init;
  const listOr = (sent: readonly string[] | null | undefined, fallback: readonly string[] = []): string[] => [...(sent ?? fallback)];
  // Exclusions start from the view's filters: a first proposal only adds to them, since
  // the AI never widens the scope by itself; a revision's lists replace them (the user's Change).
  const exclusions = (sent: readonly string[] | null | undefined, pending: readonly string[] | undefined, view: readonly string[],
    key: (value: string) => string): string[] =>
    isRefining ? listOr(sent, pending ?? view) : [...new Map([...view, ...(sent ?? [])].map(value => [key(value), value])).values()];
  const excludeTypes = exclusions(data.excludeTypes, pendingInit?.excludeTypes, engine.getGuiHiddenTypes(), type => type.toLowerCase());
  const excludeSchemas = exclusions(data.excludeSchemas, pendingInit?.excludeSchemas, engine.getGuiHiddenSchemas(), identifierKey);
  const excludeNodeIds = exclusions(data.excludeNodeIds, pendingInit?.excludeNodeIds, engine.getGuiExcludedNodeIds(), identifierKey);
  const scopeNotes = listOr(data.scopeNotes, pendingInit?.scopeNotes);
  const refineOrigin = isRefineCall ? (data.origin ?? pendingInit!.origin) : data.origin;
  const canonicalRefineQuestion = resolveCanonicalQuestion({
    lastDiscoveryQuestion: sess.lastDiscoveryQuestion,
    currentTurnPrompt: sess.currentTurnPrompt,
    pendingInitQuestion: isRefining ? pendingInit?.question : undefined,
  });
  const refineQuestion = canonicalRefineQuestion ?? DEFAULT_EXPLORATION_QUESTION;
  const refineAnalysisMode = data.analysisMode ?? pendingInit?.analysisMode;
  // A refine's new span claim is anchored to the change instruction's own verbatim text; empty
  // spans keep the proven prior origin, and a failed claim replaces it with no authority. A new
  // proposal of a turn that resolved no start claims its own origin: the user confirms the card.
  const claim = isRefining && isRefineCall && binding?.refinementText !== undefined && data.startObjectSpans.length
    ? bindCtStartClaim(binding, sess, binding.refinementText, data.startObjectSpans)
    : binding && !isRefining ? { ...binding, origin: binding.origin ?? resolveCtExplicitOrigin(sess, refineOrigin) } : binding;
  const enforceBinding = claim !== undefined && refineAnalysisMode === 'ct';
  if (enforceBinding) {
    // No column trace was routed or designated: the ct pick is the defect, bb the default.
    if (currentCtStartBinding(claim, sess) && binding?.origin === null && claim.ctEntry === false) {
      const fault = {
        code: REJECTION_CODES.invalidInput, variant: 'ct_start_mode', path: 'analysisMode', stated: true,
      } as const;
      return s.logAndReturn('lineage_start_exploration', makeRejection({
        fault: { ...fault, path: [fault.path], typed: false },
        errors: [fault],
      }), loggedInput);
    }
    if (!currentCtStartBinding(claim, sess) || (isRefining && claim.origin === null)) {
      const result = s.logAndReturn('lineage_start_exploration', { clarification: CT_START_CLARIFICATION }, loggedInput);
      return { ...result, control: { kind: 'refusal', text: CT_START_CLARIFICATION } };
    }
    if (resolveModelNodeId(refineOrigin, getModelNodeMap(m), m.identifierCaseSensitive) !== claim.origin) {
      return s.logAndReturn('lineage_start_exploration', claim.origin === null
        ? makeRejection({ fault: { code: REJECTION_CODES.ctOriginType, path: ['origin'], typed: false }, reasonGroup: 'plain' })
        : makeRejection({
          fault: {
            code: REJECTION_CODES.invalidInput, variant: 'ct_start_origin', path: ['origin'],
            facts: { target: claim.origin }, typed: false,
          },
        }), loggedInput);
    }
  }
  const bbTargetConflict = refineAnalysisMode === 'bb'
    ? evaluateBbTargetColumnsRule(data.targetColumns)
    : null;
  if (bbTargetConflict) return s.logAndReturn('lineage_start_exploration', bbTargetConflict, loggedInput);
  const refineTargetColumns = refineAnalysisMode === 'ct'
    ? (data.targetColumns ?? (isRefining ? pendingInit?.targetColumns : undefined))
    : undefined;
  if (refineAnalysisMode === 'bb' && isRefining && pendingInit?.targetColumns?.length) {
    s.logger.debug(`[StartExploration] refine to BB drops proposal targetColumns cols=[${trunc(pendingInit.targetColumns.join(','), 120)}] origin=${sanitizeForLog(refineOrigin)}`);
  }
  const sameStringSet = (a?: string[], b?: string[]): boolean => {
    const norm = (v?: string[]): string => [...(v ?? [])].map(identifierKey).sort().join('\u0000');
    return norm(a) === norm(b);
  };
  const engineSide = (side: DepthSideValue): DepthSideValue => ({ ...side, levels: engineLevels(side.levels) });
  const depthIntent: DepthIntent = data.depth
    ? { upstream: engineSide(data.depth.upstream), downstream: engineSide(data.depth.downstream) }
    : pendingInit!.depthIntent;
  const refineDirection = directionFromDepth(depthIntent);
  const sameDepthIntent = (a?: DepthIntent, b?: DepthIntent): boolean =>
    !!a && !!b && !depthSidesDiffer(a.upstream, b.upstream) && !depthSidesDiffer(a.downstream, b.downstream);
  const refineScopeChanged = isRefining && (
    identifierKey(refineOrigin) !== identifierKey(pendingInit!.origin)
    || refineAnalysisMode !== pendingInit?.analysisMode
    || !sameStringSet(refineTargetColumns, pendingInit?.targetColumns)
    || !sameDepthIntent(depthIntent, pendingInit?.depthIntent)
  );
  const missionBriefClearedOnScopeChange = isRefining
    && data.mission_brief == null
    && refineScopeChanged
    && !!pendingInit?.mission_brief;
  // `""` is no brief: it clears a pending one.
  const refineMissionBrief = data.mission_brief != null
    ? data.mission_brief || undefined
    : (isRefining && !refineScopeChanged ? pendingInit?.mission_brief : undefined);
  if (data.mission_brief == null && isRefining) {
    if (missionBriefClearedOnScopeChange) {
      s.logger.debug('[Mission] provenance=cleared_on_scope_change');
    } else if (refineMissionBrief !== undefined) {
      s.logger.debug(`[Mission] provenance=pending_proposal len=${refineMissionBrief.length}`);
    }
  }
  const proposalInit = {
    question: refineQuestion,
    origin: refineOrigin,
    analysisMode: refineAnalysisMode,
    targetColumns: refineTargetColumns,
    direction: refineDirection,
    depthIntent,
    excludeTypes,
    excludeSchemas,
    excludeNodeIds,
    scopeNotes,
    mission_brief: refineMissionBrief,
  } satisfies import('../../sm/smTypes').NavigationInitParams;
  const initResult = engine.init(proposalInit);

  if ('code' in initResult) return s.logAndReturn('lineage_start_exploration', initResult, loggedInput);
  const classification = data.classification ?? sess.pendingExploration!.classification;
  engine.classification = classification;
  const summary = engine.getScopeSummary();

  const scopeMeasure = engine.measureAdmissionScope();
  const refusal = checkScopeAdmission(s.budget, scopeMeasure);
  if (refusal) {
    s.logger.debug(`[ScopeBudget] refused limit=${refusal.limit} origin=${engine.currentOrigin ?? data.origin} nodes=${scopeMeasure.nodes} rounds=${scopeMeasure.rounds} columns=${scopeMeasure.columns}`);
    const rejection = makeRejection({
      fault: { code: REJECTION_CODES.overActiveScopeBudget, variant: isRefining ? 'refine' : 'fresh', facts: refusal, typed: false },
      detail: { limit: refusal.limit, nodes: scopeMeasure.nodes, rounds: scopeMeasure.rounds, columns: scopeMeasure.columns },
    });
    return { ...s.logAndReturn('lineage_start_exploration', rejection, loggedInput), control: { kind: 'refusal', text: rejection.reason } };
  }

  const provedOrigin = claim && currentCtStartBinding(claim, sess) && claim.origin === engine.currentOrigin
    ? claim.origin : null;
  const nextProposal = {
    ...(provedOrigin ? { ctStartEvidence: { origin: provedOrigin, model: m } } : {}),
    init: proposalInit,
    classification,
    activeFilter,
    summary,
  };
  if (isRefining && sess.pendingExploration && sameExplorationProposal(nextProposal, sess.pendingExploration)) {
    s.logger.debug(`[Proposal] no-op refine rejected revision=${sess.pendingExploration.revision}`);
    return s.logAndReturn('lineage_start_exploration', makeRejection({ fault: { code: REJECTION_CODES.noOpRefine } }), loggedInput);
  }
  sess.startExplorationRoundId = sess.currentRoundId;

  if (sess.phase.kind === 'idle' || sess.phase.kind === 'completed' || isRefining) {
    let discoverySummary: string | undefined;
    // The memo is about the discovery answer: a proposal of another question and object has none.
    const continuesDiscovery = refineQuestion === sess.lastDiscoveryQuestion || engine.currentOrigin === sess.lastDiscoveryOrigin;
    if (continuesDiscovery && sess.lastDiscoveryQuestion && sess.lastDiscoveryAnswer && s.textModel) {
      discoverySummary = await composeDiscoverySummaryText(
        s.textModel,
        s.signal,
        s.logger,
        sess.lastDiscoveryQuestion,
        sess.lastDiscoveryAnswer,
        classification,
        engine,
        sess.outputDefinitions,
      );
    }
    // Stored after its summary: a turn stopped in between keeps the proposal the card shows.
    sess.storePendingExploration({ ...nextProposal, ...(discoverySummary ? { discoverySummary } : {}) });
    const proposalRevision = sess.pendingExploration!.revision;
    s.logger.debug(
      `[Proposal] revision=${proposalRevision} origin=${sanitizeForLog(refineOrigin)} ` +
      `direction=${refineDirection} depth=${sanitizeForLog(JSON.stringify(depthIntent))}`
    );
    const baseDetail = renderScopeSummaryMd(summary, proposalRevision, classification);
    const detail = discoverySummary ? `${baseDetail}\n\n${discoverySummary}` : baseDetail;
    s.logger.debug(
      `[ScopeEstimate] origin=${engine.currentOrigin ?? data.origin} ` +
      `scope_nodes=${summary.scopeCount} ` +
      `estimated_ddl_chars=${summary.estimatedDdlChars}`
    );

    const gate = PendingGateSchema.parse({
      gate: 'confirm_sm_start',
      detail,
      proposalRevision,
    });
    const result = s.logAndReturn('lineage_start_exploration', makeRejection({
      fault: { code: REJECTION_CODES.actionRequired, facts: { refine: isRefining, cleared: missionBriefClearedOnScopeChange, detail: gate.detail }, typed: false },
      detail: gate,
    }), loggedInput);
    return { ...result, control: { kind: 'gate', gate } };
  }

  throw new Error(`Unexpected exploration phase "${sess.phase.kind}" when opening approval gate.`);
}
