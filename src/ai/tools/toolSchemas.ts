/** Zod input schemas and lightweight runtime validation for the AI tools; no VS Code imports. */
import { z } from 'zod';
import { quotedWindow, WINDOW_AFTER } from '../support/inputNormalization';
import { MAX_ID_LIST_LENGTH, ColumnTransformClassSchema } from '../../engine/shared/bridgeContract';
import { explorationDepthSelectionSchema } from '../../engine/shared/explorationDepthContract';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { foreignQualifiedColumns, matchDeclaredColumns } from '../support/graphUtils';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { declaredNumericDefault } from '../../configCore';
import { jsonPointer, rowIssue, rejectionFromZodError, type CheckFact, type ToolRejection } from '../support/toolErrorEnvelope';
import { DEFAULT_OUTPUT_DEFINITIONS, type OutputDefinitions } from '../prompting/outputDefinitions';
import { CLASSIFICATION_KEPT_ANGLES, sectionField, type ClassificationValue } from '../session/classification';
import { extractRawSectionAngles } from '../interaction/rules/submitFindingsRules';
import type { HeldSubmissionParts, HopFinding, HopFindingHeld, HopSubmission } from '../sm/smTypes';

/**
 * A column identifier the user actually named. Wildcards are rejected at the boundary: a
 * wildcard target column locks an unwinnable CT session because no real column can match it.
 */
export const ColumnIdentifierSchema = z.string().trim().min(1).regex(/^[^*%?]+$/, 'wildcards are not column identifiers').describe(
  'A column name as the user wrote it; a wildcard is not a column name.',
);

export const StartObjectSpansSchema = z.array(z.object({
  text: z.string().min(1).describe('Complete SQL identifier copied verbatim, including a column if the user wrote a qualified column name.'),
  occurrence: z.number().int().min(1).describe('One-based occurrence of text among identical complete SQL identifiers in the latest user message.'),
}).strict()).describe('Every object the latest user message designates as a trace start, independently of targetColumns. Copy only start designations. Use an empty list when the message leaves the start unspecified.');

/**
 * `""` is no brief. Start-field descriptions sit at each property, so a nullable one is described
 * once.
 */
const MissionBriefValueSchema = z.string().regex(/^$|\S/u, 'Mission brief must contain non-whitespace content.');
const MISSION_BRIEF_DESCRIPTION = 'Investigation goal and relevance criteria preserved verbatim across exploration hops: a few sentences; length is never a rejection axis.';
/**
 * The empty forms of a start field: a fresh proposal sends `[]` or `""` for none; a refine
 * replaces the pending value.
 */
const FRESH_NONE = ' `[]` for none.';

/** Cap on `scopeNotes`, stated in its description: the strict subsets serve no `maxItems`. */
const SCOPE_NOTES_MAX = 8;

const ScopeNotesValueSchema = z.array(z.string().min(1).regex(/\S/, 'A scope note must contain non-whitespace content.'))
  .max(SCOPE_NOTES_MAX);
const SCOPE_NOTES_DESCRIPTION =
  'Constraints the user stated that no filter field expresses (e.g. "ignore filter criteria"), one short note '
  + `each in the user's terms, at most ${SCOPE_NOTES_MAX}; echoed at the approval gate and carried to every hop.`;

/** Canonical answer-lens values shared by the tool schemas. */
const ClassificationValueSchema = z.enum(['business', 'technical', 'both']);
const CLASSIFICATION_DESCRIPTION =
  'Answer lens. "business" (the default, also for unclear intent and a bare trace or lineage request): meaning, purpose, impact, rules. '
  + '"technical": performance, indexes, execution plan, query shape or load pattern, also with a trace request (not "both"). '
  + '"both": only when the user explicitly asks for both perspectives.';

/** The depth or level count that walks the whole chain on its side. */
export const WHOLE_CHAIN_DEPTH = -1;
/**
 * A `get_scope_bundle` depth or `get_trace` / `lineage_start_exploration` level count, one JSON
 * type: a level count, 0 to exclude the side, or {@link WHOLE_CHAIN_DEPTH}.
 */
const ScopeDepthSchema = z.number().int().min(WHOLE_CHAIN_DEPTH);

/**
 * Single source for the `depth` describe text of every provider branch spread through
 * `StartPatchFields`. Required for a fresh proposal; a refine sends `null` to keep the reviewed
 * depth. It holds only the rules that span fields; each property's
 * own meaning (a side, `levels`, `exactness`, the permanent `0` border) is described once on that
 * property in {@link explorationDepthSelectionSchema} (`explorationDepthContract.ts`; see
 * `isReachableInApprovedDirection`).
 */
const DEPTH_DESCRIPTION =
  'Starting scope. A side the user leaves unnamed while naming the other is levels 0, exact; the complete chain is levels -1, exact; "direct" is levels 1, exact. With no stated depth, each named side is levels 3, approximate (both when none is named).';

/** `lineage_start_exploration` depth, per-side levels in the {@link ScopeDepthSchema} encoding. */
const StartDepthSelectionSchema = explorationDepthSelectionSchema(
  ScopeDepthSchema.describe('A count, -1 for the whole chain, or 0 to close this side permanently.'),
  rowIssue(REJECTION_CODES.asymmetricDepthBothZero),
);

const ANALYSIS_MODE_DESCRIPTION =
  '"bb" traces whole objects; "ct" traces named columns. Default to "bb" when unclear.';

/** Refine only: null keeps the pending mode (stated on proposalRevision); no fresh default. */
const REFINE_ANALYSIS_MODE_DESCRIPTION =
  '"bb" traces whole objects; "ct" traces named columns.';

/** `targetColumns` on every exploration phase: column trace names them; blackboard forbids it. */
const TARGET_COLUMNS_PHASE_DESCRIPTION =
  'CT only: name each column to trace. When the user asked for every column, read them with lineage_get_object_detail and send each one. BB sends `[]`.';

const NameListSchema = z.array(z.string().min(1));
const IdListSchema = z.array(z.string());
const START_EXCLUDE_TYPES_DESCRIPTION = 'Object types excluded from the approved scope.';
/** The fresh sentence all three exclusion lists share, served once on the first. */
const FRESH_EXCLUSION = ' Every exclusion list adds to what the GUI filter excludes; `[]` adds none.';
const START_EXCLUDE_SCHEMAS_DESCRIPTION = 'Schema names excluded from the approved scope.';
const START_EXCLUDE_NODE_IDS_DESCRIPTION = 'Resolved object IDs to remove, including dependent branches reachable only through them.';
const START_PASS_NODE_IDS_DESCRIPTION = 'Resolved object IDs to keep as topology-only passthrough nodes without analyzing them; the mapping for objects the user said to ignore or skip.';

const StartOriginSchema = z.string().min(1);
const START_ORIGIN_DESCRIPTION = 'Canonical object ID that anchors a fresh exploration.';
/**
 * A fresh proposal: every list required, `[]` adds nothing, `""` is no
 * brief.
 */
const StartPatchFields = {
  origin: StartOriginSchema.describe(START_ORIGIN_DESCRIPTION),
  depth: StartDepthSelectionSchema.describe(DEPTH_DESCRIPTION),
  excludeTypes: NameListSchema.describe(START_EXCLUDE_TYPES_DESCRIPTION + FRESH_EXCLUSION),
  excludeSchemas: NameListSchema.describe(START_EXCLUDE_SCHEMAS_DESCRIPTION),
  excludeNodeIds: IdListSchema.describe(START_EXCLUDE_NODE_IDS_DESCRIPTION),
  passNodeIds: IdListSchema.describe(START_PASS_NODE_IDS_DESCRIPTION + FRESH_NONE),
  scopeNotes: ScopeNotesValueSchema.describe(SCOPE_NOTES_DESCRIPTION + FRESH_NONE),
  mission_brief: MissionBriefValueSchema.describe(`${MISSION_BRIEF_DESCRIPTION} \`""\` for none.`),
  classification: ClassificationValueSchema.describe(CLASSIFICATION_DESCRIPTION),
};

/**
 * Pending-proposal patch branch. A `null` field keeps the pending value, merged mechanically by the
 * dispatcher, except a `null` `mission_brief`, which is kept only while origin, analysis mode,
 * target columns and depth are unchanged; a scope change clears it. `[]` clears a list and `""` the
 * brief.
 */
