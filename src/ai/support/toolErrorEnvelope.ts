/**
 * Single typed channel for tool-result rejections.
 *
 * @remarks
 * Every tool, guard and engine refusal is emitted by {@link makeRejection} in one shape —
 * `{ code, reason, hint?, detail?, issuePaths?, entryIds?, errors?, held? }` — and serialized as
 * the tool result. {@link readToolError} reads that shape back. Provider-pure.
 */
import { z } from 'zod';
import { schemaBranches, toParseJsonSchema, type JsonSchemaShape } from '../tools/jsonSchema';
import { locateJsonTextFault, parseJson } from './inputNormalization';
import { REJECTION_CODES } from './rejectionCodes';
import { sectionField } from '../session/classification';
import { quoteIds } from './text';
import { isRecord } from '../../utils/isRecord';
import { STRUCTURED_OUTPUT_TOOL } from '../providers/structuredOutput';
import type { FatalRoute } from '../sm/smRouteValidation';
import type { InvalidRouteKind } from '../sm/smTypes';

const ISSUE_CATEGORIES = ['shape', 'required', 'reference', 'value', 'protocol', 'stage'] as const;
type IssueCategory = (typeof ISSUE_CATEGORIES)[number];

/** The texts of a row: those of a fault without a `variant`, then of each named `variant`. */
interface RowTexts {
  readonly text?: Variant;
  readonly texts?: FaultTexts;
}

/**
 * Fixed wording of one issue code: the fault (`label`) and its repair (`correction`), absent where
 * the reason already states the repair.
 */
interface IssueText extends RowTexts {
  readonly category: IssueCategory;
  readonly label: string;
  readonly correction?: string;
  /**
   * Whether the fault is a fact: the loaded model does not confirm the object the call
   * names, so the model may be incomplete and the call may leave the object out. `true`: the code
   * says so. `'checked'`: a generic content code, a fact only at a path a check's own facts cover.
   * Absent: a constraint, which the served schema or the check's own rule decides.
   */
  readonly fact?: true | 'checked';
  /**
   * Whether its correction sends content to the answer's prose fields, so feedback 2 names them
   * ({@link feedbackFactParts}).
   */
  readonly prose?: true;
  /**
   * Feedback 3's step for a fault with no example to set (a question the check offers no id): it
   * names the faulted entry and the answer's prose fields ({@link stepOf}).
   */
  readonly proseStep?: (entry: string, prose: string) => string;
  /** Feedback 3's step, where one fixed action repairs the fault ({@link renderFeedbackSteps}). */
  readonly step?: string | ((pointer: string) => string);
  /** The code of a rejection whose route faults are all this row's ({@link routeCode}). */
  readonly wire?: RegistryCode;
  /**
   * The field of the fault's list entry its accepted values (`accepts`) are for, where the fault
   * sits on another field of it.
   */
  readonly acceptsAt?: string;
  /**
   * Feedback 3's example of a rule between two fields: the value of the other field (`field`,
   * dotted from the fault's entry) that meets it.
   */
  readonly example?: { readonly field: string; readonly value: string };
}

type RegistryCode = (typeof REJECTION_CODES)[keyof typeof REJECTION_CODES];
/** Codes of a schema fault, mapped from Zod issue codes by {@link rejectionFromZodError}. */
const SCHEMA_CODES = ['type', 'json_text', 'unknown_key', 'never', 'missing', 'enum', 'size', 'invalid', 'control_character'] as const;
type SchemaIssueCode = (typeof SCHEMA_CODES)[number];
/** Route checks with a fault row of their own; their rejection keeps the shared registry code. */
type RouteIssueCode = 'prune_question_conflict' | 'question_closed' | 'prune_column_conflict' | 'bad_return_target' | 'bad_caller_context' | 'question_not_neighbor' | 'prune_absent' | 'prune_inapplicable' | 'neighbor_unaddressed';
/**
 * Schema refinements with a fault row of their own (`params.code`); their rejection keeps the
 * schema fault's code.
 */
type RefinementIssueCode = 'repeated_node_id';

const BACKEND_FAULT = {
  category: 'stage',
  label: 'extension fault',
} as const;
/** The class of a route check's fault: a node the hop does not accept where the call names it. */
const ROUTE_FAULT = { category: 'reference', wire: REJECTION_CODES.routeValidationFailed } as const;
/** The class of a value the backend checked against the loaded facts. */
const CHECKED_INPUT = { category: 'value', fact: 'checked', wire: REJECTION_CODES.invalidInput } as const;
/** The texts of a question on a neighbor outside the filter scope, by the limit holding it out. */
const outsideScope = (limit: string) => ({
  reason: `a neighbor of the focus outside the filter scope: ${limit}; it cannot receive a question.`,
  hint: 'Call it out in the section fields instead of asking.',
});

/**
 * How a repair text points at the answer's prose fields; feedback 2 names them
 * ({@link feedbackFactParts}).
 */
const SECTION_FIELDS = 'the section fields';

const PROCEDURE_OUTPUT_REPAIR = {
  hint: 'A /column_flow entry needs an in-scope SQL destination or an already-qualified incoming output. '
    + 'Send /column_flow as [] when none qualify. '
    + `Keep findings about out-of-scope writes and final result sets in ${SECTION_FIELDS}.`,
  prose: true,
  step: 'For a write beyond scope, name the destination column and the boundary that ends the trace.',
} as const;

const TARGET_COLUMNS_STEP = 'For CT, match the requested columns to the origin and send one name per /targetColumns entry.';
const PRUNE_CONFLICT_STEP = 'Trace the neighbor\'s role in the focus SQL. Put only off-path neighbors in /prune_neighbors.';

const EMPTY_COLUMN_FLOW = 'This hop has no eligible column output. Resend /column_flow as [].';

/** The reason of an object id the loaded model lacks, shared by its table rows. */
const NOT_IN_MODEL = 'not an object of the loaded model.';

/**
 * The one wording of a node id of a present_result call the loaded model lacks: the fault
 * ({@link ISSUES}) and a graph edit's.
 */
export const UNKNOWN_ID_TEXT = {
  reason: 'not an object of the loaded model after bracket/case normalization.',
  hint: 'Use lineage_search_objects to resolve canonical IDs.',
} as const;

/** The refusal of an object edit of a column trace preview, and the unlink's reason. */
export const OBJECTS_FIXED_TEXT = 'Adding or removing objects in a column trace preview is not supported.';

/** The reason of a section kept by label that the committed report has no body for. */
const keepTexts = { reason: 'sections[] asks to keep text for a label the committed report has no body for.' };

/** The repair of a rejected graph preview: ids it needs and the one section a node may be in. */
const PREVIEW_HINT = 'Add each to ids or remove it; keep each node in one section.';

/**
 * The repair both rejections of a search query offer for "list a whole schema": the arguments
 * alone, naming no wrong value.
 */
const LIST_SCHEMA_REPAIR = 'To list a whole schema, send arguments {"query": "", "schemas": ["<schema>"]}.';

/** The fallback hint of a discovery read over its budget, served when the rejection has none. */
const OVER_DISCOVERY_BUDGET_HINT = 'A scope this large is analysed hop by hop through an approved exploration.';
const OVER_BUDGET = 'Scope exceeds the discovery budget.';

/** The wordings of the model-port and ring rows several rows share. */
const OFFERED_TOOLS = 'Call one of the offered tools.';
/** The entry-detection repair of a structured-output rejection that states none of its own. */
const ENTRY_DETECTION_HINT = 'Return exactly one object matching the entry-detection schema.';
const NO_REPLY = 'The reply carried no text and no call.';
const CALL_NOW: FaultTemplate = (_p, f) => f.offered
  ? `End this step with ${f.offered}.`
  : `Call ${f.tool} now, with ${f.fields}.`;
const ONE_PER_LABEL = 'Send one entry per section label.';
const ATTACH_LINKS = 'Attach each link to a tracked column.';
const REPAIR_WRITE_TARGET = 'Set writes_to to the table and column this hop\'s SQL writes, '
  + 'or to null when it writes no table or only a table outside the approved scope.';
const DUPLICATE_LABEL = 'Duplicate section label — each final label must map to exactly one section text';
/**
 * A whole text a producer wrote outside this table (a validator's messages, a gate's detail);
 * absent states nothing.
 */
const passThrough = (text: TextFacts['hint']): string | undefined => (text === undefined || text === null ? undefined : String(text));
const NOTATION_REASON: FaultTemplate = (_p, f) => `contains tool-call notation (${f.markers}); a field holds its own value only.`;

/** The repair of a control character in a section body: the JSON escape and the indent. */
const BACKSLASH_REPAIR = 'Write each backslash twice (\\text as \\\\text) and indent with spaces.';

/** The fault of a depth with both sides closed, on the start depth and the scope depths. */
const BOTH_DEPTH_SIDES = 'both depth sides are 0';

/** The repair of an origin the loaded model lacks, shared by its table rows. */
const ORIGIN_REPAIR = 'Resolve /origin with lineage_search_objects.';
export const CT_START_CLARIFICATION = 'Choose one table or view as the start object and name its columns to trace.';

/**
 * Every issue code's fixed category and fault/correction text: each registry code and each schema
 * fault code. A fault on a rejection's `errors` names one of these keys.
 * @internal
 */
