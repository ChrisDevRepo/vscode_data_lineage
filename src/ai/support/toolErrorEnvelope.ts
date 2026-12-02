/**
 * Single typed channel for tool-result rejections.
 *
 * @remarks
 * Every tool, guard and engine refusal is emitted by {@link makeRejection} in one shape —
 * `{ code, reason, hint?, detail?, issuePaths?, entryIds?, errors?, held? }` — and serialized as
 * the tool result. {@link readToolError} reads that shape back. Provider-pure.
 */
import { z } from 'zod';
import { schemaBranches, toModelJsonSchema, type JsonSchemaShape } from '../tools/jsonSchema';
import { locateJsonTextFault, parseJson } from './inputNormalization';
import { REJECTION_CODES } from './rejectionCodes';
import { sectionField } from '../session/classification';
import { quoteIds } from './text';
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
 * Fixed wording of one issue code: the fault (`label`) and its repair (`correction`), absent where the
 * reason already states the repair.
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
  /** Whether its correction sends content to the answer's prose fields, so feedback 2 names them ({@link renderFeedbackFacts}). */
  readonly prose?: true;
  /**
   * Whether deleting the faulted list entry repairs it: feedback 3 serves that step and, where the
   * list accepts none, `[]` as the example ({@link renderFeedbackSteps}, {@link renderFeedbackExample}).
   */
  readonly deletable?: true;
  /** Feedback 3's step, where one fixed action repairs the fault ({@link renderFeedbackSteps}). */
  readonly step?: string;
  /** The code of a rejection whose route faults are all this row's ({@link routeCode}). */
  readonly wire?: RegistryCode;
}

type RegistryCode = (typeof REJECTION_CODES)[keyof typeof REJECTION_CODES];
/** Codes of a schema fault, mapped from Zod issue codes by {@link rejectionFromZodError}. */
const SCHEMA_CODES = ['type', 'json_text', 'unknown_key', 'never', 'missing', 'enum', 'size', 'invalid', 'control_character'] as const;
type SchemaIssueCode = (typeof SCHEMA_CODES)[number];
/** Route checks with a fault row of their own; their rejection keeps the shared registry code. */
type RouteIssueCode = 'prune_question_conflict' | 'question_closed' | 'prune_column_conflict' | 'bad_return_target' | 'bad_caller_context' | 'question_not_neighbor' | 'prune_absent';
/** Schema refinements with a fault row of their own (`params.code`); their rejection keeps the schema fault's code. */
type RefinementIssueCode = 'repeated_node_id';

const BACKEND_FAULT = {
  category: 'stage',
  label: 'extension fault',
} as const;
/** The class of a route check's fault: a node the hop does not accept where the call names it. */
const ROUTE_FAULT = { category: 'reference', wire: REJECTION_CODES.routeValidationFailed } as const;
/** The class of a value the backend checked against the loaded facts. */
const CHECKED_INPUT = { category: 'value', fact: 'checked', wire: REJECTION_CODES.invalidInput } as const;

/** How a repair text points at the answer's prose fields; feedback 2 names them ({@link renderFeedbackFacts}). */
const SECTION_FIELDS = 'the section fields';

/** The reason of an object id the loaded model lacks, shared by its table rows. */
const NOT_IN_MODEL = 'not an object of the loaded model.';

/** The one wording of a node id of a present_result call the loaded model lacks: the fault ({@link ISSUES}) and a graph edit's. */
export const UNKNOWN_ID_TEXT = {
  reason: 'not an object of the loaded model after bracket/case normalization.',
  hint: 'Use lineage_search_objects to resolve canonical IDs.',
} as const;

/** The reason of a section kept by label that the committed report has no body for. */
const keepTexts = { reason: (_p: string, _f: TextFacts, e: Readonly<Record<string, string>>): string => `sections[] asks to keep text for ${e.labels}, which the committed report has no body for.` };

/** The texts of a `remove` entry the source has nothing to drop: what the entry is, and the key of the entries offered instead. */
const removalTexts = (what: string, key: string): Variant => ({
  reason: (_p, f) => `${f.at} remove a ${what} the ${f.source} does not have.`,
  hint: (_p, f) => (f.offered ? `Use a ${key} from the ${f.source}: ${f.offered}.` : undefined),
});

/** The repair of a rejected graph preview: the ids it needs and the one section a node may be in. */
const PREVIEW_HINT = 'Add each to ids or remove it; keep each node in one section.';

/** The repair both rejections of a search query offer for "list a whole schema": the arguments alone, naming no wrong value. */
const LIST_SCHEMA_REPAIR = 'To list a whole schema, send arguments {"query": "", "schemas": ["<schema>"]}.';

/** The fallback hint of a discovery read over its budget, served where the rejection carries none. */
export const OVER_DISCOVERY_BUDGET_HINT = 'A scope this large is analysed hop by hop through an approved exploration.';
const OVER_BUDGET = 'Scope exceeds the discovery budget.';

/** The wordings of the model-port and ring rows several rows share. */
const OFFERED_TOOLS = 'Call one of the offered tools.';
/** The entry-detection repair of a structured-output rejection that states none of its own. */
const ENTRY_DETECTION_HINT = 'Return exactly one object matching the entry-detection schema.';
const NO_REPLY = 'The reply carried no text and no call.';
const CALL_NOW: FaultTemplate = (_p, _f, e) => `Call ${e.tool} now, with ${e.fields}.`;
const ONE_PER_LABEL = 'Send one entry per section label.';
/** The one resend rule of a held draft's keyed list, so no tool teaches a second merge contract. */
const KEYED_RESEND = (field: string, key: string) => `${field}: resend only the entries you add or change, each under its held ${key}; a held entry left unnamed is kept as authored.`;
const DUPLICATE_LABEL: FaultTemplate = (_p, _f, e) => `Duplicate section label "${e.label}" — each final label must map to exactly one section text`;
const NOTATION_REASON: FaultTemplate = (_p, f) => `contains tool-call notation (${f.markers}); a field holds its own value only.`;

/** The repair of a control character in a section body: the JSON escape and the indent. */
const BACKSLASH_REPAIR = 'Write each backslash twice (\\text as \\\\text) and indent with spaces.';

/** The sections exit of a column fault, shared by its table rows. */
const SECTIONS_EXIT = `in ${SECTION_FIELDS}; further work on it goes in questions.`;