const StartRefineProviderSchema = z.object({
  origin: StartOriginSchema.nullable().describe(START_ORIGIN_DESCRIPTION),
  depth: StartDepthSelectionSchema.nullable().describe(DEPTH_DESCRIPTION),
  excludeTypes: NameListSchema.nullable().describe(START_EXCLUDE_TYPES_DESCRIPTION),
  excludeSchemas: NameListSchema.nullable().describe(START_EXCLUDE_SCHEMAS_DESCRIPTION),
  excludeNodeIds: IdListSchema.nullable().describe(START_EXCLUDE_NODE_IDS_DESCRIPTION),
  passNodeIds: IdListSchema.nullable().describe(START_PASS_NODE_IDS_DESCRIPTION),
  scopeNotes: ScopeNotesValueSchema.nullable().describe(SCOPE_NOTES_DESCRIPTION),
  mission_brief: MissionBriefValueSchema.nullable().describe(MISSION_BRIEF_DESCRIPTION),
  classification: ClassificationValueSchema.nullable().describe(CLASSIFICATION_DESCRIPTION),
  proposalRevision: z.number().int().positive().describe('Revision shown by the pending approval gate. Other fields: `null` keeps the pending value; `mission_brief` only while origin, analysisMode, targetColumns and depth are unchanged.'),
  startObjectSpans: StartObjectSpansSchema.describe(
    'Every object the current user change instruction designates as a trace start. Copy complete identifiers and count occurrences only in that verbatim instruction, never from the held proposal. Return [] when the user designates no new start.',
  ),
  analysisMode: z.enum(['bb', 'ct']).nullable().describe(
    REFINE_ANALYSIS_MODE_DESCRIPTION,
  ),
  targetColumns: z.array(ColumnIdentifierSchema).nullable().describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
}).strict().superRefine((data, ctx) => {
  if (data.analysisMode === 'bb' && data.targetColumns && data.targetColumns.length > 0) {
    ctx.addIssue(rowIssue('invalid', 'refine_bb', ['targetColumns']));
  }
  if (data.analysisMode === 'ct' && (!data.targetColumns || data.targetColumns.length === 0)) {
    ctx.addIssue(rowIssue('invalid', 'refine_ct', ['targetColumns']));
  }
});

/**
 * Fresh-entry model contract for `sm_entry` before the first approval gate: one flat object, not a
 * BB/CT union. Mode discrimination (BB forbids `targetColumns`, CT requires it) is a refinement of
 * this parse; the served shape puts no min/max on `targetColumns`.
 */
export const StartExplorationFreshProviderInputSchema = z.object({
  ...StartPatchFields,
  analysisMode: z.enum(['bb', 'ct']).describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  targetColumns: z.array(ColumnIdentifierSchema).describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
}).strict().superRefine((data, ctx) => {
  if (data.analysisMode === 'bb' && data.targetColumns.length > 0) {
    ctx.addIssue(rowIssue(REJECTION_CODES.ctFieldForbiddenInBb, 'schema', ['targetColumns']));
  }
  if (data.analysisMode === 'ct' && data.targetColumns.length === 0) {
    ctx.addIssue(rowIssue(REJECTION_CODES.missingField, 'ct_recovery', ['targetColumns']));
  }
});

/**
 * What a served start schema parses to: the fresh fields, each null or absent on a refine, and the
 * refine's revision.
 */
export type StartExplorationCall = {
  readonly [K in keyof z.output<typeof StartExplorationFreshProviderInputSchema>]?: z.output<typeof StartExplorationFreshProviderInputSchema>[K] | null;
} & { readonly proposalRevision?: number; readonly startObjectSpans?: z.output<typeof StartObjectSpansSchema> };

/** Enforces the qualified column trace arguments already resolved from the user's command. */
export function columnTraceCommandStartSchema(origin: string, columns: readonly string[], declaredColumns: readonly string[], identifierCaseSensitive?: boolean) {
  const resolvedOrigin = new Map([[origin, null]]);
  const expected = matchDeclaredColumns(columns, declaredColumns, identifierCaseSensitive, 'literal');
  const bindingFault = (field: string, value: string | readonly string[]) =>
    rowIssue('invalid', 'trace_command_value', [field], { required: JSON.stringify(value) });
  return StartExplorationFreshProviderInputSchema.superRefine((data, ctx) => {
    if (resolveModelNodeId(data.origin, resolvedOrigin, identifierCaseSensitive) !== origin) {
      ctx.addIssue(bindingFault('origin', origin));
    }
    if (data.analysisMode !== 'ct') {
      ctx.addIssue(bindingFault('analysisMode', 'ct'));
      return;
    }
    const sent = matchDeclaredColumns(data.targetColumns, declaredColumns, identifierCaseSensitive);
    const foreign = foreignQualifiedColumns(origin, data.targetColumns, declaredColumns, identifierCaseSensitive);
    if (expected.unmatched.length || sent.unmatched.length || foreign.length
        || sent.resolved.length !== expected.resolved.length || sent.resolved.some(column => !expected.resolved.includes(column))) {
      ctx.addIssue(bindingFault('targetColumns', columns));
    }
  });
}

/** Gate-refinement model contract selected only while revising a pending proposal. */
export const StartExplorationRefineProviderInputSchema = StartRefineProviderSchema;

/**
 * The completed follow-up's hand-off: where a new trace starts and why. It opens no gate; the
 * follow-up turn ends and `sm_entry` writes the full proposal, so the one approval card is the
 * normal one.
 */
export const StartExplorationHandoffProviderInputSchema = z.object({
  origin: StartOriginSchema.describe(START_ORIGIN_DESCRIPTION),
  mission_brief: z.string().regex(/\S/u, 'Mission brief must contain non-whitespace content.').describe(MISSION_BRIEF_DESCRIPTION),
  startObjectSpans: StartObjectSpansSchema,
}).strict();

const ScopeOriginSchema = z.string().min(1).describe('Canonical object ID at the center of the requested lineage scope.');
const ScopeIncludeDdlSchema = z.boolean().describe('`true` attaches the SQL bodies of the scope\'s nodes, refused over the discovery budget.');

/**
 * Parameters of the `get_scope_bundle` discovery tool; both the model-facing and the dispatcher
 * schema, one flat object. Symmetric-vs-asymmetric discrimination is owned by the `superRefine`
 * below, at the one Zod boundary.
 */
export const GetScopeBundleInputSchema = z.object({
  origin: ScopeOriginSchema,
  direction: z.enum(['upstream', 'downstream', 'bidirectional']).optional().describe('Direction of dependencies to include; defaults to bidirectional.'),
  depth: ScopeDepthSchema.optional().describe('Optional symmetric hop depth, or -1 for the whole reachable chain. Omit to use the backend default of 3.'),
  upstream_depth: ScopeDepthSchema.optional().describe('Optional upstream hop depth for an asymmetric bidirectional scope.'),
  downstream_depth: ScopeDepthSchema.optional().describe('Optional downstream hop depth for an asymmetric bidirectional scope.'),
  include_ddl: ScopeIncludeDdlSchema,
}).strict().superRefine((input, ctx) => {
  const direction = input.direction ?? 'bidirectional';
  if (direction === 'bidirectional') {
    const symmetric = input.depth !== undefined;
    const asymmetric = input.upstream_depth !== undefined && input.downstream_depth !== undefined;
    if (symmetric && (input.upstream_depth !== undefined || input.downstream_depth !== undefined)) {
      ctx.addIssue(rowIssue('invalid', 'depth_both', ['depth']));
    }
    if (!symmetric && !asymmetric && (input.upstream_depth !== undefined || input.downstream_depth !== undefined)) {
      ctx.addIssue(rowIssue('invalid', 'depth_pair', ['upstream_depth']));
    }
  } else if (input.upstream_depth !== undefined || input.downstream_depth !== undefined) {
    ctx.addIssue(rowIssue('invalid', 'depth_direction', ['direction']));
  }
});

export type GetScopeBundleInput = z.infer<typeof GetScopeBundleInputSchema>;

/**
 * Model-facing projection of `lineage_get_scope_bundle`, sent on every model call. Narrower than
 * {@link GetScopeBundleInputSchema}: no symmetric `depth` or `direction`, only
 * `upstream_depth`/`downstream_depth`, both required, so every call resolves to a bidirectional
 * scope with independent depths. The dispatcher still owns the full contract for non-model callers.
 */
export const GetScopeBundleModelSchema = z.object({
  origin: ScopeOriginSchema,
  upstream_depth: ScopeDepthSchema.describe(
    'Upstream levels: a positive integer, -1 for the whole chain, or 0 to exclude upstream. Use the smallest depth that answers the question: 1 for direct neighbours; -1 only for a whole-chain or path question.',
  ),
  downstream_depth: ScopeDepthSchema.describe(
    'Downstream levels: a positive integer, -1 for the whole chain, or 0 to exclude downstream. Use the smallest depth that answers the question: 1 for direct neighbours; -1 only for a whole-chain or path question.',
  ),
  include_ddl: ScopeIncludeDdlSchema,
}).strict();