export const ISSUES = {
  type: {
    category: 'shape',
    label: 'wrong JSON type',
  },
  json_text: {
    category: 'shape',
    label: 'text that is not valid JSON',
  },
  unknown_key: {
    category: 'shape',
    label: 'not a field of this object',
  },
  never: {
    category: 'shape',
    label: 'field not accepted here',
    correction: "Put this content where the field's schema description places it; this field stays out of the call.",
  },
  missing: {
    category: 'required',
    label: 'required field',
    texts: {
      verdict: (_p, f) => `required${f.verdict ? ` with verdict ${f.verdict}` : ''}.`,
      // The hint names its field: another fault's hint (a backslash repair) may precede it
      // in the same line.
      empty: { reason: 'required: it is empty, and nothing is held or committed to keep.', hint: pointer => `Send a value for ${pointer}.` },
    },
  },
  enum: {
    category: 'value',
    label: 'not an allowed value',
  },
  size: {
    category: 'value',
    label: 'outside its size bound',
  },
  invalid: {
    category: 'value',
    label: 'breaks the rule of this field',
    correction: 'Send a value that meets that rule.',
    texts: {
      wildcard_column: { step: TARGET_COLUMNS_STEP },
      refine_bb: 'BB refinement cannot name target columns.',
      refine_ct: 'A BB-to-CT refinement requires named target columns.',
      entry_ct_columns: { reason: 'column_trace requires at least one explicitly named column.', step: 'Name columns in /targetColumns, or set /entry to another route.' },
      entry_other_columns: { reason: 'Only column_trace takes a /targetColumns list.', step: 'Send /targetColumns as null, or set /entry to column_trace.' },
      trace_command_value: (_p, facts) => `Use ${facts.required} from the /trace command.`,
      depth_both: 'Use either depth or the asymmetric depth fields, not both.',
      depth_pair: 'Provide both upstream_depth and downstream_depth.',
      depth_direction: 'Asymmetric depths are valid only for bidirectional scope retrieval.',
      angle_once: 'Each capture angle occurs once.',
      node_id_control: {
        reason: (_p, f) => `contains control character${f.count === 1 ? '' : 's'} ${f.named}.`,
        hint: 'An id holds no control characters: send it exactly as served.',
        step: 'Send the id with each control character named above removed and the rest unchanged.',
      },
      ids_or_filter: {
        reason: 'ids names objects with target "recall_ids" and is [] with any other target.',
        step: 'Set /target to pruned or stale for a group, recall_ids for specific objects, or screen for the card.',
      },
      column_source: (_p, f) => `This node must be one of ${f.offered}.`,
      no_column_source: 'This hop serves no column source.',
      index_once: (_p, f) => `${f.entry} index is duplicated. Send each index once.`,
      index_unheld: { reason: 'No rejection authorized this index.', hint: (_p, f) => (f.offered ? `Send one of ${f.offered}, or null.` : 'Send null.') },
      index_mixed: { reason: 'Entries mix an index and null.', hint: 'Send an index on every entry to replace those entries, or null on every entry to replace the list.' },
      duplicate_label: { reason: DUPLICATE_LABEL, hint: ONE_PER_LABEL },
      duplicate_label_held: {
        reason: DUPLICATE_LABEL,
        hint: `${ONE_PER_LABEL} To correct a held section, resend its label with corrected content and leave it out of remove_sections; list a label there only to delete that section.`,
      },
    },
  },
  repeated_node_id: {
    category: 'value',
    label: 'node_id of an earlier entry',
    correction: 'Send one entry per node_id.',
    step: 'Merge the /notes entries with the same /notes/*/node_id into one entry with one caption.',
    texts: { notes: 'repeats the node_id of an earlier /notes entry' },
  },
  control_character: {
    category: 'value',
    label: 'contains a control character',
    correction: BACKSLASH_REPAIR,
    texts: { counts: { reason: (_p, f) => `contains control character${f.count === 1 ? '' : 's'}: ${f.named}.`, hint: BACKSLASH_REPAIR } },
  },
  [REJECTION_CODES.alreadyStarted]: {
    category: 'protocol',
    label: 'an exploration is already running',
    text: { reason: 'An exploration is already running.', hint: 'Send lineage_submit_findings for the current object; each accepted finding serves the next queued object.' },
  },
  [REJECTION_CODES.duplicateCallId]: {
    category: 'protocol',
    label: 'call id already used in this reply',
    text: { reason: 'The provider repeated a tool call identifier.', hint: 'Send this call again.' },
  },
  [REJECTION_CODES.callNotRecorded]: {
    category: 'protocol',
    label: 'not executed: this call could not be recorded',
    text: { reason: 'Not executed: this call could not be recorded.', hint: 'Send this call again.' },
  },
  [REJECTION_CODES.replyNotRecorded]: {
    category: 'protocol',
    label: 'not executed: another call of this reply could not be recorded',
    text: { reason: 'Not executed: another call of this reply could not be recorded.', hint: 'Send this call again.' },
  },
  [REJECTION_CODES.emptyGeneration]: {
    category: 'stage',
    label: 'reply carried no text and no call',
    text: { reason: NO_REPLY, hint: CALL_NOW },
    texts: {
      answer: { reason: NO_REPLY, hint: 'Answer the user in plain text, or call a tool if more evidence is needed.' },
    },
  },
  [REJECTION_CODES.duplicateRead]: {
    category: 'protocol',
    label: 'read already answered in this step',
    correction: 'Answer from the result already in the conversation, or call a different read.',
    text: {
      reason: 'This call repeats an accepted call; its result is already in the observations.',
      hint: 'Answer from it, or call a different tool.',
    },
  },
  [REJECTION_CODES.noRunMemory]: {
    category: 'stage',
    label: 'no stored run for the applied view',
    text: 'No AI run is stored for the applied view.',
    texts: {
      pending: 'No AI run is stored yet — the held proposal is still awaiting approval or refinement.',
    },
  },
  [REJECTION_CODES.invalidInput]: {
    ...CHECKED_INPUT,
    label: 'breaks the input contract of this tool',
    texts: {
      ct_start_mode: (_p, f) => 'No column-trace start is designated; set /analysisMode to "' + f.target + '".',
      ct_start_origin: (_p, f) => 'Set /origin to the user-named start ' + f.target + '.',
      unlocked: (_p, f) => `At least one of ${f.missing} is required when verdict is analyze or passthrough.`,
      locked: (_p, f) => `classification=${f.classification} requires ${f.required}. This submission is missing ${f.missing}.`,
    },
  },
  [REJECTION_CODES.notFound]: {
    category: 'reference',
    fact: true,
    label: 'not an object in the loaded model',
    text: { reason: NOT_IN_MODEL, hint: 'Call lineage_search_objects to find the exact object ID.' },
    texts: {
      origin: { reason: NOT_IN_MODEL, hint: ORIGIN_REPAIR },
    },
  },
  [REJECTION_CODES.invalidRegex]: {
    category: 'value',
    label: 'pattern does not compile within the length and time limits',
    texts: {
      too_long: { reason: (_p, f) => `Query exceeds maximum length of ${f.limit} characters.`, hint: 'Shorten /query.' },
      deadline: { reason: 'The isolated regex search did not finish before its execution deadline; no results were returned.', hint: 'Simplify the pattern.' },
      not_compiled: { reason: '/query is not a valid regular expression.', hint: (_p, f) => passThrough(f.hint) },
    },
  },
  [REJECTION_CODES.overDiscoveryBudget]: {
    category: 'stage',
    label: 'scope exceeds the discovery budget',
    text: { reason: OVER_BUDGET, hint: OVER_DISCOVERY_BUDGET_HINT },
    texts: {
      // A presented result is edited, never re-explored.
      follow_up: {
        reason: OVER_BUDGET,
        hint: 'A follow-up does not load a scope this large: edit the presented result with lineage_present_result, or ask the user to narrow the scope or start a new trace.',
      },
    },
  },
  [REJECTION_CODES.overActiveScopeBudget]: {
    category: 'stage',
    label: 'scope over the configured round or column limit',
    texts: {
      fresh: (_p, f) => `Analysis cannot start: ${f.reached} — ${f.wayOut} and ask again.`,
      refine: (_p, f) => `The change was not applied: ${f.reached}. The previous plan is still open — approve it, or change it again after you ${f.wayOut}.`,
    },
  },
  [REJECTION_CODES.actionRequired]: {
    category: 'stage',
    label: 'waiting for the user decision on the card',
    text: {
      reason: (_p, f) => passThrough(f.detail),
      hint: (_p, f) => (f.refine ? 'Refine round — gate re-emitted. Wait for the user to Approve, Cancel, or Refine again.' : 'Tool paused — awaiting user confirmation before first hop. Hop context delivered for use after approval.')
        + (f.cleared ? ' mission_brief from the previous revision was not kept because the scope changed; send mission_brief to restate it.' : ''),
    },
  },
  [REJECTION_CODES.missingField]: {
    category: 'required',
    label: 'required field',
    texts: {
      ct_columns: { reason: '/analysisMode "ct" has no /targetColumns value.', hint: 'Name at least one /targetColumns value, or set /analysisMode to "bb".' },
      ct_recovery: { reason: 'Name the columns to trace; for all columns, read them with lineage_get_object_detail and send each one. Then resubmit CT.', step: TARGET_COLUMNS_STEP },
    },
  },
  [REJECTION_CODES.ctFieldForbiddenInBb]: {
    category: 'value',
    label: '/targetColumns sent with /analysisMode "bb"',
    correction: 'Send /targetColumns only with /analysisMode "ct".',
    example: { field: 'analysisMode', value: 'ct' },
    texts: { schema: 'analysisMode "bb" is whole-object lineage and does not accept targetColumns.' },
  },
  [REJECTION_CODES.noActiveSession]: {
    category: 'stage',
    label: 'no exploration is running',
    text: 'No exploration is active.',
  },
  [REJECTION_CODES.noProjectLoaded]: {
    category: 'stage',
    label: 'no project is loaded in the Data Lineage panel',
    text: { reason: 'No project is loaded in the Data Lineage panel (closed or not opened yet).', hint: 'Open the project and ask again.' },
  },
  [REJECTION_CODES.staleProposalRevision]: {
    category: 'protocol',
    label: 'not the revision the approval card shows',
    texts: {
      stale: { reason: '/proposalRevision is not the revision of the pending approval gate.', hint: (_p, f) => `Set /proposalRevision to ${f.revision}.` },
    },
  },
  [REJECTION_CODES.pruneCurrentRefused]: {
    category: 'stage',
    label: 'the current node cannot be pruned',
    correction: 'Submit findings for the current hop with lineage_submit_findings.',
    text: 'The current node did not arrive only through a forwarded table, so it cannot remove itself.',
  },
  [REJECTION_CODES.routeValidationFailed]: {
    ...ROUTE_FAULT,
    fact: 'checked',
    label: 'reference not valid for this hop',
    texts: {
      caller_changed: { reason: 'Caller SQL or task provenance changed after this function investigation was declared.', hint: 'Start a new exploration.' },
      write_target: { hint: REPAIR_WRITE_TARGET },
    },
  },
  prune_question_conflict: {
    ...ROUTE_FAULT,
    label: 'also named in /prune_neighbors; the same submission cannot prune and investigate it',
    correction: 'A neighbor takes one action: name it in /questions or in /prune_neighbors.',
    step: PRUNE_CONFLICT_STEP,
    text: 'The same submission cannot prune and investigate the same neighbor.',
  },
  question_closed: {
    ...ROUTE_FAULT,
    label: 'already visited or pruned; it cannot receive another investigation in this run',
    correction: 'Attach new checks only to eligible unvisited neighbors; queued unvisited work can receive a question.',
    proseStep: (entry, prose) => `Move the content of ${entry} to ${prose}.`,
    text: (_p, f) => `already ${f.closed}; it cannot receive another investigation in this run.`,
  },
  prune_column_conflict: {
    ...ROUTE_FAULT,
    label: 'also named in /column_flow; the same submission cannot map and prune it',
    correction: 'A neighbor takes one action: map it in /column_flow or prune it in /prune_neighbors.',
    step: PRUNE_CONFLICT_STEP,
    text: 'The same submission cannot map and prune the same neighbor, and a neighbor used only indirectly is kept with its indirect columns.',
  },
  neighbor_unaddressed: {
    ...ROUTE_FAULT,
    label: 'neither mapped in /column_flow nor named in /prune_neighbors',
    text: (_p, f) => `Open neighbor ${JSON.stringify(f.id)} still needs a decision.`,
    correction: 'A neighbor takes one action: map a direct or indirect column to or from it in /column_flow, or prune it in /prune_neighbors.',
  },
  bad_return_target: {
    ...ROUTE_FAULT,
    label: 'not one supplied scalar caller destination',
    correction: 'Supply one column_flow entry for each exact caller_output_targets destination, with returns_to matching that node and column and out_col matching its column. Do not use writes_to on scalar-return tasks; identify real contributors from the supplied caller and function SQL.',
    texts: {
      target: (_p, f) => `Scalar caller destination ${f.target} requires exactly one authored returns_to entry.`,
      returns_to: 'returns_to must identify one supplied qualified scalar caller output, match out_col, and exclude writes_to.',
    },
  },
  bad_caller_context: {
    ...ROUTE_FAULT,
    label: 'caller_context must name an active real output of the current caller, which reads this loaded function',
    correction: 'Use questions[].caller_context only for a neighboring function with supplied caller SQL and an active real caller output; otherwise send caller_context null and keep the question.',
  },
  question_not_neighbor: {
    ...CHECKED_INPUT,
    label: 'not a neighbor of the focus',
    correction: 'An entry of /questions can only name a neighbor listed in `<hop_context>`.',
    prose: true,
    proseStep: (entry, prose) => `Move the content of ${entry} to ${prose} and state that this neighbor lies outside the filter scope.`,
    texts: {
      // The approval-contract limit that holds a neighbor out: call it out, never ask.
      excluded_schema: outsideScope('its schema is excluded'),
      excluded_type: outsideScope('its object type is excluded'),
      excluded_node: outsideScope('the object is excluded'),
      out_of_direction: outsideScope('it lies against the analysis direction'),
      depth_limit: outsideScope('it lies beyond the depth limit'),
    },
  },
  prune_absent: {
    ...CHECKED_INPUT,
    label: 'not an object of the loaded model',
    correction: '/prune_neighbors takes a neighbor of the focus.',
  },
  prune_inapplicable: {
    ...ROUTE_FAULT,
    label: 'not open to a prune',
    correction: 'A prune takes an unvisited neighbor of the focus inside the approved scope.',
    step: 'In /prune_neighbors, name only a neighbor `<hop_context>` marks `can_prune: true`.',
    texts: {
      origin: 'the origin; it stays in every answer.',
      not_neighbor: 'not a neighbor of the focus.',
      visited: 'already visited, or the object the focus was reached through; it stays on the answer path.',
      analyzed: 'already recorded as analyzed; it stays on the answer path.',
      out_of_scope: 'outside the approved scope (excluded, against the direction or past the depth limit); the walk never reaches it, so there is nothing to prune.',
    },
  },
  [REJECTION_CODES.outColNotOnNode]: {
    category: 'reference',
    fact: true,
    label: 'not a column of the current object',
    correction: 'Recheck the exact object and column identity against the supplied SQL; do not guess a replacement.',
    texts: {
      inactive: 'out_col is not an active tracked column',
      focus_metadata: (_p, f) => `Column metadata is unavailable for ${f.type} ${f.focus}; out_col cannot be verified.`,
      focus: (_p, f) => `out_col does not exist on ${f.focus}`,
      writes_to_metadata: (_p, f) => `Column metadata is unavailable for the writes_to ${f.type}; its destination column cannot be verified.`,
      writes_to: 'The writes_to column does not exist on the writes_to node.',
    },
  },
  [REJECTION_CODES.outColNotTracked]: {
    category: 'reference',
    label: 'not a tracked column of this hop',
    correction: 'Send out_col as a column of the `<column_trace>` Active columns list.',
    acceptsAt: 'out_col',
    texts: {
      declared: (_p, f) => `out_col is declared on ${f.focus} but is not an actively tracked column`,
      detached: { reason: 'attaches to no tracked column of this hop.', hint: ATTACH_LINKS },
      disconnected: { reason: 'is disconnected from the tracked columns of this hop.', hint: ATTACH_LINKS },
      unbound_procedure_output: {
        reason: 'This procedure output has no write destination or qualified incoming binding.',
        ...PROCEDURE_OUTPUT_REPAIR,
      },
      delete_target: { reason: 'A DELETE never produces direct lineage.', hint: "A DELETE's sources are the columns its condition reads, each with transforms filter or combine.", step: 'Replace each source of this entry with a column the DELETE condition reads.' },
    },
  },
  [REJECTION_CODES.contributorColNotOnSource]: {
    category: 'reference',
    fact: true,
    label: 'not a declared column of that object',
    correction: 'Recheck the exact object and column identity against the supplied SQL; do not guess a replacement.',
    texts: {
      blank: 'An upstream column reference must name a non-empty column; procedure metadata fallback does not supply a column identity.',
      literal: `The upstream column is a literal, not a column reference — explain literals in ${SECTION_FIELDS}`,
      source: 'The upstream column does not exist on its node.',
      metadata: (_p, f) => `Column metadata is unavailable for the upstream ${f.type}; its column cannot be verified.`,
    },
  },
  [REJECTION_CODES.columnSelfLoop]: {
    category: 'value',
    prose: true,
    label: 'upstream entry identical to its output destination',
    correction: "/column_flow/*/upstream_columns takes sources other than the entry's own destination; keep a SQL-proved writes_to unchanged.",
    text: 'The upstream_columns entry is identical to its own writes_to target - a column cannot be its own upstream source.',
  },
  [REJECTION_CODES.writesToNamesReader]: {
    category: 'reference',
    label: 'a downstream reader, not a write destination',
    correction: `${REPAIR_WRITE_TARGET} A downstream reader is never a write destination; `
      + 'every open neighbor you do not prune is visited anyway.',
    texts: {
      no_dependency: (_p, f) => `${f.focus} has no recorded dependency into the writes_to node — a write destination is a node this hop writes.`,
      reader: (_p, f) => `The writes_to node only reads ${f.focus} — a downstream reader is never the write destination.`,
      self: { reason: 'The procedure is not its own table write destination.', ...PROCEDURE_OUTPUT_REPAIR },
    },
  },
  [REJECTION_CODES.prunedContributor]: {
    category: 'reference',
    label: 'node already pruned this run',
    correction: 'Name a still-reachable supplier for this upstream_columns entry.',
    text: 'The upstream node was already pruned earlier this run and cannot supply a column — a removed node stays removed.',
  },
  [REJECTION_CODES.columnOutOfScope]: {
    category: 'reference',
    prose: true,
    label: 'column outside the approved scope',
    correction: '/column_flow names only in-scope objects.',
    texts: {
      excluded: (_p, f) => `The object is out of scope (excluded ${f.axis === 'node_id' ? 'object' : f.axis}).`,
      out_of_direction: 'The object is out of scope (out of direction).',
      depth: (_p, f) => `The object is out of scope (at depth ${f.depth}, past the limit ${f.limit}).`,
    },
  },
  [REJECTION_CODES.evidenceIdUnknown]: {
    category: 'value',
    label: 'name no captured SQL block',
  },
  [REJECTION_CODES.sectionTextRequired]: {
    category: 'value',
    label: 'names a new section label without text',
    step: 'Add a "text" string property to each new section object in /sections (beside "label" and "node_ids").',
  },
  [REJECTION_CODES.sectionNodeUncovered]: {
    category: 'value',
    label: 'a detail slot id in no section',
    step: 'Put each detail slot id named above in a /sections entry whose label no held section uses, with its text, and give it one grounded /notes entry.',
  },
  [REJECTION_CODES.chainNodeUncovered]: {
    category: 'value',
    label: 'a column-chain node in no section or note',
    step: 'Put each column-chain node named above in a /sections entry whose label no held section uses, with its text, and give it one grounded /notes entry.',
  },
  [REJECTION_CODES.bareNodeUncovered]: {
    category: 'value',
    label: 'a node without both a section link and a note',
    step: 'Give each node named above one grounded /notes entry, and link it in the /sections entry that documents it.',
    // The unlink of a fixed object: its note is held, so only the section that held it is resent.
    texts: { fixed_object: { step: 'Resend the section that held each node named above with its id; the note stays.' } },
  },
  [REJECTION_CODES.emptyStructuredOutput]: {
    category: 'stage',
    label: 'required call arrived with empty arguments',
    correction: ENTRY_DETECTION_HINT,
    // A `jsonSchema` lane answers in reply text, a `functionCalling` lane in a tool call.
    texts: {
      call: `${STRUCTURED_OUTPUT_TOOL} arguments were empty`,
      json: 'the JSON reply was empty',
    },
  },
  [REJECTION_CODES.missingRequiredToolCall]: {
    category: 'stage',
    label: 'reply carried no call of the required tool',
    text: { reason: 'The reply carried no call; its prose is discarded.', hint: CALL_NOW },
  },
  [REJECTION_CODES.toolExecutionError]: {
    ...BACKEND_FAULT,
    text: 'The tool failed inside the extension.',
    texts: {
      preview_refused: 'The graph view refused the preview.',
    },
  },
  [REJECTION_CODES.internalError]: { ...BACKEND_FAULT, text: 'Internal error.' },
  [REJECTION_CODES.engineCrash]: { ...BACKEND_FAULT, text: 'The engine failed while applying findings.' },
  [REJECTION_CODES.validation]: {
    category: 'value',
    fact: 'checked',
    label: 'breaks the rule of this field',
    texts: {
      messages: { reason: (_p, f) => passThrough(f.reason), hint: (_p, f) => passThrough(f.hint) },
      unknown_id: UNKNOWN_ID_TEXT.reason,
      unknown_add: { reason: UNKNOWN_ID_TEXT.reason, hint: UNKNOWN_ID_TEXT.hint },
      objects_fixed: OBJECTS_FIXED_TEXT,
      keep_text: { ...keepTexts, hint: (_p, f) => `Send that section with its own text, or use a label from the committed report: ${f.committed}.` },
      keep_label: { ...keepTexts, hint: (_p, f) => `Use a label from the committed report: ${f.committed}.` },
      remove_section: {
        reason: (_p, f) => `${f.at} names a label the ${f.source} does not have.`,
        hint: (_p, f) => (f.offered ? `Use a label from the ${f.source}: ${f.offered}.` : undefined),
      },
      textless_new: {
        reason: 'sections[] names label(s) not on file with no text.',
        hint: (_p, f) => `To fix: add text: under the offending label, or move its node_ids into an exact held label.${f.kept ? '' : ' Nothing from the rejected call was stored.'}${f.repair ? ` ${f.repair}` : ''}`,
      },
      origin_missing: {
        reason: (_p, f) => `Closed-graph invariant failed: origin \`${f.origin}\` is missing from the result view.`,
        hint: 'Keep the starting node in the view; remove it from prune_node_ids.',
      },
      disconnected: {
        reason: (_p, f) => `Closed-graph invariant failed: ${f.ids} ${f.count === 1 ? 'is' : 'are'} disconnected from origin \`${f.origin}\`.`,
        hint: (_p, f) => (f.connecting
          ? `Keep or add connecting ${f.connecting === 1 ? 'object' : 'objects'} ${f.connectors}, or adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.`
          : 'Adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.'),
      },
      not_in_ids: { reason: (_p, f) => `${quoteIds([`${f.id}`])} is not in ids.`, hint: PREVIEW_HINT },
      two_sections: { reason: (_p, f) => `${quoteIds([`${f.id}`])} is already in /sections/${f.section}; a node is in one section.`, hint: PREVIEW_HINT },
      // A held present_result draft's correction for a keep-text section with no held body
      // ({@link repairHint}); the resend rule is {@link resendRule}'s.
      unheld: { hint: (_p, f) => `${f.at} ${f.count === 1 ? 'was' : 'were'} not held. Send full section text.` },
    },
  },
  [REJECTION_CODES.invalidStatus]: { ...BACKEND_FAULT, text: 'Findings arrived while the engine is not awaiting findings.' },
  [REJECTION_CODES.explorationComplete]: {
    category: 'stage',
    label: 'exploration complete',
    text: { reason: 'The hop loop is closed: every scope node has been analyzed and the archive is sealed.', hint: 'Call lineage_present_result to assemble the final report from the archive. Do not retry submit_findings.' },
  },
  [REJECTION_CODES.toolCallNotation]: {
    category: 'shape',
    label: 'value carries tool-call notation',
    step: pointer => `In ${pointer}, send the field's own text only, with no tool-call tag in it.`,
    texts: {
      key: { reason: NOTATION_REASON, hint: 'Send each argument under its own field name, without the notation.' },
      attached: { reason: NOTATION_REASON, hint: p => `End \`${p}\` before the notation and send the argument after it under its own field name.` },
      value: { reason: NOTATION_REASON, hint: p => `Send \`${p}\` as its own value only, without the notation.` },
    },
  },
  [REJECTION_CODES.unknownTool]: {
    category: 'stage',
    label: 'not a tool of this step',
    correction: OFFERED_TOOLS,
    text: 'Tool is not available in this phase.',
  },
  [REJECTION_CODES.invalidStructuredOutput]: {
    category: 'shape',
    label: 'required call missing, repeated or schema-invalid',
    correction: ENTRY_DETECTION_HINT,
    texts: {
      missing: `missing ${STRUCTURED_OUTPUT_TOOL} tool call`,
      multiple: `multiple ${STRUCTURED_OUTPUT_TOOL} tool calls`,
      no_json: 'the reply text is not one JSON object',
    },
  },
  [REJECTION_CODES.extraCallNotEvaluated]: {
    category: 'protocol',
    label: 'not evaluated: one commit call per reply',
    text: {
      reason: 'Not evaluated: a reply carries one call of this tool, and an earlier call in this reply was evaluated.',
      hint: "Send one call of this tool per reply; the evaluated call's result is above.",
    },
  },
  [REJECTION_CODES.missingResultGraph]: {
    category: 'stage',
    label: 'no completed exploration to present',
    text: { reason: 'No presentation source is available.', hint: 'Complete the active exploration first.' },
  },
  [REJECTION_CODES.noOpRefine]: {
    category: 'protocol',
    label: 'refinement changes nothing in the proposal',
    text: { reason: 'The refinement did not change the reviewed proposal.', hint: 'Apply at least one requested scope, mode, classification, column, or filter change; if the request needs no change to the plan, reply to the user in text instead.' },
  },
  [REJECTION_CODES.originNotFound]: {
    category: 'reference',
    fact: true,
    label: 'not an object in the loaded model',
    text: { reason: NOT_IN_MODEL, hint: ORIGIN_REPAIR },
  },
  [REJECTION_CODES.ctOriginType]: {
    category: 'reference',
    fact: true,
    label: 'column trace requires a table or view',
    text: {
      reason: 'A column trace must start at a table or view.',
      hint: 'Use the table or view and columns the user named. If they did not name exactly one eligible start object, ask them to choose one.',
    },
    texts: { unnamed: CT_START_CLARIFICATION },
  },
  [REJECTION_CODES.outOfScopeOrNotNeighbor]: {
    category: 'reference',
    fact: true,
    label: 'not a neighbor of the current object in scope',
    text: { reason: 'not a direct neighbor of the current object, or outside the scope.', hint: 'Send only ids listed as neighbors of the current object.' },
  },
  [REJECTION_CODES.parallelCallForbidden]: {
    category: 'protocol',
    label: 'lineage_start_exploration already called in this reply',
  },
  [REJECTION_CODES.phaseClosed]: {
    category: 'protocol',
    label: 'not executed: an earlier call of this reply closed the step',
    text: { reason: 'This sibling was not executed because an earlier call in the same provider batch closed the phase.', hint: 'Do not retry it.' },
  },
  [REJECTION_CODES.queryNotAName]: {
    category: 'value',
    label: 'punctuation only, which matches no name',
    text: { reason: '/query is punctuation only; no object name contains it.', hint: `Send a real name fragment. ${LIST_SCHEMA_REPAIR}` },
  },
  [REJECTION_CODES.queryTooShort]: {
    category: 'value',
    label: 'query too short to match a name',
    text: { reason: 'The query is empty.', hint: `Send a name fragment — any part of an object or column name. ${LIST_SCHEMA_REPAIR}` },
  },
  [REJECTION_CODES.unknownColumns]: {
    category: 'reference',
    fact: true,
    label: 'not a declared column of the origin',
    text: {
      reason: (_p, f) => `/targetColumns names columns that are not on ${f.origin}${f.columns ? '' : ', which exposes no column metadata of its own'}.`,
      hint: 'Provide valid columns, ask the user to clarify, or set /analysisMode to "bb".',
    },
  },
  [REJECTION_CODES.targetColumnsNameObjects]: {
    category: 'value',
    label: 'names objects in the loaded model, not columns',
    correction: 'To trace an object, send it as /origin with /analysisMode "bb". To trace columns, name the user-named columns of the origin instead.',
    step: TARGET_COLUMNS_STEP,
    text: '/targetColumns names objects in the loaded model, not columns.',
  },
  [REJECTION_CODES.unknownNodeIds]: {
    category: 'reference',
    fact: true,
    label: 'not an object in the loaded model',
    text: { reason: NOT_IN_MODEL, hint: 'Call lineage_search_objects with each user-named identifier to resolve the canonical schema-qualified id, then re-call lineage_start_exploration with the corrected list.' },
  },
  [REJECTION_CODES.asymmetricDepthBothZero]: {
    category: 'value',
    label: 'both sides are 0',
    correction: 'Set one side above 0.',
    step: 'Give one side 1 or more levels, or -1 for the whole chain.',
    text: { reason: BOTH_DEPTH_SIDES, hint: 'Set /depth/upstream/levels or /depth/downstream/levels above 0.' },
    texts: { scope: BOTH_DEPTH_SIDES },
  },
} as const satisfies Record<RegistryCode | SchemaIssueCode | RouteIssueCode | RefinementIssueCode, IssueText>;