/**
 * Every issue code's fixed category and fault/correction text: each registry code and each schema
 * fault code. A fault on a rejection's `errors` names one of these keys.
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
      section: { reason: (_p, _f, e) => `required with verdict ${e.verdict}.`, hint: (_p, _f, e) => `Send ${e.field}.` },
      summary: {
        reason: (_p, _f, e) => `required${e.verdict ? ` with verdict ${e.verdict}` : ''}.`,
        hint: 'Send summary: one sentence on what this node does to the data and hands on.',
      },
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
      refine_bb: 'BB refinement cannot name target columns.',
      refine_ct: 'A BB-to-CT refinement requires named target columns.',
      depth_both: 'Use either depth or the asymmetric depth fields, not both.',
      depth_pair: 'Provide both upstream_depth and downstream_depth.',
      depth_direction: 'Asymmetric depths are valid only for bidirectional scope retrieval.',
      angle_once: 'Each capture angle occurs once.',
      node_id_control: { reason: (_p, f, e) => `contains control character${f.count === 1 ? '' : 's'} ${e.named}.`, hint: 'A node id holds no control characters: send it exactly as served.' },
      ids_or_filter: 'Send either ids or filter, never both. Drop one of the two and call lineage_get_screen_state again.',
      badge_label: 'badge_label must contain non-whitespace text',
      column_source: (_p, f) => `This node must be one of ${f.offered}.`,
      no_column_source: 'This hop serves no column source; send upstream_columns as [].',
      index_once: (_p, f, e) => `${f.entry} index ${e.index} is duplicated. Send each index once.`,
      patch_field: (_p, f) => `Repair patch named no authorized field; send at least one of: ${f.named}.`,
      duplicate_label: { reason: DUPLICATE_LABEL, hint: ONE_PER_LABEL },
      duplicate_label_held: {
        reason: DUPLICATE_LABEL,
        hint: `${ONE_PER_LABEL} To correct a held section, resend its label with corrected content and omit remove; use remove: true only to delete that section.`,
      },
    },
  },
  repeated_node_id: {
    category: 'value',
    deletable: true,
    label: 'node_id of an earlier entry',
    correction: 'Send one entry per node_id.',
    texts: { notes: 'repeats the node_id of an earlier /notes entry' },
  },
  control_character: {
    category: 'value',
    label: 'contains a control character',
    correction: BACKSLASH_REPAIR,
    texts: { counts: { reason: (_p, f, e) => `contains control character${f.count === 1 ? '' : 's'}: ${e.named}.`, hint: BACKSLASH_REPAIR } },
  },
  [REJECTION_CODES.offPolicy]: {
    category: 'stage',
    label: 'tool not offered in this step',
    correction: OFFERED_TOOLS,
    text: (_p, _f, e) => `Tool ${e.tool} is not offered in this step.`,
  },
  [REJECTION_CODES.alreadyStarted]: {
    category: 'protocol',
    label: 'an exploration is already running',
    text: { reason: 'An exploration is already running.', hint: 'Send lineage_submit_findings for the current object; each accepted finding serves the next queued object.' },
  },
  [REJECTION_CODES.duplicateCallId]: {
    category: 'protocol',
    label: 'call id already used in this reply',
    correction: 'Use a new, unique call id for this tool call.',
    text: 'The provider repeated a tool call identifier.',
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
      reason: (_p, _f, e) => `This call repeats an accepted ${e.tool} call; its result is already in the observations under callId ${e.callId}.`,
      hint: (_p, _f, e) => (e.held ? `The held result for callId ${e.callId} is an error envelope (${e.heldCode}): ${e.held}` : 'Answer from it, or call a different tool.'),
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
      unlocked: (_p, f) => `At least one of ${f.missing} is required when verdict is analyze or passthrough.`,
      locked: (_p, f) => `classification=${f.classification} requires ${f.required}. This submission is missing ${f.missing}.`,
      cursor: { reason: 'The cursor does not continue this read.', hint: 'Send cursor only with the same ids as the previous page and its next_cursor, unchanged; otherwise omit it.' },
    },
  },
  [REJECTION_CODES.notFound]: {
    category: 'reference',
    fact: true,
    label: 'not an object in the loaded model',
    text: { reason: NOT_IN_MODEL, hint: 'Call lineage_search_objects to find the exact object ID.' },
    texts: {
      origin: { reason: NOT_IN_MODEL, hint: 'Call lineage_search_objects to resolve the canonical origin ID.' },
    },
  },
  [REJECTION_CODES.invalidRegex]: {
    category: 'value',
    label: 'pattern does not compile within the length and time limits',
    texts: {
      too_long: { reason: (_p, f) => `Query exceeds maximum length of ${f.limit} characters.`, hint: 'Shorten the query.' },
      deadline: { reason: 'The isolated regex search did not finish before its execution deadline; no results were returned.', hint: 'Simplify the pattern or narrow the search filters.' },
      not_compiled: { reason: 'The query is not a valid regular expression.', hint: (_p, _f, e) => e.hint },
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
      class: { reason: OVER_BUDGET, hint: 'That class is too large to return in one response. Ask about specific objects with ids instead.' },
      id: { reason: OVER_BUDGET, hint: (_p, _f, e) => `${e.id} alone exceeds the budget. Drop it from ids.` },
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
      reason: (_p, _f, e) => e.detail,
      hint: (_p, f) => (f.refine ? 'Refine round — gate re-emitted. Wait for the user to Approve, Cancel, or Refine again.' : 'Tool paused — awaiting user confirmation before first hop. Hop context delivered for use after approval.')
        + (f.cleared ? ' mission_brief from the previous revision was not kept because the scope changed; send mission_brief to restate it.' : ''),
    },
  },
  [REJECTION_CODES.missingField]: {
    category: 'required',
    label: 'required field',
    texts: {
      ct_columns: { reason: '/analysisMode "ct" has no /targetColumns value.', hint: 'Name at least one /targetColumns value, or set /analysisMode to "bb".' },
      origin: "'origin' must be provided for a fresh proposal.",
      analysis_mode: 'analysisMode is required for fresh exploration. Use "bb" when unclear; use "ct" only for explicit column tracing.',
      classification: 'classification is required for a fresh exploration proposal.',
      ct_recovery: 'Name the columns to trace; for all columns, read them with lineage_get_object_detail and send each one. Then resubmit CT.',
      depth: 'depth is required for a fresh exploration proposal: send levels and exactness for both upstream and downstream.',
    },
  },
  [REJECTION_CODES.ctFieldForbiddenInBb]: {
    category: 'value',
    label: '/targetColumns sent with /analysisMode "bb"',
    correction: 'Omit /targetColumns.',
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
      no_gate: { reason: '/proposalRevision is sent while no approval gate awaits refinement.', hint: 'Omit /proposalRevision and send a fresh proposal with /origin.' },
      stale: { reason: '/proposalRevision is not the revision of the pending approval gate.', hint: (_p, f) => `Set /proposalRevision to ${f.revision}.` },
    },
  },
  [REJECTION_CODES.routeValidationFailed]: {
    ...ROUTE_FAULT,
    label: 'reference not valid for this hop',
    texts: { caller_changed: { reason: 'Caller SQL or task provenance changed after this function investigation was declared.', hint: 'Start a new exploration.' } },
  },
  prune_question_conflict: {
    ...ROUTE_FAULT,
    label: 'also named in /prune_neighbors; the same submission cannot prune and investigate it',
    correction: 'For each neighbor named in both, remove its /prune_neighbors entry to investigate it, or remove its /questions entry to prune it.',
    text: (_p, f) => `also named at ${f.named}; the same submission cannot prune and investigate it.`,
  },
  question_closed: {
    ...ROUTE_FAULT,
    label: 'already visited or pruned; it cannot receive another investigation in this run',
    correction: 'Delete each /questions entry for such a node; send /questions as [] when none remains. Attach new checks only to eligible unvisited neighbors; queued unvisited work can receive a question.',
    text: (_p, f) => `already ${f.closed}; it cannot receive another investigation in this run.`,
  },
  prune_column_conflict: {
    ...ROUTE_FAULT,
    label: 'also named in /column_flow; the same submission cannot map and prune it',
    correction: 'Choose one action for this neighbor: remove it from /prune_neighbors to keep its /column_flow mapping, or remove its /column_flow entries to prune it.',
    text: 'also named in /column_flow; the same submission cannot map and prune it, and a neighbor used only indirectly is kept with its indirect columns.',
  },
  bad_return_target: {
    ...ROUTE_FAULT,
    label: 'not one supplied scalar caller destination',
    correction: 'Supply one column_flow entry for each exact caller_output_targets destination, with returns_to matching that node and column and out_col matching its column. Do not use writes_to on scalar-return tasks; identify real contributors from the supplied caller and function SQL.',
    texts: {
      target: (_p, f) => `Scalar caller destination ${f.target} requires exactly one authored returns_to entry.`,
      no_columns: 'This function declares no real output columns. Only a supplied scalar caller destination can receive its authored contribution.',
      returns_to: 'returns_to must identify one supplied qualified scalar caller output, match out_col, and exclude writes_to.',
    },
  },
  bad_caller_context: {
    ...ROUTE_FAULT,
    label: 'caller_context must name an active real output of the current caller, which reads this loaded function',
    correction: 'Use questions[].caller_context only for a neighboring function with supplied caller SQL and an active real caller output; otherwise omit caller_context and keep the question.',
  },
  question_not_neighbor: {
    ...CHECKED_INPUT,
    label: 'not a neighbor of the focus',
    correction: 'An entry of /questions can only name a neighbor listed in `<hop_context>`. Attach the question to the neighbor it is reached through, or remove the entry from /questions.',
  },
  prune_absent: {
    ...CHECKED_INPUT,
    label: 'not an object of the loaded model',
    correction: 'Name a neighbor of the focus that /prune_neighbors may remove, or remove the entry from /prune_neighbors.',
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
    deletable: true,
    label: 'not a tracked column of this hop',
    correction: 'Send out_col as a column of the `<column_trace>` Active columns list, or send /column_flow as [] when this object carries no tracked column.',
    texts: {
      declared: (_p, f) => `out_col is declared on ${f.focus} but is not an actively tracked column`,
      detached: (_p, f, e) => `column_flow.${f.entry} into "${e.out_col}" links ${e.links}, which attach to no tracked endpoint [${f.tracked}].`,
      disconnected: (_p, f, e) => `column_flow.${f.entry} into "${e.out_col}" is disconnected from the tracked endpoints [${f.tracked}].`,
    },
  },
  [REJECTION_CODES.contributorColNotOnSource]: {
    category: 'reference',
    fact: true,
    label: 'not a declared column of that object',
    correction: 'Recheck the exact object and column identity against the supplied SQL; do not guess a replacement.',
    texts: {
      blank: 'An upstream column reference must name a non-empty column; procedure metadata fallback does not supply a column identity.',
      literal: `The upstream column is a literal, not a column reference — explain literals in ${SECTION_FIELDS}, remove that upstream column, or use upstream_columns: [] when the active column terminates here`,
      source: 'The upstream column does not exist on its node.',
      function: 'This function declares no real columns; formal parameters and return_value are not upstream model columns. Its supplied scalar-return task records contributors at the real caller output.',
      metadata: (_p, f) => `Column metadata is unavailable for the upstream ${f.type}; its column cannot be verified.`,
      inbound: 'The upstream column is not in any inbound source of its procedure.',
    },
  },
  [REJECTION_CODES.columnSelfLoop]: {
    category: 'value',
    prose: true,
    label: 'upstream entry identical to its output destination',
    correction: `Remove the upstream_columns entry identical to its output destination; keep a SQL-proved writes_to unchanged and explain any existing-destination read in ${SECTION_FIELDS}.`,
    text: 'The upstream_columns entry is identical to its own writes_to target - a column cannot be its own upstream source.',
  },
  [REJECTION_CODES.writesToNamesReader]: {
    category: 'reference',
    label: 'a downstream reader, not a write destination',
    correction: 'Set writes_to to the table and column this hop\'s SQL writes, or to null when it writes no table or only a table outside the approved scope. A downstream reader is never a write destination: remove that node from writes_to; every open neighbor you do not prune is visited anyway.',
    texts: {
      no_dependency: (_p, f) => `${f.focus} has no recorded dependency into the writes_to node — a write destination is a node this hop writes.`,
      reader: (_p, f) => `The writes_to node only reads ${f.focus} — a downstream reader is never the write destination.`,
    },
  },
  [REJECTION_CODES.prunedContributor]: {
    category: 'reference',
    label: 'node already pruned this run',
    correction: 'Name a still-reachable supplier for this upstream_columns entry, or send upstream_columns as [] when the column ends here.',
    text: 'The upstream node was already pruned earlier this run and cannot supply a column — a removed node stays removed.',
  },
  [REJECTION_CODES.columnOutOfScope]: {
    category: 'reference',
    prose: true,
    label: 'column outside the approved scope',
    correction: `column_flow names only in-scope objects. Drop the outside entry from upstream_columns, or set writes_to to null; use column_flow: [] if no entry remains. State the fact about the outside object ${SECTIONS_EXIT}`,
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
    step: 'Put each detail slot id named above in a new /sections entry with its own label and text.',
  },
  [REJECTION_CODES.chainNodeUncovered]: {
    category: 'value',
    label: 'a column-chain node in no section or note',
    step: 'Put each column-chain node named above in a new /sections entry with its own label and text, or in one grounded /notes entry.',
  },
  [REJECTION_CODES.emptyStructuredOutput]: {
    category: 'stage',
    label: 'required call arrived with empty arguments',
    correction: ENTRY_DETECTION_HINT,
    text: `${STRUCTURED_OUTPUT_TOOL} arguments were empty`,
  },
  [REJECTION_CODES.missingRequiredToolCall]: {
    category: 'stage',
    label: 'reply carried no call of the required tool',
    text: { reason: 'The reply carried no call; its prose is discarded.', hint: CALL_NOW },
  },
  [REJECTION_CODES.toolExecutionError]: {
    ...BACKEND_FAULT,
    text: (_p, _f, e) => `${e.tool} failed inside the extension.`,
    texts: {
      preview_refused: 'The graph view refused the preview.',
    },
  },
  [REJECTION_CODES.internalError]: { ...BACKEND_FAULT, text: (_p, _f, e) => e.message || `Unexpected internal error running ${e.tool}.` },
  [REJECTION_CODES.engineCrash]: { ...BACKEND_FAULT, text: (_p, _f, e) => e.message || 'The engine failed while applying findings.' },
  [REJECTION_CODES.validation]: {
    category: 'value',
    fact: 'checked',
    label: 'breaks the rule of this field',
    texts: {
      messages: { reason: (_p, _f, e) => e.reason, hint: (_p, _f, e) => e.hint },
      unknown_id: UNKNOWN_ID_TEXT.reason,
      unknown_add: { reason: UNKNOWN_ID_TEXT.reason, hint: UNKNOWN_ID_TEXT.hint },
      keep_text: { ...keepTexts, hint: (_p, f) => `Send that section with its own text, or use a label from the committed report: ${f.committed}.` },
      keep_label: { ...keepTexts, hint: (_p, f) => `Use a label from the committed report: ${f.committed}.` },
      remove_section: removalTexts('label', 'label'),
      remove_note: removalTexts('note', 'node_id'),
      textless_new: {
        reason: (_p, _f, e) => `sections[] names label(s) not on file with no text: ${e.labels}.`,
        hint: (_p, f, e) => `To fix: add text: under the offending label, or move its node_ids into an exact held label.${f.kept ? '' : ' Nothing from the rejected call was stored.'} ${e.repair}`,
      },
      origin_missing: {
        reason: (_p, _f, e) => `Closed-graph invariant failed: origin \`${e.origin}\` is missing from the result view.`,
        hint: 'Keep the starting node in the view; remove it from prune_node_ids.',
      },
      disconnected: {
        reason: (_p, f, e) => `Closed-graph invariant failed: ${e.ids} ${f.count === 1 ? 'is' : 'are'} disconnected from origin \`${e.origin}\`.`,
        hint: (_p, f, e) => (f.connecting
          ? `Keep or add connecting ${f.connecting === 1 ? 'object' : 'objects'} ${e.connecting}, or adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.`
          : 'Adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.'),
      },
      not_in_ids: { reason: (_p, _f, e) => `${quoteIds([e.id])} is not in ids.`, hint: PREVIEW_HINT },
      two_sections: { reason: (_p, f, e) => `${quoteIds([e.id])} is already in /sections/${f.section}; a node is in one section.`, hint: PREVIEW_HINT },
      // A held present_result draft's retry instruction, one sentence each ({@link repairHint}).
      held_leaf: { hint: 'Held from this call: every valid report field and the complete affected lists; only the offending text is replaceable.' },
      held_except: { hint: (_p, f) => `Held from this call: every field except ${f.named}.` },
      unheld: { hint: (_p, f) => `${f.at} ${f.count === 1 ? 'was' : 'were'} not held. Send full section text.` },
      resend_fields: { hint: (_p, f) => `You may repair the held draft by calling lineage_present_result with only these corrected fields: ${f.named}.` },
      sections_keyed: {
        hint: `${KEYED_RESEND('sections', 'label')} A resent entry's text or node_ids replaces the held value whole; omit it to keep the held value; a label not on file appends a new entry and needs its text; an entry sent with its label and remove true drops that held entry.`,
      },
      no_section_held: { hint: 'No section is held: resend every section.' },
      highlight_leaves: {
        hint: (_p, f) => `Repair only the overlong highlight label${f.count === 1 ? '' : 's'}: highlight_groups accepts {index, label} for zero-based ${f.at}. Replace each rejected label with only its short shared role or status, ending before any dash, colon, example or member list. Leave generous headroom below the served maxLength rather than trimming to its edge. Every color, node_ids list, other label and group position stays held.`,
      },
      section_leaves: {
        hint: (_p, f) => `Repair only the rejected section text leaves: sections accepts one indexed object containing exactly the listed replacement field or fields for ${f.at}. Every node_ids list, other section field and section position stays held.`,
      },
      notes_keyed: { hint: `${KEYED_RESEND('notes', 'node_id')} An entry sent with its node_id and remove true drops that held note.` },
      whole_list: { hint: (_p, f) => `${f.named}: a resend replaces the held list whole, so send every entry, corrected.` },
    },
  },
  [REJECTION_CODES.invalidStatus]: { ...BACKEND_FAULT, text: (_p, _f, e) => `Findings arrived while the engine is in status '${e.status}', not 'awaiting_findings'.` },
  [REJECTION_CODES.explorationComplete]: {
    category: 'stage',
    label: 'exploration complete',
    text: { reason: 'The hop loop is closed: every scope node has been analyzed and the archive is sealed.', hint: 'Call lineage_present_result to assemble the final report from the archive. Do not retry submit_findings.' },
  },
  [REJECTION_CODES.toolCallNotation]: {
    category: 'shape',
    label: 'value carries tool-call notation',
    texts: {
      key: { reason: NOTATION_REASON, hint: 'Send each argument under its own field name, without the notation.' },
      attached: { reason: NOTATION_REASON, hint: (p, _f, e) => `End \`${p}\` before the notation and send \`${e.attached}\` as its own argument.` },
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
      fields: { reason: (_p, _f, e) => `invalid ${STRUCTURED_OUTPUT_TOOL} fields: ${e.reason}`, hint: (_p, _f, e) => e.hint },
    },
  },
  [REJECTION_CODES.extraCallNotEvaluated]: {
    category: 'protocol',
    label: 'not evaluated: one commit call per reply',
    text: {
      reason: (_p, _f, e) => `Not evaluated: a reply carries one ${e.tool} call, and an earlier call in this reply was evaluated.`,
      hint: (_p, _f, e) => `Send one ${e.tool} call per reply; the evaluated call's result is above.`,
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
    text: { reason: NOT_IN_MODEL, hint: 'Verify the origin node id with lineage_search_objects first. Use the exact id it returns.' },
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
    text: { reason: 'In substring mode the query is punctuation only; no object name contains it.', hint: `Send a real name fragment, or set mode:"regex" to use it as a pattern. ${LIST_SCHEMA_REPAIR}` },
  },
  [REJECTION_CODES.queryTooShort]: {
    category: 'value',
    label: 'query too short to match a name',
    text: { reason: 'The query is empty.', hint: `Send a name fragment — any part of an object or column name. ${LIST_SCHEMA_REPAIR}` },
  },
  /** Names no tool: the reply can reach any stage. */
  [REJECTION_CODES.resultTooLarge]: {
    category: 'stage',
    label: 'result larger than this step holds',
    text: {
      reason: 'This result is larger than the evidence this step can hold, so none of it was stored.',
      hint: 'Narrow the request — fewer levels, one direction, or fewer objects — or answer from what is already held.',
    },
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
    correction: 'To trace an object, omit /targetColumns and set /analysisMode to "bb". To trace columns, name the user-named columns of the origin instead.',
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
    label: 'both depth sides are 0',
    correction: 'Set at least one depth side above 0.',
    texts: {
      depth: { reason: 'Both sides of /depth are 0, so nothing would be traced.', hint: 'At least one side of /depth must not be 0.' },
      bundle: { reason: '/upstream_depth and /downstream_depth are both 0, which would return only the origin node with no neighbors.', hint: 'Set at least one side above 0, or call lineage_get_object_detail for a single object.' },
    },
  },
} as const satisfies Record<RegistryCode | SchemaIssueCode | RouteIssueCode | RefinementIssueCode, IssueText>;