/**
 * The escape letter and the name of the C0 control characters a JSON escape (`\b`, `\t`, `\f`,
 * `\r`) decodes to.
 */
const CONTROL_ESCAPES: Readonly<Record<string, readonly [letter: string, name: string]>> = {
  '\b': ['b', 'BACKSPACE'], '\t': ['t', 'TAB'], '\f': ['f', 'FORM FEED'], '\r': ['r', 'CARRIAGE RETURN'],
};

/**
 * Names the invisible offender by the visible characters right after it (within the quoted window):
 * the JSON-escaped window shows a TAB as `\t`, which reads like the text the model meant. RFC 8259
 * section 7 forbids an unescaped control character inside a JSON string, so a decoded BACKSPACE,
 * TAB, FORM FEED or CR of a tool argument can only come from its escape; the reason says so, and
 * nothing about intent.
 */
function directlyBefore(chars: readonly string[], index: number): string {
  const after = chars.slice(index + 1, index + 1 + WINDOW_AFTER);
  const end = after.findIndex(char => /[\s),]/.test(char));
  const next = JSON.stringify((end < 0 ? after : after.slice(0, end)).join(''));
  if (next === '""') return '';
  const escape = CONTROL_ESCAPES[chars[index]];
  return escape
    ? ` (the ${escape[1]} comes from "\\${escape[0]}" in your JSON text before ${next})`
    : ` (directly before ${next})`;
}

/**
 * The control-character check of a model-written string: a C0 control character outside `allowed`,
 * such as the TAB a single JSON backslash makes of `\text`, rejects the field and stops its further
 * checks, not the checks of the object around it.
 * With `accepted` (a short id) each offender is located by the text around it in its canonical JSON
 * escape (a TAB shows as `\t` beside a correctly escaped `\\text`), bounded to a window, with the
 * write the check accepts. Without it (a section body, whose lines and columns models cannot count)
 * the reason counts the offenders by character and names the JSON escape each comes from; the hint
 * carries the fix.
 */
function controlCharacterCheck(allowed: string, accepted?: (char: string) => readonly string[]) {
  return (text: string, ctx: z.RefinementCtx) => {
    const chars = [...text];
    const offenders = chars.flatMap((char, index) => (char < ' ' && !allowed.includes(char) ? [index] : []));
    if (offenders.length === 0) return;
    const hexOf = (char: string) => `U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    const counts = new Map<string, number>();
    for (const index of offenders) counts.set(chars[index], (counts.get(chars[index]) ?? 0) + 1);
    const named = accepted
      // Every offender, as sent and as accepted: the same window with the character written the way
      // the check accepts.
      ? offenders.map(index => {
        const write = accepted(chars[index]);
        const fixed = [...chars.slice(0, index), ...write, ...chars.slice(index + 1)];
        return `${hexOf(chars[index])} in ${quotedWindow(chars, index)} at character ${index + 1} of ${chars.length}${directlyBefore(chars, index)} -> ${quotedWindow(fixed, Math.max(0, index + write.length - 1))}`;
      })
      : [...counts].map(([char, count]) => {
        const escape = CONTROL_ESCAPES[char];
        return escape ? `${count} ${escape[1]} (from "\\${escape[0]}" in your JSON text)` : `${count} ${hexOf(char)}`;
      });
    // Pushed without `continue`: the string's later checks stop (implicit abort) while the
    // object-level checks still run, so one rejection names every fault. `addIssue` always sets
    // `continue`, and an explicit `false` skips even the checks that opt in to run after a fault
    // (`superRefineAll`).
    const [code, variant] = accepted ? ['invalid', 'node_id_control'] as const : ['control_character', 'counts'] as const;
    ctx.issues.push({ ...rowIssue(code, variant, [], { named: named.join('; '), count: offenders.length }), input: text });
  };
}

/**
 * One report text body: a `submit_findings` section field and a `present_result` section text,
 * intro or closing. LF is its only allowed C0 control character.
 */
const SectionBodySchema = z.string().superRefine(controlCharacterCheck('\n'));

/**
 * The section field's own statement of that check, so the first reply meets the constraint the
 * recipe's LaTeX runs into.
 */
const sectionBody = (recipe: string) => SectionBodySchema
  .describe(`Pre-formatted section body for the \`${recipe}\` recipe. In JSON, write each backslash twice and indent with spaces; line breaks are the only control characters.`);

/** One model-written node id: no C0 control character, which no node id holds. */
const ModelNodeIdSchema = z.string().superRefine(controlCharacterCheck('', () => []));

/**
 * One top-level string field per fired `*_capture` template ({@link sectionField}), written per
 * that angle's recipe. `submitFindingsSchemaForMode` omits the field a locked classification does
 * not keep, so the strict object rejects it as an unknown key.
 */
const SECTION_FIELDS = {
  business_section: sectionBody('business_section'),
  technical_section: sectionBody('technical_section'),
};

/**
 * Single source for the `prune_neighbors` field describe text, shared by the strict per-mode
 * schemas and the permissive provider union so the two cannot drift; `unnamed` is what happens to
 * a neighbor named nowhere here (BB keeps it; CT owes a data-flow neighbor a column, an EXEC-only
 * neighbor stays an object).
 */
const pruneNeighborsDescription = (unnamed: string): string =>
  'Name each `can_prune: true` neighbor this node\'s SQL shows is off the path. A named neighbor is removed, with whatever only it leads to, once every branch that reaches it also prunes it. '
  + unnamed;
const PRUNE_NEIGHBORS_DESCRIPTION = pruneNeighborsDescription('An open neighbor named nowhere here is kept and visited.');
const CT_PRUNE_NEIGHBORS_DESCRIPTION = pruneNeighborsDescription('A `can_prune: true` neighbor named nowhere here is kept: over a read or write relation it must be an `upstream_columns` node or receive a column this `column_flow` maps; a neighbor the focus reaches only by EXEC is object lineage and is kept without a column.');

/**
 * Single source for the neighbor id describe text of `prune_neighbors[].id` and
 * `questions[].nodeId`.
 */
const NEIGHBOR_ID_DESCRIPTION = 'Neighbor id from `<hop_context>`.';

/** One `prune_neighbors[]` entry. The id is what removes the neighbor. */
export const PruneNeighborSchema = z.object({
  id: ModelNodeIdSchema.min(1).describe(NEIGHBOR_ID_DESCRIPTION),
}).strict();

/**
 * Single source of the `questions` describe text; CT adds the column-continuation clause, BB has
 * none.
 */
const questionsDescription = (clause: string): string =>
  `A question is optional. Ask an open neighbor only what its SQL must answer${clause}. No question to a pruned neighbor.`;
const QUESTIONS_DESCRIPTION = questionsDescription('');
const CT_QUESTIONS_DESCRIPTION = questionsDescription(' beyond the column continuation');

/** One `questions[]` entry, attached to that neighbour's queued hop. */
const NeighborQuestionSchema = z.object({
  nodeId: ModelNodeIdSchema.min(1).describe(NEIGHBOR_ID_DESCRIPTION),
  question: z.string().min(1).describe('What to establish at that neighbor.'),
}).strict();

const CtNeighborQuestionSchema = NeighborQuestionSchema.extend({
  caller_context: z.object({
    node: ModelNodeIdSchema.min(1).describe('The current object.'),
    col: z.string().min(1).describe('Its tracked output column.'),
  }).strict().nullable().describe('For a function neighbor with supplied caller SQL: the current object and its tracked output column that the function supplies; null on any other question.'),
}).strict();

/** Hard cap on `column_flow[].upstream_columns[].note`, a schema bound. */
const COLUMN_FLOW_NOTE_MAX = 200;

const ColumnRefSchema = z.object({
  node: ModelNodeIdSchema.describe('The neighbor that supplies the source column.'),
  col: z.string().describe('The source column on that neighbor.'),
  transforms: z.array(ColumnTransformClassSchema).describe(DEFAULT_OUTPUT_DEFINITIONS.column_transform_classes),
  note: z.string().max(COLUMN_FLOW_NOTE_MAX).nullable().describe(
    'The deciding expression, at most ~12 words.',
  ),
}).strict();

const ColumnFlowWritesToObject = z.object({
  node: ModelNodeIdSchema.describe('Object id.'),
  col: z.string().describe('Column name.'),
}).strict();

/** One closed `column_flow` entry; provider projection and runtime parsing reject surplus keys. */
const OUT_COL_DESCRIPTION = 'Output column resolved from this hop\'s column task; for a procedure, the column named in that entry\'s writes_to.';

const OUTSIDE_SCOPE_SOURCE_DESCRIPTION = 'true when the written value comes from a column on a neighbor with in_approved_scope: false, which upstream_columns cannot list; false otherwise.';

const ColumnFlowEntrySchema = z.object({
  out_col: z.string().describe(OUT_COL_DESCRIPTION),
  upstream_columns: z.array(ColumnRefSchema).describe(DEFAULT_OUTPUT_DEFINITIONS.upstream_column_kinds),
  writes_to: ColumnFlowWritesToObject.nullable().describe('The in-scope table and column the procedure\'s SQL writes this output to; null when it writes none, and on any other object.'),
  returns_to: ColumnFlowWritesToObject.nullable().describe('The caller output from caller_output_targets this scalar-return task supplies; null on any other hop.'),
  source_outside_scope: z.boolean().describe(OUTSIDE_SCOPE_SOURCE_DESCRIPTION),
}).strict();

/**
 * The engine's form of a `column_flow` list (`ColumnFlowEntry`, also a held draft's): a part the
 * served entry sends as null, false or [] may be absent.
 */
const EngineColumnFlowSchema = z.array(ColumnFlowEntrySchema.partial({ writes_to: true, returns_to: true, source_outside_scope: true })
  .extend({ upstream_columns: z.array(ColumnRefSchema.partial({ transforms: true, note: true })) }).strict());

/**
 * `verdict` values for `submit_findings`: one set for BB and CT.
 *
 * @remarks
 * CT is BB plus columns, so the verdict words mean the same in both modes. A finding keeps the
 * focus; it names a neighbor off the path in `prune_neighbors`.
 */
const HopVerdictSchema = z.enum(['analyze', 'passthrough']);

const HOP_VERDICT_DESCRIPTION =
  'analyze: transforms data on the answer path (a calculation, condition, filter, join or status change). '
  + 'passthrough: on the path, handing values on unchanged (a stored table, SELECT *, a synonym). '
  + 'The focus stays.';

const COLUMN_FLOW_DESCRIPTION = 'One entry per output column a tracked column reaches at this node: a copy and a calculation from one input are two entries; [] when none.';

const ColumnFlowSchema = z.array(ColumnFlowEntrySchema).nullable().describe(COLUMN_FLOW_DESCRIPTION);

/** The CT `questions` field over one question item. */
const ctQuestions = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_ID_LIST_LENGTH).nullable().describe(CT_QUESTIONS_DESCRIPTION);