/** The texts of each ring line that rejects nothing (a dropped contributor, a no-op prune). */
export const NOTICES = {
  absent_contributor: {
    texts: {
      writes_to: 'writes_to target is absent from the loaded model.',
      upstream: 'Upstream node is absent from the loaded model.',
      caller: 'A caller-context investigation accepts real read contributors of the function or its declared callers, not unrelated loaded objects.',
      neighbor: (_p, f) => `Upstream node has no dependency edge to ${f.focus}; a column contributor is a neighbor of the focus or a read supplier of its declared scalar caller.`,
    },
  },
  prune_noop_removed: { text: 'already pruned on an earlier hop.' },
  /** A prune vote another sender's kept route outvotes. */
  prune_kept: { text: "prune_neighbors could not remove it — another sender's route still keeps it in the answer." },
} as const satisfies Record<string, RowTexts>;
export type NoticeCode = keyof typeof NOTICES;

/**
 * The one wording of an evidence id no captured SQL block carries: the fault line (feedback 1) and
 * the step (feedback 3). With captured blocks the fault names the way to a valid id; with none
 * the fence line goes or the author writes the SQL.
 */
export const EVIDENCE_ID_TEXT = {
  fault: (pointers: string, captured: boolean): string =>
    `Evidence id(s) in ${pointers} ${ISSUES[REJECTION_CODES.evidenceIdUnknown].label}; ${captured ? 'use a captured id or write the SQL.' : 'none was captured; open the block as ```sql and write the SQL.'}`,
  step: (pointer: string, captured: boolean): string => captured
    ? `In ${pointer}, replace the id with a captured id whose SQL supports this item, or write the SQL between the fences.`
    : `In ${pointer}, open each such block as \`\`\`sql and write its SQL between the fences.`,
  example: (pointer: string, id: string): string => `Example for ${pointer}: the opening line \`\`\`sql ${id}.`,
} as const;

/**
 * Feedback 3 of a control character in a section body: the body that is accepted (the fix itself is
 * the check's hint, served from feedback 1). The example is static (the check's fact: a line break
 * and doubled backslashes pass), never a sent value.
 */
const controlCharacterExample = (pointer: string): string => `Example for ${pointer}: \`${JSON.stringify('Total per order:\n  $$\\text{Qty} \\times \\text{Price}$$')}\`.`;

export type IssueCode = keyof typeof ISSUES;
const ISSUE_CODES = Object.keys(ISSUES) as [IssueCode, ...IssueCode[]];
/** The fault row of any code; a notice or unknown code has none. */
const ROWS: Readonly<Record<string, IssueText | undefined>> = ISSUES;
/** The fault row of a known code (route kinds). */
const FAULT_ROW: Readonly<Record<IssueCode, IssueText>> = ISSUES;
/** The codes of a fault only the served schema decides; every other code is a content check. */
const SCHEMA_ISSUE_CODES: ReadonlySet<string> = new Set(SCHEMA_CODES);

/**
 * One independently decidable fault: its dotted path and issue code, with the backend facts it
 * concerns (allowed `values`, accepted `types` or an unknown key's sent JSON type, a size `bound`),
 * never a submitted value. `stated` marks a fault whose table correction the rejection's reason or
 * hint already replaces (a refinement's own hint, a route fault's own reason).
 */
const ToolErrorShape = z.object({
  path: z.string(),
  /** Other indexed fields of the same fault, for a conflict between actions. */
  relatedPaths: z.array(z.string()).min(1).optional(),
  code: z.enum(ISSUE_CODES),
  values: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  bound: z.object({ keyword: z.string().min(1), limit: z.number(), sent: z.number().int().nonnegative().optional() }).strict().optional(),
  stated: z.literal(true).optional(),
  /**
   * The entries the call's list held, for a fault of one list entry: `[]` shows only when the
   * faults name them all.
   */
  listed: z.number().int().positive().optional(),
  /**
   * The accepted `values` another entry of the list already holds at this field; none is offered
   * as its repair.
   */
  taken: z.array(z.string()).optional(),
  /** The values the check accepts at the fault's field: a check fact, never a sent value. */
  accepts: z.array(z.string()).optional(),
  /**
   * Feedback 3's example: a value its producer applied at `path` (dotted) to the sent call and saw
   * clear the fault (the served schema re-parsed, or the check re-run); never a sent value.
   */
  example: z.object({ path: z.string(), value: z.unknown() }).strict().optional(),
  /** The row's text variant: its own hint is the fault's correction, its own step feedback 3's. */
  variant: z.string().optional(),
}).strict();

/** One independently decidable fault of a rejection. */
export type ToolError = z.infer<typeof ToolErrorShape>;

/**
 * A fact a failed check states beside its faults (feedback 2 and 3), never a sent value: the
 * values it accepts at `path` (dotted; `omitted` more not listed; `graph`: the current result
 * graph's ids), the actual columns of `object`, or that `path` holds unlinked ids or an
 * unclosed SQL fence.
 */
const CheckFactShape = z.object({
  path: z.string(),
  accepts: z.array(z.string()).optional(),
  omitted: z.number().int().positive().optional(),
  graph: z.literal(true).optional(),
  object: z.string().optional(),
  columns: z.array(z.string()).optional(),
  unlinkable: z.literal(true).optional(),
  unclosedFence: z.literal(true).optional(),
}).strict();
export type CheckFact = z.infer<typeof CheckFactShape>;

/**
 * The check facts a rejection carries. They ride `detail.checks` (the one field the tool-attempt
 * outcome forwards beside the faults), folded in by {@link makeRejection}, possibly inside a
 * group's detail list; each is parsed against {@link CheckFactShape}.
 */
function checksOf({ detail }: Pick<ToolRejection, 'detail'>): CheckFact[] {
  const collect = (value: unknown): CheckFact[] => {
    if (Array.isArray(value)) return value.flatMap(collect);
    if (!isRecord(value)) return [];
    const fact = CheckFactShape.safeParse(value);
    return fact.success ? [fact.data] : collect(value.checks);
  };
  return collect(detail);
}

/** A detail with check facts folded into `checks` (see {@link checksOf}). */
const withChecks = (detail: unknown, checks: readonly CheckFact[] | undefined): unknown => {
  if (!checks?.length) return detail;
  if (detail === undefined) return { checks: [...checks] };
  if (Array.isArray(detail)) return [...detail, { checks: [...checks] }];
  const own = (detail as { checks?: unknown[] }).checks ?? [];
  return { ...(detail as object), checks: [...own, ...checks] };
};

/** What a check, the loaded model or the served schema states about a fault; never a sent value. */
type FaultFacts = Partial<Pick<ToolError, 'values' | 'types' | 'bound' | 'listed' | 'taken' | 'accepts' | 'example'>>;
/** Facts only a text states ({@link routeText}, {@link TextFault}); never an `errors` entry. */
type TextFacts = Readonly<Partial<Record<'focus' | 'type' | 'target' | 'entry' | 'axis' | 'depth' | 'limit' | 'visited' | 'closed' | 'named' | 'origin' | 'columns' | 'revision' | 'classification' | 'required' | 'missing' | 'refine' | 'cleared' | 'reached' | 'wayOut' | 'section' | 'count' | 'connecting' | 'at' | 'source' | 'offered' | 'committed' | 'kept' | 'markers' | 'tool' | 'fields' | 'verdict' | 'field' | 'reason' | 'hint' | 'detail' | 'repair' | 'id' | 'ids' | 'connectors', string | number | boolean | null>>>;

type FaultTemplate = (pointer: string, facts: TextFacts) => string | undefined;
/** The text of a reason or a hint: fixed, or a template over the fault's own facts. */
type Text = string | FaultTemplate;
/** One variant's texts: its reason alone, or its reason, hint and feedback 3's step. */
type Variant = Text | { readonly reason?: Text; readonly hint?: Text; readonly step?: Text; readonly prose?: true };
/** A row's texts per named fault `variant`. */
type FaultTexts = Readonly<Record<string, Variant>>;

/** The named variants of a row's `texts`: a variant the row lacks is a compile error. */
export type VariantOf<C extends IssueCode | NoticeCode> = {
  [K in C]: (typeof ISSUES & typeof NOTICES)[K] extends { texts: infer T } ? keyof T & string : never;
}[C];

/** One fault, shaped like a Zod 4 issue. */
export interface Fault<C extends IssueCode = IssueCode> {
  readonly code: C;
  readonly variant?: VariantOf<C>;
  readonly path?: readonly PropertyKey[];
  readonly facts?: FaultFacts;
  readonly stated?: true;
  readonly typed?: false;
}
/** A fault whose text states facts of its own; it is never an `errors` entry. */
export interface TextFault<C extends IssueCode = IssueCode> extends Omit<Fault<C>, 'facts' | 'typed'> {
  readonly facts: TextFacts;
  readonly typed: false;
}

/** The one rejection shape: what was wrong (`reason`), how to repair it (`hint`), machine facts. */
export interface ToolRejection {
  /** Stable machine code. */
  code: string;
  /** Human-readable reason line; equals `code` when the emit site states nothing more. */
  reason: string;
  /** Optional remediation hint the model should act on next round. */
  hint?: string;
  /** Structured dispatcher facts retained for bounded graph-owned correction projection. */
  detail?: unknown;
  /** Dotted paths of the offending fields; correction-echo and observability read them. */
  issuePaths?: string[];
  /** Exact offending entry ids, for a violation whose offender is an id, not a field path. */
  entryIds?: readonly string[];
  /** Every independent fault, by path and issue code. */
  errors?: ToolError[];
  /** Fields the session holds for the retry; the last feedback names them. */
  held?: string[];
  /**
   * The held `lineage_present_result` repair draft the resend rule names: attached by the
   * dispatcher (`toolAttempt.ts`), never part of a tool result.
   */
  heldDraft?: HeldDraftRepairContent;
}

/**
 * Engine code carried by the consent gate, which shares the rejection envelope without being one.
 * Reuses {@link REJECTION_CODES.actionRequired} — the one constant every emission site
 * (`start_exploration`'s gate return, the graph's gate detector) interpolates, so a rename cannot
 * drift between them.
 */
const CONSENT_GATE_CODE = REJECTION_CODES.actionRequired;

/**
 * Whether a rejection code is the consent gate rather than a failure. The gate reuses the rejection
 * envelope so one dispatch path serves both, but is never charged against the semantic budget or
 * rendered as a failure; every surface separating the two reads this predicate.
 *
 * @param code - Rejection code from {@link readToolError}.
 */
export function isConsentGateRejection(code: string): boolean {
  return code === CONSENT_GATE_CODE;
}

/**
 * Zod view of the {@link makeRejection} shape, parsed once at the read boundary. Strict: the
 * emitter writes exactly these keys, so a success payload carrying any other key is never read as a
 * rejection.
 */
const RejectionShape = z.object({
  code: z.string(),
  reason: z.string().trim().min(1),
  hint: z.string().optional(),
  detail: z.unknown().optional(),
  issuePaths: z.array(z.string()).optional(),
  entryIds: z.array(z.string()).optional(),
  errors: z.array(ToolErrorShape).optional(),
  held: z.array(z.string()).optional(),
}).strict();

/**
 * Thrown by a tool host's `requireModel`/`requireGraph` when no model/graph is loaded: the panel
 * closed mid-turn and cleared them (`panelProvider.ts`'s `onDidDispose`, the one site that nulls
 * them), or an external read tool ran with no project opened. One class and one code, not a guess
 * at the cause. Distinct from a generic execution failure so the dispatcher returns a stable,
 * non-retryable rejection instead of a hint inviting correction of input that was never the
 * problem.
 */
export class NoProjectLoadedError extends Error {
  constructor() {
    const { reason, hint } = makeRejection({ fault: { code: REJECTION_CODES.noProjectLoaded } });
    super(`${reason} ${hint}`);
    this.name = 'NoProjectLoadedError';
  }
}

/**
 * Reader: the typed {@link ToolRejection} a tool result carries, or `null` when the payload is not
 * a refusal. Recognizes exactly one shape — the {@link makeRejection} shape every emit site uses.
 *
 * @param data - Parsed untrusted tool result.
 * @returns The rejection, or `null` for a successful/non-rejection result.
 */
export function readToolError(data: unknown): ToolRejection | null {
  const parsed = RejectionShape.safeParse(data);
  if (!parsed.success) return null;
  const { detail, ...rest } = parsed.data;
  return { ...rest, ...(detail !== undefined ? { detail } : {}) };
}

/** Longest one dotted-path segment: an identifier, or an index. */
const MAX_PATH_SEGMENT_CHARS = 100;
/**
 * One dotted-path segment: an identifier up to {@link MAX_PATH_SEGMENT_CHARS} chars, or an index.
 */
const PATH_SEGMENT = `(?:[A-Za-z_][A-Za-z0-9_-]{0,${MAX_PATH_SEGMENT_CHARS - 1}}|\\d+)`;
/** Dotted identifier grammar every recorded issue path must match; safe to log, unlike prose. */
const ISSUE_PATH_GRAMMAR = new RegExp(`^${PATH_SEGMENT}(?:\\.${PATH_SEGMENT})*$`);

/**
 * Faults sharing a path and code are one fault; a `required` fault keeps its subjects apart, so
 * distinct raw faults stay distinct. Listed values merge.
 */
function mergeToolErrors(errors: readonly ToolError[]): ToolError[] {
  const merged = new Map<string, ToolError>();
  for (const error of errors) {
    const subjects = ISSUES[error.code].category === 'required' ? [...new Set(error.values ?? [])].sort() : undefined;
    const key = JSON.stringify([error.path, error.code, subjects]);
    const known = merged.get(key);
    const values = known?.values || error.values ? [...new Set([...(known?.values ?? []), ...(error.values ?? [])])] : undefined;
    const relatedPaths = known?.relatedPaths || error.relatedPaths
      ? [...new Set([...(known?.relatedPaths ?? []), ...(error.relatedPaths ?? [])])] : undefined;
    merged.set(key, { ...known, ...error, ...(values ? { values } : {}),
      ...(relatedPaths ? { relatedPaths } : {}) });
  }
  return [...merged.values()];
}

/** What a text template reads of a fault: its code and variant, path and facts. */
interface FaultRef {
  readonly code: IssueCode | NoticeCode;
  readonly variant?: string;
  readonly path?: readonly PropertyKey[];
  readonly facts?: FaultFacts & TextFacts;
}

/** The row of a fault or notice code. */
const rowOf = (code: IssueCode | NoticeCode): RowTexts & Partial<IssueText> => ROWS[code] ?? NOTICES[code as NoticeCode];

/** The text its row states for the fault's variant, or `undefined`. */
const variantText = (fault: FaultRef, part: 'reason' | 'hint' | 'step'): string | undefined => {
  const row = rowOf(fault.code);
  const variant = fault.variant ? row.texts?.[fault.variant] : row.text;
  const wording = typeof variant === 'object' ? variant[part] : part === 'reason' ? variant : undefined;
  return typeof wording === 'function' ? wording(jsonPointer(fault.path ?? []), fault.facts ?? {}) : wording;
};

/**
 * The fixed `part` text a row states for a fault's named variant, if any; a template over facts is
 * the fault's own, never read here.
 */
const variantPart = (code: IssueCode | NoticeCode, variant: string | undefined, part: 'hint' | 'step'): string | undefined => {
  const text = variant ? rowOf(code).texts?.[variant] : undefined;
  const wording = typeof text === 'object' ? text[part] : undefined;
  return typeof wording === 'string' ? wording : undefined;
};

/** The text of the fault's variant, else its row's label (reason) or correction (hint). */
const faultText = (fault: FaultRef, part: 'reason' | 'hint'): string | undefined => {
  const row = rowOf(fault.code);
  return variantText(fault, part) ?? (part === 'reason' ? row.label && `${row.label}.` : row.correction);
};

declare const RESEND: unique symbol;
/** A held draft's retry instruction: only {@link repairHint} builds one. */
export type Resend = string & { readonly [RESEND]: true };

/**
 * One sentence of a held `present_result` draft's retry instruction: the `validation` row's hint
 * of `variant`.
 */
export const repairHint = (variant: VariantOf<typeof REJECTION_CODES.validation>, facts: TextFacts = {}): Resend =>
  variantText({ code: REJECTION_CODES.validation, variant, facts }, 'hint')! as Resend;

/**
 * A schema refinement's issue for `ctx.addIssue`: the row's reason of `variant` (else its label)
 * as its message, its hint where the variant states one on `params.hint`, the row's code and
 * variant on `params.code` and `params.variant` and the values it accepts, if it names them, on
 * `params.accepts`.
 */
export const rowIssue = <C extends IssueCode>(code: C, variant?: VariantOf<C>, path: readonly PropertyKey[] = [], facts: TextFacts = {}, accepts?: readonly string[]) => {
  const fault = { code, variant, path, facts };
  const hint = variantText(fault, 'hint');
  return { code: 'custom' as const, path: [...path], message: faultText(fault, 'reason')!, params: { code, ...(variant ? { variant } : {}), ...(hint === undefined ? {} : { hint }), ...(accepts ? { accepts } : {}) } };
};

/** `p1, p2: text`, one line per distinct text and its pointers (`shared`), or the text alone. */
type ReasonGroup = 'shared' | 'plain';
/** The hints of the faults, each text once (`distinct`) or one per fault (`each`). */
type HintGroup = 'distinct' | 'each';

function renderReason(group: ReasonGroup, faults: readonly (Fault | TextFault)[]): string {
  const lines: Array<{ text: string; pointers: string[] }> = [];
  for (const fault of faults) {
    const text = faultText(fault, 'reason');
    if (text === undefined) continue;
    const pointer = group === 'plain' ? '' : jsonPointer(fault.path ?? []);
    const shared = lines.find(line => line.text === text);
    if (shared) shared.pointers.push(pointer);
    else lines.push({ text, pointers: [pointer] });
  }
  return lines.map(({ text, pointers }) => [pointers.filter(Boolean).join(', '), text].filter(Boolean).join(': ')).join('\n');
}

declare const GROUP: unique symbol;
/**
 * The code, texts and facts a group derives from its source: the rejections it unions
 * ({@link joinRejections}), the Zod failure it reads ({@link renderZod}) or the route checks it
 * states ({@link renderRoutes}). Branded: only these renderers build one.
 */
type GroupFields = Pick<ToolRejection, 'code' | 'reason' | 'hint' | 'issuePaths' | 'entryIds' | 'detail' | 'errors'> & { checks?: readonly CheckFact[] };
type GroupSource = GroupFields & { readonly [GROUP]: true };
const grouped = (fields: GroupFields) => fields as GroupSource;

/**
 * The group of rejections: their reasons one per line, distinct hints, every path, entry id,
 * detail and fault. An `invalid_input` rejection owns the code, else the first does; a rejection
 * without typed faults is its own code at each issue path, which its reason and hint state. With
 * `resend` (a held draft's retry instruction) the hint is the first rejection's own and the
 * instruction. One rejection is its own union.
 */