/** The texts of each ring line that rejects nothing (a dropped contributor, a no-op prune). */
export const NOTICES = {
  absent_contributor: {
    texts: {
      writes_to: (_p, _f, e) => `writes_to target "${e.node}" is absent from the loaded model.`,
      upstream: (_p, _f, e) => `Upstream node "${e.node}" is absent from the loaded model.`,
      caller: 'A caller-context investigation accepts real read contributors of the function or its declared callers, not unrelated loaded objects.',
      neighbor: (_p, f, e) => `Upstream node "${e.node}" has no dependency edge to ${f.focus}; a column contributor is a neighbor of the focus or a read supplier of its declared scalar caller.`,
    },
  },
  prune_noop_visited: {
    text: (_p, _f, e) => `\`${e.id}\` was already visited on an earlier hop and stays on the answer path.`,
    texts: {
      origin: (_p, _f, e) => `\`${e.id}\` is the origin node and anchors the lineage; a prune cannot remove it.`,
    },
  },
  prune_noop_removed: { text: (_p, _f, e) => `\`${e.id}\` was already pruned on an earlier hop.` },
  prune_noop_analyzed: { text: (_p, _f, e) => `\`${e.id}\` is already recorded as an analyzed node.` },
  prune_noop_queued: { text: (_p, _f, e) => `\`${e.id}\` is already queued for a hop of its own; prune_neighbors does not pull queued work.` },
  prune_noop_out_of_scope: { text: (_p, _f, e) => `\`${e.id}\` is outside the approved scope and was never loaded into the graph — there is nothing to prune.` },
  /** A prune the removal analysis refuses, per refusal; `support`: the cut disconnects visits. */
  prune_refused: {
    texts: {
      origin: (_p, _f, e) => `\`${e.id}\`: not removed — the origin is never pruned.`,
      'invalid-scope': (_p, _f, e) => `\`${e.id}\`: not removed — it is outside the approved scope, so there is nothing to prune.`,
      'unknown-node': (_p, _f, e) => `\`${e.id}\`: not removed — it is not in the loaded model, so there is nothing to prune.`,
      visited: (_p, _f, e) => `\`${e.id}\`: not removed — it was already visited on an earlier hop and is retained.`,
      support: (_p, f, e) => `\`${e.id}\`: retained because removing it would disconnect previously visited analysis or saved column endpoints: ${f.visited}.`,
    },
  },
  /** A prune vote another sender's kept route outvotes. */
  prune_kept: { text: (_p, _f, e) => `\`${e.id}\`: prune_neighbors could not remove it — another sender's route still keeps it in the answer.` },
} as const satisfies Record<string, RowTexts>;
export type NoticeCode = keyof typeof NOTICES;

/**
 * The one wording of an evidence id no captured SQL block carries: the fault line (feedback 1) and
 * the step (feedback 3). With captured blocks the fault names the way to a valid id; with none
 * the fence line goes or the author writes the SQL.
 */
export const EVIDENCE_ID_TEXT = {
  fault: (pointers: string, captured: boolean): string =>
    `Evidence id(s) in ${pointers} ${ISSUES[REJECTION_CODES.evidenceIdUnknown].label}; ${captured ? 'use a captured id or write the SQL.' : 'none was captured; remove the id or write the SQL.'}`,
  step: (pointer: string, captured: boolean): string => captured
    ? `In ${pointer}, replace the id with a captured id whose SQL supports this item, or write the SQL between the fences.`
    : `In ${pointer}, delete the \`\`\`sql <id> fence line and its closing fence, or write the SQL between them.`,
  example: (pointer: string, id: string): string => `Example for ${pointer}: the opening line \`\`\`sql ${id}.`,
} as const;

/**
 * Feedback 3 of a control character in a section body: the body that is accepted (the fix itself is the
 * check's hint, served from feedback 1). The example is static (the check's fact: a line break and
 * doubled backslashes pass), never a sent value.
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
 * concerns (allowed `values`, accepted `types`, a size `bound`), never a submitted value. `stated`
 * marks a fault whose table correction the rejection's reason or hint already replaces (a
 * refinement's own hint, the variants of a union, a route fault's own reason).
 */
const ToolErrorShape = z.object({
  path: z.string(),
  code: z.enum(ISSUE_CODES),
  values: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
  bound: z.object({ keyword: z.string().min(1), limit: z.number(), sent: z.number().int().nonnegative().optional() }).strict().optional(),
  stated: z.literal(true).optional(),
  /** The entries the call's list held, for a fault of one list entry: `[]` shows only when the faults name them all. */
  listed: z.number().int().positive().optional(),
  /**
   * The accepted `values` another entry of the list already holds at this field; none is offered
   * as its repair.
   */
  taken: z.array(z.string()).optional(),
}).strict();

/** One independently decidable fault of a rejection. */
export type ToolError = z.infer<typeof ToolErrorShape>;

/** What a check, the loaded model or the served schema states about a fault; never a sent value. */
type FaultFacts = Partial<Pick<ToolError, 'values' | 'types' | 'bound' | 'listed' | 'taken'>>;
/** Facts only a text states ({@link routeText}, {@link TextFault}); never an `errors` entry. */
type TextFacts = Readonly<Partial<Record<'focus' | 'type' | 'target' | 'tracked' | 'entry' | 'axis' | 'depth' | 'limit' | 'visited' | 'closed' | 'named' | 'origin' | 'columns' | 'revision' | 'classification' | 'required' | 'missing' | 'refine' | 'cleared' | 'reached' | 'wayOut' | 'section' | 'count' | 'connecting' | 'at' | 'source' | 'offered' | 'committed' | 'kept' | 'markers', string | number | boolean | null>>>;

type FaultTemplate = (pointer: string, facts: TextFacts, echo: Readonly<Record<string, string>>) => string | undefined;
/** The text of a reason or a hint: fixed, or a template over the fault's own facts. */
type Text = string | FaultTemplate;
/** One variant's texts: its reason alone, or its reason and hint. */
type Variant = Text | { readonly reason?: Text; readonly hint?: Text };
/** A row's texts per named fault `variant`. */
type FaultTexts = Readonly<Record<string, Variant>>;

/** The named variants of a row's `texts`: a variant the row lacks is a compile error. */
export type VariantOf<C extends IssueCode | NoticeCode> = {
  [K in C]: (typeof ISSUES & typeof NOTICES)[K] extends { texts: infer T } ? keyof T & string : never;
}[C];