/** Single source of the `summary` describe text, shared by per-mode schemas and the union. */
const SUMMARY_DESCRIPTION =
  'One sentence, readable without this hop: what this node does to the data and what it hands to which node.';

/**
 * Shared `submit_findings` fields across BB and CT, one flat object with every field required: a
 * field without a value is sent empty (`null`, or `""` on `summary` and the section fields). Flat
 * by design: a top-level `anyOf` defeats constrained decoding, so the verdict-dependent shape is
 * stated in the describes and enforced by {@link refineSubmitFindingsShape} at parse.
 */
const HopFindingBaseSchema = z.object({
  verdict: HopVerdictSchema.nullable().describe(HOP_VERDICT_DESCRIPTION),
  summary: z.string().describe(SUMMARY_DESCRIPTION),
  prune_neighbors: z.array(PruneNeighborSchema).max(MAX_ID_LIST_LENGTH).nullable().describe(PRUNE_NEIGHBORS_DESCRIPTION),
  questions: z.array(NeighborQuestionSchema).max(MAX_ID_LIST_LENGTH).nullable().describe(QUESTIONS_DESCRIPTION),
  // Declared last: a model emits arguments in schema order, so the long prose closes the object.
  ...SECTION_FIELDS,
}).strict();

const { summary, prune_neighbors } = HopFindingBaseSchema.shape;

/** The engine already owns the active focus and its table arrival. */
export const PruneCurrentInputSchema = z.object({}).strict();

/**
 * CT form: the BB form plus `column_flow`, declared right after `verdict`, ahead of `summary` and
 * the section fields, so the short structured field is emitted before the long capture prose: a
 * model emits arguments in schema order, and a field placed after several thousand characters of
 * section text tends to drop on the longest `analyze` generations.
 */
const HopFindingCtBaseSchema = HopFindingBaseSchema
  .omit({ business_section: true, technical_section: true, summary: true, prune_neighbors: true, questions: true })
  .extend({
    column_flow: ColumnFlowSchema,
    summary,
    prune_neighbors: prune_neighbors.describe(CT_PRUNE_NEIGHBORS_DESCRIPTION),
    questions: ctQuestions(CtNeighborQuestionSchema),
    ...SECTION_FIELDS,
  })
  .strict();

/**
 * The flat, wire-shaped `submit_findings` payload once shape- and classification-validated —
 * one string field per angle, before {@link toHopFinding} converts it to the engine's
 * internal union. This is what {@link submitFindingsSchemaForMode} itself parses to: the schema is
 * a validator only, so parsing an already-valid `FlatSubmitFindings` a second time is a no-op.
 */
export type FlatSubmitFindings = z.output<typeof HopFindingBaseSchema> & { column_flow?: z.output<typeof ColumnFlowSchema> };

/**
 * Enforces the owed fields of one flat `submit_findings` payload. A fresh call owes `verdict`,
 * `summary`, its kept section field(s) and, in CT, `column_flow`; a held retry owes the fields its
 * held draft failed (`failed`). An owed field sent empty (`null`, blank) is one `missing` issue on
 * its own path; another field sent empty is absent, so a held retry keeps the held value. A fresh
 * submission names each kept section field it leaves blank (unlocked, only when it sends none) once
 * its verdict is valid; a wrong-typed field is its own type fault.
 */
function refineSubmitFindingsShape(value: Readonly<Record<string, unknown>>, ctx: z.RefinementCtx, fresh: boolean, classification?: ClassificationValue, failed: readonly string[] = []): void {
  if (typeof value !== 'object' || value === null) return;
  const verdict = HopVerdictSchema.safeParse(value.verdict);
  const owed = (field: string) => fresh || failed.includes(field);
  // A key left out is the wire's own `Required field` fault, never a second `missing` issue.
  const blank = (text: unknown) => typeof text === 'string' && text.trim() === '';
  const kept = (classification ? CLASSIFICATION_KEPT_ANGLES[classification] : CLASSIFICATION_KEPT_ANGLES.both).map(sectionField);
  const unsent = kept.filter(field => blank(value[field]));
  const sections = fresh ? (classification || unsent.length === kept.length ? unsent : []) : unsent.filter(owed);
  const nulls = (['verdict', 'column_flow'] as const).filter(field => value[field] === null && owed(field));
  for (const field of [...nulls, ...sections, ...(owed('summary') && blank(value.summary) ? ['summary'] : [])]) {
    ctx.addIssue(rowIssue('missing', 'verdict', [field], verdict.success ? { verdict: verdict.data } : {}));
  }
}

/**
 * Converts a validated flat `submit_findings` payload to the {@link HopFinding} form the engine
 * consumes: a field sent empty is absent, so the engine restores a held value for it. Called once,
 * by `executeSubmitFindings`, after the handler admitted the payload against
 * {@link submitFindingsSchemaForMode}; never inside the schema, so its output type stays equal to
 * its input type.
 *
 * @param value - A payload {@link refineSubmitFindingsShape} accepted.
 */
export function toHopFinding(value: FlatSubmitFindings): Partial<HopSubmission> {
  const kept: Partial<HopSubmission> = { sections: extractRawSectionAngles(value), summary: value.summary };
  if (value.verdict !== null) kept.verdict = value.verdict;
  if (value.prune_neighbors !== null) kept.prune_neighbors = value.prune_neighbors;
  if (value.questions !== null) kept.questions = value.questions;
  if (value.column_flow) kept.column_flow = value.column_flow;
  return kept;
}

/**
 * Applies the owed-field check to one flat per-mode object. A pure validator: it returns the same
 * flat shape unconverted (`z.output` equals `z.input`, one string field per angle), so re-parsing a
 * validated payload is a no-op. {@link toHopFinding} is the separate conversion step. The held
 * draft (`heldFailed`) changes what the check owes, never the served shape.
 */
function finalizeSubmitFindingsSchema(
  schema: typeof HopFindingBaseSchema | typeof HopFindingCtBaseSchema,
  fresh: boolean,
  classification?: ClassificationValue,
  heldFailed: readonly string[] | null = null,
): z.ZodType<FlatSubmitFindings> {
  return schema
    .check(superRefineAll((value, ctx) => refineSubmitFindingsShape(value, ctx, fresh, classification, heldFailed ?? []))) as z.ZodType<FlatSubmitFindings>;
}