function joinRejections(parts: readonly ToolRejection[], resend?: Resend): GroupSource {
  const own = [parts[0].hint, resend].filter(Boolean).join(' ') || undefined;
  if (parts.length === 1) return grouped({ ...parts[0], ...(resend !== undefined ? { hint: own } : {}) });
  const details = parts.flatMap(part => (part.detail === undefined ? [] : Array.isArray(part.detail) ? part.detail : [part.detail]));
  const hints = [...new Set(parts.flatMap(part => part.hint ?? []))];
  return grouped({
    code: parts.some(part => part.code === REJECTION_CODES.invalidInput) ? REJECTION_CODES.invalidInput : parts[0].code,
    reason: [...new Set(parts.map(part => part.reason))].join('\n'),
    hint: resend !== undefined ? own : hints.length > 0 ? hints.join(' ') : undefined,
    issuePaths: [...new Set(parts.flatMap(part => part.issuePaths ?? []))],
    entryIds: parts.flatMap(part => part.entryIds ?? []),
    detail: details.length > 0 ? [...new Map(details.map(detail => [JSON.stringify(detail), detail])).values()] : undefined,
    errors: parts.flatMap(part => part.errors
      ?? (part.code in ISSUES ? (part.issuePaths ?? []).map(path => ({ path, code: part.code as IssueCode, stated: true as const })) : [])),
  });
}

/** What a rejection states beside its faults; a group states all of it. */
interface Stated {
  reasonGroup?: ReasonGroup;
  hintGroup?: HintGroup;
  detail?: unknown;
  checks?: readonly CheckFact[];
  issuePaths?: readonly string[];
  entryIds?: readonly string[];
  errors?: readonly ToolError[];
}

/**
 * The one producer of a {@link ToolRejection}. Its reason and hint come from the row texts of the
 * `faults` (or the single `fault`), or from a `group` whose code, texts, paths, entry ids, detail
 * and faults replace the input's. The reason defaults to the code and must not be empty. A located
 * fault becomes an `errors` entry at its dotted path (merged per path and code), or only an issue
 * path when untyped; a path outside the dotted grammar becomes the call itself (`''`), so a
 * model-controlled key never reaches a record that forbids prose. `held` names the fields the
 * session holds for the retry.
 */
export function makeRejection<C extends IssueCode>(input: (
  | Stated & (
    | { code: string; faults?: readonly { [K in IssueCode]: Fault<K> }[IssueCode][] | readonly { [K in IssueCode]: TextFault<K> }[IssueCode][]; fault?: undefined; group?: undefined }
    | { fault: Fault<C> | TextFault<C>; code?: undefined; faults?: undefined; group?: undefined }
  )
  | { [K in keyof Stated]?: undefined } & { group: GroupSource; code?: undefined; faults?: undefined; fault?: undefined }
) & { held?: readonly string[] }): ToolRejection {
  const faults = input.fault ? [input.fault] : input.faults ?? [];
  const { group, held } = input;
  // Every variant of the input names its code: the `code`, the single `fault`'s, or the group's.
  const code = (group?.code ?? input.fault?.code ?? input.code) as string;
  const reason = (group?.reason ?? (faults.length > 0 ? renderReason(input.reasonGroup ?? 'shared', faults) : code)).trim();
  if (!reason) throw new Error('makeRejection: reason must not be empty');
  const typed = faults.flatMap(({ code, path, facts, stated, typed: isTyped }) =>
    (path && isTyped !== false ? [{ path: path.join('.'), code, ...facts, ...(stated ? { stated } : {}) }] : []));
  const errors = mergeToolErrors([...(group?.errors ?? input.errors ?? []), ...typed].map(error =>
    (error.path === '' || ISSUE_PATH_GRAMMAR.test(error.path) ? error : { ...error, path: '' })));
  const located = faults.flatMap(fault => (fault.path && fault.typed === false ? [fault.path.join('.')] : []));
  const issuePaths = [...new Set(group?.issuePaths ?? input.issuePaths ?? [...errors.map(error => error.path), ...located])]
    .filter((path) => ISSUE_PATH_GRAMMAR.test(path));
  const texts = faults.flatMap(fault => faultText(fault, 'hint') ?? []);
  const hints = input.hintGroup === 'each' ? texts : [...new Set(texts)];
  const hint = group ? group.hint : hints.length > 0 ? hints.join(' ') : undefined;
  const detail = withChecks(group?.detail ?? input.detail, group?.checks ?? input.checks);
  const entryIds = group?.entryIds ?? input.entryIds;
  return {
    code,
    reason,
    ...(hint !== undefined ? { hint } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(issuePaths.length > 0 ? { issuePaths } : {}),
    ...(entryIds?.length ? { entryIds: [...entryIds] } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    ...(held ? { held: [...held] } : {}),
  };
}

/**
 * Unions independently assessed rejections into one ({@link joinRejections}), with the fields the
 * session holds for the retry (`held`); one rejection with neither is its own union.
 */
export function combineToolRejections(rejections: readonly ToolRejection[], { resend, held }: { resend?: Resend; held?: readonly string[] } = {}): ToolRejection {
  if (rejections.length === 0) throw new Error('Cannot combine an empty rejection set.');
  return rejections.length === 1 && resend === undefined && held === undefined ? rejections[0] : makeRejection({ group: joinRejections(rejections, resend), held });
}

/** The exit a missing or mistyped field that takes `null` adds to its correction. */
const NULL_EXIT = 'Send null when it does not apply.';

/**
 * Parses leading comma-joined pattern JSON Pointers (where `*` indexes array items as `0`) from
 * a fault line; returns `null` when the line carries no leading pointer header.
 */
function faultLinePointerPaths(line: string): PropertyKey[][] | null {
  const match = /^(\/[^:]+):(?:\s|$)/.exec(line);
  if (!match) return null;
  const pointers = match[1]!.split(', ').map(token => token.trim());
  if (!pointers.every(token => token.startsWith('/'))) return null;
  return pointers.map(pointer =>
    pointer.slice(1).split('/').map(segment => {
      const unescaped = segment.replace(/~1/g, '/').replace(/~0/g, '~');
      return /^(\d+|\*)$/.test(unescaped) ? Number(unescaped === '*' ? 0 : unescaped) : unescaped;
    }),
  );
}

/**
 * Whether at least one JSON Pointer named by `line` exists in `schema` (e.g. drops procedure-only
 * `writes_to` fault lines from a view or BB hop). Non-pointer lines and lines checked without a
 * `schema` pass through unchanged.
 */
export function faultLineAppliesToSchema(line: string, schema: z.ZodType | undefined): boolean {
  if (!schema) return true;
  const paths = faultLinePointerPaths(line);
  if (paths === null) return true;
  if (line.includes(ISSUES.unknown_key.label)) {
    const root = jsonSchemaNodeAt(schema, []);
    return root !== undefined && paths.some(path =>
      path.length > 0 && jsonSchemaNodeAt(schema, path.slice(0, -1)) !== undefined && definesKey(root, String(path.at(-1))));
  }
  return paths.some(path => jsonSchemaNodeAt(schema, path) !== undefined);
}

/** The served schema path of a dotted fault path: an index segment addresses list items. */
function schemaPath(path: string): PropertyKey[] {
  return path.split('.').filter(Boolean).map(key => (/^\d+$/.test(key) ? Number(key) : key));
}

/**
 * The repair of one fault: the direct send of a mistyped object or array, else its table
 * correction, and for a mistyped or missing field that accepts `null` the null exit after it. A
 * field whose check takes only `null` has the null exit alone.
 */
function faultCorrection(error: ToolError, schema: z.ZodType | undefined): string[] {
  const node = error.code === 'type' || error.code === 'json_text' || error.code === 'missing' ? jsonSchemaNodeAt(schema, schemaPath(error.path)) : undefined;
  const object = (error.code === 'type' || error.code === 'json_text') && error.types?.[0] !== 'null' && node && unwrapNullable(node).properties;
  const row: IssueText = ISSUES[error.code];
  const correction = object
    ? 'Send the object directly.'
    : (error.code === 'type' || error.code === 'json_text') && error.types?.[0] === 'array' ? 'Send the array directly.' : variantPart(error.code, error.variant, 'hint') ?? row.correction;
  const lines = correction === undefined ? [] : [correction];
  // A field the call owes parses no `null`: the exit is for the fields that take it.
  const owed = !error.path.includes('.') && owedFields(() => schema).includes(error.path);
  return node && acceptsNull(node) && !owed ? [...lines, NULL_EXIT] : lines;
}

/** JSON Pointers that locate a fault, led by its primary path. */
const faultPointers = (path: string, relatedPaths: readonly string[] = []): string[] =>
  [path, ...relatedPaths].map(part => jsonPointer(part.split('.')));

interface PointerLedReason {
  pointers: string[];
  text: string;
  conflict?: ToolError;
}

/**
 * The model-facing lines of a rejection's faults: one `<pointer>: label. correction` line per path
 * with a correction the rejection does not already state (`stated`); paths with the same text share
 * one line. In `pattern` mode (`<recent_rejections>`, which no longer holds the feedback) list
 * indexes read `*`, every path has a line, a reason line led by pointers is served as feedback 1
 * states it ({@link pointerLedReasons}) and an unknown key has one only when the schema defines it.
 *
 * @param schema - The tool's input schema as served; names the shape of a mistyped object and the
 *   null exit of a nullable field.
 */
export function renderFaults(rejection: ToolRejection, schema?: () => z.ZodType | undefined, mode: { readonly pattern?: true } = {}): string[] {
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []);
  const keyOfSchema = (path: string) => {
    const at = schemaPath(path);
    return at.length > 0 && !jsonSchemaNodeAt(served, at) && root !== undefined && definesKey(root, String(at.at(-1)));
  };
  const errors = rejection.errors ?? [];
  const conflicts = new Map<string, PointerLedReason>();
  if (mode.pattern) {
    for (const error of errors) {
      if (!error.relatedPaths) continue;
      const pointers = faultPointers(error.path, error.relatedPaths);
      const text = faultText({ code: error.code }, 'reason')!;
      conflicts.set(`${pointers.join(', ')}: ${text}`, { pointers, text, conflict: error });
    }
  }
  const led = mode.pattern ? pointerLedReasons(rejection, conflicts) : [];
  const named = new Set(led.filter(line => !line.conflict).flatMap(line => [...line.pointers, ...line.sides]));
  const byPath = new Map<string, ToolError[]>();
  for (const error of errors) {
    if (mode.pattern && (error.relatedPaths || named.has(jsonPointer(error.path.split('.')))
      || (error.code === 'unknown_key' && !keyOfSchema(error.path)))) continue;
    byPath.set(error.path, [...(byPath.get(error.path) ?? []), error]);
  }
  const lines = new Map<string, string[]>();
  for (const [path, errors] of byPath) {
    const labels = [...new Set(errors.map(error => ISSUES[error.code].label))].join('; ');
    const corrections = [...new Set(errors.filter(error => mode.pattern || !error.stated).flatMap(error => faultCorrection(error, served)))];
    if (corrections.length === 0 && !mode.pattern) continue;
    const text = [`${labels}.`, ...corrections].join(' ');
    lines.set(text, [...(lines.get(text) ?? []), path]);
  }
  const pointer = (path: string) => (mode.pattern ? wildcardIndexes(jsonPointer(path.split('.'))) : jsonPointer(path.split('.')));
  const faultLines = [...lines].map(([text, paths]) => [[...new Set(paths.filter(Boolean).map(pointer))].join(', '), text].filter(Boolean).join(': '));
  const reasonLines = led.map(({ pointers, sides, text, conflict }) => {
    const faults = conflict ? [conflict] : errors.filter(error => !error.relatedPaths
      && pointers.includes(jsonPointer(error.path.split('.'))));
    const corrections = [...new Set(faults.flatMap(error => faultCorrection(error, served)))];
    const paths = [...new Set([...pointers, ...sides].map(wildcardIndexes))];
    return `${paths.join(', ')}: ${[text, ...corrections].join(' ').replace(POINTER_TOKEN, wildcardIndexes)}`;
  });
  return [...new Set([...faultLines, ...reasonLines])];
}

/** A JSON Pointer inside a sentence. */
const POINTER_TOKEN = /\/[^\s,;:.]+/g;

/** Keeps the feedback order while taking conflict locations from their typed faults. */
function pointerLedReasons(
  rejection: ToolRejection,
  conflicts: ReadonlyMap<string, PointerLedReason>,
): Array<PointerLedReason & { sides: string[] }> {
  const led = rejection.reason.split('\n').flatMap<PointerLedReason>(line => {
    const conflict = conflicts.get(line);
    if (conflict) return [conflict];
    const header = /^(\/[^:]+): /.exec(line)?.[1];
    const pointers = header?.split(', ') ?? [];
    return header && pointers.every(pointer => /^\/\S*$/.test(pointer)) ? [{ pointers, text: line.slice(header.length + 2) }] : [];
  });
  const named = new Set([...led.flatMap(line => line.pointers), ...(rejection.errors ?? []).map(error => jsonPointer(error.path.split('.')))]);
  const sides = (rejection.issuePaths ?? []).map(path => jsonPointer(path.split('.'))).filter(side => !named.has(side));
  return led.map(line => ({ ...line, sides: line.conflict ? [] :
    (line.text.match(POINTER_TOKEN) ?? []).filter(token => sides.some(side => token.startsWith(`${side}/`))) }));
}

/**
 * A fault the feedback levels answer: its dotted path and issue or rejection code, with the facts
 * a schema fault carries.
 */
type LevelFault = { path: string; code: string } & Partial<Pick<ToolError, 'values' | 'types' | 'bound' | 'listed' | 'taken' | 'accepts' | 'example' | 'variant' | 'relatedPaths'>>;

/** The faults of a rejection: its typed errors, else its code at each issue path. */
function levelFaults(rejection: ToolRejection): LevelFault[] {
  const errors = rejection.errors ?? [];
  return errors.length > 0 ? errors : (rejection.issuePaths ?? []).map(path => ({ path, code: rejection.code }));
}

/**
 * The faults of a rejection by class (feedback 3): `facts` (the loaded model decides:
 * the exit) and `constraints` (the served schema or the check's own rule decides: steps and an
 * example).
 * @internal
 */
export function faultClasses(rejection: ToolRejection): { facts: LevelFault[]; constraints: LevelFault[] } {
  const faults = levelFaults(rejection);
  return { facts: faults.filter(fault => isFactFault(fault, checksOf(rejection))), constraints: faults.filter(fault => !isFactFault(fault, checksOf(rejection))) };
}

/**
 * Whether a fault is a fact: the loaded model does not confirm the object it names. Its
 * own issue row decides ({@link IssueText.fact}); a generic content code is a fact only where a
 * check's facts cover its path. Every other fault is a constraint the served schema or the check's
 * own rule decides.
 */
function isFactFault(fault: LevelFault, checks: readonly CheckFact[] = []): boolean {
  const fact = ROWS[fault.code]?.fact;
  return fact === true || (fact === 'checked' && (fault.accepts !== undefined || checks.some(check => (check.accepts || check.columns || check.unlinkable) && coversPath(check.path, fault.path))));
}

/**
 * Whether a check at `checked` covers the fault at `path`: the same path, or the same field of
 * another list entry (a check holds its facts once for every entry of its field, list indexes
 * read as any). A parent or child path is another fault.
 */
function coversPath(checked: string, path: string): boolean {
  const field = (value: string) => value.split('.').map(segment => (/^\d+$/.test(segment) ? '*' : segment)).join('.');
  return field(checked) === field(path);
}

/**
 * Whether a node is an object with fields or a list of such objects, which a shape line
 * describes.
 */
function hasStructure(node: JsonSchemaShape): boolean {
  const list = listBranch(node);
  return objectBranch(node) !== undefined || (list?.items !== undefined && objectBranch(list.items) !== undefined);
}

/** The description of a node, else the list's own for an entry of it (an entry carries none). */
function describedBy(served: z.ZodType | undefined, segments: readonly PropertyKey[]): string | undefined {
  const own = (at: readonly PropertyKey[]) => schemaBranches(jsonSchemaNodeAt(served, at) ?? {}).map(variant => variant.description).find(Boolean)?.trim();
  return own(segments) ?? (typeof segments.at(-1) === 'number' ? own(segments.slice(0, -1)) : undefined);
}

/** A faulted field with no structure of its own: the node feedback 2 tells the meaning of. */
interface FieldFact {
  readonly pointer: string;
  readonly node: JsonSchemaShape;
  readonly faults: readonly LevelFault[];
  readonly inherited: string | undefined;
}

/**
 * Feedback 2's facts by kind, in the order they are served: `head` the homes, prose, shapes and
 * placeless lines (with no fault, the step's terminal and offered tools), `fields` the faulted
 * fields whose meaning or constraints follow ({@link meaningLines}), `tail` the readers.
 */
interface FeedbackFactParts {
  readonly head: string[];
  readonly fields: FieldFact[];
  readonly tail: string[];
}

/**
 * Feedback 2: the facts feedback 1 lacked, from the served schema alone (never a sent value). An
 * unknown key gets the nearest enclosing object that defines it, the home of prose and the shape of
 * the object it was sent in; any other fault the shape of its object or list, else the field's
 * meaning and the constraints of its schema the fault did not state. A fault with no path gets the
 * tool that ends the step and the tools this step offers.
 *
 * @param schema - The tool's input schema as served when the rejection renders.
 * @param context - The rejected tool, the tool that ends the step and the tools the step offers.
 */
function feedbackFactParts(rejection: ToolRejection, schema: (() => z.ZodType | undefined) | undefined, context: FeedbackContext): FeedbackFactParts {
  const faults = levelFaults(rejection);
  const none: FeedbackFactParts = { head: [], fields: [], tail: [] };
  // The rejected tool is no way out, even when it ends the step.
  if (faults.length === 0) return { ...none, head: [...(context.terminal && context.terminal.tool !== context.toolName ? stepTerminal(context.terminal) : []), ...offeredTools(context)] };
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []);
  if (!root) return none;
  const homes = new Set<string>();
  const shapes = new Map<string, string>();
  const fields: FieldFact[] = [];
  const placeless = new Set<string>();
  let unknownKeys = false;
  for (const fault of faults) {
    const segments = schemaPath(fault.path);
    const node = jsonSchemaNodeAt(served, segments);
    if (fault.code !== 'unknown_key') {
      if (!node) continue;
      const pointer = jsonPointer(segments);
      // A field taken only as null has no object shape to state; its description says when.
      if (hasStructure(node) && fault.types?.[0] !== 'null') shapes.set(pointer, shapeOf(node, segments.length === 0 ? 1 : Infinity));
      else if (!fields.some(field => field.pointer === pointer)) fields.push({ pointer, node, faults: faults.filter(other => other.path === fault.path), inherited: describedBy(served, segments) });
      continue;
    }
    // A key too long to echo is reported at its object's path, so the key itself is unknown here.
    const key = fault.path !== '' && !node ? String(segments.at(-1)) : undefined;
    const at = key === undefined ? segments : segments.slice(0, -1);
    const object = jsonSchemaNodeAt(served, at);
    if (!object || !objectBranch(object)) continue;
    unknownKeys = true;
    if (key !== undefined) {
      const home = ancestorHome(served, at, key);
      if (home) homes.add(`${quoteKey(key)} is a field of ${jsonPointer(home.slice(0, -1)) || 'the call'}: ${jsonPointer(home)}.`);
    }
    if (at.length > 0) shapes.set(jsonPointer(at), shapeOf(object));
    else {
      if (key !== undefined && !definesKey(root, key)) {
        placeless.add(`No field of ${context.toolName} at any level is named ${quoteKey(key)}; it has no place in this call.`);
      }
      shapes.set('', shapeOf(root, 1));
    }
  }
  const home = answerHomes(root);
  const prose = home.length > 0 && (unknownKeys || faults.some(fault => {
    const row = ROWS[fault.code];
    const variant = fault.variant ? row?.texts?.[fault.variant] : undefined;
    return isFactFault(fault, checksOf(rejection)) || row?.prose || (typeof variant === 'object' && variant.prose);
  })) ? `Prose goes in ${home.join(' or ')}.` : undefined;
  // A shape inside another listed shape is already served by it.
  const outermost = [...shapes].filter(([at]) => ![...shapes.keys()].some(other => other !== '' && other !== at && at.startsWith(`${other}/`)));
  return {
    head: [
      ...homes,
      ...(prose ? [prose] : []),
      ...mergeIndexed(outermost.map(([at, shape]) => [at, shape] as const))
        .map(([at, shape]) => `${at ? `${at} is` : 'The call is'} shaped ${shape}.`),
      ...placeless,
    ],
    fields,
    tail: factReaders(checksOf(rejection), context),
  };
}