/** One fault, shaped like a Zod 4 issue; `echo` holds a value its row text still repeats. */
export interface Fault<C extends IssueCode = IssueCode> {
  readonly code: C;
  readonly variant?: VariantOf<C>;
  readonly path?: readonly PropertyKey[];
  readonly facts?: FaultFacts;
  readonly echo?: Readonly<Record<string, string>>;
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
 * Write-side builder for the one tool-execution failure envelope both LM lanes record when a
 * handler throws; the run ends on it. Owning it here keeps the graph-owned dispatch result
 * provider-neutral.
 * @param toolName - Canonical tool name whose handler threw.
 * @returns Generic JSON rejection safe to project into graph attempt state.
 */
export function buildToolExecutionError(toolName: string): string {
  return JSON.stringify(makeRejection({ fault: { code: REJECTION_CODES.toolExecutionError, echo: { tool: toolName } } }));
}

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
 * Rejection for a tool call dispatched with no project loaded.
 * @returns JSON rejection carrying {@link REJECTION_CODES.noProjectLoaded} and the stable hint.
 */
export function buildNoProjectLoadedError(): string {
  return JSON.stringify(makeRejection({ fault: { code: REJECTION_CODES.noProjectLoaded } }));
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

/** Reader over a tool result's text: the rejection it carries, or `null` for any other text, including unparseable JSON. */
export function readToolErrorText(resultText: string): ToolRejection | null {
  return readToolError(parseJson(resultText));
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
    merged.set(key, { ...known, ...error, ...(values ? { values } : {}) });
  }
  return [...merged.values()];
}

/** What a text template reads of a fault: its code and variant, path, facts and echo. */
interface FaultRef {
  readonly code: IssueCode | NoticeCode;
  readonly variant?: string;
  readonly path?: readonly PropertyKey[];
  readonly facts?: FaultFacts & TextFacts;
  readonly echo?: Readonly<Record<string, string>>;
}

/** The row of a fault or notice code. */
const rowOf = (code: IssueCode | NoticeCode): RowTexts & Partial<IssueText> => ROWS[code] ?? NOTICES[code as NoticeCode];

/** The text its row states for the fault's variant, or `undefined`. */
const variantText = (fault: FaultRef, part: 'reason' | 'hint'): string | undefined => {
  const row = rowOf(fault.code);
  const variant = fault.variant ? row.texts?.[fault.variant] : row.text;
  const wording = typeof variant === 'object' ? variant[part] : part === 'reason' ? variant : undefined;
  return typeof wording === 'function' ? wording(jsonPointer(fault.path ?? []), fault.facts ?? {}, fault.echo ?? {}) : wording;
};

/** The text of the fault's variant, else its row's label (reason) or correction (hint). */
const faultText = (fault: FaultRef, part: 'reason' | 'hint'): string | undefined => {
  const row = rowOf(fault.code);
  return variantText(fault, part) ?? (part === 'reason' ? row.label && `${row.label}.` : row.correction);
};

declare const RESEND: unique symbol;
/** A held draft's retry instruction: only {@link repairHint} and {@link joinRepair} build one. */
export type Resend = string & { readonly [RESEND]: true };

/**
 * One sentence of a held `present_result` draft's retry instruction: the `validation` row's hint
 * of `variant`.
 */
export const repairHint = (variant: VariantOf<typeof REJECTION_CODES.validation>, facts: TextFacts = {}): Resend =>
  variantText({ code: REJECTION_CODES.validation, variant, facts }, 'hint')! as Resend;

/** The sentences of a retry instruction, in order, skipping absent ones. */
export const joinRepair = (sentences: ReadonlyArray<Resend | undefined>): Resend => sentences.filter(Boolean).join(' ') as Resend;

/**
 * A schema refinement's issue for `ctx.addIssue`: the row's reason of `variant` as its message, its
 * hint where the variant states one on `params.hint`, and the row's code on `params.code`.
 */
export const rowIssue = <C extends IssueCode>(code: C, variant: VariantOf<C>, path: readonly PropertyKey[] = [], echo: Readonly<Record<string, string>> = {}, facts: TextFacts = {}) => {
  const fault = { code, variant, path, echo, facts };
  const hint = variantText(fault, 'hint');
  return { code: 'custom' as const, path: [...path], message: faultText(fault, 'reason')!, params: { code, ...(hint === undefined ? {} : { hint }) } };
};

/** `pointer: text` per fault, one line per text its pointers share, or the text alone. */
type ReasonGroup = 'lines' | 'shared' | 'plain';
/** The hints of the faults, each text once (`distinct`) or one per fault (`each`). */
type HintGroup = 'distinct' | 'each';

function renderReason(group: ReasonGroup, faults: readonly (Fault | TextFault)[]): string {
  const lines: Array<{ text: string; pointers: string[] }> = [];
  for (const fault of faults) {
    const text = faultText(fault, 'reason');
    if (text === undefined) continue;
    const pointer = group === 'plain' ? '' : jsonPointer(fault.path ?? []);
    const shared = group === 'shared' ? lines.find(line => line.text === text) : undefined;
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
type GroupFields = Pick<ToolRejection, 'code' | 'reason' | 'hint' | 'issuePaths' | 'entryIds' | 'detail' | 'errors'>;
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
  issuePaths?: readonly string[];
  entryIds?: readonly string[];
  errors?: readonly ToolError[];
}

/**
 * The one producer of a {@link ToolRejection}. Its reason and hint come from the row texts of
 * the `faults` (or the single `fault`), or from a `group` ({@link joinRejections},
 * {@link renderZod}, {@link renderRoutes}), whose code, texts, paths, entry ids, detail and faults
 * replace the input's. The code is the group's, the single fault's, or the `code` given; the
 * reason defaults to the code and must not be empty after trimming, since a rejection the model
 * cannot read is indistinguishable from a silent hang. A located fault becomes an `errors` entry
 * at its dotted path, or only an issue path when untyped; `errors` merge per path and code, and a
 * path outside the dotted grammar becomes the call itself (`''`). `issuePaths` default to the
 * fault paths and keep only dotted-identifier paths, deduped, so a model-controlled key never
 * reaches a record that forbids prose. `held` names the fields the session holds for the retry.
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
  const reason = (group?.reason ?? (faults.length > 0 ? renderReason(input.reasonGroup ?? 'lines', faults) : code)).trim();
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
  const detail = group?.detail ?? input.detail;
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

/** The exit a missing or mistyped field that accepts `null` adds to its correction. */
const NULL_EXIT = 'Send null when it does not apply.';

/**
 * Parses leading comma-joined pattern JSON Pointers (where `*` indexes array items as `0`) from
 * a fault line; returns `null` when the line carries no leading pointer header.
 */
export function faultLinePointerPaths(line: string): PropertyKey[][] | null {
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
 * correction, and for a mistyped or missing field that accepts `null` the null exit after it.
 */
function faultCorrection(error: ToolError, schema: z.ZodType | undefined): string[] {
  const node = error.code === 'type' || error.code === 'json_text' || error.code === 'missing' ? jsonSchemaNodeAt(schema, schemaPath(error.path)) : undefined;
  const object = (error.code === 'type' || error.code === 'json_text') && node && unwrapNullable(node).properties;
  const row: IssueText = ISSUES[error.code];
  const correction = object
    ? 'Send the object directly.'
    : (error.code === 'type' || error.code === 'json_text') && error.types?.[0] === 'array' ? 'Send the array directly.' : row.correction;
  const lines = correction === undefined ? [] : [correction];
  return node && acceptsNull(node) ? [...lines, NULL_EXIT] : lines;
}

/**
 * The model-facing lines of a rejection's faults: one `<pointer>: label. correction` line per path
 * that has a correction the rejection does not already state ({@link ToolError}`.stated`), with
 * every label of that path; paths with the same text share one line. A Zod fault's correction
 * rides its reason line instead (`stated`).
 *
 * In `pattern` mode the lines carry no value of the call, for a context that no longer holds its
 * reason: each list index reads `*`, every path has a line (a stated fault with its table
 * correction, a path without one with its label alone) and an unknown key has one only when the
 * served schema defines that key.
 *
 * @param schema - The tool's input schema as served when the rejection renders; names the shape of a
 *   mistyped object and the null exit of a nullable field.
 */
export function renderFaults(rejection: ToolRejection, schema?: () => z.ZodType | undefined, mode: { readonly pattern?: true } = {}): string[] {
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []);
  const keyOfSchema = (path: string) => {
    const at = schemaPath(path);
    return at.length > 0 && !jsonSchemaNodeAt(served, at) && root !== undefined && definesKey(root, String(at.at(-1)));
  };
  const byPath = new Map<string, ToolError[]>();
  for (const error of rejection.errors ?? []) {
    if (mode.pattern && error.code === 'unknown_key' && !keyOfSchema(error.path)) continue;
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
  return [...lines].map(([text, paths]) => [[...new Set(paths.filter(Boolean).map(pointer))].join(', '), text].filter(Boolean).join(': '));
}

/**
 * A fault the feedback levels answer: its dotted path and issue or rejection code, with the facts
 * a schema fault carries.
 */
type LevelFault = { path: string; code: string } & Partial<Pick<ToolError, 'values' | 'types' | 'bound' | 'listed' | 'taken'>>;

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
  return { facts: faults.filter(fault => isFactFault(fault, rejection.detail)), constraints: faults.filter(fault => !isFactFault(fault, rejection.detail)) };
}

/**
 * Whether a fault is a fact: the loaded model does not confirm the object it names. Its
 * own issue row decides ({@link IssueText.fact}); a generic content code is a fact only where a
 * check's facts cover its path. Every other fault is a constraint the served schema or the check's
 * own rule decides.
 */
function isFactFault(fault: LevelFault, detail: unknown): boolean {
  const fact = ROWS[fault.code]?.fact;
  return fact === true || (fact === 'checked' && checkedPaths(detail).some(checked => coversPath(checked, fault.path)));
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

/** The paths a failed check holds facts for: ids it accepts or could not link, columns it lists. */
function checkedPaths(detail: unknown): string[] {
  const items = Array.isArray(detail) ? detail : detail && typeof detail === 'object'
    ? [...((detail as { checks?: unknown[] }).checks ?? []), ...((detail as { paths?: unknown[] }).paths ?? [])] : [];
  return items.flatMap(entry => {
    const { path, available_routes: routes, actual_columns: columns, unlinkable_node_ids: unlinkable } = (entry ?? {}) as { path?: unknown; available_routes?: unknown; actual_columns?: unknown; unlinkable_node_ids?: unknown };
    return typeof path === 'string' && (routes || columns || unlinkable) ? [path] : [];
  });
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

/**
 * Feedback 2: the facts feedback 1 lacked, from the served schema alone (never a sent value). For
 * an unknown key, the nearest enclosing object that defines it, the home of prose (the served
 * section fields) and the shape of the object it was sent in (for a root key, the fields of the
 * call), or for a root key no field defines at any level, that it has no place in the call. For
 * every other fault, the shape of the faulted object or list, else the field's meaning and the
 * constraints of its schema the fault did not state. For a column reference fault the sections
 * exit; for a fault with no path the tool that ends the step and the tools this step offers.
 *
 * @param schema - The tool's input schema as served when the rejection renders.
 * @param context - The tool the rejected call named, the tool that ends the step with its served
 *   schema and the tools the step offers.
 * @internal
 */
export function renderFeedbackFacts(
  rejection: ToolRejection,
  schema: (() => z.ZodType | undefined) | undefined,
  context: FeedbackContext,
): string[] {
  const faults = levelFaults(rejection);
  // The rejected tool is no way out, even when it ends the step.
  if (faults.length === 0) return [...(context.terminal && context.terminal.tool !== context.toolName ? stepTerminal(context.terminal) : []), ...offeredTools(context)];
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []);
  if (!root) return [];
  const homes = new Set<string>();
  const shapes = new Map<string, string>();
  const meanings = new Map<string, string[]>();
  const placeless = new Set<string>();
  let unknownKeys = false;
  for (const fault of faults) {
    const segments = schemaPath(fault.path);
    const node = jsonSchemaNodeAt(served, segments);
    if (fault.code !== 'unknown_key') {
      if (!node) continue;
      const pointer = jsonPointer(segments);
      if (hasStructure(node)) shapes.set(pointer, shapeOf(node, segments.length === 0 ? 1 : Infinity));
      else meanings.set(pointer, fieldMeaning(node, pointer, faults.filter(other => other.path === fault.path), describedBy(served, segments)));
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
  const prose = (unknownKeys || faults.some(fault => isFactFault(fault, rejection.detail) || ROWS[fault.code]?.prose)) && home.length > 0 ? `Prose goes in ${home.join(' or ')}.` : undefined;
  // A shape inside another listed shape is already served by it.
  const outermost = [...shapes].filter(([at]) => ![...shapes.keys()].some(other => other !== '' && other !== at && at.startsWith(`${other}/`)));
  return [
    ...homes,
    ...(prose ? [prose] : []),
    ...mergeIndexed(outermost.map(([at, shape]) => [at, shape] as const))
      .map(([at, shape]) => `${at ? `${at} is` : 'The call is'} shaped ${shape}.`),
    ...placeless,
    ...mergeIndexed([...meanings].flatMap(([at, texts]) => texts.map(text => [at, text.slice(at.length)] as const))).map(([at, tail]) => `${at}${tail}`),
    ...factReaders(rejection.detail, context),
  ];
}

/**
 * Pointers that differ only in list indexes and carry the same text share one line, the indexes
 * written `*`, as in `/column_flow/*` followed by `/upstream_columns`: the item shape or meaning is stated once, not per entry.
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

/** The pointers where answer prose goes: the served section fields, else the text of the entries of a served `sections` list. */
function answerHomes(root: JsonSchemaShape | undefined): string[] {
  const properties = propertiesOf(root ?? {});
  const sections = (['business', 'technical'] as const).map(sectionField).filter(field => hasField(properties, field)).map(field => jsonPointer([field]));
  if (sections.length > 0) return sections;
  const entries = listBranch(properties?.sections ?? {})?.items;
  return entries && hasField(propertiesOf(entries), 'text') ? ['/sections/*/text'] : [];
}

/** Whether `path` names a `present_result` node-id field (never a section label or evidence text path). */
const isNodeIdPath = (path: unknown): boolean => typeof path === 'string' && /(?:^|\.)(?:add_|prune_)?node_ids?(?:\.\d+)?$/.test(path);

/**
 * Feedback 2, the read tool that returns facts a check holds but the reply lacks, when the step
 * offers it and its zero-arg read is not already visible in context: the node ids on screen (when
 * a check accepts node ids), the columns of the focus's neighbors.
 */
function factReaders(detail: unknown, context: FeedbackContext): string[] {
  const offered = (tool: string) => context.offered?.includes(tool) === true && !context.alreadyRead?.includes(tool);
  const paths = detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as { paths?: Array<{ accepted_node_ids?: unknown }> }).paths : undefined;
  const checks = Array.isArray(detail) ? detail : detail && typeof detail === 'object' ? (detail as { checks?: unknown[] }).checks : undefined;
  return [
    ...((Array.isArray(paths) && paths.some(entry => Array.isArray(entry?.accepted_node_ids))
      || (Array.isArray(checks) && checks.some(entry => {
        const check = entry as { path?: unknown; available_routes?: unknown } | undefined;
        return isNodeIdPath(check?.path) && Array.isArray(check?.available_routes);
      }))) && offered('lineage_get_screen_state')
      ? ['`lineage_get_screen_state` returns every node id on screen.'] : []),
    ...(Array.isArray(checks) && checks.some(entry => Array.isArray((entry as { actual_columns?: unknown })?.actual_columns)) && offered('lineage_get_neighbor_columns')
      ? ['`lineage_get_neighbor_columns` returns the columns of the focus\'s neighbors.'] : []),
  ];
}

/** What the feedback levels read beyond the rejection and its tool's schema. @internal */
export interface FeedbackContext {
  /** The tool the rejected call named. */
  readonly toolName: string;
  /** The tool that ends the step and its schema as served. */
  readonly terminal?: { readonly tool: string; readonly schema: () => z.ZodType | undefined };
  /** The names of the tools the step offers. */
  readonly offered?: readonly string[];
  /** Offered tool names whose default zero-arg read observation is already visible in context. */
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
  const required = jsonSchemaNodeAt(terminal.schema(), [])?.required ?? [];
  return required.length > 0 ? [`This step ends with ${terminal.tool}; it requires ${required.map(field => jsonPointer([field])).join(', ')}.`] : [];
}

/**
 * The full served description of one field and each constraint of its schema (type, enum values,
 * pattern, length or item bounds) its faults did not state: a fault with `values` states the enum,
 * a `type` fault or one with `types` the type, a `size` fault its bound, a format fault
 * (`invalid`) the pattern.
 *
 * @param inherited - The description of the list the field is an entry of, when it has none.
 */
function fieldMeaning(node: JsonSchemaShape, pointer: string, faults: readonly LevelFault[], inherited?: string): string[] {
  const description = schemaBranches(node).map(variant => variant.description).find(Boolean)?.trim() ?? inherited;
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
 * A literal value of the schema node that the check facts accept (never a sent value): a value a
 * check accepts at that path (`known`), the required members of an object, one entry of a list and
 * a placeholder for free text. Where the served schema is the whole check (`schemaFault`), also an
 * enum's or const's first member, a boolean and a number (1, else the nearest bound of the node); a
 * content check may reject those, so beside it a literal the facts do not give leaves the example
 * `undefined`. A union takes its first branch that gives a value.
 *
 * @param at - The dotted path of the node, for `known`.
 * @param known - The first value a check accepts, by dotted path.
 * @param schemaFault - Whether the fault is one only the served schema decides.
 */
function exampleOf(node: JsonSchemaShape, at: string, known: ReadonlyMap<string, string>, schemaFault: boolean): unknown {
  const branches = schemaBranches(unwrapNullable(node)).filter(variant => variant.type !== 'null');
  const target = branches.find(variant => variant.enum?.length || variant.const !== undefined) ?? branches.find(variant => variant.type || variant.properties || variant.items) ?? node;
  const object = objectBranch(target);
  const list = listBranch(target);
  if (!object && !list && known.has(at)) return known.get(at);
  if (target.enum?.length) return schemaFault ? target.enum[0] : undefined;
  if (target.const !== undefined) return schemaFault ? target.const : undefined;
  const child = (key: string | number) => (at ? `${at}.${key}` : String(key));
  if (object) {
    const keys = object.required ?? Object.keys(object.properties!);
    const members = keys.map(key => [key, exampleOf(object.properties![key] ?? {}, child(key), known, schemaFault)] as const);
    return members.some(([, member]) => member === undefined) ? undefined : Object.fromEntries(members);
  }
  if (list) {
    const entry = exampleOf(list.items!, child(0), known, schemaFault);
    return entry === undefined ? undefined : [entry];
  }
  const type = servedType(target);
  if (type === 'array') return [];
  if (type === 'number' || type === 'integer') return schemaFault ? Math.min(Math.max(1, target.minimum ?? 1), target.maximum ?? Infinity) : undefined;
  if (type === 'boolean') return schemaFault ? false : undefined;
  const bound = target.maxLength === undefined ? '' : `, at most ${target.maxLength} characters`;
  return `<text${bound}>`;
}

/**
 * Whether an example shows a shape: a bare placeholder text or an empty object or list shows none.
 */
function showsShape(example: unknown): boolean {
  if (typeof example === 'string') return !PLACEHOLDER.test(example);
  if (Array.isArray(example)) return example.length > 0;
  return typeof example === 'object' && example !== null ? Object.keys(example).length > 0 : true;
}

/**
 * Whether an example carries a value beyond free-text placeholders; a placeholder-only one
 * restates feedback 2's shape.
 */
function carriesValue(example: unknown): boolean {
  if (typeof example === 'string') return !PLACEHOLDER.test(example);
  if (Array.isArray(example)) return example.some(carriesValue);
  return typeof example === 'object' && example !== null ? Object.values(example).some(carriesValue) : true;
}

/**
 * The first value each check accepts at its path, from the rejection's check facts
 * (`available_routes`, `actual_columns`).
 */
function acceptedValues(detail: unknown): Map<string, string> {
  type CheckFact = { id?: string; path?: string; available_routes?: string[]; actual_columns?: string[] };
  const factItems = Array.isArray(detail)
    ? detail
    : detail && typeof detail === 'object' && Array.isArray((detail as { checks?: unknown[] }).checks)
      ? (detail as { checks: unknown[] }).checks
      : undefined;
  const entries = new Map<string, string>();
  if (factItems) {
    for (const entry of factItems) {
      const { id, path, available_routes: routes, actual_columns: columns } = (entry ?? {}) as CheckFact;
      const value = routes?.[0] ?? columns?.[0];
      if (!path || value === undefined) continue;
      entries.set(path, value);
      if (columns?.[0] !== undefined) {
        entries.set(`${path}.0`, columns[0]);
        entries.set(`${path}.col`, columns[0]);
        if (typeof id === 'string' && id) entries.set(`${path}.node`, id);
      }
    }
  }
  const paths = detail && typeof detail === 'object'
    ? (detail as { paths?: Array<{ path?: string; accepted_node_ids?: string[] }> }).paths
    : undefined;
  const accepted = Array.isArray(paths)
    ? paths.find(entry => Array.isArray(entry?.accepted_node_ids))?.accepted_node_ids?.[0]
    : undefined;
  if (Array.isArray(paths) && accepted !== undefined) {
    for (const entry of paths) if (entry?.path?.endsWith('.node_id')) entries.set(entry.path, accepted);
  }
  return entries;
}

/** First accepted view node id carried in a rejection's `detail` facts, when any. */
function acceptedNodeId(detail: unknown): string | undefined {
  const containers = Array.isArray(detail) ? detail : detail && typeof detail === 'object' ? [detail] : [];
  for (const item of containers) {
    if (!item || typeof item !== 'object') continue;
    const paths = (item as { paths?: Array<{ accepted_node_ids?: unknown[] }> }).paths;
    if (Array.isArray(paths)) {
      const first = paths.find(entry => Array.isArray(entry?.accepted_node_ids) && typeof entry.accepted_node_ids[0] === 'string')?.accepted_node_ids?.[0];
      if (typeof first === 'string') return first;
    }
    const entry = item as { path?: unknown; available_routes?: unknown[] };
    if (isNodeIdPath(entry.path) && Array.isArray(entry.available_routes) && typeof entry.available_routes[0] === 'string') {
      return entry.available_routes[0];
    }
    const checks = (item as { checks?: Array<{ path?: unknown; available_routes?: unknown[] }> }).checks;
    if (Array.isArray(checks)) {
      const first = checks.find(check => isNodeIdPath(check?.path) && Array.isArray(check?.available_routes) && typeof check.available_routes[0] === 'string')?.available_routes?.[0];
      if (typeof first === 'string') return first;
    }
  }
  return undefined;
}

/**
 * Feedback 3, the example: a value the check facts accept at the first faulted pointer, the
 * object an unknown key was sent in or the field a keyword failed (never a sent value); for a
 * schema fault the served schema's own values count as facts, for a content check only the values
 * its facts give ({@link exampleOf}), and an example one of them cannot fill is not served. A bare
 * value is shown inside the object around it (the empty object of a call that takes no argument is
 * its own example); an example of free-text placeholders only is not served.
 *
 * @param schema - The tool's input schema as served when the rejection renders.
 * @internal
 */
export function renderFeedbackExample(rejection: ToolRejection, schema: (() => z.ZodType | undefined) | undefined): string[] {
  const served = schema?.();
  const known = acceptedValues(rejection.detail);
  const root = jsonSchemaNodeAt(served, []) ?? {};
  // A fact fault that leaves an item out has the exit instead; one the call cannot omit shows the values its check facts give.
  const faults = levelFaults(rejection);
  for (const { path, code, listed, values, taken } of faults.filter(fault => !isFactFault(fault, rejection.detail) || isRequiredFact(fault.path, root, schema))) {
    const schemaFault = SCHEMA_ISSUE_CODES.has(code);
    const segments = schemaPath(path);
    // A value another entry holds is no example: the first accepted one no entry holds, else none.
    if (taken) {
      const free = values?.find(value => !taken.includes(value));
      if (free === undefined) continue;
      known.set(path, free);
    }
    // An evidence id: the opening line of a captured block shows the shape.
    if (code === REJECTION_CODES.evidenceIdUnknown) {
      const id = values?.[0];
      if (id !== undefined) return [EVIDENCE_ID_TEXT.example(jsonPointer(segments), id)];
      continue;
    }
    if (code === REJECTION_CODES.sectionTextRequired || code === REJECTION_CODES.sectionNodeUncovered || code === REJECTION_CODES.chainNodeUncovered) {
      const id = values?.[0] ?? acceptedNodeId(rejection.detail);
      return [`Example for /sections: \`[{"label": "<section label>", "node_ids": ${JSON.stringify(id ? [id] : [])}, "text": "<section prose>"}]\`.`];
    }
    if (code === 'control_character') return [controlCharacterExample(jsonPointer(segments))];
    // A list that accepts no entry at all and whose every sent entry is faulted for deletion: `[]` is the example no check fact needs.
    const emptied = ROWS[code]?.deletable ? entryListOf(served, segments) : undefined;
    if (emptied?.empty && listed !== undefined && namedEntries(faults, emptied.list) >= listed) return [`Example for ${jsonPointer(emptied.list)}: \`[]\`.`];
    const start = code === 'unknown_key' && !jsonSchemaNodeAt(served, segments) ? segments.slice(0, -1) : segments;
    // Walk outward only past unshaped containers; a free-text field itself breaks here rather
    // than wrapping unrelated sibling enum/number fields around `<text>`.
    for (let at = start; ; at = at.slice(0, -1)) {
      const node = jsonSchemaNodeAt(served, at);
      const example = node ? exampleOf(node, at.join('.'), known, schemaFault) : undefined;
      // The empty object is the real example of a call that takes no argument.
      const noArgument = at.length === 0 && node !== undefined && Object.keys(objectBranch(node)?.properties ?? {}).length === 0;
      // A container holds the value no fact gives, so no outer one serves it either.
      if (node && example === undefined) break;
      if (node && (showsShape(example) || noArgument || !carriesValue(example))) {
        if (noArgument || carriesValue(example)) return [`Example for ${jsonPointer(at) || 'the call'}: \`${JSON.stringify(example)}\`.`];
        break;
      }
      if (at.length === 0) break;
    }
  }
  return [];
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

/** How many entries of `list` the deletable faults name. */
function namedEntries(faults: readonly LevelFault[], list: readonly PropertyKey[]): number {
  const indexes = faults.flatMap(fault => {
    const segments = schemaPath(fault.path);
    const index = segments[list.length];
    const row = ROWS[fault.code];
    return row?.deletable && typeof index === 'number' && list.every((segment, at) => segments[at] === segment) ? [index] : [];
  });
  return new Set(indexes).size;
}

/**
 * The list a fault's entry belongs to (the segments before its first index) and whether that list
 * accepts `[]` (no minimum length); `undefined` when the fault is not under a list entry.
 */
function entryListOf(served: z.ZodType | undefined, segments: readonly PropertyKey[]): { list: PropertyKey[]; empty: boolean } | undefined {
  const index = segments.findIndex(segment => typeof segment === 'number');
  if (index < 1) return undefined;
  const list = segments.slice(0, index);
  const node = jsonSchemaNodeAt(served, list);
  const branch = node && listBranch(node);
  return branch ? { list, empty: !branch.minItems } : undefined;
}

/** The step that repairs one fault, from its code and the served schema. */
function stepOf(fault: LevelFault, served: z.ZodType | undefined, root: JsonSchemaShape, stated: string, faults: readonly LevelFault[]): string | undefined {
  const segments = schemaPath(fault.path);
  const node = jsonSchemaNodeAt(served, segments);
  const pointer = jsonPointer(segments);
  // A fault of the call itself: an unknown key is stated by its fault line; any other names the fields the call requires.
  if (fault.path === '') {
    if (fault.code === 'unknown_key') return undefined;
    return (root.required?.length ?? 0) > 0 ? `Send ${root.required!.map(field => jsonPointer([field])).join(', ')}.` : undefined;
  }
  const as = (verb: string, tail = '') => {
    const type = typeWords(node, fault.types);
    return `${verb} ${pointer}${type ? ` as ${type}` : ''}${tail}.`;
  };
  switch (fault.code) {
    case 'unknown_key': {
      const key = node ? undefined : String(segments.at(-1));
      const at = key === undefined ? segments : segments.slice(0, -1);
      const home = key === undefined ? undefined : ancestorHome(served, at, key);
      const prose = (['business', 'technical'] as const).map(sectionField).filter(field => hasField(propertiesOf(root), field));
      const exit = home ? ` Put its content in ${jsonPointer(home)}.` : prose.length > 0 ? ` Put prose in ${prose.map(field => jsonPointer([field])).join(' or ')}.` : '';
      return `Delete ${pointer}.${exit}`;
    }
    case 'enum': {
      const values = fault.values ?? node?.enum?.map(String) ?? [];
      // A value another entry holds is never offered; with none left, the entry goes where its
      // list keeps its minimum without the flagged entries.
      const free = values.filter(value => !fault.taken?.includes(value));
      if (free.length > 0) return `Set ${pointer} to one of ${free.map(value => JSON.stringify(value)).join(', ')}.`;
      const list = segments.slice(0, -2);
      const sameList = (other: LevelFault) => other.code === 'enum' && schemaPath(other.path).slice(0, -2).join('.') === list.join('.');
      const flagged = new Set(faults.filter(sameList).map(other => schemaPath(other.path).at(-2))).size;
      if (fault.taken && keepsMinimum(jsonSchemaNodeAt(served, list), fault.listed, flagged)) {
        return `Delete ${jsonPointer(segments.slice(0, -1))}: other entries already hold every accepted value.`;
      }
      return `Correct ${pointer}.`;
    }
    case 'json_text':
      return as('Send', ', not as text');
    case 'type':
      return as('Send');
    case 'missing':
      return as('Add');
    case 'size':
      return fault.bound ? `Bring ${pointer} within ${fault.bound.keyword} ${fault.bound.limit}.` : `Bring ${pointer} within its bound.`;
    case 'never':
      return `Omit ${pointer}.`;
    case 'control_character':
      return undefined; // the check's hint states the fix from feedback 1
    default: {
      // A rule the reason or hint states has no step of its own; a specific content rule (a pattern that does not compile) states its label.
      if (fault.code === 'invalid' || fault.code === REJECTION_CODES.validation || fault.code === REJECTION_CODES.invalidInput
        || fault.code === 'question_not_neighbor' || fault.code === 'prune_absent') return undefined;
      const row = ROWS[fault.code];
      // An evidence id no captured block carries: `values` holds the captured ids' first, when any.
      if (fault.code === REJECTION_CODES.evidenceIdUnknown) return EVIDENCE_ID_TEXT.step(pointer, fault.values?.[0] !== undefined);
      if (row?.step) return row.step;
      // A list entry whose deletion repairs it: the entries the fault lines name go, and the list is sent empty when it accepts that.
      const entries = row?.deletable ? entryListOf(served, segments) : undefined;
      if (entries) {
        const list = jsonPointer(entries.list);
        return `Delete each ${list} entry named above${entries.empty ? `; send ${list} as [] when none remains` : ''}.`;
      }
      // The label is the step only where no earlier line (a fault line, the reason) already states it.
      return row?.category === 'value' && !stated.includes(row.label) ? `Correct ${pointer}: ${row.label}.` : undefined;
    }
  }
}

/**
 * The way out of the loop other than repairing the call: end the step with the tool it requires,
 * else (a step that takes a text answer) call another tool or answer without a tool call; the
 * rejected tool is no way out, even when the step requires it. A line an earlier level already
 * holds is not served again: the required tool named anywhere in `stated` but the tools list.
 */
function wayOut(context: FeedbackContext, stated = ''): string[] {
  if (!context.terminal) return ['Alternative: call another tool this step offers, or answer without a tool call.'];
  if (context.terminal.tool === context.toolName) return ['Alternative: call another tool this step offers.'];
  const named = stated.split('\n').some(line => line.includes(context.terminal!.tool) && !line.startsWith(OFFERED_TOOLS_PREFIX));
  return named ? [] : [`Alternative: end the step with ${context.terminal.tool}.`];
}

/** The call-out under which a left-out item is recorded in the answer text. */
const NOT_IN_MODEL_CALL_OUT = '"Not in the loaded model:"';

/**
 * The item a fact fault leaves out: the faulted id itself (`/sections/4/node_ids/1`, or the ids
 * of an entry whose only id list is checked, `/sections/4/node_ids/*`), else its last list entry
 * (`/column_flow/0` for a fault under it), else its top-level field when the call may omit it.
 * `empty` is a required list sent as `[]`, `required` what the call cannot omit: a field it
 * requires, or an entry of a list with a minimum length, which leaving out could empty;
 * `undefined` for a fault of the call itself.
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
 * Feedback 3 for a fact fault, the exit: a reply that names an object, neighbor or
 * column the loaded model does not confirm may be right where the loaded model is incomplete. It
 * names the items to leave out of the checked fields and where the answer text records them under a
 * call-out, so the next reply is accepted. A call that does not end the step is left out whole and
 * the step ends with its terminal tool. A fault only the served schema decides (a constraint) has
 * no exit: its fix is the numbered steps and the example.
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
  // Entries of one list read as one, `/highlight_groups/*/node_ids/*`; a lone entry keeps its index.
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
 * steps: one per faulted field whose repair the earlier text does not already state (a union
 * field's branches as choices of one step). A constraint fault has no exit, not even to omit its
 * field; a fact fault has no step ({@link renderFeedbackExit}).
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
): string[] {
  const served = schema?.();
  const root = jsonSchemaNodeAt(served, []) ?? {};
  const faults = levelFaults(rejection);
  if (faults.length === 0) return wayOut(context, stated);
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A fault of the call itself (no field) has no step of its own: the example shows the call.
  const isStated = (fault: LevelFault, step: string): boolean => {
    if (stated.includes(step)) return true;
    if (fault.code !== 'enum' || !step.startsWith('Set ')) return false;
    const pointer = jsonPointer(schemaPath(fault.path));
    return new RegExp(`(?:Set |, )${escape(pointer)}(?:,| to one of )`).test(stated);
  };
  // Two steps at one field are two branches of its union: one step offers both.
  const byField = new Map<string, Set<string>>();
  for (const fault of faults) {
    if (isFactFault(fault, rejection.detail)) continue;
    const step = stepOf(fault, served, root, stated, faults);
    if (step === undefined || isStated(fault, step)) continue;
    const field = jsonPointer(schemaPath(fault.path));
    byField.set(field, (byField.get(field) ?? new Set<string>()).add(step));
  }
  const joined = [...byField].map(([field, choices]) => [field, [...choices]
    .map((step, index) => (index === 0 ? step : `${step.charAt(0).toLowerCase()}${step.slice(1)}`)).join(' or ').replace(/\. or /g, ', or ')] as const);
  // Entries of one list whose steps differ only in the index are one step, `/sections/*/text`.
  const merged = new Map<string, string[]>();
  for (const [field, step] of joined) {
    const key = step.split(field).join(wildcardIndexes(field));
    merged.set(key, [...(merged.get(key) ?? []), step]);
  }
  return [...merged].map(([key, steps], index) => `${index + 1}. ${steps.length > 1 ? key : steps[0]}`);
}

/**
 * The held `lineage_present_result` repair draft as the model sees it on a present_result
 * rejection: the labels a resend keys on.
 */
export interface HeldDraftRepairContent {
  readonly sections: ReadonlyArray<{ readonly label: string }>;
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
  /** Offered tool names whose default zero-arg read observation is already visible in context. */
  readonly alreadyRead?: FeedbackContext['alreadyRead'];
  /** The tools whose accepted call ends the step. */
  readonly stepEnding: ReadonlySet<string>;
  /** The reply made no call: `toolName` is the tool it should have called, so every offered tool is listed. */
  readonly noCall?: true;
}

/**
 * The model-facing content of one rejection as plain text, by feedback level. Level 1:
 * the reason (one line per error of a multi-error validation), its fault lines
 * ({@link renderFaults}), its hint, when a `present_result` repair draft is held its section
 * labels, and the resend rule ({@link resendRule}). Level 2 adds the facts level 1 lacked, never a
 * line it already holds: verified column inventories, the ids a check accepts, the facts of the
 * faults ({@link renderFeedbackFacts}: values, home, shape, meaning) and the move of a located
 * fault. Level 3 depends on the fault: a constraint fault (the served schema decides) adds an
 * example ({@link renderFeedbackExample}) and the numbered steps ({@link renderFeedbackSteps}); a
 * fact fault (the loaded model decides) adds the exit ({@link renderFeedbackExit}): the items to
 * leave out and where to record them. Code, issue paths and detail stay on the paired
 * `ToolMessage.artifact`.
 *
 * @param level - The feedback level, 1 to 3, `toolAttempt.ts` counts.
 * @param previousReply - The rejections the previous reply drew.
 * @param unsent - Fields the retry sends beyond the issue paths (see `correction.unsent`).
 */
export function renderRejection(rejection: ToolRejection, call: RejectedCall, level: number, previousReply: readonly PriorRejection[] = [], unsent: readonly string[] = []): string {
  const held = rejection.detail && typeof rejection.detail === 'object'
    ? (rejection.detail as { held_draft?: HeldDraftRepairContent }).held_draft
    : undefined;
  const failed = call.schema ? fieldsToCorrect(rejection.issuePaths ?? [], call.schema, unsent) : [];
  // A held report draft states its own keyed resend rule for its lists.
  const wholeList = held ? undefined : wholeListClause(rejection.issuePaths ?? [], failed, call.schema);
  const heldLabels = held?.sections.map(({ label }) => `"${label}"`).join(', ');
  const faults = [rejection.reason, ...renderFaults(rejection, call.schema)];
  const after = [...(heldLabels ? [`Held sections: ${heldLabels}.`] : []), ...resendRule(failed, rejection.held ?? [], held !== undefined, wholeList, call.schema)];
  const hint = rejection.hint ? [rejection.hint] : [];
  if (level === 1) return [...faults, ...hint, ...after].join('\n');
  const stated = [...faults, ...hint, ...after].join('\n');
  const added = (lines: readonly string[]) => lines.filter(line => !stated.includes(line));
  // The tools to call instead: a rejected call's tool is not among them; a reply with no call rejected none.
  const context: FeedbackContext = { toolName: call.toolName, terminal: call.terminal, offered: call.noCall ? call.offered : call.offered?.filter(name => name !== call.toolName), alreadyRead: call.alreadyRead, endsStep: call.stepEnding.has(call.toolName) };
  const second = [
    ...faults,
    ...added(checkFacts(rejection.detail)),
    ...hint,
    ...added(renderFeedbackFacts(rejection, call.schema, context)),
    ...after,
    ...added(faultMoveLine(call.toolName, rejection, previousReply)),
  ];
  if (level === 2) return second.join('\n');
  const before = second.join('\n');
  return [
    ...second,
    ...added(renderFeedbackExample(rejection, call.schema)),
    ...renderFeedbackSteps(rejection, call.schema, context, before),
    ...renderFeedbackExit(faultClasses(rejection).facts, call.schema, context),
  ].join('\n');
}

/**
 * The facts a failed check holds as data: the actual columns of an object, the ids the check
 * accepts at a path (`available_routes`), or the current result graph's accepted node ids.
 */
function checkFacts(detail: unknown): string[] {
  type CheckFault = { id?: string; path?: string; actual_columns?: string[]; available_routes?: string[]; routes_omitted?: number };
  const more = (omitted: number | undefined): string => (omitted ? ` and ${omitted} more` : '');
  const factItems = Array.isArray(detail)
    ? detail
    : detail && typeof detail === 'object' && Array.isArray((detail as { checks?: unknown[] }).checks)
      ? (detail as { checks: unknown[] }).checks
      : undefined;
  const columnFacts: string[] = [];
  // Fields that accept the same ids share one line: `/a/0, /b/0 take one of "x".`
  const accepted = new Map<string, string[]>();
  for (const entry of factItems ?? []) {
    const { id, path, actual_columns: columns, available_routes: routes, routes_omitted: omitted } = (entry ?? {}) as CheckFault;
    if (columns) columnFacts.push(`Actual columns of ${id}: ${columns.join(', ') || '(none)'}.`);
    if (routes && path) {
      const list = routes.length > 0 ? `one of ${quoteIds(routes)}${more(omitted)}` : 'no id: no neighbor of the focus is open to it';
      accepted.set(list, [...(accepted.get(list) ?? []), jsonPointer(path.split('.'))]);
    }
  }
  const facts = [...columnFacts, ...[...accepted].map(([list, pointers]) => `${pointers.join(', ')} ${pointers.length > 1 ? 'take' : 'takes'} ${list}.`)];
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const paths = (detail as { paths?: Array<{ accepted_node_ids?: string[]; accepted_omitted?: number }> }).paths;
    const entry = Array.isArray(paths) ? paths.find(item => Array.isArray(item?.accepted_node_ids)) : undefined;
    if (entry?.accepted_node_ids) return [...facts, `Accepted ids (current result graph): ${quoteIds(entry.accepted_node_ids)}${more(entry.accepted_omitted)}.`];
  }
  return facts;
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

/** The whole-list clause of the failed lists, `undefined` when no failed field is a served list. */
function wholeListClause(issuePaths: readonly string[], failed: readonly string[], schema: (() => z.ZodType | undefined) | undefined): string | undefined {
  if (!schema) return undefined;
  const lists = failed.filter(pointer => isServedList(schema, pointer.slice(1)));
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
 * The resend rule by JSON Pointer, from the held state only: with no held field and no held report
 * draft, the full call is resent with every field the served retry schema requires (this call's
 * failed ones first, the fault lines state their correction); otherwise the fields the served
 * retry schema requires are required, this call's failed ones first (a list served without
 * `minItems` may be resent empty), and the held ones (a held draft's restored fields) may be
 * omitted or resent. A failed list without a keyed resend rule is resent whole: one sentence with
 * the rest of the rule.
 */
function resendRule(failed: readonly string[], held: readonly string[], heldDraft: boolean, wholeList: string | undefined, schema?: () => z.ZodType | undefined): string[] {
  if (held.length === 0 && !heldDraft) {
    if (failed.length === 0) return [];
    const required = schema ? unsentRequiredFields(schema, {}).map(field => jsonPointer([field])) : [];
    const fields = [...failed, ...required.filter(pointer => !failed.includes(pointer))];
    return [`${NOTHING_HELD}: resend the full call with ${fields.join(', ')}${wholeList ? `; ${wholeList}` : ''}.`];
  }
  const kept = held.filter(pointer => !failed.includes(pointer));
  const served = schema ? unsentRequiredFields(schema, {}).map(field => jsonPointer([field])) : failed;
  const required = [...failed.filter(pointer => served.includes(pointer)), ...served.filter(pointer => !failed.includes(pointer))];
  const empty = schema ? required.filter(pointer => acceptsEmptyList(schema, pointer.slice(1))) : [];
  const clauses = [
    ...(required.length > 0 ? [`required fields: ${required.join(', ')}`] : []),
    ...(empty.length > 0 ? [`an empty list [] is a valid resend for ${empty.join(', ')}`] : []),
    ...(kept.length > 0 ? [`held fields may be omitted or resent: ${kept.join(', ')}`] : []),
    ...(wholeList ? [wholeList] : []),
  ].join('; ');
  return clauses ? [`${clauses.charAt(0).toUpperCase()}${clauses.slice(1)}.`] : [];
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

/** A pointer with every list index written as an asterisk, so entries of one list read as one field. */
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
    if (hasField(propertiesOf(jsonSchemaNodeAt(served, ancestor)), key)) return [...ancestor, key];
  }
  return undefined;
}

/** Whether any object of the node, at any depth, defines `key`. */
function definesKey(node: JsonSchemaShape, key: string): boolean {
  const object = objectBranch(node);
  const list = listBranch(node);
  return (object !== undefined && (hasField(object.properties!, key) || Object.values(object.properties!).some(field => definesKey(field, key))))
    || (list !== undefined && definesKey(list.items!, key));
}

/**
 * Narrowed view of a Zod v4 `invalid_union` issue. Its `errors` field holds one sub-issue array per
 * union branch — the raw material {@link describeInvalidUnion} expands into a per-branch required-
 * field breakdown. (Zod v4 renamed the v3 `unionErrors: ZodError[]` shape to
 * `errors: $ZodIssue[][]`.)
 */
type InvalidUnionIssue = Extract<z.core.$ZodIssue, { code: 'invalid_union' }>;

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
 * its first fault by position, short window and edit ({@link locateJsonTextFault}). Beyond that window the received value is
 * never echoed: the rejected call stays in the transcript with its arguments.
 */
function enrichedIssueMessage(issue: z.core.$ZodIssue, received: unknown): string {
  if (issue.code === 'too_big' || issue.code === 'too_small') {
    return describeSizeIssue(issue, received) ?? issue.message;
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
 * Describes one union branch: its deduped required-field names (first-seen order, prefixed with the
 * union issue's own path so a nested union reads as a full path from the payload root) and one
 * model-facing line per sub-issue: the bare JSON Pointer when absent from `input` (the missing name
 * is the defect), else `"<path>: <enriched message>"` when present but matching no branch (e.g.
 * `/depth: Invalid input: expected number, received string`). Without the defect message a scalar
 * union collapses to `variant 1: /depth; variant 2: /depth`, naming the field but not the defect, and
 * the model regenerates the identical call blind.
 */
function describeUnionBranch(
  branchIssues: readonly z.core.$ZodIssue[],
  basePath: readonly PropertyKey[],
  input: unknown,
): { fields: string[]; descriptors: string[] } {
  const fields: string[] = [];
  const descriptors: string[] = [];
  for (const sub of branchIssues) {
    const full = [...basePath, ...sub.path];
    const field = full.join('.') || '(root)';
    if (!fields.includes(field)) fields.push(field);
    const received = input === undefined ? undefined : resolveAtPath(input, full);
    descriptors.push(`${jsonPointer(full) || '(root)'}${received === undefined ? '' : `: ${enrichedIssueMessage(sub, received)}`}`);
  }
  return { fields, descriptors };
}

/**
 * Splices nested `invalid_union` sub-issues in place so every branch is one leaf alternative: Zod
 * wrappers such as `.nullable()` compile to a union whose first branch is the authored union, and
 * an authored union may nest too. Unspliced, the nested level adds a `"Invalid input"` variant
 * naming no field or defect, and variant numbering miscounts. A branch mixing nested-union and leaf
 * sub-issues keeps its leaves as one branch beside the spliced ones. Bounded by the schema's static
 * nesting.
 *
 * @param prefix - Path of the nested union being spliced, relative to the outermost union's path,
 *   rebased onto every leaf so a union on a named field (`depth.upstream`) keeps that field in the
 *   reason and `issuePaths` (a collapsed parent name resolves to the wrong value when the message
 *   is enriched).
 */
function flattenUnionBranches(
  issue: InvalidUnionIssue,
  prefix: readonly PropertyKey[] = [],
): (readonly z.core.$ZodIssue[])[] {
  const out: (readonly z.core.$ZodIssue[])[] = [];
  for (const branch of issue.errors.length > 0 ? issue.errors : [[]]) {
    const leaves: z.core.$ZodIssue[] = [];
    let spliced = false;
    for (const sub of branch) {
      if (sub.code === 'invalid_union') {
        out.push(...flattenUnionBranches(sub, [...prefix, ...sub.path]));
        spliced = true;
      } else {
        leaves.push(prefix.length > 0 ? { ...sub, path: [...prefix, ...sub.path] } : sub);
      }
    }
    if (leaves.length > 0 || !spliced) out.push(leaves);
  }
  return out;
}

/**
 * The faults of the closest variant of a union the input nearly satisfies: the one branch with the
 * fewest faults, every one on a value the input carries, rebased onto the union's path. A union
 * with a tie, a branch that only accepts `null` (a nullable wrapper) or a closest variant that
 * misses a field (the input gives no sign which variant was meant) is left to
 * {@link describeInvalidUnion}.
 */
function closestVariantIssues(issue: z.core.$ZodIssue, input: unknown): z.core.$ZodIssue[] {
  if (issue.code !== 'invalid_union') return [issue];
  const branches = flattenUnionBranches(issue);
  const nullBranch = (branch: readonly z.core.$ZodIssue[]) => branch.every(sub => sub.code === 'invalid_type' && sub.expected === 'null');
  const fewest = Math.min(...branches.map(branch => branch.length));
  const closest = branches.filter(branch => branch.length === fewest);
  if (branches.length < 2 || fewest === 0 || branches.some(nullBranch) || closest.length !== 1) return [issue];
  const rebased = closest[0]!.map(sub => ({ ...sub, path: [...issue.path, ...sub.path] }) as z.core.$ZodIssue);
  if (rebased.some(sub => resolveAtPath(input, sub.path) === undefined)) return [issue];
  return rebased.flatMap(sub => closestVariantIssues(sub, input));
}

/**
 * The error with each union reduced to its closest variant's faults
 * ({@link closestVariantIssues}).
 */
const withClosestVariants = (error: z.ZodError, input: unknown): z.ZodError => new z.ZodError(error.issues.flatMap(issue => closestVariantIssues(issue, input)));

/**
 * Shared fragment naming a field the model never sent at all, reused by every rejection surface
 * that tells a missing field apart from one merely typed wrong ({@link describeInvalidUnion}) — one
 * wording, not a second phrase invented per call site.
 */
const MISSING_FIELD_FRAGMENT = 'missing entirely from this call';

/**
 * One union branch's text: the comma-joined descriptors, except a branch reducing to exactly one
 * bare (missing) field, which states that the field is required and absent rather than leaving a
 * lone field pointer to be read as the defect. Several fields, or one present-but-wrong-type field,
 * keep {@link describeUnionBranch}'s listing.
 */
function describeUnionBranchText(descriptors: string[]): string {
  if (descriptors.length === 0) return '(no field detail)';
  if (descriptors.length === 1 && !descriptors[0].includes(':')) {
    return `${descriptors[0]} is required and ${MISSING_FIELD_FRAGMENT}`;
  }
  return descriptors.join(', ');
}

/**
 * Expands one `invalid_union` issue into a mechanical "no variant matched" reason naming every
 * branch's required fields, plus the flattened, first-branch-first paths for `issuePaths`. Derived
 * purely from the ZodError's issue tree (no per-tool text), so it is generic across union schemas
 * (BB/CT `submit_findings`, entry-detection). Branches whose rendered text is byte-identical
 * collapse to one numbered entry; repeating a line under a second variant number adds nothing.
 *
 * @param input - The failed value, when available; enables per-field defect enrichment
 *   ({@link describeUnionBranch}).
 */
function describeInvalidUnion(issue: InvalidUnionIssue, input?: unknown): { line: string; paths: string[] } {
  const allPaths: string[] = [];
  const branchTexts: string[] = [];
  for (const branchIssues of flattenUnionBranches(issue)) {
    const { fields, descriptors } = describeUnionBranch(branchIssues, issue.path, input);
    for (const field of fields) if (!allPaths.includes(field)) allPaths.push(field);
    const text = describeUnionBranchText(descriptors);
    if (!branchTexts.includes(text)) branchTexts.push(text);
  }
  const branches = branchTexts.map((text, i) => `variant ${i + 1}: ${text}`);
  return {
    line: `input matched no variant; supply all required fields of one variant — ${branches.join('; ')}`,
    paths: allPaths,
  };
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

/** The RFC 6901 JSON Pointer a served reason or fault line names: `/sections/2/blocks`; `''` is the call. */
export const jsonPointer = (path: readonly PropertyKey[]): string => path.map(key => `/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

/** Whether the served schema has the dotted `path`. */
export function isServedField(schema: () => z.ZodType | undefined, path: string): boolean {
  return jsonSchemaNodeAt(schema(), path.split('.')) !== undefined;
}

/** The top-level fields the served schema requires, in schema order. */
export function requiredFields(schema: z.ZodType | undefined): string[] {
  return jsonSchemaNodeAt(schema, [])?.required ?? [];
}

/** The top-level fields the served schema requires that `input` does not send. */
export function unsentRequiredFields(schema: () => z.ZodType | undefined, input: unknown): string[] {
  const sent = input !== null && typeof input === 'object' ? input as Record<string, unknown> : {};
  return requiredFields(schema()).filter(field => sent[field] === undefined);
}

/** Whether the served top-level `field` is a list with no `minItems`: `[]` is a valid value. */
function acceptsEmptyList(schema: () => z.ZodType | undefined, field: string): boolean {
  const node = jsonSchemaNodeAt(schema(), [field]);
  const list = node && listBranch(node);
  return list !== undefined && !list.minItems;
}

/** The JSON Schema node `path` addresses in `schema`; `undefined` if the path leaves the schema. */
function jsonSchemaNodeAt(schema: z.ZodType | undefined, path: readonly PropertyKey[]): JsonSchemaShape | undefined {
  if (!schema) return undefined;
  let node = toModelJsonSchema(schema) as JsonSchemaShape;
  for (const key of path) {
    const next: JsonSchemaShape | undefined = schemaBranches(node)
      .map((variant) => (typeof key === 'number' ? variant.items : variant.properties?.[String(key)]))
      .find((candidate) => candidate !== undefined);
    if (!next) return undefined;
    node = next;
  }
  return node;
}

/** Whether an object's own properties include `key` (a sent key may be any string). */
const hasField = (properties: object, key: string): boolean => Object.prototype.hasOwnProperty.call(properties, key);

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
 * root issue): the key is no field of that object and it is removed; the object's fields are
 * feedback 2's ({@link renderFeedbackFacts}). A key that an entry of a list in that object defines
 * is moved into an entry of that list instead, so a flattened entry key keeps its value.
 *
 * @returns The object-directed hint; `undefined` when the schema is absent or does not resolve the
 *   object, so the caller keeps the key-only wording.
 */
function objectKeyRemovalHint(error: z.ZodError, schema: z.ZodType | undefined): string | undefined {
  const issues = error.issues.filter((issue) => issue.code === 'unrecognized_keys');
  if (issues.length === 0) return undefined;
  const objects = new Map<string, { homes: Map<string, Set<string>> }>();
  for (const issue of issues) {
    const properties = propertiesOf(jsonSchemaNodeAt(schema, issue.path));
    if (Object.keys(properties).length === 0) return undefined;
    const at = jsonPointer(issue.path);
    const object = objects.get(at) ?? { homes: new Map<string, Set<string>>() };
    for (const key of issue.keys) {
      const homes = object.homes.get(key) ?? new Set<string>();
      for (const [list, listNode] of Object.entries(properties)) {
        const entry = listBranch(listNode)?.items;
        if (entry && hasField(propertiesOf(entry), key)) homes.add(jsonPointer([...issue.path, list]));
      }
      object.homes.set(key, homes);
    }
    objects.set(at, object);
  }
  return [...objects].map(([at, { homes }]) => {
    // Keys defined by the same lists share one action.
    const actions = new Map<string, string[]>();
    for (const [key, lists] of homes) {
      const into = [...lists].join(' or ');
      actions.set(into, [...(actions.get(into) ?? []), key]);
    }
    const act = (into: string, keys: string) => (into ? `remove ${keys} from ${at || 'the call'} and move ${keys} into an entry of ${into}` : `remove ${keys}`);
    const action = actions.size === 1
      ? act([...actions.keys()][0]!, homes.size > 1 ? 'them' : 'it')
      : [...actions].map(([into, keys]) => act(into, keys.map(quoteKey).join(', '))).join(' and ');
    const sentence = `${[...homes.keys()].map(quoteKey).join(', ')} ${homes.size > 1 ? 'are not fields' : 'is not a field'} of ${at || 'the call'}: ${action}.`;
    return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
  }).join(' ');
}

/**
 * Repair hint for an `invalid_tool_input` rejection with at least one `unrecognized_keys` issue:
 * names the offending key(s) and directs removal; the resend rule is the caller's.
 *
 * @param schema - The failed schema; when given, a key nested in an object or array element is
 *   answered with the keys that element accepts.
 * @returns The removal-directed hint, or `undefined` when no issue is an unrecognized key.
 */
function unrecognizedKeyRepairHint(error: z.ZodError, schema?: z.ZodType): string | undefined {
  const offendingKeys = zodUnrecognizedKeys(error);
  if (offendingKeys.length === 0) return undefined;
  const elementRemoval = objectKeyRemovalHint(error, schema);
  if (elementRemoval) return elementRemoval;

  const plural = offendingKeys.length > 1;
  const keyList = offendingKeys.map(quoteKey).join(', ');
  const nested = error.issues.some((issue) => issue.code === 'unrecognized_keys' && issue.path.length > 0);
  return nested
    ? `Remove ${keyList} where ${plural ? 'they were' : 'it was'} nested; a field this tool defines at another level goes at that level.`
    : `Remove ${keyList} entirely; do not send ${plural ? 'them' : 'it'} under any name or nesting.`;
}

/**
 * The repair a Zod rejection states beyond its faults' table rows: a refinement's own hint, the
 * fields an object accepts in place of an unrecognized key, and the values a field accepts with the
 * entry removal its array minimum allows (the table rows name no field, value or removal).
 *
 * @param input - The rejected payload; tells a present value from an absent one.
 * @param schema - The failed schema; lets a hint name the fields of an object and an array minimum.
 * @returns The distinct applicable hints joined, or `undefined` when none applies.
 */
function zodFieldRepairHint(failure: z.ZodError, input: unknown, schema?: z.ZodType): string | undefined {
  const error = withClosestVariants(failure, input);
  const hints = [issueOwnedRepairHint(error), unrecognizedKeyRepairHint(error, schema), invalidValueRepairHint(error, input, schema)]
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
 * Pointer: names the accepted values and the allowed repairs, setting the field to one of them or,
 * for a field inside an array element, dropping that entry when the array stays within its served
 * minimum. Fields of one list with the same accepted values share one clause. An absent field is a
 * `missing` fault.
 */
function invalidValueRepairHint(error: z.ZodError, input: unknown, schema?: z.ZodType): string | undefined {
  const issues = error.issues.filter((issue): issue is Extract<z.core.$ZodIssue, { code: 'invalid_value' }> =>
    isPresentInvalidValue(issue, input));
  const entryDepth = (path: readonly PropertyKey[]): number => path.map((key) => typeof key === 'number').lastIndexOf(true);
  const clauses = new Map<string, { fields: string[]; values: string; arrayPath?: readonly PropertyKey[] }>();
  const flaggedEntries = new Map<string, Set<PropertyKey>>();
  for (const issue of issues) {
    const index = entryDepth(issue.path);
    const arrayPath = index < 0 ? undefined : issue.path.slice(0, index);
    if (arrayPath) flaggedEntries.set(jsonPointer(arrayPath), (flaggedEntries.get(jsonPointer(arrayPath)) ?? new Set()).add(issue.path[index]!));
    // A value another entry already holds is not offered: setting it would repeat that entry.
    const taken = takenValues(issue.path, issue.values, input) ?? [];
    const values = issue.values.filter((value) => !taken.includes(String(value))).map((value) => JSON.stringify(value)).join(', ');
    const key = `${arrayPath ? jsonPointer(arrayPath) : ''}|${values}`;
    const clause = clauses.get(key) ?? { fields: [], values, arrayPath };
    clause.fields.push(jsonPointer(issue.path));
    clauses.set(key, clause);
  }
  const hints = [...clauses.values()].map(({ fields, values, arrayPath }) => {
    // No value left to set: the field is corrected, or its entry removed.
    const set = values ? `Set ${fields.join(', ')} to one of ${values}` : `Correct ${fields.join(', ')}`;
    if (!arrayPath) return `${set}.`;
    const entries = input === undefined ? undefined : (resolveAtPath(input, arrayPath) as unknown[] | undefined)?.length;
    if (!keepsMinimum(jsonSchemaNodeAt(schema, arrayPath), entries, flaggedEntries.get(jsonPointer(arrayPath))!.size)) return `${set}.`;
    const remove = `emove ${fields.length > 1 ? 'those entries' : 'the entry'} from ${jsonPointer(arrayPath)}.`;
    return values ? `${set}, or r${remove}` : `R${remove}`;
  });
  return hints.length > 0 ? hints.join(' ') : undefined;
}

/**
 * Whether a list stays within its served minimum once its `flagged` entries are removed; an
 * unknown entry count reads as yes.
 */
function keepsMinimum(list: JsonSchemaShape | undefined, entries: number | undefined, flagged: number): boolean {
  return entries === undefined || entries - flagged >= ((list ? unwrapNullable(list) : undefined)?.minItems ?? 0);
}

/** Whether a schema refinement states the repair of its custom issue on `params.hint`. */
function issueStatesRepair(issue: z.core.$ZodIssue): boolean {
  return issue.code === 'custom' && typeof (issue.params as { hint?: unknown } | undefined)?.hint === 'string';
}

/**
 * The repair instruction a schema refinement states itself, on `params.hint` of its custom issue.
 *
 * @returns Every distinct such hint, so a refinement that names its own concrete repair is never
 *   followed by the generic instruction it would contradict, and each flagged field gets its own;
 *   `undefined` when no issue carries one.
 */
function issueOwnedRepairHint(error: z.ZodError): string | undefined {
  const hints: string[] = [];
  for (const issue of error.issues) {
    if (issue.code !== 'custom' || !issueStatesRepair(issue)) continue;
    const hint = (issue.params as { hint: string }).hint;
    if (!hints.includes(hint)) hints.push(hint);
  }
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
  readonly echo?: Readonly<Record<string, string>>;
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
 * Repair order for an `untracked_out_col` whose reason names detached links (path
 * `.upstream_columns`).
 */
const DETACHED_LINK_DIRECTIVE =
  'Attach each named tuple to a tracked column, or leave its entry out of /column_flow (send [] when none remains); do not invent a write.';

/** Served kinds whose directive removes a list entry; the retry resends that failed list. */
const ENTRY_REMOVAL_KINDS: ReadonlySet<InvalidRouteKind> = new Set(['prune_absent', 'question_not_neighbor', 'prune_question_conflict', 'prune_column_conflict']);

/** How a removal directive's list is sent once it has no entries left. */
const EMPTIED_LIST_DIRECTIVE = 'Send a list left with no entries as [].';

/** The fields a prune conflict names besides its path: neither action is valid held content. */
const CONFLICT_FIELDS: Partial<Record<InvalidRouteKind, readonly string[]>> = {
  prune_column_conflict: ['prune_neighbors', 'column_flow'],
  prune_question_conflict: ['prune_neighbors'],
};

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
    reason: errors.map(e => (e.path ? `${jsonPointer(e.path.split('.'))}: ${e.reason}` : e.reason)).join('\n'),
    hint: routeDirectives(errors).join(' '),
    detail: errors.map(e => ({
      id: e.id,
      ...(e.path ? { path: e.path } : {}),
      reason: e.reason,
      ...(e.available_columns ? { available_columns: e.available_columns } : {}),
      ...(e.actual_columns ? { actual_columns: e.actual_columns } : {}),
      ...(e.available_routes ? { available_routes: e.available_routes } : {}),
    })),
    issuePaths: [...located, ...errors.flatMap(e => CONFLICT_FIELDS[e.kind] ?? [])],
    errors: errors.flatMap(e => (e.path ? [{ path: e.path, code: routeRow(e.kind), ...(e.listed !== undefined ? { listed: e.listed } : {}), stated: true as const }] : [])),
  });
}

/** The verb-led corrective order of each distinct failure kind. */
function routeDirectives(errors: readonly FatalRoute[]): string[] {
  const kinds = [...new Set(errors.map(e => e.kind))];
  return [
    ...kinds.filter(kind => kind !== 'untracked_out_col'
      || errors.some(error => error.kind === kind && error.path?.endsWith('.out_col')))
      .flatMap(kind => FAULT_ROW[routeRow(kind)].correction ?? []),
    errors.some(error => error.kind === 'untracked_out_col' && error.path?.endsWith('.upstream_columns')) ? DETACHED_LINK_DIRECTIVE : '',
    kinds.some(kind => ENTRY_REMOVAL_KINDS.has(kind)) ? EMPTIED_LIST_DIRECTIVE : '',
  ].filter(Boolean);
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

/** Size of the received value in the unit the model reasons about; `undefined` if unmeasurable. */
function measuredSize(value: unknown): string | undefined {
  if (typeof value === 'string') return `${value.length} chars`;
  if (Array.isArray(value)) return `${value.length} items`;
  if (typeof value === 'number') return `${value}`;
  return undefined;
}

/**
 * Composes one reason line for a size violation from the issue's own metadata plus the received
 * value: measured size and the bound. Falls back to the stock Zod message when the received value
 * is unmeasurable.
 */
function describeSizeIssue(
  issue: Extract<z.core.$ZodIssue, { code: 'too_big' | 'too_small' }>,
  received: unknown,
): string | undefined {
  const size = measuredSize(received);
  if (size === undefined) return undefined;
  const bound = issue.code === 'too_big' ? `limit ${issue.maximum}` : `minimum ${issue.minimum}`;
  return `${size}, ${bound}`;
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
 * forbidden one, else `type`; `unrecognized_keys` one `unknown_key` per key; `invalid_value` is
 * `enum` (`missing` when absent); `too_big`/`too_small` `size` with its bound; a custom issue the
 * issue code on its `params.code`; every other issue `invalid`. A union names the faults of its
 * flattened branches, the accepted types of one path merged into one fault. A fault whose repair the
 * reason or hint states is `stated`: a union's variants, a refinement's `params.hint`.
 */
function issueErrors(issue: z.core.$ZodIssue, input: unknown): ToolError[] {
  const path = issue.path.join('.');
  const absent = input !== undefined && issue.path.length > 0 && resolveAtPath(input, issue.path) === undefined;
  switch (issue.code) {
    case 'invalid_union': {
      const faults: ToolError[] = [];
      for (const branch of flattenUnionBranches(issue)) {
        for (const sub of branch) {
          for (const fault of issueErrors({ ...sub, path: [...issue.path, ...sub.path] }, input)) {
            const same = fault.code === 'type' && faults.find(other => other.code === 'type' && other.path === fault.path);
            if (same) same.types = [...new Set([...(same.types ?? []), ...(fault.types ?? [])])];
            else faults.push({ ...fault, stated: true });
          }
        }
      }
      return faults;
    }
    case 'unrecognized_keys':
      return unrecognizedKeyPaths(issue).map(key => ({ path: key, code: 'unknown_key' }));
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
    case 'custom': {
      const params = issue.params as { code?: unknown } | undefined;
      const code = params?.code;
      return [{
        path,
        code: typeof code === 'string' && code in ISSUES ? code as IssueCode : 'invalid',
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
 * Sole producer of auto-generated {@link ToolRejection} reasons from a Zod validation error.
 *
 * @remarks The reason is one `✖` line per issue with its `→ at` JSON Pointer, each carrying its
 *   enriched message and the correction of its faults ({@link faultCorrection}; those faults are
 *   `stated`, so no fault line repeats them); an absent field reads as required with the type or
 *   values it expects; an `invalid_union` expands via {@link describeInvalidUnion} into a
 *   per-branch required-field breakdown, and when `input` is supplied a size issue names the
 *   measured size — Zod v4 issues carry no input, so the enrichment happens here; a sent value is
 *   never echoed. Issues identical
 *   apart from their array index (same code, message and path shape) collapse into the first, which
 *   names the other indices, so one defect repeated across N entries is one line. A size issue at a
 *   path that also fails its type is dropped: the bound belongs to the declared type. Only
 *   STRUCTURAL bounds reach this function; a content cap is enforced and reported separately by the
 *   validator or engine. A present value outside its accepted values names them in the default hint
 *   ({@link invalidValueRepairHint}) and not again in the reason; with a held draft's `resend` the
 *   reason keeps carrying them.
 * @param failure - The Zod validation failure; a union it nearly satisfies reads as its closest
 *   variant.
 * @param opts - `code` to stamp on the rejection; optional `resend` (a held draft's retry
 *   instruction, after the {@link zodFieldRepairHint} hint); optional `input` (the
 *   value that failed parsing) enabling measured-size enrichment, absent-field faults and the value
 *   hint; optional `schema` (the schema it failed)
 *   enabling the hints that name what the schema accepts.
 * @returns A normalized {@link ToolRejection} built via {@link makeRejection}.
 */
export function rejectionFromZodError(
  failure: z.ZodError,
  opts: { code: string; resend?: Resend; input?: unknown; schema?: z.ZodType },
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
}

/**
 * The group of one parse failure: its reason lines, hint, paths and typed faults ({@link
 * rejectionFromZodError}).
 */
function renderZod({ code, failure, input, schema, resend }: ZodSource): GroupSource {
  const error = withClosestVariants(failure, input);
  const issuePaths: string[] = [];
  const errors: ToolError[] = [];
  const shown = new Map<string, { issue: z.core.$ZodIssue; message: string; corrections: string[]; others: string[] }>();
  const mistyped = new Set(error.issues.filter(issue => issue.code === 'invalid_type').map(issue => jsonPointer(issue.path)));
  for (const issue of error.issues) {
    if ((issue.code === 'too_big' || issue.code === 'too_small') && mistyped.has(jsonPointer(issue.path))) continue;
    // The fix of each fault rides its own reason line, so the fault is served once.
    const faults = issueErrors(issue, input);
    const corrections = [...new Set(faults.filter(fault => !fault.stated).flatMap(fault => faultCorrection(fault, schema)))];
    errors.push(...faults.map(fault => (corrections.length > 0 ? { ...fault, stated: true as const } : fault)));
    let message: string;
    if (issue.code === 'invalid_union') {
      const { line, paths } = describeInvalidUnion(issue, input);
      issuePaths.push(...paths);
      message = line;
    } else {
      const path = issue.path.join('.');
      if (issue.code === 'unrecognized_keys') issuePaths.push(...unrecognizedKeyPaths(issue));
      else if (path) issuePaths.push(path);
      message = faults.some(fault => fault.code === 'missing') && (issue.code === 'invalid_type' || issue.code === 'invalid_value')
        ? `Required field${issue.code === 'invalid_value' ? `, expected one of ${issue.values.map(value => JSON.stringify(value)).join(', ')}` : expectedType(issue, schema)}`
        : resend === undefined && isPresentInvalidValue(issue, input)
          ? INVALID_VALUE_REASON
          : input !== undefined
            ? enrichedIssueMessage(issue, resolveAtPath(input, issue.path))
            : baseIssueMessage(issue);
    }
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
  return grouped({ code, reason: lines.join('\n'), hint, issuePaths, errors });
}

/**
 * The fault of a missing (`error` undefined) or schema-invalid synthetic tool call. The schema-invalid case goes
 * through {@link rejectionFromZodError}, the sole producer of auto-generated Zod reasons, and its
 * fault lines lead the hint, so the model receives the violated predicate
 * (`"<dottedPath>: <message>"`) and each fault's repair as on the tool path.
 *
 * @param input - The parsed payload that failed validation; enables measured-size and type-mismatch
 *   text.
 * @param schema - The schema the payload failed; enables the hints that name what it accepts.
 */
export function structuredFault(
  error: z.ZodError | undefined,
  input?: unknown,
  schema?: z.ZodType,
): Fault<typeof REJECTION_CODES.invalidStructuredOutput> {
  const code = REJECTION_CODES.invalidStructuredOutput;
  if (!error) return { code, variant: 'missing' };
  const rejection = rejectionFromZodError(error, { code, input, schema });
  return { code, variant: 'fields', echo: { reason: rejection.reason, hint: [...renderFaults(rejection, () => schema), rejection.hint].filter(Boolean).join('\n') } };
}

/** The correction a rejected entry-detection output is answered with: its reason, then its hint. */
export function renderStructuredCorrection(reason: string, hint: string): string {
  return `Correction for entry_detection: ${reason} ${hint}`;
}