/**
 * BB-mode submit_findings input. The node's self-status is `analyze` or `passthrough`; the focus
 * stays. Every open neighbour not named in `prune_neighbors` is enqueued and `questions` attach a
 * check to one of them; naming every neighbor leaves the focus a visible dead end. No CT-only
 * `column_flow`.
 * @internal
 */
export const SubmitFindingsBbInputSchema = finalizeSubmitFindingsSchema(HopFindingBaseSchema, true);

/**
 * CT-mode submit_findings input: BB plus column tracking, so every BB field is present.
 * `column_flow` is documented on {@link ColumnFlowSchema}; its `upstream_columns` are the carry
 * each enqueued neighbour receives.
 * @internal
 */
export const SubmitFindingsCtInputSchema = finalizeSubmitFindingsSchema(HopFindingCtBaseSchema, true);

/**
 * Memoized `submit_findings` schemas per (mode, classification, held draft, CT hop facts), via
 * {@link submitFindingsSchemaForMode}.
 */
const submitFindingsSchemas = new WeakMap<OutputDefinitions, Map<string, z.ZodType<FlatSubmitFindings>>>();

/**
 * Per-hop column facts the CT `submit_findings` parse checks. `outCols` is the hop's tracked
 * columns when the validator accepts nothing else as `out_col` (an upstream trace), `[]` when no
 * tracked local output is eligible, `null` when any focus column is accepted. `writesTo` is true
 * only for a procedure focus, the one node that writes a column elsewhere.
 */
export interface SubmitFindingsHopColumns {
  readonly outCols: readonly string[] | null;
  readonly writesTo: boolean;
  readonly returnTargets?: readonly { readonly node: string; readonly col: string }[];
  /** Neighboring functions eligible for an explicit current-caller output investigation. */
  readonly callerContextNodeIds?: readonly string[];
  /**
   * Sorted ids the loaded store metadata admits as `upstream_columns` sources: focus neighbors
   * (and read suppliers of its declared scalar callers) that carry stored columns or hold the
   * procedure/external missing-metadata fallback. Columnless scalar functions are absent; they
   * stay eligible in `questions` via {@link SubmitFindingsHopColumns.callerContextNodeIds}.
   */
  readonly columnSourceNodeIds?: readonly string[];
  /**
   * The {@link columnSourceNodeIds} outside the approved scope: never offered as a `node` value;
   * admitted by the parse so the scope check refuses them as `column_out_of_scope`.
   */
  readonly outOfScopeNodeIds?: readonly string[];
  /** A procedure focus's in-scope write targets, what `writes_to` canonicalizes to. */
  readonly writesToNodeIds?: readonly string[];
}

/**
 * Admits every metadata-eligible contributor (`sources`) as a `node` value, so a source outside the
 * approved scope reaches its own scope refusal and a columnless function is refused here with the
 * `offered` ids. Another spelling of an id is canonicalized before the parse
 * (`normalizeSubmitFindingsInput`), never admitted by it.
 */
function columnSourceNodeSchema(sources: readonly string[], offered: readonly string[]) {
  const admitted = new Set(sources);
  return ModelNodeIdSchema.refine(
    value => admitted.has(value),
    offered.length ? rowIssue('invalid', 'column_source', [], { offered: offered.map(id => JSON.stringify(id)).join(', ') }, offered) : rowIssue('invalid', 'no_column_source'),
  );
}

/**
 * The CT `column_flow` list of one hop: the served entry with the hop's facts as parse checks.
 * `out_col` is one of the tracked `outCols`, `writes_to` is null unless the focus is a procedure,
 * an `upstream_columns[].node` is a metadata source ({@link columnSourceNodeSchema}) and a hop
 * with no eligible output takes no entry. A `returns_to` is checked against
 * `caller_output_targets` by the route check (`bad_return_target`).
 */
export function hopColumnFlowSchema(
  hop: SubmitFindingsHopColumns | undefined, definitions = DEFAULT_OUTPUT_DEFINITIONS,
) {
  const sources = hop?.columnSourceNodeIds;
  const offered = sources?.filter(id => !hop?.outOfScopeNodeIds?.includes(id)) ?? [];
  const { node, transforms } = ColumnRefSchema.shape;
  const ref = ColumnRefSchema.extend({
    node: sources ? columnSourceNodeSchema(sources, offered).describe(node.description ?? '') : node,
    transforms: transforms.describe(definitions.column_transform_classes),
  });
  const entry = ColumnFlowEntrySchema.extend({
    upstream_columns: z.array(ref).describe(definitions.upstream_column_kinds),
  });
  if (!hop) return z.array(entry);
  const flow = z.array(entry.superRefine((value, ctx) => {
    if (hop.outCols?.length && !hop.outCols.includes(value.out_col)) {
      ctx.addIssue({ code: 'invalid_value', values: [...hop.outCols], input: value.out_col, path: ['out_col'] });
    }
    if (!hop.writesTo && value.writes_to !== null) ctx.addIssue({ code: 'invalid_type', expected: 'null', input: value.writes_to, path: ['writes_to'] });
  }));
  return hop.outCols?.length === 0 ? flow.max(0) : flow;
}

/**
 * The tracked columns no other entry holds, as the values a missing `out_col` accepts. The served
 * schema is static and lists none, so a rejection states them as check facts; a wrong `out_col`
 * carries its own accepted values.
 */
export function missingOutColChecks(error: z.ZodError, input: unknown, hop?: SubmitFindingsHopColumns): CheckFact[] {
  const entries = (input as { column_flow?: unknown } | null)?.column_flow;
  return error.issues.flatMap((issue): CheckFact[] => {
    const at = /^column_flow\.(\d+)\.out_col$/.exec(issue.path.join('.'));
    if (!at || issue.code !== 'invalid_type') return [];
    const held = new Set(Array.isArray(entries) ? entries.flatMap((entry, index) => (index !== Number(at[1]) ? [(entry as { out_col?: unknown })?.out_col] : [])) : []);
    const free = (hop?.outCols ?? []).filter(col => !held.has(col));
    return free.length > 0 ? [{ path: at[0], accepts: free }] : [];
  });
}

/**
 * The `questions[]` item a hop serves: BB has no `caller_context`; on a CT hop that names its
 * eligible function neighbours, a `caller_context` on any other neighbour must be null.
 */
export function hopQuestionSchema(mode: 'bb' | 'ct', hop?: SubmitFindingsHopColumns) {
  if (mode !== 'ct') return NeighborQuestionSchema;
  const eligible = hop?.callerContextNodeIds;
  return eligible ? CtNeighborQuestionSchema.superRefine((value, ctx) => {
    if (value.caller_context !== null && !eligible.includes(value.nodeId)) {
      ctx.addIssue({ code: 'invalid_type', expected: 'null', input: value.caller_context, path: ['caller_context'] });
    }
  }) : CtNeighborQuestionSchema;
}

/**
 * Selects the `submit_findings` schema of an active SM hop: one served shape per (mode,
 * classification), BB without `column_flow` ({@link SubmitFindingsBbInputSchema}), CT with it
 * ({@link SubmitFindingsCtInputSchema}). With `classification`, only its kept section field(s) are
 * served, so a surplus angle fails Zod here as an unknown key instead of being dropped at commit.
 * The hop's facts and the held draft add parse checks only ({@link hopColumnFlowSchema},
 * {@link hopQuestionSchema}, {@link refineSubmitFindingsShape}), never a served difference.
 *
 * @param freshSubmission - No held draft: the call owes verdict, summary, its kept section
 *   field(s) and CT `column_flow`.
 * @param hop - CT only: the active hop's column facts, checked at parse.
 * @param heldFailed - The fields a held draft of this focus failed: a retry owes those, and a
 *   field it sends empty otherwise keeps the held value. `null` without a held draft.
 * @returns The strict provider schema; a pure validator whose output is the flat, angle-keyed shape
 *   it accepts ({@link toHopFinding} is the caller's separate step).
 */
