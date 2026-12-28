import { ASYMMETRIC_DEPTH_BOTH_ZERO } from '../../engine/shared/explorationDepthContract';

/**
 * Single owner for rejection codes shown on more than one surface (hint payload, prompt prose), so
 * a rename cannot drift between guard and prompt. Other codes live where they are emitted.
 */
export const REJECTION_CODES = {
  /** `start_exploration` while the session's exploration is already live (one-shot per turn). */
  alreadyStarted: 'already_started',
  /** Call id used twice in one reply; no call of that reply runs (`toolAttempt.ts`). */
  duplicateCallId: 'duplicate_call_id',
  /** Reply the transcript cannot record whole: not executed, sent again. */
  replyNotRecorded: 'reply_not_recorded',
  /** Call the transcript cannot record itself: not executed, sent again. */
  callNotRecorded: 'call_not_recorded',
  /** Neither a tool call nor text; counts toward `noProgressCalls` (`toolAttempt.ts`). */
  emptyGeneration: 'empty_generation',
  /** Repeat of an accepted read in the same phase; counts toward `noProgressCalls`. */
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
  /** Proposal or scope change over `ai.maxRounds` or `ai.maxTraceColumns`; no approval card. */
  overActiveScopeBudget: 'over_active_scope_budget',
  /** Consent-gate marker in the rejection envelope, not a rejection (`isConsentGateRejection`). */
  actionRequired: 'action_required',
  /** A required field was omitted entirely, as opposed to present but invalid. */
  missingField: 'missing_field',
  /** `targetColumns` in BB mode, which accepts no CT-only field. */
  ctFieldForbiddenInBb: 'ct_field_forbidden_in_bb',
  /** A tool requiring a live exploration session (`stateMachine`) was called with none active. */
  noActiveSession: 'no_active_session',
  /** A tool ran with no model/graph loaded: the panel closed mid-turn, or no project was opened. */
  noProjectLoaded: 'no_project_loaded',
  /** `proposalRevision` no longer matches the pending approval gate under refine. */
  staleProposalRevision: 'stale_proposal_revision',
  /** Structural fault with no specific code, or 2+ kinds at once (`toolErrorEnvelope.ts`). */
  routeValidationFailed: 'route_validation_failed',
  /** `column_flow[]` names a column the focus or written node does not have (`columnTracer.ts`). */
  outColNotOnNode: 'out_col_not_on_node',
  /** `column_flow[].out_col` outside the traced CT active-column set (`smRouteValidation.ts`). */
  outColNotTracked: 'out_col_not_tracked',
  /** `upstream_columns[].col` the contributor does not read (`smRouteValidation.ts`). */
  contributorColNotOnSource: 'contributor_col_not_on_source',
  /** `writes_to` names a reader, not the node this hop writes (`smRouteValidation.ts`). */
  writesToNamesReader: 'writes_to_names_reader',
  /** An `upstream_columns` entry names a node already pruned earlier this run. */
  prunedContributor: 'pruned_contributor',
  /** The current SQL hop cannot be removed through its forwarded-table arrival. */
  pruneCurrentRefused: 'prune_current_refused',
  /** A `column_flow` node outside the approved scope. */
  columnOutOfScope: 'column_out_of_scope',
  /** An evidence id in authored text names no captured SQL block (`handlers/presentResult.ts`). */
  evidenceIdUnknown: 'evidence_id_unknown',
  /** `present_result` names a new section label without its `text` body. */
  sectionTextRequired: 'section_text_required',
  /** `present_result` omits a detail-slot node from all sections (`handlers/presentResult.ts`). */
  sectionNodeUncovered: 'section_node_uncovered',
  /** `present_result` leaves a CT column-chain node out of every section and note. */
  chainNodeUncovered: 'chain_node_uncovered',
  /** `present_result` leaves a result node in no section and no note. */
  bareNodeUncovered: 'bare_node_uncovered',
  /** Synthetic terminal tool call sent with empty required arguments. */
  emptyStructuredOutput: 'empty_structured_output',
  /** The provider generated text or nothing instead of the phase's required terminal tool call. */
  missingRequiredToolCall: 'missing_required_tool_call',
  /** A registered tool handler threw during dispatch; a backend fault that ends the run. */
  toolExecutionError: 'tool_execution_error',
  /** The engine threw applying findings and entered its error status; a backend fault, run ends. */
  engineCrash: 'engine_crash',
  /** `lineage_present_result` failed an engine-state or content rule its schema cannot express. */
  validation: 'validation',
  /** `submit_findings` reached an engine in a status other than `awaiting_findings`/`complete`. */
  invalidStatus: 'invalid_status',
  /** `submit_findings` reached an engine whose exploration is already `complete` (`smBase.ts`). */
  explorationComplete: 'exploration_complete',
  /** A text field of a tool call carries tool-call notation (`toolCallNotation.ts`). */
  toolCallNotation: 'tool_call_notation',
  /** Tool call named a tool the phase does not expose (`providerModelPort.ts`). */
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
  /** `lineage_get_neighbor_columns` ids not in-scope direct neighbors (`toolProvider.ts`). */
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
  /** `excludeNodeIds` names nodes absent from the loaded model (`smBase.ts`). */
  unknownNodeIds: 'unknown_node_ids',
  /** A depth with both sides at 0 levels, which seeds an empty scope (`tools.ts`, `smBase.ts`). */
  asymmetricDepthBothZero: ASYMMETRIC_DEPTH_BOTH_ZERO,
} as const;
