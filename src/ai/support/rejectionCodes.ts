import { ASYMMETRIC_DEPTH_BOTH_ZERO } from '../../engine/shared/explorationDepthContract';

/**
 * Single owner for rejection codes that appear on more than one surface. A code belongs here once a
 * second surface (a hint payload, instruction prose) shows its wire `code` literal to the model;
 * both surfaces then interpolate this constant, so a rename cannot drift between guard and prompt.
 * Most codes live only where they are emitted.
 */
export const REJECTION_CODES = {
  /** `start_exploration` while the session's exploration is already live (one-shot per turn). */
  alreadyStarted: 'already_started',
  /**
   * Provider/SDK emitted one tool-call id twice in a generation: a transport artifact, not charged
   * to the model. The reply is rejected as a whole ({@link replyNotRecorded}).
   */
  duplicateCallId: 'duplicate_call_id',
  /**
   * A valid call of a reply the transcript cannot record whole (a call the message does not hold,
   * cut arguments, a repeated call id): not executed, to be sent again.
   */
  replyNotRecorded: 'reply_not_recorded',
  /**
   * A valid call the transcript cannot record itself (the message does not hold it): not executed,
   * to be sent again.
   */
  callNotRecorded: 'call_not_recorded',
  /**
   * Provider returned neither a tool call nor any text; recorded as a rejection and counted toward
   * `noProgressCalls` in `toolAttempt.ts`.
   */
  emptyGeneration: 'empty_generation',
  /**
   * A read call identical (after key canonicalization) to one accepted in an earlier attempt of the
   * same phase; its result is already in the observations. Counts toward `noProgressCalls` when
   * the reply yields no new observation.
   */
  duplicateRead: 'duplicate_read',
  /** `lineage_get_screen_state` recall query while no AI run is stored for the applied view. */
  noRunMemory: 'no_run_memory',
  /** Tool input failed its schema or the engine's argument contract; the hint names the field. */
  invalidInput: 'invalid_input',
  /** A node id, origin or detail lookup resolved to nothing in the loaded model. */
  notFound: 'not_found',
  /** A regex search/grep pattern failed to compile or exceeded the length/complexity budget. */
  invalidRegex: 'invalid_regex',
  /** A discovery-phase scope-expanding catalog request exceeded the turn's node/token budget. */
  overDiscoveryBudget: 'over_discovery_budget',
  /**
   * A proposal or scope change over `ai.maxRounds` or `ai.maxTraceColumns`; no approval
   * card opens.
   */
  overActiveScopeBudget: 'over_active_scope_budget',
  /** Consent-gate marker in the rejection envelope, not a rejection (`isConsentGateRejection`). */
  actionRequired: 'action_required',
  /** A required field was omitted entirely, as opposed to present but invalid. */
  missingField: 'missing_field',
  /**
   * `targetColumns` supplied while the effective `start_exploration`/refine mode is BB, which
   * accepts no CT-only field.
   */
  ctFieldForbiddenInBb: 'ct_field_forbidden_in_bb',
  /** A tool requiring a live exploration session (`stateMachine`) was called with none active. */
  noActiveSession: 'no_active_session',
  /** A tool ran with no model/graph loaded: the panel closed mid-turn, or no project was opened. */
  noProjectLoaded: 'no_project_loaded',
  /** `proposalRevision` no longer matches the pending approval gate under refine. */
  staleProposalRevision: 'stale_proposal_revision',
  /**
   * Prune/column/question structural fault whose kind carries no specific code, or ≥2 distinct
   * kinds in one submission (`routeCode` fallback, `toolErrorEnvelope.ts`).
   */
  routeValidationFailed: 'route_validation_failed',
  /**
   * `column_flow[].out_col` names a column this focus node does not carry (`bad_out_col` kind,
   * `smRouteValidation.ts`).
   */
  outColNotOnNode: 'out_col_not_on_node',
  /**
   * `column_flow[].out_col` names a real node column outside the CT active-column set being traced
   * (`untracked_out_col` kind, `smRouteValidation.ts`).
   */
  outColNotTracked: 'out_col_not_tracked',
  /**
   * `upstream_columns[].col` names a column the contributor node does not itself read
   * (`bad_contributor_col` kind, `smRouteValidation.ts`).
   */
  contributorColNotOnSource: 'contributor_col_not_on_source',
  /**
   * An `upstream_columns` entry names the same node.col as this submission's own `writes_to` target
   * (`self_loop_column` kind, `smRouteValidation.ts`).
   */
  columnSelfLoop: 'column_self_loop',
  /**
   * `writes_to` names a downstream reader rather than the node this hop actually writes
   * (`bad_writes_to_target` kind, `smRouteValidation.ts`).
   */
  writesToNamesReader: 'writes_to_names_reader',
  /** An `upstream_columns` entry names a node already pruned earlier this run. */
  prunedContributor: 'pruned_contributor',
  /** The current SQL hop cannot be removed through its forwarded-table arrival. */
  pruneCurrentRefused: 'prune_current_refused',
  /** A `column_flow` node outside the approved scope. */
  columnOutOfScope: 'column_out_of_scope',
  /** An evidence id in authored text names no captured SQL block (`handlers/presentResult.ts`). */
  evidenceIdUnknown: 'evidence_id_unknown',
  /**
   * `present_result` retry/update names new section label(s) without their own `text` body
   * (`handlers/presentResult.ts`).
   */
  sectionTextRequired: 'section_text_required',
  /** `present_result` omits a detail-slot node from all sections (`handlers/presentResult.ts`). */
  sectionNodeUncovered: 'section_node_uncovered',
  /**
   * `present_result` leaves a CT column-chain node out of every section and note
   * (`handlers/presentResult.ts`).
   */
  chainNodeUncovered: 'chain_node_uncovered',
  /**
   * `present_result` leaves a result node in no section and no note, a highlight placing no text
   * (`handlers/presentResult.ts`).
   */
  bareNodeUncovered: 'bare_node_uncovered',
  /**
   * The provider emitted the synthetic structured-output/terminal tool call with empty required
   * arguments (`structuredOutput.ts`, `providerModelPort.ts`, `graph.ts`).
   */
  emptyStructuredOutput: 'empty_structured_output',
  /** The provider generated text or nothing instead of the phase's required terminal tool call. */
  missingRequiredToolCall: 'missing_required_tool_call',
  /** A registered tool handler threw during dispatch; a backend fault that ends the run. */
  toolExecutionError: 'tool_execution_error',
  /** A tool handler caught an unexpected exception; a backend fault that ends the run. */
  internalError: 'internal_error',
  /** The engine threw applying findings and entered its error status; a backend fault, run ends. */
  engineCrash: 'engine_crash',
  /**
   * A `lineage_present_result` call failed an engine-state or content rule its served schema cannot
   * express (`presentResult.ts`, `handlers/presentResult.ts`).
   */
  validation: 'validation',
  /**
   * `submit_findings` reached an engine in a status other than `awaiting_findings` and not
   * `complete` (`smBase.ts`).
   */
  invalidStatus: 'invalid_status',
  /** `submit_findings` reached an engine whose exploration is already `complete` (`smBase.ts`). */
  explorationComplete: 'exploration_complete',
  /**
   * A text value of a provider tool call carries tool-call notation (`toolCallNotation.ts`,
   * `toolAttempt.ts`).
   */
  toolCallNotation: 'tool_call_notation',
  /**
   * A provider tool call named a tool the phase does not expose (`providerModelPort.ts`,
   * `toolAttempt.ts`).
   */
  unknownTool: 'unknown_tool',
  /** The synthetic structured-output call was missing, duplicated or schema-invalid. */
  invalidStructuredOutput: 'invalid_structured_output',
  /** A second call to a once-per-reply tool in one provider reply; only the first is evaluated. */
  extraCallNotEvaluated: 'extra_call_not_evaluated',
  /** `lineage_present_result` ran with no completed exploration (`handlers/presentResult.ts`). */
  missingResultGraph: 'missing_result_graph',
  /** A refine proposal identical to the reviewed pending proposal (`startExploration.ts`). */
  noOpRefine: 'no_op_refine',
  /** `start_exploration` origin resolves to no node of the loaded model (`smBase.ts`). */
  originNotFound: 'origin_not_found',
  /**
   * `lineage_get_neighbor_columns` ids that are not direct neighbors of the current object or lie
   * outside the scope (`toolProvider.ts`).
   */
  outOfScopeOrNotNeighbor: 'out_of_scope_or_not_neighbor',
  /** `lineage_start_exploration` called a second time in one reply (`startExplorationRules.ts`). */
  parallelCallForbidden: 'parallel_call_forbidden',
  /** A sibling call not executed because an earlier call of the same batch closed the phase. */
  phaseClosed: 'phase_closed',
  /** A substring-mode search query of punctuation only, which no object name contains. */
  queryNotAName: 'query_not_a_name',
  /** A search query too short to be a name fragment (`tools.ts`). */
  queryTooShort: 'query_too_short',
  /** `start_exploration.targetColumns` names columns the origin does not carry (`smBase.ts`). */
  unknownColumns: 'unknown_columns',
  /** `start_exploration.origin` resolves to an object type that cannot start a CT walk. */
  ctOriginType: 'ct_origin_type',
  /** `start_exploration.targetColumns` names loaded-model objects, not columns (`smBase.ts`). */
  targetColumnsNameObjects: 'target_columns_name_objects',
  /** `excludeNodeIds`/`passNodeIds` name nodes absent from the loaded model (`smBase.ts`). */
  unknownNodeIds: 'unknown_node_ids',
  /** A depth with both sides at 0 levels, which seeds an empty scope (`tools.ts`, `smBase.ts`). */
  asymmetricDepthBothZero: ASYMMETRIC_DEPTH_BOTH_ZERO,
} as const;