export function submitFindingsSchemaForMode(
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
  hop?: SubmitFindingsHopColumns,
  heldFailed: readonly string[] | null = null,
  definitions: OutputDefinitions = DEFAULT_OUTPUT_DEFINITIONS,
): z.ZodType<FlatSubmitFindings> {
  const ctHop = mode === 'ct' ? hop : undefined;
  const wording = mode === 'ct' ? definitions : DEFAULT_OUTPUT_DEFINITIONS;
  if (!classification && !ctHop && freshSubmission && wording === DEFAULT_OUTPUT_DEFINITIONS) {
    return mode === 'ct' ? SubmitFindingsCtInputSchema : SubmitFindingsBbInputSchema;
  }
  const cacheKey = JSON.stringify([mode, classification, freshSubmission, heldFailed, ctHop]);
  let schemas = submitFindingsSchemas.get(wording);
  if (!schemas) {
    schemas = new Map();
    submitFindingsSchemas.set(wording, schemas);
  }
  const MAX_SUBMIT_SCHEMA_CACHE = 64;
  const cached = schemas.get(cacheKey);
  if (cached) {
    schemas.delete(cacheKey);
    schemas.set(cacheKey, cached);
    return cached;
  }
  let narrowed = (mode === 'ct' ? HopFindingCtBaseSchema : HopFindingBaseSchema) as typeof HopFindingCtBaseSchema;
  if (ctHop || wording !== DEFAULT_OUTPUT_DEFINITIONS) {
    narrowed = narrowed.extend({
      column_flow: hopColumnFlowSchema(ctHop, wording).nullable().describe(COLUMN_FLOW_DESCRIPTION),
      questions: ctQuestions(hopQuestionSchema(mode, ctHop)),
    }).strict() as typeof HopFindingCtBaseSchema;
  }
  if (classification) {
    const dropped = CLASSIFICATION_KEPT_ANGLES.both.filter(angle => !CLASSIFICATION_KEPT_ANGLES[classification].includes(angle));
    const mask: Partial<Record<keyof typeof SECTION_FIELDS, true>> = Object.fromEntries(dropped.map(angle => [sectionField(angle), true]));
    narrowed = narrowed.omit(mask) as unknown as typeof HopFindingCtBaseSchema;
  }
  const schema = finalizeSubmitFindingsSchema(narrowed, freshSubmission, classification, heldFailed);
  if (schemas.size >= MAX_SUBMIT_SCHEMA_CACHE) {
    const oldest = schemas.keys().next().value;
    if (oldest !== undefined) schemas.delete(oldest);
  }
  schemas.set(cacheKey, schema);
  return schema;
}

/**
 * Validates the engine's internal finding representation (after the held merge) against the hop
 * contract: the wire fields with section arrays, an absent list where the wire sends `null`, and
 * the engine's CT forms ({@link EngineColumnFlowSchema}). No normalization, held-content merge or
 * engine mutation occurs here.
 */
function internalKeptFindingSchema(
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
  requireColumnFlow = true,
  held = false,
) {
  const angles = classification ? CLASSIFICATION_KEPT_ANGLES[classification] : CLASSIFICATION_KEPT_ANGLES.both;
  const section = z.object({ angle: z.enum(angles), text: z.string() }).strict();
  const question = mode === 'ct' ? CtNeighborQuestionSchema.partial({ caller_context: true }) : NeighborQuestionSchema;
  return z.object({
    // A held draft omits the verdict its own call failed.
    verdict: held ? HopVerdictSchema.optional() : HopVerdictSchema,
    summary: z.string(),
    prune_neighbors: prune_neighbors.unwrap().optional(),
    questions: z.array(question).max(MAX_ID_LIST_LENGTH).optional(),
    sections: z.array(section),
    ...(mode === 'ct' ? { column_flow: requireColumnFlow ? EngineColumnFlowSchema : EngineColumnFlowSchema.optional() } : {}),
    // A held draft records the focus it belongs to; a submission names none.
    ...(held ? { focus_node_id: z.string().min(1) } : {}),
  }).strict().superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.sections.forEach((entry, index) => {
      if (seen.has(entry.angle)) ctx.addIssue(rowIssue('invalid', 'angle_once', ['sections', index, 'angle']));
      seen.add(entry.angle);
    });
    refineSubmitFindingsShape({ ...value, ...Object.fromEntries(value.sections.map(entry => [sectionField(entry.angle), entry.text])) }, ctx, freshSubmission, classification);
  });
}

/** Validates restorable held findings with the commit's fields, without resent CT flow. */
export function heldHopFindingSchemaForMode(mode: 'bb' | 'ct'): z.ZodType<HopFindingHeld> {
  return internalKeptFindingSchema(mode, undefined, false, false, true) as z.ZodType<HopFindingHeld>;
}

/** Validates a typed finding before held merge or mutation, with the wire fields and verdicts. */
export function validateHopSubmissionShape(
  input: unknown,
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
): { readonly ok: true; readonly data: HopSubmission } | { readonly ok: false; readonly error: ToolRejection } {
  const schema = internalKeptFindingSchema(mode, classification, freshSubmission);
  const parsed = schema.safeParse(input);
  return parsed.success
    ? { ok: true, data: parsed.data as HopSubmission }
    : { ok: false, error: rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidInput, input, schema }) };
}

/**
 * The fields a held finding restores on the retry, by JSON Pointer (`/summary`), so a held field
 * never reads like a nested key of the same name; a failed field is the retry's to send.
 */
export function heldSubmissionFields(held: HeldSubmissionParts): string[] {
  return ['verdict', ...held.fields, ...(held.summary ? ['summary'] : []), ...held.sections.map(sectionField)]
    .filter(field => !held.failed.includes(field)).map(field => jsonPointer([field]));
}

/**
 * Zod schema for `get_neighbor_columns` tool input.
 *
 * @remarks
 * Parsed at the boundary so malformed payloads (e.g. missing `ids`, empty array)
 * produce a structured validation error instead of crashing the handler.
 */
export const GetNeighborColumnsInputSchema = z.object({
  ids: z.array(ModelNodeIdSchema.min(1)).min(1).describe('Neighbor ids, not the focus.'),
}).strict();

/** `lineage_get_context` takes no input. */
export const GetContextInputSchema = z.object({}).strict();

/**
 * `lineage_get_screen_state` input: `target` `screen` returns the screen card, any other target
 * recalls the stored run; `ids` is non-empty exactly for `recall_ids`.
 */
export const GetScreenStateInputSchema = z.object({
  target: z.enum(['screen', 'recall_ids', 'pruned', 'stale']).describe('What to return.'),
  ids: z.array(z.string())
    .describe('Ids from the screen card\'s ai_run.analyzed_ids or node_ids; `[]` unless recall_ids.'),
}).strict().superRefine((value, ctx) => {
  if ((value.target === 'recall_ids') !== (value.ids.length > 0)) {
    ctx.addIssue(rowIssue('invalid', 'ids_or_filter', ['ids']));
  }
});

/** `lineage_search_objects` input. */
export const SearchObjectsInputSchema = z.object({
  query: z.string().describe('Any part of an object or column name, without a schema prefix like \'[dbo].\'. May be empty ONLY together with schemas[] to list everything in those schemas.'),
  schemas: z.array(z.string()).describe('Schema names; `[]` for all.'),
}).strict();

/** `lineage_get_object_detail` input. */
export const GetObjectDetailInputSchema = z.object({
  id: z.string().describe('Canonical object ID returned by a lineage search or scope tool.'),
}).strict();

/** `lineage_detect_graph_patterns` input. */
export const DetectGraphPatternsInputSchema = z.object({
  type: z.enum(['hubs', 'islands', 'orphans', 'longest-path', 'cycles', 'external-refs']).describe('Structural graph pattern to detect.'),
}).strict();

/** `lineage_search_ddl` input. */
export const SearchDdlInputSchema = z.object({
  query: z.string().describe('Regular expression against SQL body text; case-insensitive; `^` and `$` match per line.'),
}).strict();

/** Hard cap on `name` (graph node label); its soft target is the field's own description. */
const PRESENT_RESULT_NAME_MAX = 90;
/** Hard cap on `title` (report heading); its soft target is the `title` output template. */
const PRESENT_RESULT_TITLE_MAX = 120;
/** Hard cap on a `sections[].label`; its soft target is the field's own description. */
const PRESENT_RESULT_SECTION_LABEL_MAX = 90;
/**
 * Hard bound keeping graph legend labels readable; the softer authoring target is the `highlights`
 * template's.
 */
const PRESENT_RESULT_HIGHLIGHT_LABEL_MAX = 60;
/**
 * Identity of a section label: whitespace collapsed, trimmed, case-folded. Two labels with the same
 * key name the same section, in a submission, a repair patch and a committed report alike.
 */
export function normalizePresentSectionLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Error text for a string over its hard cap: the dotted path, the measured length and the limit.
 * A model cannot count characters, so the measured length is part of the message; the engine never
 * truncates authored text.
 */
function overLength(limit: number) {
  return {
    error: (issue: z.core.$ZodRawIssue) =>
      `${jsonPointer(issue.path ?? [])} is over its length limit: ${String(issue.input).length} chars, limit ${limit}. Shorten it — the engine never truncates authored text.`,
  };
}