/** The meaning lines of the faulted fields, `describe` as in {@link fieldMeaning}. */
function meaningLines(fields: readonly FieldFact[], describe: boolean): string[] {
  const texts = fields.flatMap(({ pointer, node, faults, inherited }) => fieldMeaning(node, pointer, faults, describe, inherited).map(text => [pointer, text.slice(pointer.length)] as const));
  return mergeIndexed(texts).map(([at, tail]) => `${at}${tail}`);
}

/**
 * Pointers that differ only in list indexes and carry the same text share one line, the indexes
 * written `*`, as in `/column_flow/*` followed by `/upstream_columns`: the item shape or meaning is
 * stated once, not per entry.
 */
function mergeIndexed(entries: ReadonlyArray<readonly [string, string]>): Array<[string, string]> {
  const byText = new Map<string, string[]>();
  for (const [pointer, text] of entries) byText.set(text, [...(byText.get(text) ?? []), pointer]);
  return [...byText].flatMap(([text, pointers]) => {
    const parts = pointers.map(pointer => pointer.split('/'));
    const mergeable = parts.length > 1 && parts.every(part => part.length === parts[0]!.length)
      && parts[0]!.every((segment, at) => parts.every(part => part[at] === segment) || parts.every(part => /^\d+$/.test(part[at]!)));
    if (!mergeable) return pointers.map(pointer => [pointer, text] as [string, string]);
    return [[parts[0]!.map((segment, at) => (parts.every(part => part[at] === segment) ? segment : '*')).join('/'), text] as [string, string]];
  });
}

/**
 * The pointers where answer prose goes: the served section fields, else the text of the entries of
 * a served `sections` list.
 */
function answerHomes(root: JsonSchemaShape | undefined): string[] {
  const properties = propertiesOf(root ?? {});
  const sections = (['business', 'technical'] as const).map(sectionField).filter(field => Object.hasOwn(properties, field)).map(field => jsonPointer([field]));
  if (sections.length > 0) return sections;
  const entries = listBranch(properties?.sections ?? {})?.items;
  return entries && Object.hasOwn(propertiesOf(entries), 'text') ? ['/sections/*/text'] : [];
}

/**
 * Whether `path` names a `present_result` node-id field (never a section label or evidence text
 * path).
 */
const isNodeIdPath = (path: unknown): boolean => typeof path === 'string' && /(?:^|\.)(?:add_|prune_)?node_ids?(?:\.\d+)?$/.test(path);

/**
 * Feedback 2, the read tool that returns facts a check holds but the reply lacks, when the step
 * offers it and its default read is not already visible in context: the node ids on screen (when
 * a check accepts node ids), the columns of the focus's neighbors.
 */
function factReaders(checks: readonly CheckFact[], context: FeedbackContext): string[] {
  const offered = (tool: string) => context.offered?.includes(tool) === true && !context.alreadyRead?.includes(tool);
  return [
    ...(checks.some(check => check.graph || (isNodeIdPath(check.path) && check.accepts)) && offered('lineage_get_screen_state')
      ? ['`lineage_get_screen_state` returns every node id on screen.'] : []),
    ...(checks.some(check => check.columns) && offered('lineage_get_neighbor_columns')
      ? ['`lineage_get_neighbor_columns` returns the columns of the focus\'s neighbors.'] : []),
  ];
}

/** What the feedback levels read beyond the rejection and its tool's schema. @internal */
export interface FeedbackContext {
  /** The tool the rejected call named. */
  readonly toolName: string;
  /** The tool that ends the step and its schema as served; `ending`: every tool that ends it. */
  readonly terminal?: { readonly tool: string; readonly schema: () => z.ZodType | undefined; readonly ending?: string };
  /** The names of the tools the step offers. */
  readonly offered?: readonly string[];
  /** Offered tool names whose default read observation is already visible in context. */
  readonly alreadyRead?: readonly string[];
  /** Whether the rejected tool's call ends the step (the tool policy of its stage). */
  readonly endsStep: boolean;
}

const OFFERED_TOOLS_PREFIX = 'Tools this step offers:';

/** The tools this step offers, by name. */
function offeredTools(context: FeedbackContext): string[] {
  return context.offered && context.offered.length > 0 ? [`${OFFERED_TOOLS_PREFIX} ${context.offered.map(name => `\`${name}\``).join(', ')}.`] : [];
}

/** The tool that ends the step and its required fields by pointer; empty if it requires none. */
function stepTerminal(terminal: NonNullable<FeedbackContext['terminal']>): string[] {
  const root = jsonSchemaNodeAt(terminal.schema(), []);
  const required = root?.required ?? [];
  // Every served field is required (one static schema): three or more are named as a whole,
  // as the no-call nudge does.
  const whole = required.length > 2 && required.length === Object.keys(root?.properties ?? {}).length;
  const fields = whole ? 'every field of its schema' : required.map(field => jsonPointer([field])).join(', ');
  if (terminal.ending) return [`This step ends with ${terminal.ending}${required.length > 0 ? `; ${terminal.tool} requires ${fields}` : ''}.`];
  return required.length > 0 ? [`This step ends with ${terminal.tool}; it requires ${fields}.`] : [];
}

/**
 * A fault among allowed `values`, or one that accepts only `null`: the field is a choice, whose
 * description tells when each applies.
 */
function isChoice(faults: readonly LevelFault[]): boolean {
  return faults.some(fault => fault.values !== undefined || fault.types?.[0] === 'null');
}

/** The served description of a node, else the one it inherits. */
function descriptionOf(node: JsonSchemaShape, inherited: string | undefined): string | undefined {
  return schemaBranches(node).map(variant => variant.description).find(Boolean)?.trim() ?? inherited;
}

/**
 * The served description of one field and each constraint of its schema (type, enum values,
 * pattern, length or item bounds) its faults did not state: a fault with `values` states the enum,
 * a `type` fault or one with `types` the type, a `size` fault its bound, a format fault
 * (`invalid`) the pattern. The description is the fact where the level adds no fact beyond
 * constraint lines (`describe`: those restate keywords the tool definition carries) or where it
 * tells the values of a choice apart; beside a home, shape or id fact the tool definition holds it.
 *
 * @param inherited - The description of the list the field is an entry of, when it has none.
 */
function fieldMeaning(node: JsonSchemaShape, pointer: string, faults: readonly LevelFault[], describe: boolean, inherited?: string): string[] {
  const description = describe || isChoice(faults) ? descriptionOf(node, inherited) : undefined;
  const branch = schemaBranches(node).find(variant => variant.type !== 'null' && (variant.type || variant.enum)) ?? node;
  const stated = (keyword: string) => faults.some(fault => (keyword === 'enum' ? fault.values !== undefined
    : keyword === 'type' ? fault.code === 'type' || fault.types !== undefined
      : keyword === 'pattern' ? fault.code === 'invalid' : fault.bound?.keyword === keyword));
  const constraints = [
    ...(branch.enum ? [['enum', branch.enum.map(value => JSON.stringify(value)).join(', ')]] : branch.type ? [['type', [branch.type].flat().join(' or ')]] : []),
    ...(branch.pattern ? [['pattern', branch.pattern]] : []),
    ...(['minLength', 'maxLength', 'minItems', 'maxItems'] as const).flatMap(keyword => (branch[keyword] === undefined ? [] : [[keyword, String(branch[keyword])]])),
  ].filter(([keyword]) => !stated(keyword!)).map(([keyword, value]) => `${keyword} ${value}`);
  const schemaText = constraints.length > 0 ? ` ${description ? 'Its schema' : 'schema'}: ${constraints.join(', ')}.` : '';
  if (description) return [`${pointer} means: ${description}${schemaText}`];
  return schemaText ? [`${pointer}${schemaText}`] : [];
}

/** A free-text leaf of an example: no value the schema or a check fact gives, only its bound. */
const PLACEHOLDER = /^<text(?:, at most \d+ characters)?>$/;

/**
 * The JSON type of a served node: its first typed branch that is not `null`; `undefined` when no
 * branch states one.
 */
function servedType(node: JsonSchemaShape | undefined): string | undefined {
  const branch = schemaBranches(node).find(variant => variant.type !== undefined && variant.type !== 'null');
  return branch ? [branch.type].flat().find(type => type !== 'null') : undefined;
}

/**
 * A value the served schema alone gives for a node (never a sent value): the one member of an enum
 * that has one, a const, a number within its bound, a boolean, the required members of an object,
 * one entry of a list and a placeholder for free text; an enum with a choice has none (choosing a
 * member is the AI's decision). A nullable takes its non-null branch.
 */
function exampleOf(node: JsonSchemaShape): unknown {
  const branches = schemaBranches(unwrapNullable(node)).filter(variant => variant.type !== 'null');
  const target = branches.find(variant => variant.enum?.length || variant.const !== undefined) ?? branches.find(variant => variant.type || variant.properties || variant.items) ?? node;
  if (target.enum?.length) return target.enum.length === 1 ? target.enum[0] : undefined;
  if (target.const !== undefined) return target.const;
  const object = objectBranch(target);
  if (object) {
    const keys = object.required ?? Object.keys(object.properties!);
    const members = keys.map(key => [key, exampleOf(object.properties![key] ?? {})] as const);
    return members.some(([, member]) => member === undefined) ? undefined : Object.fromEntries(members);
  }
  const list = listBranch(target);
  if (list) {
    const entry = exampleOf(list.items!);
    return entry === undefined ? undefined : [entry];
  }
  const type = servedType(target);
  if (type === 'array') return [];
  if (type === 'number' || type === 'integer') return Math.min(Math.max(1, target.minimum ?? 1), target.maximum ?? Infinity);
  if (type === 'boolean') return false;
  return `<text${target.maxLength === undefined ? '' : `, at most ${target.maxLength} characters`}>`;
}

/** Whether an example holds a free-text placeholder anywhere: a value no fact or schema gives. */
const holdsPlaceholder = (value: unknown): boolean =>
  typeof value === 'string' ? PLACEHOLDER.test(value) : typeof value === 'object' && value !== null && Object.values(value).some(holdsPlaceholder);

/**
 * A schema fault with its feedback-3 example, when one clears it: the one enum value no other
 * entry holds, else a value the served schema alone gives (a number within the bound, an object
 * or list of such values; never free text or a chosen enum member), applied at the fault's path
 * to the sent call and kept only when the served schema, parsed again, no longer faults that path
 * or below it.
 */
function withProvenExample(error: ToolError, input: unknown, schema: z.ZodType): ToolError {
  if (error.example) return error;
  // A key the object does not take: the example is the object's accepted shape, without it.
  const key = error.code === 'unknown_key' || error.code === 'never';
  const segments = key ? schemaPath(error.path).slice(0, -1) : schemaPath(error.path);
  const path = segments.join('.');
  const node = jsonSchemaNodeAt(schema, segments);
  if (!node) return error;
  const free = error.values?.filter(value => !error.taken?.includes(value));
  const value = error.code === 'enum' ? (free?.length === 1 ? free[0] : undefined) : exampleOf(node);
  const noArgument = segments.length === 0 && Object.keys(objectBranch(node)?.properties ?? {}).length === 0;
  if (value === undefined || (!noArgument && isRemoval(value)) || holdsPlaceholder(value)) return error;
  if (segments.length === 0) return schema.safeParse(value).success ? { ...error, example: { path, value } } : error;
  if (input === null || typeof input !== 'object') return error;
  const repaired = structuredClone(input) as Record<PropertyKey, unknown>;
  let at: Record<PropertyKey, unknown> = repaired;
  for (const [index, segment] of segments.entries()) {
    if (index === segments.length - 1) at[segment] = value;
    else {
      if (at[segment] === null || typeof at[segment] !== 'object') at[segment] = typeof segments[index + 1] === 'number' ? [] : {};
      at = at[segment] as Record<PropertyKey, unknown>;
    }
  }
  const after = schema.safeParse(repaired);
  const still = !after.success && after.error.issues.some(issue => { const at = issue.path.join('.'); return at === path || at.startsWith(`${path}.`); });
  return still ? error : { ...error, example: { path, value } };
}

/** Whether a value clears its field by removal: `null`, an empty list or an empty object. */
const isRemoval = (value: unknown): boolean =>
  value === null || (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0);

/**
 * Feedback 3's example of one fault: the pointer it is for, its line, and whether its step links to
 * it (a value a check fact or an enum gives).
 */
interface FaultExample { readonly pointer: string; readonly line: string; readonly link: boolean }

const exampleLine = (at: readonly PropertyKey[], value: unknown, link: boolean): FaultExample => ({
  link,
  pointer: jsonPointer(at),
  line: `Example for ${jsonPointer(at) || 'the call'}: \`${JSON.stringify(value)}\`.`,
});

/**
 * The example of one fault, never a sent value, a removal (`null`, `[]`, `{}`), a placeholder or
 * a literal of free text: the value its producer applied to the sent call and saw clear the fault
 * (`example`: the served schema re-parsed, or the check re-run), else a value the check accepts at
 * the field (`accepts`, at the row's {@link IssueText.acceptsAt} field or its own; a list field
 * takes one accepted entry), else the row's own rule between two fields. An unknown key, a field
 * the call may not carry and a conflict have none.
 */
function faultExample(fault: LevelFault, served: z.ZodType | undefined, checks: readonly CheckFact[]): FaultExample | undefined {
  const { path, code, values, taken } = fault;
  const segments = schemaPath(path);
  const pointer = jsonPointer(segments);
  // A check's example, or a value the served schema lists, is what the step sets; a number or shape
  // has its own step.
  if (fault.example) {
    const at = schemaPath(fault.example.path);
    const listed = schemaBranches(jsonSchemaNodeAt(served, at) ?? {}).some(branch => branch.enum?.includes(fault.example!.value as never) || (branch.const !== undefined && branch.const === fault.example!.value))
      || fault.values?.includes(String(fault.example!.value)) || checks.some(check => check.path === fault.example!.path && check.accepts?.includes(String(fault.example!.value)));
    return exampleLine(at, fault.example.value, !SCHEMA_ISSUE_CODES.has(fault.code) || listed);
  }
  if (code === 'unknown_key' || code === 'never' || fault.relatedPaths) return undefined;
  // An evidence id: the opening line of a captured block shows the shape.
  if (code === REJECTION_CODES.evidenceIdUnknown) {
    const id = values?.[0];
    return id === undefined ? undefined : { pointer, line: EVIDENCE_ID_TEXT.example(pointer, id), link: false };
  }
  if (code === 'control_character') return { pointer, line: controlCharacterExample(pointer), link: true };
  const free = (list: readonly string[] | undefined) => list?.find(value => !taken?.includes(value));
  const at = ROWS[code]?.acceptsAt;
  if (at && fault.accepts?.length) return exampleLine([...segments.slice(0, -1), at], fault.accepts[0], true);
  const own = free(fault.accepts) ?? free(checks.find(check => check.path === path)?.accepts);
  if (own !== undefined) return exampleLine(segments, own, true);
  // An accepted ID can illustrate a list of strings. An object entry needs its own shape.
  const entry = checks.find(check => check.path === `${path}.0`)?.accepts?.[0];
  if (entry !== undefined && servedType(listBranch(jsonSchemaNodeAt(served, segments) ?? {})?.items) === 'string') return exampleLine(segments, [entry], true);
  const rule = ROWS[code]?.example;
  return rule ? exampleLine([...segments.slice(0, segments.map(segment => typeof segment === 'number').lastIndexOf(true) + 1), ...schemaPath(rule.field)], rule.value, true) : undefined;
}

/**
 * The constraint faults of a rejection (and the fact faults the call cannot leave out) with their
 * examples.
 */
function faultExamples(rejection: ToolRejection, schema: (() => z.ZodType | undefined) | undefined): Array<{ fault: LevelFault; example?: FaultExample }> {
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []) ?? {};
  const checks = checksOf(rejection);
  return levelFaults(rejection)
    .filter(fault => !isFactFault(fault, checks) || isRequiredFact(fault.path, root, schema))
    .map(fault => ({ fault, example: faultExample(fault, served, checks) }));
}

/**
 * Feedback 3, the examples: one per faulted field a constraint decides, each a value the check
 * facts or the served schema accept there ({@link faultExample}); a fact fault has the exit
 * instead, unless the call cannot leave its item out.
 *
 * @param schema - The tool's input schema as served when the rejection renders.
 * @internal
 */
export function renderFeedbackExample(rejection: ToolRejection, schema: (() => z.ZodType | undefined) | undefined): string[] {
  return [...new Set(faultExamples(rejection, schema).flatMap(({ example }) => (example ? [example.line] : [])))];
}

/**
 * The type of a served node in words, for a step that sends the field in that type; `undefined`
 * when the schema names none.
 */
function typeWords(node: JsonSchemaShape | undefined, types?: readonly string[]): string | undefined {
  const words: Record<string, string> = { array: 'an array', object: 'an object', string: 'a string', number: 'a number', integer: 'a number', boolean: 'a boolean' };
  const type = types?.find(name => name in words) ?? servedType(node);
  return type === undefined ? undefined : words[type];
}

/**
 * The step that repairs one fault: the row's own step, else the link to its example, else from
 * its code and the served schema. No step deletes or empties the faulted item: an unknown key's
 * content moves to the enclosing field that defines it, else a sent string to the prose field;
 * any other value names the fields its object takes (the fault's `types`).
 */
function stepOf(fault: LevelFault, served: z.ZodType | undefined, root: JsonSchemaShape, stated: string, example: FaultExample | undefined, checks: readonly CheckFact[]): string | { text: string; moveTo: string[] } | undefined {
  const segments = schemaPath(fault.path);
  const node = jsonSchemaNodeAt(served, segments);
  const pointer = jsonPointer(segments);
  const row = ROWS[fault.code];
  const step = variantPart(fault.code as IssueCode, fault.variant, 'step') ?? row?.step;
  if (step) return typeof step === 'string' ? step : step(pointer);
  // A block can need both a closing line and a valid evidence id.
  const close = checks.some(check => check.path === fault.path && check.unclosedFence)
    ? 'For each SQL opener, put the closing line immediately after its SQL, before any prose or next opener.' : undefined;
  const evidence = fault.code === REJECTION_CODES.evidenceIdUnknown ? EVIDENCE_ID_TEXT.step(pointer, fault.values?.[0] !== undefined) : undefined;
  if (close || evidence) return [close, evidence].filter(Boolean).join(' ');
  if (example?.link) return example.pointer ? `Set ${example.pointer} as in the example.` : 'Send the call as in the example.';
  const prose = (['business', 'technical'] as const).map(sectionField).filter(field => Object.hasOwn(propertiesOf(root), field)).map(field => jsonPointer([field]));
  // A question the check offers no id to resend: its content moves to the prose fields.
  if (row?.proseStep && prose.length > 0) {
    const entry = segments.slice(0, segments.map(segment => typeof segment === 'number').lastIndexOf(true) + 1);
    return row.proseStep(jsonPointer(entry.length > 0 ? entry : segments), prose.join(' or '));
  }
  // The fields an object takes, for a key it does not:
  // `/column_flow/0 takes only "out_col", "upstream_columns".` When feedback 2 already states the
  // parent's shape, the step points at it instead of listing the fields again.
  const takesOnly = (at: readonly PropertyKey[]) => {
    const fields = Object.keys(propertiesOf(jsonSchemaNodeAt(served, at)));
    const parent = jsonPointer(at) || 'The call';
    if (fields.length === 0) return `${parent} takes no field.`;
    if (stated.includes(`${parent} is shaped `)) return `${parent} takes only the fields its shape above names.`;
    return `${parent} takes only ${fields.map(field => JSON.stringify(field)).join(', ')}.`;
  };
  // A fault of the call itself: an unknown key the parent's fields answer; any other names the
  // fields the call requires.
  if (fault.path === '') {
    if (fault.code === 'unknown_key') return takesOnly([]);
    if ((root.required?.length ?? 0) > 0) return `Send ${root.required!.map(field => jsonPointer([field])).join(', ')}.`;
    const type = typeWords(root, fault.types);
    return type ? `Send the call as ${type}.` : undefined;
  }
  const as = (verb: string, tail = '') => {
    const type = typeWords(node, fault.types);
    return `${verb} ${pointer}${type ? ` as ${type}` : ''}${tail}.`;
  };
  switch (fault.code) {
    case 'unknown_key': {
      const key = node ? undefined : String(segments.at(-1));
      const home = key === undefined ? undefined : ancestorHome(served, segments.slice(0, -1), key);
      const move = (to: string[]) => ({ text: `Move the content of ${pointer} to ${to.join(' or ')}.`, moveTo: to });
      if (home) return move([jsonPointer(home)]);
      if (fault.types?.[0] === 'string' && prose.length > 0) return move(prose);
      return takesOnly(key === undefined ? segments : segments.slice(0, -1));
    }
    case 'never':
      return takesOnly(segments.slice(0, -1));
    case 'enum':
      // Every accepted value is held by another entry: the entry repeats one.
      return fault.taken && fault.taken.length === fault.values?.length ? `Merge ${jsonPointer(segments.slice(0, -1))} into the entry that holds the same value.` : `Choose ${pointer} by the meaning of its values.`;
    case 'json_text':
      return as('Send', ', not as text');
    case 'type':
      // A field taken only as null: its object branch's type word would send the model the wrong
      // way; the entry stays.
      return fault.types?.[0] === 'null' ? `Send null for ${pointer}; the rest of its entry stays.` : as('Send');
    case 'missing':
      return as('Add');
    case 'size':
      return fault.bound ? `Bring ${pointer} within ${fault.bound.keyword} ${fault.bound.limit}.` : `Bring ${pointer} within its bound.`;
    default:
      // A rule the reason or hint states has no step of its own; the label is the step only where
      // no earlier line states it.
      if (fault.code === 'invalid' || fault.code === REJECTION_CODES.validation || fault.code === REJECTION_CODES.invalidInput
        || fault.code === 'question_not_neighbor' || fault.code === 'prune_absent' || fault.code === 'control_character') return undefined;
      return row?.category === 'value' && !stated.includes(row.label) ? `Correct ${pointer}: ${row.label}.` : undefined;
  }
}

/**
 * The way out of the loop other than repairing the call: end the step with the tool it requires
 * (every tool that ends it, when several do), else (a step that takes a text answer) call another
 * tool or answer without a tool call; the rejected tool is no way out, even when the step requires
 * it.
 */
function wayOut(context: FeedbackContext): string[] {
  if (!context.terminal) return ['Alternative: call another tool this step offers, or answer without a tool call.'];
  if (context.terminal.tool === context.toolName) return ['Alternative: call another tool this step offers.'];
  return [`Alternative: end the step with ${context.terminal.ending ?? context.terminal.tool}.`];
}

/** The call-out under which a left-out item is recorded in the answer text. */
const NOT_IN_MODEL_CALL_OUT = '"Not in the loaded model:"';

/**
 * The item a fact fault leaves out: the faulted id itself (`/sections/4/node_ids/1`, or
 * `/sections/4/node_ids/*` where the entry's only id list is checked), else its last list entry,
 * else its top-level field when the call may omit it. `empty` is a required list sent as `[]`,
 * `required` what the call cannot omit (a required field, or an entry of a list with a minimum
 * length); `undefined` for a fault of the call itself.
 */
function leaveOut(path: string, root: JsonSchemaShape, schema: (() => z.ZodType | undefined) | undefined): { item: string } | { empty: string } | { required: string } | undefined {
  const segments = schemaPath(path);
  if (segments.length === 0) return undefined;
  const entry = segments.map(segment => typeof segment === 'number').lastIndexOf(true);
  if (entry >= 0) {
    const entryPath = segments.slice(0, entry + 1);
    const served = schema?.();
    // An entry whose only list of ids is faulted loses those ids, not itself.
    const lists = Object.entries(propertiesOf(entry === segments.length - 1 ? jsonSchemaNodeAt(served, entryPath) : undefined))
      .filter(([, node]) => servedType(listBranch(node)?.items) === 'string');
    const ids = lists.length === 1 ? [...entryPath, lists[0]![0]] : undefined;
    const target = ids ?? entryPath;
    const owner = jsonSchemaNodeAt(served, ids ?? entryPath.slice(0, -1));
    // A list with a minimum length keeps its entries: one left out could empty it.
    if ((owner ? listBranch(owner)?.minItems ?? 0 : 0) > 0) return { required: jsonPointer(target) };
    return { item: ids ? `${jsonPointer(ids)}/*` : jsonPointer(entryPath) };
  }
  const field = jsonPointer(segments.slice(0, 1));
  if (!(objectBranch(root)?.required ?? []).includes(String(segments[0]))) return { item: field };
  return schema && acceptsEmptyList(schema, String(segments[0])) ? { empty: field } : { required: field };
}

/** Whether a fact fault is at a field the call cannot omit, so it has no exit. */
function isRequiredFact(path: string, root: JsonSchemaShape, schema: (() => z.ZodType | undefined) | undefined): boolean {
  const found = leaveOut(path, root, schema);
  return found === undefined || 'required' in found;
}

/**
 * Feedback 3 for a fact fault, the exit: a reply naming an object, neighbor or column the loaded
 * model does not confirm may be right where the model is incomplete. It names the items to leave
 * out of the checked fields and where the answer text records them under a call-out. A call that
 * does not end the step is left out whole and the step ends with its terminal tool. A constraint
 * fault has no exit: its fix is the steps and the example.
 *
 * @param facts - The fact faults of the rejection ({@link faultClasses}); none gives no exit.
 * @internal
 */
export function renderFeedbackExit(
  facts: readonly LevelFault[],
  schema: (() => z.ZodType | undefined) | undefined,
  context: FeedbackContext,
): string[] {
  if (facts.length === 0) return [];
  const root = jsonSchemaNodeAt(schema?.(), []) ?? {};
  const home = (at: JsonSchemaShape | undefined) => { const homes = answerHomes(at); return homes.length > 0 ? homes.join(' or ') : undefined; };
  if (!context.endsStep) {
    const target = context.terminal?.tool;
    const where = home(jsonSchemaNodeAt(context.terminal?.schema(), []));
    // A terminal tool with no prose field has no place to record it: the clause is not served.
    const record = where ? `, recording it in ${where} under the call-out ${NOT_IN_MODEL_CALL_OUT}` : target ? '' : `, recording it in the answer under the call-out ${NOT_IN_MODEL_CALL_OUT}`;
    return [`If the loaded model lacks it, leave this call out and ${target ? `end the step with ${target}` : 'answer without a tool call'}${record}.`];
  }
  const items = new Set<string>();
  const emptied = new Set<string>();
  const required = new Set<string>();
  for (const fault of facts) {
    const found = leaveOut(fault.path, root, schema);
    if (found && 'item' in found) items.add(found.item);
    else if (found && 'empty' in found) emptied.add(found.empty);
    else if (found) required.add(found.required);
  }
  const where = home(root);
  // Entries of one list read as one, `/highlight_groups/*/node_ids/*`; a lone entry keeps its
  // index.
  const byField = new Map<string, string[]>();
  for (const item of items) byField.set(wildcardIndexes(item), [...(byField.get(wildcardIndexes(item)) ?? []), item]);
  const leaving = [...byField].map(([field, entries]) => (entries.length > 1 ? field : entries[0]!));
  const many = items.size + emptied.size > 1;
  const action = [...(leaving.length > 0 ? [`leave out ${leaving.join(', ')}`] : []), ...[...emptied].map(field => `send ${field} as []`)].join(', ');
  return [
    ...(items.size + emptied.size > 0 ? [`If the loaded model lacks ${many ? 'them' : 'it'}, ${action}${where ? ` and record ${many ? 'them' : 'it'} in ${where} under the call-out ${NOT_IN_MODEL_CALL_OUT}` : ''}.`] : []),
    ...(required.size > 0 ? [`${[...required].join(', ')} cannot be left out: the call requires ${required.size > 1 ? 'them' : 'it'}.`] : []),
    ...(items.size + emptied.size === 0 && !context.terminal ? wayOut(context) : []),
  ];
}

/**
 * Feedback 3 for a constraint fault, from the faults and the served schema alone (never a sent
 * value). A rejection with no fault gets the way out ({@link wayOut}). Otherwise the numbered
 * steps: one per faulted field whose repair the earlier text does not already state (several
 * steps at one field are one step offering each). A constraint fault has no exit, not even to omit
 * its field; a fact fault has no step ({@link renderFeedbackExit}).
 *
 * @param schema - The tool's input schema as served when the rejection renders.
 * @param stated - The text the earlier levels hold; a step it already states is not repeated.
 * @internal
 */
export function renderFeedbackSteps(
  rejection: ToolRejection,
  schema: (() => z.ZodType | undefined) | undefined,
  context: FeedbackContext,
  stated: string,
): RejectionLine[] {
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []) ?? {};
  if (levelFaults(rejection).length === 0) return wayOut(context).map(text => ({ kind: 'exit', text }));
  // Two steps at one field are one step offering both.
  const checks = checksOf(rejection);
  const byField = new Map<string, Map<string, StepRepair[]>>();
  for (const { fault, example } of faultExamples(rejection, schema)) {
    const found = stepOf(fault, served, root, stated, example, checks);
    const step = typeof found === 'string' ? found : found?.text;
    if (step === undefined || stated.includes(step)) continue;
    const field = jsonPointer(schemaPath(fault.path));
    const choices = byField.get(field) ?? new Map<string, StepRepair[]>();
    choices.set(step, [...(choices.get(step) ?? []), { code: fault.code, pointer: field, ...(typeof found === 'object' ? { moveTo: found.moveTo } : {}) }]);
    byField.set(field, choices);
  }
  const joined = [...byField].map(([field, choices]) => [field, [...choices.keys()]
    .map((step, index) => (index === 0 ? step : `${step.charAt(0).toLowerCase()}${step.slice(1)}`)).join(' or ').replace(/\. or /g, ', or '), [...choices.values()].flat()] as const);
  // Entries of one list whose steps differ only in the index are one step, `/sections/*/text`.
  const merged = new Map<string, Array<readonly [string, StepRepair[]]>>();
  for (const [field, step, repairs] of joined) {
    const key = step.split(field).join(wildcardIndexes(field));
    merged.set(key, [...(merged.get(key) ?? []), [step, repairs]]);
  }
  const steps = new Map<string, StepRepair[]>();
  for (const [key, group] of merged) {
    const text = group.length > 1 ? key : group[0]![0];
    steps.set(text, [...(steps.get(text) ?? []), ...group.flatMap(([, repairs]) => repairs)]);
  }
  return [...steps].map(([text, repairs], index) => ({ kind: 'step', text: `${index + 1}. ${text}`, repairs }));
}

/**
 * The held `lineage_present_result` repair draft as the resend rule names it, by JSON Pointer: the
 * fields it holds, its lists whose resent entries merge into the held ones (by key or index), so no
 * whole-list clause applies to them, and the held entries a repair replaces by `index`.
 */
export interface HeldDraftRepairContent {
  readonly fields: readonly string[];
  readonly merged: readonly string[];
  readonly entries?: readonly string[];
  readonly labelKeyed?: readonly string[];
}

/** The call a rejection answers, as {@link renderRejection} renders it. */
export interface RejectedCall {
  readonly toolName: string;
  /** The tool's input schema as served when the rejection renders. */
  readonly schema?: () => z.ZodType | undefined;
  /** The tool that ends the step, with its served schema. */
  readonly terminal?: FeedbackContext['terminal'];
  /** The names of the tools the step offers. */
  readonly offered?: FeedbackContext['offered'];
  /** Offered tool names whose default read observation is already visible in context. */
  readonly alreadyRead?: FeedbackContext['alreadyRead'];
  /** The tools whose accepted call ends the step. */
  readonly stepEnding: ReadonlySet<string>;
  /**
   * The reply made no call: `toolName` is the tool it should have called, so every offered tool is
   * listed.
   */
  readonly noCall?: true;
}

/** The fault a step repairs: its code and JSON Pointer, and for a move the fields it moves to. */
interface StepRepair {
  readonly code: string;
  readonly pointer: string;
  readonly moveTo?: readonly string[];
}

/**
 * One part of a rejection's text and what it is: the reason is one `fault` part, however many text
 * lines it holds.
 * @internal
 */
export interface RejectionLine {
  readonly kind: 'fault' | 'hint' | 'resend' | 'fact' | 'example' | 'step' | 'exit';
  readonly text: string;
  readonly repairs?: readonly StepRepair[];
  /** The resend rule's held fields an empty form keeps, by JSON Pointer. */
  readonly keeps?: readonly string[];
}

/**
 * The model-facing content of one rejection as plain text, by feedback level: the lines of
 * {@link renderRejectionLines} joined.
 *
 * @param level - The feedback level, 1 to 3, `toolAttempt.ts` counts.
 * @param previousReply - The rejections the previous reply drew.
 * @param unsent - Fields the retry sends beyond the issue paths (see `correction.unsent`).
 */
export function renderRejection(rejection: ToolRejection, call: RejectedCall, level: number, previousReply: readonly PriorRejection[] = [], unsent: readonly string[] = []): string {
  return renderRejectionLines(rejection, call, level, previousReply, unsent).map(({ text }) => text).join('\n');
}

/**
 * The lines of one rejection's text by feedback level, each with its kind. Level 1: the reason,
 * its fault lines ({@link renderFaults}), its hint and the resend rule ({@link resendRule}). Level
 * 2 adds the facts level 1 lacked ({@link feedbackFactParts}, the check facts, the move of a
 * located fault), never a line it holds. Level 3 adds, for a constraint fault, an example and the
 * numbered steps; for a fact fault the exit. Code, issue paths and detail stay on the paired
 * `ToolMessage.artifact`.
 * @internal
 */
export function renderRejectionLines(rejection: ToolRejection, call: RejectedCall, level: number, previousReply: readonly PriorRejection[] = [], unsent: readonly string[] = []): RejectionLine[] {
  const held = rejection.heldDraft;
  const failed = call.schema ? fieldsToCorrect(rejection.issuePaths ?? [], call.schema, unsent) : [];
  // A held draft's merged lists (keyed or indexed entries) are no whole-list resend.
  const wholeList = wholeListClause(rejection, failed.filter(pointer => !held?.merged.includes(pointer)), call.schema);
  const lines = (kind: RejectionLine['kind'], texts: readonly string[]): RejectionLine[] => texts.map(text => ({ kind, text }));
  const faults = lines('fault', [rejection.reason, ...renderFaults(rejection, call.schema)]);
  const after = resendRule(failed, [...(rejection.held ?? []), ...(held?.fields ?? [])], wholeList, call.schema, held);
  const hint = lines('hint', rejection.hint ? [rejection.hint] : []);
  if (level === 1) return [...faults, ...hint, ...after];
  const joined = (list: readonly RejectionLine[]) => list.map(({ text }) => text).join('\n');
  const stated = joined([...faults, ...hint, ...after]);
  const added = (kind: RejectionLine['kind'], texts: readonly string[]) => lines(kind, texts.filter(text => !stated.includes(text)));
  // The tools to call instead: a rejected call's tool is not among them; a reply with no call
  // rejected none.
  const context: FeedbackContext = { toolName: call.toolName, terminal: call.terminal, offered: call.noCall ? call.offered : call.offered?.filter(name => name !== call.toolName), alreadyRead: call.alreadyRead, endsStep: call.stepEnding.has(call.toolName) };
  const checked = added('fact', checkFacts(rejection));
  const move = added('fact', faultMoveLine(call.toolName, rejection, previousReply));
  const { head, fields, tail } = feedbackFactParts(rejection, call.schema, context);
  // The served description is feedback 2's fact unless a fact beyond constraint lines is added (a
  // home, shape, reader, id or move, or the description of a choice): a constraint line restates
  // keywords the tool definition carries.
  const describe = [...checked, ...move, ...added('fact', [...head, ...tail])].length === 0
    && !fields.some(({ node, faults, inherited }) => isChoice(faults) && descriptionOf(node, inherited));
  const levelTwo = [
    ...faults,
    ...checked,
    ...hint,
    ...added('fact', [...head, ...meaningLines(fields, describe), ...tail]),
    ...after,
    ...move,
  ];
  if (level === 2) return levelTwo;
  return [
    ...levelTwo,
    ...added('example', renderFeedbackExample(rejection, call.schema)),
    ...renderFeedbackSteps(rejection, call.schema, context, joined(levelTwo)),
    ...lines('exit', renderFeedbackExit(faultClasses(rejection).facts, call.schema, context)),
  ];
}

/**
 * The facts a failed check holds: the values each fault's check accepts at its field (`accepts`,
 * at the row's {@link IssueText.acceptsAt} field of its entry), and as data the actual columns of
 * an object, the ids a check accepts at a path with no fault of its own (typed `checks`), or
 * the current result graph's accepted node ids.
 */
function checkFacts(rejection: ToolRejection): string[] {
  const { errors } = rejection;
  const checks = checksOf(rejection);
  const more = (omitted: number | undefined): string => (omitted ? ` and ${omitted} more` : '');
  const columnFacts = checks.flatMap(check => (check.columns ? [`Actual columns of ${check.object}: ${check.columns.join(', ') || '(none)'}.`] : []));
  // Fields that accept the same ids share one line: `/a/0, /b/0 take one of "x".`
  const accepted = new Map<string, string[]>();
  const add = (list: string, pointer: string) => accepted.set(list, [...(accepted.get(list) ?? []), pointer]);
  const listOf = (accepts: readonly string[], omitted?: number) => (accepts.length > 0 ? `one of ${quoteIds(accepts)}${more(omitted)}` : 'no id: no neighbor of the focus is open to it');
  for (const { path, code, accepts, example } of errors ?? []) {
    if (!accepts) continue;
    const at = ROWS[code]?.acceptsAt;
    const field = at ? [...path.split('.').slice(0, -1), at] : path.split('.');
    // The check's proven value at another field of the entry is what it accepts there (the endpoint
    // a link attaches to).
    if (at && example && example.path !== field.join('.')) {
      add(JSON.stringify(example.value), jsonPointer(example.path.split('.')));
      continue;
    }
    if (accepts.length === 0 && at) continue;
    add(listOf(accepts), jsonPointer(field));
  }
  for (const { path, accepts, omitted, graph } of checks) if (accepts && !graph) add(listOf(accepts, omitted), jsonPointer(path.split('.')));
  const facts = [...columnFacts, ...[...accepted].map(([list, all]) => {
    const pointers = [...new Set(all)];
    return `${pointers.join(', ')} ${pointers.length > 1 ? 'take' : 'takes'} ${list}.`;
  })];
  const graph = checks.find(check => check.graph && check.accepts);
  return graph ? [...facts, `Accepted ids (current result graph): ${quoteIds(graph.accepts!)}${more(graph.omitted)}.`] : facts;
}