const IncludeDmlSchema = z.boolean().describe('false drops the write, delete and exec edges before the walk; true walks every edge, as the graph view does.');

/** `lineage_get_trace` input: the graph view's trace by level. */
export const GetTraceInputSchema = z.object({
  origin: z.string().describe('Canonical object ID the trace starts from.'),
  upstream_levels: ScopeDepthSchema.describe('Levels toward the sources: a positive integer, -1 for the whole chain, or 0 to close that side.'),
  downstream_levels: ScopeDepthSchema.describe('Levels toward the consumers: a positive integer, -1 for the whole chain, or 0 to close that side.'),
  include_dml: IncludeDmlSchema,
}).strict();

export type GetTraceInput = z.infer<typeof GetTraceInputSchema>;

/** `lineage_get_path` input: the graph view's Find Path. */
export const GetPathInputSchema = z.object({
  start: z.string().describe('Canonical object ID at one end of the path.'),
  end: z.string().describe('Canonical object ID at the other end of the path.'),
  include_dml: IncludeDmlSchema,
}).strict();

export type GetPathInput = z.infer<typeof GetPathInputSchema>;

/**
 * A refinement that also runs when the value already carries shape issues, so one parse reports
 * every defect of a call instead of hiding the cross-field ones behind the first shape failure.
 * Its `fn` reads the raw value and must tolerate a wrong type.
 */
function superRefineAll<T>(fn: (value: T, ctx: z.core.$RefinementCtx<T>) => void) {
  return z.superRefine<T>(fn, { when: () => true });
}

/**
 * Refinement for a `sections` list: each final label maps to one section text; the `invalid` row's
 * `variant` states the fault and its repair.
 */
function rejectDuplicateSectionLabels(variant: 'duplicate_label' | 'duplicate_label_held') {
  return (sections: ReadonlyArray<{ label: string }>, ctx: z.core.$RefinementCtx): void => {
    if (!Array.isArray(sections)) return;
    const seen = new Set<string>();
    for (const [index, section] of sections.entries()) {
      const label = typeof section === 'object' && section !== null ? (section as { label?: unknown }).label : undefined;
      if (typeof label !== 'string') continue;
      const key = normalizePresentSectionLabel(label);
      if (seen.has(key)) {
        ctx.addIssue(rowIssue('invalid', variant, [index, 'label']));
      } else {
        seen.add(key);
      }
    }
  };
}

/**
 * The Lineage color-scheme enum shared by every colored surface. Declared once so
 * render paths cannot drift: flow-role schemes (`source` / `transform` / `target`) plus status
 * schemes (`good` / `warn` / `fail`).
 */
const HighlightSchemeSchema = z.enum(['source', 'transform', 'target', 'good', 'warn', 'fail']);

/**
 * One model-supplied node id: trimmed, non-empty. A blank entry would pass, resolve to nothing and
 * surface as an "unknown IDs" rejection with an empty offender list; rejecting here names the array
 * index, a path a repair can act on. Invisible-character stripping belongs to `resolveModelNodeId`
 * (`nodeIdResolution.ts`).
 */
const NodeIdSchema = ModelNodeIdSchema
  .trim()
  .min(1, 'Node ID must not be blank.');

/**
 * One below-node caption. Its keys share nothing with a `sections[]` item's
 * `{label, node_ids, text}`, so `.strict()` names the offending keys when the two are conflated.
 */
const NoteSchema = z.object({
  node_id: NodeIdSchema.describe('Node ID the caption sits below.'),
  caption: z.string().trim().min(1, 'Note is missing its caption').describe('One-sentence caption grounded in the evidence.'),
}).strict();

/**
 * `present_result.notes`: an array of declared-key objects, the one object shape every
 * function-calling schema dialect expresses — a map keyed by data (`additionalProperties` with a
 * value schema) is not portable across providers. The parsed value is the shape every consumer
 * reads, so a held draft re-validates unchanged. A node ID given two different captions rejects,
 * since one of them would otherwise be lost; an identical repeat is harmless.
 */
function notesList<T extends z.ZodType<{ node_id: string; caption: string }>>(item: T) {
  return z.array(item).superRefine((notes, ctx) => {
    const firstByNode = new Map<string, number>();
    for (const [index, note] of notes.entries()) {
      const first = firstByNode.get(note.node_id);
      if (first === undefined) {
        firstByNode.set(note.node_id, index);
        continue;
      }
      if (notes[first]!.caption === note.caption) continue;
      ctx.addIssue(rowIssue('repeated_node_id', 'notes', [index, 'node_id']));
    }
  });
}

/** Schema for a visual highlight group, grouping nodes by a shared role or status. */
const HighlightGroupSchema = z.object({
  label: z.string().trim().min(1, 'Group label is required').max(PRESENT_RESULT_HIGHLIGHT_LABEL_MAX, overLength(PRESENT_RESULT_HIGHLIGHT_LABEL_MAX)).describe('Short legend label for the shared role or status.'),
  color: HighlightSchemeSchema.describe('Role or status. `source`: the deepest origins feeding the answer. `target`: where the data lands, the queried object in an upstream trace. `transform`: nodes that create or change values. `good` / `warn` / `fail`: diagnostic status.'),
  node_ids: z.array(NodeIdSchema).describe('Node IDs sharing this role or status.'),
}).strict();

const SECTION_NODE_IDS_DESCRIPTION = 'Nodes this section documents, each in one section; [] when none.';

/**
 * A section label, the identity of a section (heading and graph badge); described where it is
 * authored, not in `remove_sections`.
 */
const SectionLabelSchema = z.string().max(PRESENT_RESULT_SECTION_LABEL_MAX, overLength(PRESENT_RESULT_SECTION_LABEL_MAX)).trim().min(1, 'Section label is required — provide a short final label for this detail section');

/** One report section: a label (heading and graph badge), the nodes it explains, its detail. */
const PresentResultSectionSchema = z.object({
  label: SectionLabelSchema.describe('What the section\'s nodes share, as heading and badge (30 chars). No object names.'),
  node_ids: z.array(NodeIdSchema).describe(SECTION_NODE_IDS_DESCRIPTION),
  text: SectionBodySchema.trim().min(1, 'Section is missing text — every final section label requires one detail body').describe('Detail body for this section.'),
}).strict();

/** The held entry a list item replaces, by zero-based index; null when it names none. */
const HeldIndexSchema = z.number().int().nullable().describe('Index a rejection authorized, else null.');

/**
 * One `present_result` highlight group: with an `index` it replaces the held group there. Whether
 * an index may be sent is a held-draft fact, checked by the handler's refinement.
 */
const PresentResultHighlightGroupSchema = z.object({ index: HeldIndexSchema, ...HighlightGroupSchema.shape }).strict();

/**
 * One `present_result` section: null `node_ids` and `""` text keep the held or committed value
 * under its label (or at its `index`), so a repair never retypes a body the model cannot see; a
 * failed text is not kept. Whether a value is there to keep is checked by the handler's refinement.
 */
const PresentResultSectionItemSchema = z.object({
  index: HeldIndexSchema,
  label: PresentResultSectionSchema.shape.label,
  node_ids: z.array(NodeIdSchema).nullable().describe(`${SECTION_NODE_IDS_DESCRIPTION} null keeps held.`),
  text: SectionBodySchema.trim().describe('Section body; an empty string keeps held unless it failed.'),
}).strict();

const PRESENT_RESULT_SECTIONS_DESCRIPTION =
  'At least one section, keyed by label (case and spacing ignored): a label on file replaces that section, a new label adds one; unnamed sections are kept; after a failed label or text, an unindexed list replaces the held ones. Drop one in `remove_sections`.';

const PresentResultSummarySchema = z.string().trim().min(1, 'summary is required — one-line graph purpose (~120 chars)');
const PRESENT_RESULT_SUMMARY_DESCRIPTION = 'One-line summary shown with the generated view.';
const LayoutDirectionSchema = z.enum(['LR', 'TB']);
const LAYOUT_DIRECTION_DESCRIPTION = 'Graph layout: left-to-right or top-to-bottom.';

/**
 * `lineage_present_result` input of the completed stage, served unchanged on a fresh call and on a
 * held retry: every field is required, and its empty form (null, `""` or `[]`) keeps the held
 * value, else means none. The bounds a held value satisfies (`name`, `summary`, non-empty lists,
 * section text) are the handler's refinement, which knows what is held.
 */