/**
 * The fields to correct: the top-level field of each failed path the served schema has, and the
 * `unsent` fields the retry sends too, by JSON Pointer. A key the schema lacks is no field to send.
 */
function fieldsToCorrect(issuePaths: readonly string[], schema: () => z.ZodType | undefined, unsent: readonly string[]): string[] {
  return [...new Set([...issuePaths.map(path => path.split('.')[0]).filter(field => isServedField(schema, field)), ...unsent])]
    .map(field => jsonPointer([field]));
}

/**
 * The resend rule's clause for a failed list without a keyed resend rule, by the fault kind: a
 * fault at an entry of the list leaves the unflagged entries to be sent as first sent; a fault of
 * the list itself replaces every entry. The clause of a call with no failed list is `undefined`.
 * @internal
 */
export const WHOLE_LIST_RESEND = {
  entry: 'a failed list is sent whole, the unflagged entries as first sent',
  list: 'a failed list is sent whole, every entry corrected',
} as const;

/** The `invalid` row's variants that state a rule between a list and another field. */
const LIST_RULES: ReadonlySet<string> = new Set(['ids_or_filter', 'entry_ct_columns', 'entry_other_columns', 'refine_bb', 'refine_ct'] satisfies VariantOf<'invalid'>[]);

/** The whole-list clause of the failed lists, `undefined` when no failed field is a served list. */
function wholeListClause(rejection: ToolRejection, failed: readonly string[], schema: (() => z.ZodType | undefined) | undefined): string | undefined {
  if (!schema) return undefined;
  const issuePaths = rejection.issuePaths ?? [];
  // A rule between the list and another field has no whole-list resend: the fix is the other field
  // or the whole value, never an entry of the list.
  const ruled = new Set((rejection.errors ?? []).flatMap(error => (error.code === 'invalid' && error.variant && LIST_RULES.has(error.variant) ? [jsonPointer(error.path.split('.'))] : [])));
  const lists = failed.filter(pointer => isServedList(schema, pointer.slice(1)) && !ruled.has(pointer));
  if (lists.length === 0) return undefined;
  const atEntry = lists.some(pointer => issuePaths.some(path => path.startsWith(`${pointer.slice(1)}.`)));
  return atEntry ? WHOLE_LIST_RESEND.entry : WHOLE_LIST_RESEND.list;
}

/**
 * Opening of the resend rule when nothing is held, so the retry is the full call.
 * @internal
 */
export const NOTHING_HELD = 'Nothing is held';

/**
 * The resend rule by JSON Pointer, from the held state only. With nothing held the full call is
 * resent with the owed fields ({@link owedFields}), this call's failed ones first; otherwise the
 * owed fields are required and the held ones are named as kept by their empty form (every field
 * is served required, so none is left out). A failed list without a
 * keyed resend rule is resent whole. Held entries a repair replaces by `index` are one line before
 * the rule: a highlight group has no empty form that keeps its color and node ids.
 */
function resendRule(failed: readonly string[], held: readonly string[], wholeList: string | undefined,
  schema?: () => z.ZodType | undefined, heldDraft?: HeldDraftRepairContent): RejectionLine[] {
  const owed = schema ? owedFields(schema).map(field => jsonPointer([field])) : [];
  if (held.length === 0 && !heldDraft) {
    if (failed.length === 0) return [];
    const fields = [...failed, ...owed.filter(pointer => !failed.includes(pointer))];
    return [{ kind: 'resend', text: `${NOTHING_HELD}: resend the full call with ${fields.join(', ')}${wholeList ? `; ${wholeList}` : ''}.` }];
  }
  const served = schema ? requiredFields(schema()).map(field => jsonPointer([field])) : failed;
  const required = [...failed.filter(pointer => served.includes(pointer)), ...owed.filter(pointer => !failed.includes(pointer))];
  const kept = [...new Set(held)].filter(pointer => !failed.includes(pointer) && !required.includes(pointer));
  const clauses = [
    ...(required.length > 0 ? [`required fields: ${required.join(', ')}`] : []),
    ...(kept.length > 0 ? [`an empty string, [] or null keeps a held field: ${kept.join(', ')}`] : []),
    ...(wholeList ? [wholeList] : []),
  ].join('; ');
  const entries = heldDraft?.entries ?? [];
  const replace = entries.length > 0 ? [{ kind: 'resend' as const, text: `Replace ${entries.join(', ')}: send each with its index and its other fields as first sent.` }] : [];
  const byLabel = (heldDraft?.labelKeyed ?? []).filter(pointer => failed.includes(pointer))
    .map(pointer => ({ kind: 'resend' as const, text: `Send null at ${pointer}/*/index to match each entry by label.` }));
  return [...replace, ...byLabel, ...(clauses ? [{ kind: 'resend' as const, text: `${clauses.charAt(0).toUpperCase()}${clauses.slice(1)}.`, ...(kept.length > 0 ? { keeps: kept } : {}) }] : [])];
}

/** The character position a located parse fault names in its reason. */
const FAULT_POSITION = /at character (\d+) of \d+/;

/** A rejection of the previous reply, as {@link faultMoveLine} compares it. */
type PriorRejection = Pick<ToolRejection, 'code' | 'reason' | 'issuePaths'> & { readonly toolName: string; readonly issueCodes?: readonly string[] };

/** The sorted issue codes of a rejection's faults. */
export const issueCodes = (errors: readonly ToolError[]): string[] => [...new Set(errors.map(({ code }) => code))].sort();

/**
 * What the last feedback adds when the reply drew the fault of the one before it (same tool, code,
 * paths and issue codes) and that located fault (one that names a character position) changed
 * place: the move. Any other fault adds nothing.
 */
function faultMoveLine(toolName: string, rejection: ToolRejection, previousReply: readonly PriorRejection[]): string[] {
  const key = (values?: readonly string[]) => [...(values ?? [])].sort().join(',');
  const codes = issueCodes(rejection.errors ?? []);
  const previous = previousReply.find(prior =>
    prior.toolName === toolName && prior.code === rejection.code && key(prior.issuePaths) === key(rejection.issuePaths)
    && key(prior.issueCodes) === key(codes));
  const before = previous && FAULT_POSITION.exec(previous.reason);
  const now = FAULT_POSITION.exec(rejection.reason);
  return before && now && before[1] !== now[1] ? [`The fault moved from character ${before[1]} to character ${now[1]}.`] : [];
}

/** A pointer with each list index as an asterisk, so one list's entries read as one field. */
function wildcardIndexes(pointer: string): string {
  return pointer.replace(/\/\d+(?=\/|$)/g, '/*');
}

/** Whether the served schema's field `field` is a list. */
function isServedList(schema: () => z.ZodType | undefined, field: string): boolean {
  const node = jsonSchemaNodeAt(schema(), [field]);
  return node !== undefined && listBranch(node) !== undefined;
}

/**
 * The shape of a schema node: every property in schema order, an object as `{…}`, a list as
 * `[…]` around its item's shape and any other value as `…`; never an enum member or another
 * value.
 *
 * @param depth - Object levels whose properties are spelled out; deeper objects stay `{…}`.
 */
function shapeOf(node: JsonSchemaShape, depth = Infinity): string {
  const object = objectBranch(node);
  if (object) {
    return depth < 1 ? '{…}' : `{${Object.entries(object.properties!).map(([key, field]) => `${JSON.stringify(key)}: ${shapeOf(field, depth - 1)}`).join(', ')}}`;
  }
  const list = listBranch(node);
  return list ? `[${shapeOf(list.items!, depth)}]` : '…';
}

/** The pointer segments of `key` in the nearest object strictly enclosing `at` that defines it. */
function ancestorHome(served: z.ZodType | undefined, at: readonly PropertyKey[], key: string): PropertyKey[] | undefined {
  for (let end = at.length - 1; end >= 0; end--) {
    const ancestor = at.slice(0, end);
    if (Object.hasOwn(propertiesOf(jsonSchemaNodeAt(served, ancestor)), key)) return [...ancestor, key];
  }
  return undefined;
}

/** Whether any object of the node, at any depth, defines `key`. */
function definesKey(node: JsonSchemaShape, key: string): boolean {
  const object = objectBranch(node);
  const list = listBranch(node);
  return (object !== undefined && (Object.hasOwn(object.properties!, key) || Object.values(object.properties!).some(field => definesKey(field, key))))
    || (list !== undefined && definesKey(list.items!, key));
}

/** Whether a received value is text that opens an object or array, where the schema needs one. */
function isStructuredText(issue: z.core.$ZodIssue, received: unknown): issue is Extract<z.core.$ZodIssue, { code: 'invalid_type' }> {
  return issue.code === 'invalid_type' && typeof received === 'string' && /^\s*[[{]/.test(received)
    && (issue.expected === 'object' || issue.expected === 'array');
}

/** Whether that text is not valid JSON. */
const isUnparsedJsonText = (issue: z.core.$ZodIssue, received: unknown) => isStructuredText(issue, received) && parseJson(received as string) === undefined;

/**
 * Enriches one Zod issue's message with the measured size against the bound for
 * `too_big`/`too_small` (models cannot count characters), and names a structured field that
 * arrived as text where a JSON object or array is needed: text that is not valid JSON says so with
 * its first fault by position, short window and edit ({@link locateJsonTextFault}). Beyond that
 * window the received value is never echoed: the rejected call stays in the transcript with its
 * arguments.
 */
function enrichedIssueMessage(issue: z.core.$ZodIssue, received: unknown): string {
  if (issue.code === 'too_big' || issue.code === 'too_small') {
    const size = typeof received === 'string' ? `${received.length} chars` : Array.isArray(received) ? `${received.length} items` : typeof received === 'number' ? `${received}` : undefined;
    return size === undefined ? issue.message : `${size}, ${issue.code === 'too_big' ? `limit ${issue.maximum}` : `minimum ${issue.minimum}`}`;
  }
  if (isStructuredText(issue, received)) {
    if (parseJson(received as string) === undefined) {
      const fault = locateJsonTextFault(received as string);
      return `not valid JSON${fault ? `: ${fault}` : ''}.`;
    }
    return `received text where ${issue.expected === 'array' ? 'an array' : 'an object'} is needed.`;
  }
  return baseIssueMessage(issue);
}

/**
 * The distinct offending key(s) of every `unrecognized_keys` issue on `error`.
 *
 * @returns The offending key names, empty when `error` carries no `unrecognized_keys` issue.
 */
function zodUnrecognizedKeys(error: z.ZodError): string[] {
  return [...new Set(
    error.issues.flatMap((issue) => (issue.code === 'unrecognized_keys' ? issue.keys : [])),
  )];
}

/** The message of one Zod issue, with an `unrecognized_keys` echo of every offending key whole. */
function baseIssueMessage(issue: z.core.$ZodIssue): string {
  return issue.code === 'unrecognized_keys'
    ? `Unrecognized key${issue.keys.length > 1 ? 's' : ''}: ${issue.keys.map(quoteKey).join(', ')}`
    : issue.message;
}

/**
 * The RFC 6901 JSON Pointer a served reason or fault line names: `/sections/2/blocks`; `''` is the
 * call.
 */
export const jsonPointer = (path: readonly PropertyKey[]): string => path.map(key => `/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

/** Whether the served schema has the dotted `path`. */
export function isServedField(schema: () => z.ZodType | undefined, path: string): boolean {
  return jsonSchemaNodeAt(schema(), path.split('.')) !== undefined;
}

/** The top-level fields the served schema requires, in schema order. */
function requiredFields(schema: z.ZodType | undefined): string[] {
  return jsonSchemaNodeAt(schema, [])?.required ?? [];
}

/** The top-level fields the served schema requires that `input` does not send; null is not sent. */
export function unsentRequiredFields(schema: () => z.ZodType | undefined, input: unknown): string[] {
  const sent = isRecord(input) ? input : {};
  return requiredFields(schema()).filter(field => sent[field] == null);
}

/**
 * The empty form of a top-level field's node: `null` where it accepts null, else `""` for a string
 * that is no enum, `[]` for a list; `undefined` for any other node.
 */
function emptyForm(node: JsonSchemaShape | undefined): unknown {
  if (!node) return undefined;
  if (acceptsNull(node)) return null;
  if (schemaBranches(node).some(variant => variant.enum || variant.const !== undefined)) return undefined;
  const types = schemaBranches(node).flatMap(variant => [variant.type ?? []].flat());
  if (types.includes('string')) return '';
  return listBranch(node) ? [] : undefined;
}

/**
 * The top-level fields a retry must send with a value: the served-required fields that have an
 * empty form (`null`, `""` or `[]`) the parse schema rejects, in schema order. A field with no
 * empty form (number, boolean, enum) is part of the full call and is named only when it failed.
 * Derived from the parse of the empty forms, so no tool names its own.
 */
export function owedFields(schema: () => z.ZodType | undefined): string[] {
  const served = schema();
  if (!served) return [];
  const probe: Record<string, unknown> = {};
  for (const field of requiredFields(served)) {
    const empty = emptyForm(jsonSchemaNodeAt(served, [field]));
    if (empty !== undefined) probe[field] = empty;
  }
  const result = served.safeParse(probe);
  const rejected = new Set(result.success ? [] : result.error.issues.map(issue => String(issue.path[0])));
  return Object.keys(probe).filter(field => rejected.has(field));
}

/** Whether top-level `field` is a list without parse-schema `minItems`: `[]` is valid. */
function acceptsEmptyList(schema: () => z.ZodType | undefined, field: string): boolean {
  const node = jsonSchemaNodeAt(schema(), [field]);
  const list = node && listBranch(node);
  return list !== undefined && !list.minItems;
}

/** The parse JSON Schema node (bounds kept) at `path` in `schema`; `undefined` off-schema. */
function jsonSchemaNodeAt(schema: z.ZodType | undefined, path: readonly PropertyKey[]): JsonSchemaShape | undefined {
  if (!schema) return undefined;
  let node = toParseJsonSchema(schema) as JsonSchemaShape;
  for (const key of path) {
    const next: JsonSchemaShape | undefined = schemaBranches(node)
      .map((variant) => (typeof key === 'number' ? variant.items : variant.properties?.[String(key)]))
      .find((candidate) => candidate !== undefined);
    if (!next) return undefined;
    node = next;
  }
  return node;
}

/** The branch of a node that is an object with properties; `undefined` for any other node. */
const objectBranch = (node: JsonSchemaShape): JsonSchemaShape | undefined => schemaBranches(node).find(variant => variant.properties);

/** The branch of a node that is a list; `undefined` for any other node. */
const listBranch = (node: JsonSchemaShape): JsonSchemaShape | undefined => schemaBranches(node).find(variant => variant.items);

/** The properties of a node's object branch; empty for a missing node or any other node. */
const propertiesOf = (node: JsonSchemaShape | undefined): Record<string, JsonSchemaShape> => (node && objectBranch(node)?.properties) ?? {};

/** Whether a node accepts `null`: its own type or one of its branches. */
function acceptsNull(node: JsonSchemaShape): boolean {
  return schemaBranches(node).some(variant => [variant.type ?? []].flat().includes('null'));
}

/** Non-null branch of a nullable node (`anyOf: [X, {type: 'null'}]`); any other node unchanged. */
function unwrapNullable(node: JsonSchemaShape): JsonSchemaShape {
  const branches = node.anyOf;
  if (!branches) return node;
  const nonNull = branches.filter((branch) => branch.type !== 'null');
  return nonNull.length === 1 && nonNull.length < branches.length ? nonNull[0]! : node;
}

/**
 * Hint for `unrecognized_keys` issues, one sentence per object by JSON Pointer (the call for a
 * root issue) that holds a key an entry of one of its lists defines: the key moves into an entry of
 * that list, so a flattened entry key keeps its value; where every sent entry of the list already
 * carries it, the sentence states that instead. Any other key has no sentence, its fault line gives
 * fault and pointer, and the object's fields are feedback 2's ({@link feedbackFactParts}).
 *
 * @param input - The rejected payload; tells the entries that carry the key.
 * @returns The object-directed hint, empty when no key has a home; `undefined` when the schema is
 *   absent or does not resolve the object, so the caller keeps the nested-key wording.
 */
function objectKeyHint(error: z.ZodError, input: unknown, schema: z.ZodType | undefined): string | undefined {
  const issues = error.issues.filter((issue) => issue.code === 'unrecognized_keys');
  if (issues.length === 0) return undefined;
  const objects = new Map<string, { homes: Map<string, Set<string>>; carried: string[] }>();
  for (const issue of issues) {
    const properties = propertiesOf(jsonSchemaNodeAt(schema, issue.path));
    if (Object.keys(properties).length === 0) return undefined;
    const at = jsonPointer(issue.path);
    const object = objects.get(at) ?? { homes: new Map<string, Set<string>>(), carried: [] };
    for (const key of issue.keys) {
      const lists = Object.keys(properties).filter(list => Object.hasOwn(propertiesOf(listBranch(properties[list]!)?.items), key));
      const sent = lists.map(list => resolveAtPath(input, [...issue.path, list]));
      const carrier = sent.findIndex(entries => Array.isArray(entries) && entries.length > 0
        && entries.every(entry => typeof entry === 'object' && entry !== null && Object.hasOwn(entry, key)));
      if (carrier < 0) {
        object.homes.set(key, new Set(lists.map(list => jsonPointer([...issue.path, list]))));
        continue;
      }
      const list = jsonPointer([...issue.path, lists[carrier]!]);
      const where = (sent[carrier] as unknown[]).length === 1 ? `${list}/0` : `Every entry of ${list}`;
      object.carried.push(`${where} already carries ${quoteKey(key)}; ${at || 'the call'} takes no such field.`);
    }
    objects.set(at, object);
  }
  return [...objects].flatMap(([at, { homes, carried }]) => {
    // Keys defined by the same lists share one action; a key no list defines has no sentence (its
    // fault line is the fix).
    const actions = new Map<string, string[]>();
    for (const [key, lists] of homes) {
      const into = [...lists].join(' or ');
      if (into) actions.set(into, [...(actions.get(into) ?? []), key]);
    }
    if (actions.size === 0) return carried;
    const keys = [...actions.values()].flat();
    const moves = [...actions].map(([into, moved]) =>
      `move ${actions.size === 1 ? (moved.length > 1 ? 'them' : 'it') : moved.map(quoteKey).join(', ')} into an entry of ${into}`);
    const sentence = `${keys.map(quoteKey).join(', ')} ${keys.length > 1 ? 'are not fields' : 'is not a field'} of ${at || 'the call'}: ${moves.join(' and ')}.`;
    return [`${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`, ...carried];
  }).join(' ');
}

/**
 * Repair hint for an `invalid_tool_input` rejection with at least one `unrecognized_keys` issue:
 * states where a key moves to; the resend rule is the caller's.
 *
 * @param input - The rejected payload; tells the list entries that already carry a key.
 * @param schema - The failed schema; when given, a key nested in an object or array element is
 *   answered with the keys that element accepts.
 * @returns The key hint, or `undefined` when no issue is an unrecognized key or the key has no
 *   move.
 */
function unrecognizedKeyRepairHint(error: z.ZodError, input: unknown, schema?: z.ZodType): string | undefined {
  const offendingKeys = zodUnrecognizedKeys(error);
  if (offendingKeys.length === 0) return undefined;
  const objectHint = objectKeyHint(error, input, schema);
  if (objectHint !== undefined) return objectHint || undefined;

  const plural = offendingKeys.length > 1;
  const keyList = offendingKeys.map(quoteKey).join(', ');
  const nested = error.issues.some((issue) => issue.code === 'unrecognized_keys' && issue.path.length > 0);
  return nested
    ? `${keyList} ${plural ? 'are not fields' : 'is not a field'} where ${plural ? 'they were' : 'it was'} nested; a field this tool defines at another level goes at that level.`
    : undefined;
}

/**
 * The repair a Zod rejection states beyond its faults' table rows: a refinement's own hint, the
 * move of an unrecognized key into the entry list that defines it, and the values a field accepts
 * (the table rows name no field or value).
 *
 * @param input - The rejected payload; tells a present value from an absent one.
 * @param schema - The failed schema; lets a hint name the fields of an object and an array minimum.
 * @returns The distinct applicable hints joined, or `undefined` when none applies.
 */
function zodFieldRepairHint(error: z.ZodError, input: unknown, schema?: z.ZodType): string | undefined {
  const hints = [issueOwnedRepairHint(error), unrecognizedKeyRepairHint(error, input, schema), invalidValueRepairHint(error, input)]
    .filter((hint): hint is string => hint !== undefined);
  return hints.length > 0 ? hints.join(' ') : undefined;
}

/**
 * Whether `issue` is a present value outside its accepted values ({@link invalidValueRepairHint}).
 */
function isPresentInvalidValue(issue: z.core.$ZodIssue, input: unknown): boolean {
  return issue.code === 'invalid_value' && issue.path.length > 0
    && (input === undefined || resolveAtPath(input, issue.path) !== undefined);
}

/** Reason line of an issue whose accepted values the repair hint states, once, in the hint. */
const INVALID_VALUE_REASON = 'Invalid value';

/**
 * Repair hint for a present value outside the values its field accepts (enum or literal), by JSON
 * Pointer: names the accepted values, setting the field to one of them. Fields of one list with the
 * same accepted values share one clause. An absent field is a `missing` fault.
 */
function invalidValueRepairHint(error: z.ZodError, input: unknown): string | undefined {
  const issues = error.issues.filter((issue): issue is Extract<z.core.$ZodIssue, { code: 'invalid_value' }> =>
    isPresentInvalidValue(issue, input));
  const entryDepth = (path: readonly PropertyKey[]): number => path.map((key) => typeof key === 'number').lastIndexOf(true);
  const clauses = new Map<string, { fields: string[]; values: string }>();
  for (const issue of issues) {
    const index = entryDepth(issue.path);
    // A value another entry already holds is not offered: setting it would repeat that entry.
    const taken = takenValues(issue.path, issue.values, input) ?? [];
    const values = issue.values.filter((value) => !taken.includes(String(value))).map((value) => JSON.stringify(value)).join(', ');
    const key = `${index < 0 ? '' : jsonPointer(issue.path.slice(0, index))}|${values}`;
    const clause = clauses.get(key) ?? { fields: [], values };
    clause.fields.push(jsonPointer(issue.path));
    clauses.set(key, clause);
  }
  // No value left to set: the field is corrected.
  const hints = [...clauses.values()].map(({ fields, values }) =>
    `${values ? `Set ${fields.join(', ')} to one of ${values}` : `Correct ${fields.join(', ')}`}.`);
  return hints.length > 0 ? hints.join(' ') : undefined;
}

/** Whether a schema refinement states the repair of its custom issue on `params.hint`. */
function issueStatesRepair(issue: z.core.$ZodIssue): issue is z.core.$ZodIssueCustom & { params: { hint: string } } {
  return issue.code === 'custom' && typeof (issue.params as { hint?: unknown } | undefined)?.hint === 'string';
}

/** The distinct repairs refinements state themselves, on `params.hint` of their custom issue. */
function issueOwnedRepairHint(error: z.ZodError): string | undefined {
  const hints = [...new Set(error.issues.filter(issueStatesRepair).map(issue => issue.params.hint))];
  return hints.length > 0 ? hints.join(' ') : undefined;
}

/**
 * The registry code of each fatal route kind a registry code names; any other kind is its own row
 * ({@link routeRow}). The row's `correction` is the kind's verb-led repair order in the hint
 * ({@link routeDirectives}), its texts the check's reasons ({@link routeText}), its `wire` the
 * rejection's code ({@link routeCode}).
 */
export const ROUTE_ROW = {
  bad_out_col: REJECTION_CODES.outColNotOnNode,
  untracked_out_col: REJECTION_CODES.outColNotTracked,
  bad_contributor_col: REJECTION_CODES.contributorColNotOnSource,
  self_loop_column: REJECTION_CODES.columnSelfLoop,
  bad_writes_to_target: REJECTION_CODES.writesToNamesReader,
  exec_write_target: REJECTION_CODES.routeValidationFailed,
  pruned_contributor: REJECTION_CODES.prunedContributor,
  column_out_of_scope: REJECTION_CODES.columnOutOfScope,
} as const satisfies Partial<Record<FatalRoute['kind'], IssueCode>>;

type RouteRow<K> = K extends keyof typeof ROUTE_ROW ? (typeof ROUTE_ROW)[K] : K;
/** The row of a route kind: the code `ROUTE_ROW` names, else the kind itself. */
const routeRow = <K extends FatalRoute['kind'] | NoticeCode>(kind: K) =>
  (kind in ROUTE_ROW ? ROUTE_ROW[kind as keyof typeof ROUTE_ROW] : kind) as RouteRow<K>;

/** A route check's or ring notice's text: the `variant` of its kind's row, else its `text`. */
export interface RouteText<K extends InvalidRouteKind | NoticeCode> {
  readonly kind: K;
  readonly variant?: VariantOf<RouteRow<K> & (IssueCode | NoticeCode)>;
  readonly facts?: TextFacts;
}

/** The reason a route check or ring notice states: its kind's row text ({@link ROUTE_ROW}). */
export const routeText = <K extends InvalidRouteKind | NoticeCode>({ kind, ...fault }: RouteText<K>): string =>
  faultText({ ...fault, code: routeRow(kind) }, 'reason')!;

/** A route rejection's code: its one row's `wire`, else that row; several rows: the route code. */
function routeCode(errors: readonly FatalRoute[]): string {
  const rows = [...new Set(errors.map(error => routeRow(error.kind)))];
  return rows.length === 1 ? FAULT_ROW[rows[0]].wire ?? rows[0] : REJECTION_CODES.routeValidationFailed;
}

/**
 * The group of fatal route checks: one `pointer: reason` line per check (its row text, {@link
 * routeText}), the verb-led order of each kind as the hint, each check's facts as `detail`, a
 * stated fault of its row at its path, and both sides of a prune conflict as issue paths. The ids a
 * check accepts ride `detail` for feedback 2.
 */
export function renderRoutes(errors: readonly FatalRoute[]): GroupSource {
  const located = errors.flatMap(e => (e.path ? [e.path] : []));
  return grouped({
    code: routeCode(errors),
    reason: errors.map(e => (e.path ? `${faultPointers(e.path, e.relatedPaths).join(', ')}: ${e.reason}` : e.reason)).join('\n'),
    hint: routeDirectives(errors),
    detail: errors.map(e => ({
      id: e.id,
      ...(e.path ? { path: e.path } : {}),
      reason: e.reason,
    })),
    checks: errors.flatMap(e => (e.columns ? [{ path: e.path ?? '', object: e.id, columns: e.columns }] : [])),
    issuePaths: [...located, ...errors.flatMap(e => e.relatedPaths ?? [])],
    errors: errors.flatMap(e => (e.path ? [{ path: e.path, code: routeRow(e.kind), ...(e.listed !== undefined ? { listed: e.listed } : {}), ...(e.accepts ? { accepts: e.accepts } : {}), ...(e.example ? { example: e.example } : {}), ...(e.variant ? { variant: e.variant } : {}), ...(e.relatedPaths ? { relatedPaths: e.relatedPaths } : {}), stated: true as const }] : [])),
  });
}

/**
 * The verb-led correction of each fault, each once: the row-level ones, then the ones a faulted
 * field names.
 */
function routeDirectives(errors: readonly FatalRoute[]): string {
  const row = (e: FatalRoute) => FAULT_ROW[routeRow(e.kind)];
  // Only this retry knows there are no eligible outputs. History keeps the conditional remedy.
  const own = (e: FatalRoute) => e.emptyColumnFlow && e.variant === 'unbound_procedure_output'
    ? EMPTY_COLUMN_FLOW : variantPart(routeRow(e.kind), e.variant, 'hint');
  const hints = new Set([...errors.filter(e => !own(e)).flatMap(e => row(e).correction ?? []), ...errors.flatMap(e => own(e) ?? [])]);
  const hint = [...hints].join(' ');
  return errors.some(e => e.emptyColumnFlow) && !hints.has(EMPTY_COLUMN_FLOW) ? `${hint}\n${EMPTY_COLUMN_FLOW}` : hint;
}

/** Longest object key quoted whole; a longer key is reported by length alone, never as a prefix. */
const KEY_ECHO_MAX_CHARS = 120;

/** Quoted echo of one offending object key. */
function quoteKey(key: string): string {
  return key.length > KEY_ECHO_MAX_CHARS ? `a ${key.length}-character key` : `"${key}"`;
}

/** Walks `input` down one Zod issue path; `undefined` when the path leaves the object graph. */
function resolveAtPath(input: unknown, path: readonly PropertyKey[]): unknown {
  let value: unknown = input;
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<PropertyKey, unknown>)[key as keyof object];
  }
  return value;
}

/**
 * One dotted path per offending key; a key over {@link KEY_ECHO_MAX_CHARS} yields its container's
 * path.
 */
function unrecognizedKeyPaths(issue: Extract<z.core.$ZodIssue, { code: 'unrecognized_keys' }>): string[] {
  const base = issue.path.join('.');
  return issue.keys.map((key) => (key.length > KEY_ECHO_MAX_CHARS ? base : base ? `${base}.${key}` : key));
}

/** The schema keyword a Zod size issue breaks, named by its bound and the measured unit. */
function sizeKeyword(issue: Extract<z.core.$ZodIssue, { code: 'too_big' | 'too_small' }>): string {
  const unit = issue.origin === 'string' ? 'Length' : issue.origin === 'array' || issue.origin === 'set' ? 'Items' : 'imum';
  return `${issue.code === 'too_big' ? 'max' : 'min'}${unit}`;
}

/**
 * The typed faults of one Zod issue: `invalid_type` is `missing` for an absent field, `never` for a
 * forbidden one, else `type`; `unrecognized_keys` one `unknown_key` per key, typed by its sent
 * value (feedback 3 moves only text to a prose field); `invalid_value` is
 * `enum` (`missing` when absent); `too_big`/`too_small` `size` with its bound; a custom issue the
 * issue code on its `params.code`; every other issue `invalid`. A fault whose repair the reason or
 * hint states is `stated`: a refinement's `params.hint`.
 */
function issueErrors(issue: z.core.$ZodIssue, input: unknown): ToolError[] {
  const path = issue.path.join('.');
  const absent = input !== undefined && issue.path.length > 0 && resolveAtPath(input, issue.path) === undefined;
  switch (issue.code) {
    case 'unrecognized_keys':
      return unrecognizedKeyPaths(issue).map((path, index) => {
        const sent = resolveAtPath(input, [...issue.path, issue.keys[index]!]);
        const type = sent === null ? 'null' : Array.isArray(sent) ? 'array' : typeof sent;
        return { path, code: 'unknown_key', types: [type] };
      });
    case 'invalid_type':
      return [issue.expected === 'never'
        ? { path, code: 'never' }
        : { path, code: absent ? 'missing' : isUnparsedJsonText(issue, resolveAtPath(input, issue.path)) ? 'json_text' : 'type', types: [issue.expected] }];
    case 'invalid_value': {
      const taken = takenValues(issue.path, issue.values, input);
      const listed = taken ? (resolveAtPath(input, issue.path.slice(0, -2)) as unknown[]).length : undefined;
      return [absent ? { path, code: 'missing', values: issue.values.map(String) } : { path, code: 'enum', values: issue.values.map(String), ...(taken ? { taken, listed } : {}) }];
    }
    case 'too_big':
    case 'too_small': {
      const sent = resolveAtPath(input, issue.path);
      const size = typeof sent === 'string' || Array.isArray(sent) ? sent.length : undefined;
      const limit = Number(issue.code === 'too_big' ? issue.maximum : issue.minimum);
      return [{ path, code: 'size', bound: { keyword: sizeKeyword(issue), limit, ...(size !== undefined ? { sent: size } : {}) } }];
    }
    case 'invalid_format':
      return issue.format === 'regex' && issue.path.at(-2) === 'targetColumns'
        ? [{ path, code: 'invalid', variant: 'wildcard_column' }]
        : [{ path, code: 'invalid' }];
    case 'custom': {
      const params = issue.params as { code?: unknown; variant?: string; accepts?: unknown } | undefined;
      const code = params?.code;
      return [{
        path,
        code: typeof code === 'string' && code in ISSUES ? code as IssueCode : 'invalid',
        ...(params?.variant ? { variant: params.variant } : {}),
        ...(Array.isArray(params?.accepts) ? { accepts: params.accepts as string[] } : {}),
        ...(issueStatesRepair(issue) ? { stated: true as const } : {}),
      }];
    }
    default:
      return [{ path, code: 'invalid' }];
  }
}

/**
 * The accepted values another entry of the list already holds at the same field, for a field of a
 * list entry; `undefined` when none does.
 */
function takenValues(path: readonly PropertyKey[], values: readonly unknown[], input: unknown): string[] | undefined {
  const index = path.at(-2);
  const entries = typeof index === 'number' ? resolveAtPath(input, path.slice(0, -2)) : undefined;
  if (!Array.isArray(entries)) return undefined;
  const held = new Set(entries.flatMap((entry, at) => (at !== index && entry && typeof entry === 'object' ? [(entry as Record<PropertyKey, unknown>)[path.at(-1)!]] : [])));
  const taken = values.filter(value => held.has(value)).map(String);
  return taken.length > 0 ? taken : undefined;
}

/**
 * The `, expected <type>` clause of an absent field: Zod's expected JSON type, else the served
 * node's (a wrapper such as `nonoptional` is no type); empty when neither names one.
 */
function expectedType(issue: Extract<z.core.$ZodIssue, { code: 'invalid_type' }>, schema: z.ZodType | undefined): string {
  const json = ['array', 'object', 'string', 'number', 'integer', 'boolean', 'null'];
  const type = json.includes(issue.expected) ? issue.expected : servedType(jsonSchemaNodeAt(schema, issue.path));
  return type ? `, expected ${type}` : '';
}

/**
 * Sole producer of {@link ToolRejection} reasons from a Zod validation error. The reason is one `✖`
 * line per issue with its `→ at` JSON Pointer, its enriched message and the correction of its
 * faults (`stated`, so no fault line repeats them). Issues identical apart from their array index
 * collapse into the first, which names the others. A size issue at a path that also fails its type
 * is dropped. A present value outside its accepted values names them in the hint, not the reason;
 * with a held draft's `resend` the reason keeps them.
 * A sent value is never echoed.
 *
 * @param failure - The Zod validation failure.
 * @param opts - `code` of the rejection; `resend` (a held draft's retry instruction, after the
 *   {@link zodFieldRepairHint} hint); `input` (the failed value: measured sizes, absent-field
 *   faults, the value hint); `schema` (the hints that name what it accepts).
 */
export function rejectionFromZodError(
  failure: z.ZodError,
  opts: { code: string; resend?: Resend; input?: unknown; schema?: z.ZodType; checks?: readonly CheckFact[] },
): ToolRejection {
  return makeRejection({ group: renderZod({ failure, ...opts }) });
}

/**
 * The Zod failure {@link renderZod} reads, and the `code` its rejection carries; `resend` follows
 * its repair hint.
 */
interface ZodSource {
  readonly code: string;
  readonly failure: z.ZodError;
  readonly input?: unknown;
  readonly schema?: z.ZodType;
  readonly resend?: Resend;
  /** Values the parse accepts that the served schema does not list. */
  readonly checks?: readonly CheckFact[];
}

/**
 * The group of one parse failure: its reason lines, hint, paths and typed faults ({@link
 * rejectionFromZodError}).
 */
function renderZod({ code, failure, input, schema, resend, checks }: ZodSource): GroupSource {
  const issuePaths: string[] = [];
  const errors: ToolError[] = [];
  const shown = new Map<string, { issue: z.core.$ZodIssue; message: string; corrections: string[]; others: string[] }>();
  const mistyped = new Set(failure.issues.filter(issue => issue.code === 'invalid_type').map(issue => jsonPointer(issue.path)));
  for (const issue of failure.issues) {
    if ((issue.code === 'too_big' || issue.code === 'too_small') && mistyped.has(jsonPointer(issue.path))) continue;
    // The fix of each fault rides its own reason line, so the fault is served once.
    const faults = issueErrors(issue, input);
    const corrections = [...new Set(faults.filter(fault => !fault.stated).flatMap(fault => faultCorrection(fault, schema)))];
    errors.push(...faults.map(fault => (corrections.length > 0 ? { ...fault, stated: true as const } : fault)));
    const path = issue.path.join('.');
    if (issue.code === 'unrecognized_keys') issuePaths.push(...unrecognizedKeyPaths(issue));
    else if (path) issuePaths.push(path);
    const message = faults.some(fault => fault.code === 'missing') && (issue.code === 'invalid_type' || issue.code === 'invalid_value')
      ? `Required field${issue.code === 'invalid_value' ? `, expected one of ${issue.values.map(value => JSON.stringify(value)).join(', ')}` : expectedType(issue, schema)}`
      : resend === undefined && isPresentInvalidValue(issue, input)
        ? INVALID_VALUE_REASON
        : input !== undefined
          ? enrichedIssueMessage(issue, resolveAtPath(input, issue.path))
          : baseIssueMessage(issue);
    const shape = `${issue.code}|${message}|${issue.path.map(key => (typeof key === 'number' ? '*' : String(key))).join('.')}`;
    const first = shown.get(shape);
    if (first) first.others.push(jsonPointer(issue.path));
    else shown.set(shape, { issue, message, corrections, others: [] });
  }
  const lines = [...shown.values()].sort((a, b) => a.issue.path.length - b.issue.path.length).map(({ issue, message, corrections, others }) => {
    const fault = `${message}${others.length > 0 ? ` (same at ${others.join(', ')})` : ''}`;
    const fixed = corrections.length > 0 ? `${fault}${/[.!?]$/.test(fault) ? '' : '.'} ${corrections.join(' ')}` : fault;
    // An unknown key has no value to point at: the pointer line names the key itself.
    const at = issue.code === 'unrecognized_keys'
      ? [...new Set(unrecognizedKeyPaths(issue).filter(Boolean).map(path => jsonPointer(path.split('.'))))].join(', ')
      : jsonPointer(issue.path);
    return `✖ ${fixed}${at ? `\n  → at ${at}` : ''}`;
  });
  const repair = zodFieldRepairHint(failure, input, schema);
  const hint = resend === undefined ? repair : [repair, resend].filter(Boolean).join(' ');
  const proven = schema ? errors.map(error => withProvenExample(error, input, schema)) : errors;
  return grouped({ code, reason: lines.join('\n'), hint, issuePaths, errors: proven, ...(checks?.length ? { checks } : {}) });
}