export const PresentResultModelSchema = z.object({
  name: z.string().max(PRESENT_RESULT_NAME_MAX, overLength(PRESENT_RESULT_NAME_MAX)).trim().describe('Short view name, ~60 chars; an empty string keeps held.'),
  summary: z.string().trim().describe('One-line view summary; an empty string keeps held.'),
  title: z.string().max(PRESENT_RESULT_TITLE_MAX, overLength(PRESENT_RESULT_TITLE_MAX)).describe(`Report heading, at most ${PRESENT_RESULT_TITLE_MAX} characters; an empty string keeps held, else none.`),
  intro: SectionBodySchema.describe('Report introduction; an empty string keeps held, else none.'),
  closing: SectionBodySchema.describe('Closing synthesis; an empty string keeps held, else none.'),
  prune_node_ids: z.array(NodeIdSchema).describe('Node ids to remove from the graph; [] keeps held, else none.'),
  add_node_ids: z.array(NodeIdSchema).describe('Node ids to add to the graph; [] keeps held, else none.'),
  layout_direction: LayoutDirectionSchema.nullable().describe(LAYOUT_DIRECTION_DESCRIPTION),
  highlight_groups: z.array(PresentResultHighlightGroupSchema).describe(
    'At least 1 group; a zero-trace or single-node result colors its origin node "target".'
  ),
  sections: z.array(PresentResultSectionItemSchema).check(superRefineAll(rejectDuplicateSectionLabels('duplicate_label_held'))).describe(PRESENT_RESULT_SECTIONS_DESCRIPTION),
  remove_sections: z.array(SectionLabelSchema).describe('Labels of the sections to drop; [] keeps held, else none.'),
  notes: notesList(NoteSchema).describe('Below-node captions, one per node.'),
}).strict();

/**
 * The engine's form of a call ({@link PresentResultInput}, also a held draft's), derived from the
 * served one: a part the call sends as null or `[]` may be absent, and no entry carries an `index`.
 * A merged draft is re-checked against it, so the draft meets the contract it came from.
 */
export const PresentResultDraftSchema = PresentResultModelSchema.extend({
  title: PresentResultModelSchema.shape.title.optional(),
  intro: PresentResultModelSchema.shape.intro.optional(),
  closing: PresentResultModelSchema.shape.closing.optional(),
  layout_direction: PresentResultModelSchema.shape.layout_direction.unwrap().optional(),
  prune_node_ids: PresentResultModelSchema.shape.prune_node_ids.optional(),
  add_node_ids: PresentResultModelSchema.shape.add_node_ids.optional(),
  highlight_groups: z.array(HighlightGroupSchema),
  remove_sections: PresentResultModelSchema.shape.remove_sections.optional(),
  sections: z.array(PresentResultSectionItemSchema.omit({ index: true }).extend({ node_ids: z.array(NodeIdSchema) }).strict())
    .check(superRefineAll(rejectDuplicateSectionLabels('duplicate_label_held'))),
  notes: PresentResultModelSchema.shape.notes.optional(),
}).strict();

/** A render with no graph edits: synthesis, or a column trace follow-up (its objects are fixed). */
const PresentResultSynthesisModelSchema = PresentResultModelSchema.omit({ prune_node_ids: true, add_node_ids: true }).strict();

/** The validated `present_result` call of either stage. */
export type PresentResultCall = z.infer<typeof PresentResultModelSchema>;

/** The `present_result` schema of a stage: one per stage, held draft or committed report alike. */
export function presentResultSchemaForPhase(phase?: string, columnTrace = false): typeof PresentResultModelSchema | typeof PresentResultSynthesisModelSchema {
  return phase === 'synthesis' || columnTrace
    ? PresentResultSynthesisModelSchema
    : PresentResultModelSchema;
}

/** The view fields of a lineage view, as `lineage_create_graph_preview` takes them. */
const GraphViewFieldsSchema = z.object({
  name: z.string().max(PRESENT_RESULT_NAME_MAX, overLength(PRESENT_RESULT_NAME_MAX)).trim().min(1, 'name is required').describe('Short name for the generated lineage view — aim for ~60 chars.'),
  summary: PresentResultSummarySchema.nullable().describe(`${PRESENT_RESULT_SUMMARY_DESCRIPTION} \`null\` for none.`),
  layout_direction: LayoutDirectionSchema.nullable().describe(`${LAYOUT_DIRECTION_DESCRIPTION} \`null\` for the default.`),
}).strict();

/**
 * `lineage_create_graph_preview` input: the view fields of `present_result` on the
 * objects the caller names, with no walk. The fields keep the `present_result` shapes and bounds
 * (colors, label lengths, unique section labels, one caption per node); the descriptions are the
 * preview's own, as the chat text names the output template and the exploration stage. The
 * report-only fields (heading, intro, closing, graph edits) are not offered. The node ids of the
 * highlight groups, sections and notes are held to `ids` by `getGraphPreviewScope`.
 */
const PreviewHighlightGroupSchema = HighlightGroupSchema.extend({
  label: HighlightGroupSchema.shape.label.describe('Short legend label describing the shared role or status.'),
  color: HighlightSchemeSchema.describe('Flow role or status. `source`: origins whose data feeds the others. `target`: where the data lands. `transform`: nodes that create or change the values. `good` / `warn` / `fail`: diagnostic status.'),
});
const PreviewSectionSchema = PresentResultSectionSchema.extend({
  label: PresentResultSectionSchema.shape.label.describe('What the section\'s nodes share, as heading and badge. No object names.'),
});
const PreviewNoteSchema = NoteSchema.extend({ caption: NoteSchema.shape.caption.describe('One-sentence caption.') });

/** The most objects one preview shows: the manifest default of `ai.discoveryNodeCap`. */
const DISCOVERY_NODE_CAP = declaredNumericDefault('ai.discoveryNodeCap');

export const CreateGraphPreviewInputSchema = GraphViewFieldsSchema.extend({
  ids: z.array(z.string()).min(1).max(DISCOVERY_NODE_CAP).describe(`Canonical object IDs the preview shows, at most ${DISCOVERY_NODE_CAP}; highlight_groups, sections and notes reference only these.`),
  highlight_groups: z.array(PreviewHighlightGroupSchema).describe('Color groups; `[]` for none.'),
  sections: z.array(PreviewSectionSchema).check(superRefineAll(rejectDuplicateSectionLabels('duplicate_label')))
    .describe('Labelled sections; `[]` for none.'),
  notes: notesList(PreviewNoteSchema).describe('Below-node captions, one per node; `[]` for none.'),
}).strict();

export type CreateGraphPreviewInput = z.infer<typeof CreateGraphPreviewInputSchema>;

/** Fields that a held-draft rejection may explicitly authorize for repair. */
export const PRESENT_RESULT_REPAIR_FIELDS = [
  'name',
  'summary',
  'title',
  'intro',
  'closing',
  'layout_direction',
  'highlight_groups',
  'sections',
  'remove_sections',
  'notes',
] as const;

/** Graph-edit fields: sendable in the completed stage only, on every attempt. */
export const PRESENT_RESULT_GRAPH_EDIT_FIELDS = ['prune_node_ids', 'add_node_ids'] as const;

/** Every top-level field `lineage_present_result` defines in any stage; other keys are no field. */
export const PRESENT_RESULT_DEFINED_FIELDS: ReadonlySet<string> = new Set(Object.keys(PresentResultModelSchema.shape));

/** Presentation field that may be authorized in a held-draft repair patch. */
export type PresentResultRepairField = typeof PRESENT_RESULT_REPAIR_FIELDS[number] | typeof PRESENT_RESULT_GRAPH_EDIT_FIELDS[number];

/**
 * Model-facing `lineage_submit_findings` input of the tool catalog: the CT shape, which holds every
 * BB field. Instruction-plan compilation serves the hop's own schema
 * (`submitFindingsSchemaForMode`) and the handler validates against that same contract. Source of
 * `TOOL_DEFS`; the tool is dispatched internally and not registered with VS Code.
 */
export const SubmitFindingsModelSchema = HopFindingCtBaseSchema;

/**
 * Validates a discovery-tool input against its Zod schema, the single runtime validation surface
 * for discovery tools (no second hand-written field map). A failure is the one rejection shape,
 * listing every violated field with the received value.
 *
 * @param schema - The tool's input schema (e.g. {@link SearchObjectsInputSchema}).
 * @param served - The schema the model was served, when it is narrower than `schema`: the
 *   rejection names the fields of this one.
 * @returns Parsed data, or the rejection naming every offending field.
 */
export function parseToolInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
  served: z.ZodType = schema,
):
  | { readonly ok: true; readonly data: z.output<T> }
  | { readonly ok: false; readonly error: ToolRejection } {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, error: rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidInput, input, schema: served }) };
}
