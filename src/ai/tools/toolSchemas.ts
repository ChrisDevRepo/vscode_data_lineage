/** Zod input schemas and lightweight runtime validation for the AI tools; no VS Code imports. */
import { z } from 'zod';
import { quotedWindow, WINDOW_AFTER } from '../support/inputNormalization';
import { MAX_ID_LIST_LENGTH, SCREEN_STATE_MAX_IDS, ColumnTransformClassSchema } from '../../engine/shared/bridgeContract';
import { explorationDepthSelectionSchema } from '../../engine/shared/explorationDepthContract';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { DEFAULT_DISCOVERY_NODE_CAP } from '../support/tokenBudget';
import { jsonPointer, rejectionFromZodError, type ToolRejection } from '../support/toolErrorEnvelope';
import { toModelJsonSchema } from './jsonSchema';
import { CLASSIFICATION_KEPT_ANGLES, sectionField, type ClassificationValue } from '../session/classification';
import { extractRawSectionAngles } from '../interaction/rules/submitFindingsRules';
import type { HeldSubmissionParts, HopFinding, HopFindingKept, HopSubmission } from '../sm/smTypes';

/**
 * A column identifier the user actually named. Wildcards are rejected at the boundary: a
 * wildcard target column locks an unwinnable CT session because no real column can match it.
 */
export const ColumnIdentifierSchema = z.string().trim().min(1).regex(/^[^*%?]+$/, 'wildcards are not column identifiers').describe(
  'A field of a table or view that the user named verbatim; a column trace starts only when at least one such column is named. Wildcards are rejected at the boundary.',
);

const MissionBriefValueSchema = z.string()
  .min(1, 'Mission brief must not be empty.')
  .regex(/\S/, 'Mission brief must contain non-whitespace content.')
  .describe('Compact investigation goal and relevance criteria preserved verbatim across exploration hops. Keep it compact (a few sentences); length is never a rejection axis.');

const ScopeNotesValueSchema = z.array(z.string().min(1).regex(/\S/, 'A scope note must contain non-whitespace content.'))
  .max(8)
  .describe(
    'Constraints the user stated that no filter field expresses (e.g. "ignore filter criteria"), one short note '
    + "each in the user's terms; echoed at the approval gate and carried to every hop.",
  );

/** Canonical answer-lens values and primary-intent instruction shared by the tool schemas. @internal */
export const ClassificationValueSchema = z.enum(['business', 'technical', 'both'])
  .describe(
    'Answer lens (required for a fresh proposal): default to "business" for business meaning, purpose, impact, rules, '
    + 'or unspecified or ambiguous intent (a bare /trace or source/consumer lineage request without technical metrics is "business"). '
    + 'Use "technical" when the request asks for performance, indexes, execution plan, query shape, or load pattern — '
    + 'including on a trace request (a trace plus technical review is "technical", not "both"). '
    + 'Use "both" only when the user explicitly asks for both perspectives (business meaning/rules and technical review).',
  );

const SupplementNodeIdsSchema = z.array(z.string().min(1)).min(1).max(MAX_ID_LIST_LENGTH).describe(
  'Resolved object IDs that require new per-node analysis in the completed exploration; use present_result add_node_ids for presentation-only additions.',
);
/** The depth or level count that walks the whole chain on its side. */
export const WHOLE_CHAIN_DEPTH = -1;
/**
 * A `get_scope_bundle` depth or `get_trace` / `lineage_start_exploration` / supplement chain level count, one JSON
 * type: a level count, 0 to exclude the side, or {@link WHOLE_CHAIN_DEPTH}.
 */
const ScopeDepthSchema = z.number().int().min(WHOLE_CHAIN_DEPTH);

/**
 * Chain extension of a supplement: the named objects plus everything reachable from them. The
 * approve gate covers only the first run; a later request is the user's own and not bounded by it.
 * A chain is walked from each named id in the one stated direction; user exclusions and the
 * approved GUI schema selection stay a wall.
 */
const SupplementChainSchema = z.object({
  direction: z.enum(['upstream', 'downstream']).describe('"upstream" walks toward the sources, "downstream" toward the consumers.'),
  depth: ScopeDepthSchema
    .refine(depth => depth !== 0, { message: 'Depth must be a positive integer or -1 for the whole chain.' })
    .describe('Steps to walk from each named object: a positive integer, or -1 for the whole chain.'),
}).strict();

const SupplementSchema = z.object({
  nodeIds: SupplementNodeIdsSchema,
  chain: SupplementChainSchema.optional().describe(
    'Set when the user asks to follow the named objects further, e.g. "all the way to the source": every object '
    + 'reachable in that direction inside the approved schema selection is analysed and joins the same graph. Omit to add the named objects only.',
  ),
}).strict().describe(
  'Completed-session analysis extension, sent alone: a supplement call carries no other field — it runs in the '
  + "approved trace's mode, columns and scope. nodeIds lie inside the approved schema selection; an object outside it "
  + 'needs a fresh proposal (origin, no supplement).',
);

/**
 * Single source for the `depth` describe text of {@link StartExplorationInputSchema} and every
 * provider branch spread through `StartPatchFields`. Required for a fresh proposal; a refine may
 * omit it to keep the reviewed depth. The per-side `0` clause matches
 * {@link explorationDepthSelectionSchema} (`explorationDepthContract.ts`) and
 * `isReachableInApprovedDirection`: 0 is a permanent border for the session, not a one-time seed
 * skip.
 */
const DEPTH_DESCRIPTION =
  'Starting scope: {upstream, downstream}, each {levels, exactness}; upstream levels reach the sources, downstream levels reach the consumers that read the origin. levels is a positive integer, -1 for the whole chain, or 0 to close that side permanently for the session. exactness is "exact" when the user stated that level count or the side is closed at levels 0 (enforced as a border), "approximate" when the count is your own estimate — an approximate count above 0 does not bound the scope, which runs until the filters or the border stop it. A side the user leaves unnamed while naming the other is levels 0 and exactness "exact". A request for the complete chain sets levels -1 and exactness "exact"; "direct" is a stated level count of 1. When the user states no depth, set levels 3 and exactness "approximate" on each side the user named, and on both sides when the user named neither. Omit on a refine to keep the reviewed depth.';

/** `lineage_start_exploration` depth, per-side levels in the {@link ScopeDepthSchema} encoding. */
const StartDepthSelectionSchema = explorationDepthSelectionSchema(ScopeDepthSchema);
const StartDepthSchema = StartDepthSelectionSchema.nullish().describe(DEPTH_DESCRIPTION);

const ANALYSIS_MODE_DESCRIPTION =
  '"bb" traces whole objects; "ct" traces named columns. Default to "bb" when unclear.';

/** Issue text when a start_exploration call carries neither an origin nor a supplement. */
const START_SHAPE_REQUIRED_MESSAGE = "Either 'origin' (fresh proposal) or 'supplement' with nodeIds must be provided.";

/** Recovery for a column trace without named columns; schema issue and hint are one string. */
const CT_TARGET_COLUMNS_RECOVERY =
  'Name the columns to trace; for all columns, read them with lineage_get_object_detail and send each one. Then resubmit CT.';

/** `targetColumns` on every exploration phase: column trace names them; blackboard forbids it. */
const TARGET_COLUMNS_PHASE_DESCRIPTION =
  'CT only: name each column to trace. When the user asked for every column, read them with lineage_get_object_detail and send each one. BB forbids this property.';

const StartExcludeTypesSchema = z.array(z.string().min(1)).optional().describe('Object types excluded from the approved scope. Omit to keep the current list (on a fresh proposal, the types the GUI filter hides); a sent list adds to it on a fresh proposal, replaces it on a refine.');
const StartExcludeSchemasSchema = z.array(z.string().min(1)).optional().describe('Schema names excluded from the approved scope. Omit to keep the current list (on a fresh proposal, the schemas the GUI filter hides); a sent list adds to it on a fresh proposal, replaces it on a refine, so repeat those you keep.');
const StartExcludeNodeIdsSchema = z.array(z.string()).optional().describe('Resolved object IDs to remove, including dependent branches reachable only through them. Omit to keep the current list (on a fresh proposal, the objects the GUI filter excludes); a sent list adds to it on a fresh proposal, replaces it on a refine.');
const StartPassNodeIdsSchema = z.array(z.string()).optional().describe('Resolved object IDs to keep as topology-only passthrough nodes without analyzing them; the mapping for objects the user said to ignore or skip. Omit to keep the current list; a sent list replaces it.');

/**
 * Strict domain boundary for fresh, refine and completed-session exploration requests. Parsed here
 * so a malformed payload (e.g. missing `origin`) yields one rejection naming every fault. Either
 * `origin` (fresh) or a `supplement` with explicit node ids must be present; a supplement reuses
 * the existing `NavigationEngine` and archive, appending ids to the agenda and merging new
 * `DetailSlot` entries.
 */
export const StartExplorationInputSchema = z.object({
  origin: z.string().min(1).optional().describe('Canonical object ID that anchors a fresh exploration.'),
  proposalRevision: z.number().int().positive().optional().describe('Required when refining a pending approval proposal; copy the revision shown by the gate.'),
  analysisMode: z.enum(['bb', 'ct']).optional().describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  targetColumns: z.array(ColumnIdentifierSchema).optional().describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
  depth: StartDepthSchema,
  excludeTypes: StartExcludeTypesSchema,
  /**
   * Schemas to drop from the BFS scope under the source comparison policy. Honored at scope-build
   * time — any candidate node whose schema matches is excluded. REPLACE semantics: each call wipes
   * prior filter state on the engine; accumulate across refine rounds by re-sending every prior
   * exclusion plus the new one.
   */
  excludeSchemas: StartExcludeSchemasSchema,
  /**
   * Specific node ids to drop from the BFS scope under the source comparison policy. Cuts the node
   * and its subtree reachable only through it. Use only when the user explicitly says remove / drop
   * / prune / cut. REPLACE semantics — see {@link excludeSchemas}. Every id must already be
   * resolved via `lineage_search_objects` — unknown ids cause the call to reject with
   * `unknown_node_ids`.
   */
  excludeNodeIds: StartExcludeNodeIdsSchema,
  /**
   * Specific node ids the engine keeps in scope but auto-passes (no analysis written,
   * topology preserved so descendants stay reachable). Default interpretation when the
   * user says ignore / skip / don't analyze. REPLACE semantics — see {@link excludeSchemas}.
   * Every id must already be resolved via `lineage_search_objects` — unknown ids cause
   * the call to reject with `unknown_node_ids`.
   */
  passNodeIds: StartPassNodeIdsSchema,
  scopeNotes: ScopeNotesValueSchema.optional(),
  mission_brief: MissionBriefValueSchema.optional(),
  classification: ClassificationValueSchema.optional(),
  /**
   * Post-synthesis supplement: extend the existing archive with explicit nodes. Runs through the SM
   * hop loop; slots merge into the existing `AiMemoryManager`. No `origin` needed — the existing
   * exploration is the origin. Fails if no completed engine is attached to the session.
   */
  supplement: SupplementSchema.optional(),
}).strict().superRefine((data, ctx) => {
  const isProposalRefine = data.proposalRevision !== undefined;
  if (!data.origin && !data.supplement && !isProposalRefine) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: START_SHAPE_REQUIRED_MESSAGE,
      params: { code: REJECTION_CODES.missingField },
    });
  }
  if (isProposalRefine && data.supplement) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['supplement'], message: 'A proposal refinement cannot be a completed-session supplement.' });
  }
  if (data.origin && data.supplement) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['supplement'],
      message: 'origin and supplement cannot be sent together.',
      params: { hint: 'Send supplement alone to add objects to the completed analysis, or origin without supplement to start a new exploration.' },
    });
  }
  if (data.origin && !isProposalRefine && !data.analysisMode) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['analysisMode'],
      message: 'analysisMode is required for fresh exploration. Use "bb" when unclear; use "ct" only for explicit column tracing.',
      params: { code: REJECTION_CODES.missingField },
    });
  }
  if (data.origin && !isProposalRefine && !data.classification) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['classification'],
      message: 'classification is required for a fresh exploration proposal.',
      params: { code: REJECTION_CODES.missingField },
    });
  }
  if (data.analysisMode === 'ct' && (data.origin || data.targetColumns !== undefined) && (!data.targetColumns || data.targetColumns.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetColumns'],
      message: CT_TARGET_COLUMNS_RECOVERY,
      params: { code: REJECTION_CODES.missingField },
    });
  }
  if (data.analysisMode === 'bb' && data.targetColumns && data.targetColumns.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetColumns'],
      message: 'analysisMode "bb" is whole-object lineage and does not accept targetColumns.',
      params: { code: REJECTION_CODES.ctFieldForbiddenInBb },
    });
  }
  if (data.origin && !isProposalRefine && !data.depth) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['depth'],
      message: 'depth is required for a fresh exploration proposal: send levels and exactness for both upstream and downstream.',
      params: { code: REJECTION_CODES.missingField },
    });
  }
});

const StartOriginSchema = z.string().min(1).describe('Canonical object ID that anchors a fresh exploration.');
const StartScopeNotesSchema = ScopeNotesValueSchema.optional();
const StartMissionBriefSchema = MissionBriefValueSchema.optional();
const NamedCtTargetColumnsSchema = z.array(ColumnIdentifierSchema).min(1).describe('CT requires one or more user-named columns.');
const StartPatchFields = {
  origin: StartOriginSchema.optional(),
  depth: StartDepthSchema,
  excludeTypes: StartExcludeTypesSchema,
  excludeSchemas: StartExcludeSchemasSchema,
  excludeNodeIds: StartExcludeNodeIdsSchema,
  passNodeIds: StartPassNodeIdsSchema,
  scopeNotes: StartScopeNotesSchema,
  mission_brief: StartMissionBriefSchema,
  classification: ClassificationValueSchema.optional(),
};

/** Fresh BB proposal branch. It cannot encode refine or supplement fields. */
const StartFreshBbProviderSchema = z.object({
  ...StartPatchFields,
  origin: StartOriginSchema,
  analysisMode: z.literal('bb').describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  classification: ClassificationValueSchema,
  depth: StartDepthSelectionSchema.describe(DEPTH_DESCRIPTION),
}).strict();

/** Fresh CT proposal branch. It cannot encode refine or supplement fields. */
const StartFreshCtProviderSchema = z.object({
  ...StartPatchFields,
  origin: StartOriginSchema,
  analysisMode: z.literal('ct').describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  classification: ClassificationValueSchema,
  depth: StartDepthSelectionSchema.describe(DEPTH_DESCRIPTION),
  targetColumns: NamedCtTargetColumnsSchema,
}).strict();

/**
 * Pending-proposal patch branch. Omitted fields are merged mechanically by the dispatcher, except
 * an omitted `mission_brief`, which is kept only while origin, analysis mode, target columns and
 * depth are unchanged; a scope change clears it.
 */
const StartRefineProviderSchema = z.object({
  ...StartPatchFields,
  proposalRevision: z.number().int().positive().describe('Revision shown by the pending approval gate.'),
  analysisMode: z.enum(['bb', 'ct']).optional().describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  targetColumns: z.array(ColumnIdentifierSchema).optional().describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
}).strict().superRefine((data, ctx) => {
  if (data.analysisMode === 'bb' && data.targetColumns && data.targetColumns.length > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targetColumns'], message: 'BB refinement cannot name target columns.' });
  }
  if (data.analysisMode === 'ct' && (!data.targetColumns || data.targetColumns.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targetColumns'], message: 'A BB-to-CT refinement requires named target columns.' });
  }
});

/** Completed-session supplement branch. `nodeIds` is always required and non-empty. */
const StartSupplementProviderSchema = z.object({
  supplement: SupplementSchema,
}).strict();

/**
 * Fresh-entry model contract for `sm_entry` before the first approval gate: one flat object, not a
 * BB/CT union. Mode discrimination (BB forbids `targetColumns`, CT requires it) stays at the
 * {@link StartExplorationInputSchema} dispatcher (`bb_target_columns_forbidden` /
 * `ct_target_columns_required`); this projection puts no min/max on `targetColumns`.
 */
export const StartExplorationFreshProviderInputSchema = z.object({
  ...StartPatchFields,
  origin: StartOriginSchema,
  analysisMode: z.enum(['bb', 'ct']).describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  classification: ClassificationValueSchema,
  depth: StartDepthSelectionSchema.describe(DEPTH_DESCRIPTION),
  targetColumns: z.array(ColumnIdentifierSchema).optional().describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
}).strict();

/** Gate-refinement model contract selected only while revising a pending proposal. */
export const StartExplorationRefineProviderInputSchema = StartRefineProviderSchema;

/**
 * Completed-session (follow-up) model contract: one flat object admitting an explicit supplement or
 * a fresh re-proposal, never a top-level `anyOf`/`oneOf`. A follow-up naming objects the border
 * refused (e.g. a GUI-hidden schema) cannot be a supplement; the repair is a fresh origin-anchored
 * proposal, so both shapes are carried, and a supplement still admits no other key. The dispatcher
 * ({@link StartExplorationInputSchema}) resolves the shape and a fresh proposal reopens the
 * `confirm_sm_start` gate.
 */
export const StartExplorationCompletedProviderInputSchema = z.object({
  ...StartPatchFields,
  origin: StartOriginSchema.optional(),
  analysisMode: z.enum(['bb', 'ct']).optional().describe(
    ANALYSIS_MODE_DESCRIPTION,
  ),
  classification: ClassificationValueSchema.optional(),
  targetColumns: z.array(ColumnIdentifierSchema).optional().describe(
    TARGET_COLUMNS_PHASE_DESCRIPTION,
  ),
  supplement: SupplementSchema.optional(),
}).strict().superRefine((data, ctx) => {
  const proposalKeys = Object.keys(data).filter(key => key !== 'supplement' && data[key as keyof typeof data] !== undefined);
  if (data.supplement && proposalKeys.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['supplement'],
      message: 'A supplement carries only `supplement`.',
      params: { hint: `Remove ${proposalKeys.map(key => `\`${key}\``).join(', ')}.` },
    });
  }
  if (!data.supplement && !data.origin) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['origin'], message: START_SHAPE_REQUIRED_MESSAGE });
  }
});

/**
 * Canonical all-phase contract of the tool registration.
 * API InstructionPlans replace it with exactly one phase-specific schema before each model call.
 */
export const StartExplorationProviderInputSchema = z.union([
  StartFreshBbProviderSchema,
  StartFreshCtProviderSchema,
  StartRefineProviderSchema,
  StartSupplementProviderSchema,
]);
const ScopeOriginSchema = z.string().min(1).describe('Canonical object ID at the center of the requested lineage scope.');
const ScopeIncludeDdlSchema = z.boolean().optional().describe('Whether to include SQL bodies for nodes in the returned scope. Omit to attach them when they fit the discovery budget; over it the reply carries `ddl_withheld`. `true` requires them (refused over budget); `false` excludes them.');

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
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['depth'], message: 'Use either depth or the asymmetric depth fields, not both.' });
    }
    if (!symmetric && !asymmetric && (input.upstream_depth !== undefined || input.downstream_depth !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['upstream_depth'], message: 'Provide both upstream_depth and downstream_depth.' });
    }
  } else if (input.upstream_depth !== undefined || input.downstream_depth !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['direction'], message: 'Asymmetric depths are valid only for bidirectional scope retrieval.' });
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

/** The escape letter and the name of the C0 control characters a JSON escape (`\b`, `\t`, `\f`, `\r`) decodes to. */
const CONTROL_ESCAPES: Readonly<Record<string, readonly [letter: string, name: string]>> = {
  '\b': ['b', 'BACKSPACE'], '\t': ['t', 'TAB'], '\f': ['f', 'FORM FEED'], '\r': ['r', 'CARRIAGE RETURN'],
};

/**
 * Names the invisible offender by the visible characters right after it (within the quoted window): the
 * JSON-escaped window shows a TAB as `\t`, which reads like the text the model meant. RFC 8259 section 7
 * forbids an unescaped control character inside a JSON string, so a decoded BACKSPACE, TAB, FORM FEED or CR
 * of a tool argument can only come from its escape; the reason says so, and nothing about intent.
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
 * The control-character check of a model-written string: a C0 control character outside `allowed`, such as
 * the TAB a single JSON backslash makes of `\text`, rejects the field and stops its further checks,
 * not the checks of the object around it.
 * With `accepted` (a short id) each offender is located by the text around it in its canonical JSON
 * escape (a TAB shows as `\t` beside a correctly escaped `\\text`), bounded to a window, with the write
 * the check accepts. Without it (a section body, whose lines and columns models cannot count) the reason
 * counts the offenders by character and names the JSON escape each comes from; the hint carries the fix.
 */
function controlCharacterCheck(allowed: string, hint: string, accepted?: (char: string) => readonly string[], code?: string) {
  return (text: string, ctx: z.RefinementCtx) => {
    const chars = [...text];
    const offenders = chars.flatMap((char, index) => (char < ' ' && !allowed.includes(char) ? [index] : []));
    if (offenders.length === 0) return;
    const hexOf = (char: string) => `U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    const counts = new Map<string, number>();
    for (const index of offenders) counts.set(chars[index], (counts.get(chars[index]) ?? 0) + 1);
    const named = accepted
      // Every offender, as sent and as accepted: the same window with the character written the way the check accepts.
      ? offenders.map(index => {
        const write = accepted(chars[index]);
        const fixed = [...chars.slice(0, index), ...write, ...chars.slice(index + 1)];
        return `${hexOf(chars[index])} in ${quotedWindow(chars, index)} at character ${index + 1} of ${chars.length}${directlyBefore(chars, index)} -> ${quotedWindow(fixed, Math.max(0, index + write.length - 1))}`;
      })
      : [...counts].map(([char, count]) => {
        const escape = CONTROL_ESCAPES[char];
        return escape ? `${count} ${escape[1]} (from "\\${escape[0]}" in your JSON text)` : `${count} ${hexOf(char)}`;
      });
    // Pushed without `continue`: the string's later checks stop (implicit abort) while the object-level
    // checks still run, so one rejection names every fault. `addIssue` always sets `continue`, and an
    // explicit `false` skips even the checks that opt in to run after a fault (`superRefineAll`).
    ctx.issues.push({
      code: 'custom',
      input: text,
      message: `contains control character${offenders.length > 1 ? 's' : ''}${accepted ? ' ' : ': '}${named.join('; ')}.`,
      params: { hint, ...(code ? { code } : {}) },
    });
  };
}

/**
 * One report text body: a `submit_findings` section field and a `present_result` section text,
 * intro or closing. LF is its only allowed C0 control character.
 */
const SectionBodySchema = z.string().superRefine(controlCharacterCheck(
  '\n',
  'Write each backslash twice (\\text as \\\\text) and indent with spaces.',
  undefined,
  'control_character',
));

/** The section field's own statement of that check, so the first reply meets the constraint the recipe's LaTeX runs into. */
const sectionBody = (recipe: string) => SectionBodySchema.optional()
  .describe(`Pre-formatted section body for the \`${recipe}\` recipe. In JSON, write each backslash twice and indent with spaces; line breaks are the only control characters.`);

/** One `column_flow` node id: no C0 control character, which no node id holds. */
const ColumnNodeIdSchema = z.string().superRefine(controlCharacterCheck('', 'A node id holds no control characters: send it exactly as served.', () => []));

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
 * Applicability prefix for `badge_label`, which only a kept verdict carries. Without it the model
 * omits the optional badge.
 */
const KEPT_VERDICT_ONLY = 'Only with analyze or passthrough: ';

/**
 * Single source for the `prune_neighbors` field describe text, shared by the strict per-mode
 * schemas and the permissive provider union so the two cannot drift.
 */
const PRUNE_NEIGHBORS_DESCRIPTION =
  'Name each `can_prune: true` neighbor this node\'s SQL shows is off the path. A named neighbor is removed, with whatever only it leads to, once every branch that reaches it also prunes it. '
  + 'An open neighbor named nowhere here is kept and visited. '
  + 'The focus stays on the graph, including when every neighbor is named (a dead end). A neighbor named here gets no questions entry.';

/** Single source for the neighbor id describe text of `prune_neighbors[].id` and `questions[].nodeId`. */
const NEIGHBOR_ID_DESCRIPTION = 'A neighbor id from `<hop_context>`.';

/** One `prune_neighbors[]` entry: the neighbour and why this node's SQL shows it is off-answer. */
export const PruneNeighborSchema = z.object({
  id: z.string().min(1).describe(NEIGHBOR_ID_DESCRIPTION),
  reason: z.string().min(1).describe('What in this node\'s SQL shows the neighbor is off the answer.'),
}).strict();

/** Single source of the `questions` describe text; CT adds the column-continuation clause, BB has none. */
const questionsDescription = (clause: string): string =>
  `A question is optional. Ask an open neighbor (neither \`already_visited\` nor \`already_removed\`) only what its SQL must answer${clause}. `
  + 'An out-of-scope neighbor you ask is a follow-up after the answer. No question to a pruned neighbor.';
const QUESTIONS_DESCRIPTION = questionsDescription('');
const CT_QUESTIONS_DESCRIPTION = questionsDescription(' beyond the column continuation');

/** One `questions[]` entry, attached to that neighbour's queued hop. */
const NeighborQuestionSchema = z.object({
  nodeId: z.string().min(1).describe(NEIGHBOR_ID_DESCRIPTION),
  question: z.string().min(1).describe('Name the neighbor and what to establish there.'),
}).strict();

const CtNeighborQuestionSchema = NeighborQuestionSchema.extend({
  caller_context: z.object({ node: z.string().min(1), col: z.string().min(1) }).strict().optional().describe('For a column-trace function investigation, declare the real current caller output whose contribution its supplied SQL must establish. The caller SQL is supplied at the function hop to bind actual arguments; this declaration creates no column edge or function column.'),
}).strict();

/** Hard cap on `badge_label`, a schema bound. */
const SUBMIT_FINDINGS_BADGE_LABEL_MAX = 50;

/**
 * Single source for the `badge_label` describe text, shared by the strict per-mode
 * `submit_findings` schemas and the permissive provider union so the two never restate the
 * same fact with different wording. The soft target (a 2-4 word label) lives here and nowhere
 * else: `badge_label` is a per-hop tool field, not template-governed content.
 */
const BADGE_LABEL_DESCRIPTION = KEPT_VERDICT_ONLY + '2-4 word label for this node.';

/** Hard cap on `column_flow[].upstream_columns[].note`, a schema bound. */
const COLUMN_FLOW_NOTE_MAX = 200;

const ColumnRefSchema = z.object({
  node: ColumnNodeIdSchema,
  col: z.string(),
  transforms: z.array(ColumnTransformClassSchema).optional().describe(
    'Classify this source column’s own role for out_col, end to end; omit when SQL does not determine it. ' +
    'pass_through: out_col takes this column’s value unchanged. compute: input of the expression that yields out_col, including a CASE condition operand. aggregate: argument of the aggregate that yields out_col. ' +
    'combine: join, grouping, partition or ordering key. filter: predicate ' +
    'selecting contributing rows. Grouping, partition and ordering keys are not aggregate value inputs; ' +
    'display-only sorting contributes no role. ' +
    'A column that is no input of the expression or aggregate that yields out_col takes only combine or filter, even when an expression or aggregate changes it first.',
  ),
  note: z.string().max(COLUMN_FLOW_NOTE_MAX).optional().describe(
    'The deciding expression, at most ~12 words.',
  ),
}).strict();

const ColumnFlowWritesToObject = z.object({
  node: ColumnNodeIdSchema,
  col: z.string(),
}).strict();

/** One closed `column_flow` entry; provider projection and runtime parsing reject surplus keys. */
const OUT_COL_DESCRIPTION = 'Output column resolved from this hop\'s column task; for a procedure, the column it writes to writes_to.';

const ColumnFlowEntrySchema = z.object({
  out_col: z.string().describe(OUT_COL_DESCRIPTION),
  writes_to: ColumnFlowWritesToObject.nullish().describe('Actual destination object and column for this procedure\'s output, as declared by its SQL; null when it writes no table or only a table outside the approved scope.'),
  returns_to: ColumnFlowWritesToObject.optional().describe('Real caller output supplied in caller_output_targets for this scalar-return task; never a table write.'),
  upstream_columns: z.array(ColumnRefSchema).describe(
    'List each source column that determines out_col, of two kinds. ' +
    'Direct: its value flows into out_col (operands of its expression, an aggregate’s argument, each set-operation branch’s column at that position, caller-bound value inputs). ' +
    'Indirect: it only joins, filters, groups, partitions or orders rows; list it with transforms combine or filter. ' +
    'Exclude the entry’s own writes_to column and unused expressions. Resolve parameters and computed aliases to their source columns. ' +
    '[] only when out_col has no in-scope source: no column computes it, or its source lies outside the approved scope.',
  ),
}).strict();


/**
 * `verdict` field for `submit_findings`: one definition set for BB, CT and the provider union.
 *
 * @remarks
 * CT is BB plus columns, so the verdict words mean the same in both modes. The focus is never
 * removed: a neighbor off the path is named in `prune_neighbors`.
 */
const HopVerdictSchema = z.enum(['analyze', 'passthrough']).describe(
  'analyze: transforms data on the answer path (a calculation, condition, filter, join or status change). '
  + 'passthrough: on the path, handing values on unchanged (a stored table, SELECT *, a synonym). '
  + 'The focus stays.',
);

const COLUMN_FLOW_DESCRIPTION = 'One entry per output column a tracked column reaches at this node: a copy and a calculation from one input are two entries, each listing only its in-scope sources and leaving out-of-scope operands unlisted; [] when none. `upstream_columns` names what each neighbor carries.';

const ColumnFlowSchema = z.array(ColumnFlowEntrySchema).describe(COLUMN_FLOW_DESCRIPTION);

/** Single source of the `summary` describe text, shared by per-mode schemas and the union. */
const SUMMARY_DESCRIPTION =
  'One sentence, readable without this hop: what this node does to the data and what it hands to which node.';

/**
 * Shared `submit_findings` fields across BB and CT, one flat object. Flat by design: a top-level
 * `anyOf` defeats constrained decoding, so the verdict-dependent shape is stated in the describes
 * and enforced by {@link refineSubmitFindingsShape} at parse.
 */
const HopFindingBaseSchema = z.object({
  focus_node_id: z.string().describe('`focus_node.id` from `<hop_context>`.'),
  verdict: HopVerdictSchema,
  summary: z.string().optional().describe(SUMMARY_DESCRIPTION),
  badge_label: z.string().max(SUBMIT_FINDINGS_BADGE_LABEL_MAX).min(1)
    .refine(value => value.trim().length > 0, 'badge_label must contain non-whitespace text')
    .optional()
    .describe(BADGE_LABEL_DESCRIPTION),
  prune_neighbors: z.array(PruneNeighborSchema).max(MAX_ID_LIST_LENGTH).optional().describe(PRUNE_NEIGHBORS_DESCRIPTION),
  questions: z.array(NeighborQuestionSchema).max(MAX_ID_LIST_LENGTH).optional().describe(QUESTIONS_DESCRIPTION),
  // Declared last: a model emits arguments in schema order, so the long prose closes the object.
  ...SECTION_FIELDS,
}).strict();

const { summary, badge_label, prune_neighbors } = HopFindingBaseSchema.shape;

/**
 * CT form: the BB form plus `column_flow` (served-required — always in the served `required` list,
 * `[]` allowed for a verdict that needs no entries), declared right after `verdict`, ahead of
 * `summary` and the section fields, so the short required structured field is emitted before the
 * long capture prose: a model emits arguments in schema order, and a required field placed after
 * several thousand characters of section text tends to drop on the longest `analyze` generations.
 */
const HopFindingCtBaseSchema = HopFindingBaseSchema
  .omit({ business_section: true, technical_section: true, summary: true, badge_label: true, prune_neighbors: true, questions: true })
  .extend({
    column_flow: ColumnFlowSchema,
    summary,
    badge_label,
    prune_neighbors,
    questions: z.array(CtNeighborQuestionSchema).max(MAX_ID_LIST_LENGTH).optional().describe(CT_QUESTIONS_DESCRIPTION),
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
 * Enforces the fresh kept shape of one flat `submit_findings` payload. A kept verdict carries
 * `summary` and its section field(s) (and, in CT, `column_flow`). `summary` may be empty only when a held draft holds
 * one (`summaryRequired` unset); the engine keeps the held summary. The `summary` check is
 * independent of the verdict, which a held retry omits. A fresh submission names each
 * kept section field it leaves unsent or blank (unlocked, only when it sends none); a wrong-typed
 * field is its own type fault. An invalid or missing `verdict` is reported once by its own enum
 * issue and skips the section checks. Each fault is one issue on its own path.
 */
function refineSubmitFindingsShape(value: FlatSubmitFindings, ctx: z.RefinementCtx, fresh: boolean, classification?: ClassificationValue, summaryRequired = fresh): void {
  if (typeof value !== 'object' || value === null) return;
  const verdictSent = HopVerdictSchema.safeParse(value.verdict).success;
  if (verdictSent) {
    const kept = (classification ? CLASSIFICATION_KEPT_ANGLES[classification] : CLASSIFICATION_KEPT_ANGLES.both).map(sectionField);
    const unsent = kept.filter(field => value[field] === undefined || (typeof value[field] === 'string' && value[field].trim() === ''));
    if (fresh && (classification || unsent.length === kept.length)) {
      for (const field of unsent) {
        ctx.addIssue({ code: 'custom', path: [field], message: `required with verdict ${value.verdict}.`, params: { hint: `Send ${field}.` } });
      }
    }
  }
  if (summaryRequired && (value.summary === undefined || (typeof value.summary === 'string' && value.summary.trim() === ''))) {
    ctx.addIssue({
      code: 'custom',
      path: ['summary'],
      message: `required${verdictSent ? ` with verdict ${value.verdict}` : ''}.`,
      params: { hint: 'Send summary: one sentence on what this node does to the data and hands on.' },
    });
  }
}

/**
 * Converts a validated flat `submit_findings` payload to the {@link HopFinding} union the engine
 * consumes. Called once, by `executeSubmitFindings`, after the handler admitted the payload against
 * {@link submitFindingsSchemaForMode}; never inside the schema, so its output type stays equal to
 * its input type.
 *
 * @param value - A payload {@link refineSubmitFindingsShape} accepted.
 */
export function toHopFinding(value: FlatSubmitFindings): HopFindingKept {
  const kept: HopFindingKept = {
    focus_node_id: value.focus_node_id,
    verdict: value.verdict,
    sections: extractRawSectionAngles(value),
    summary: value.summary ?? '',
  };
  if (value.badge_label !== undefined) kept.badge_label = value.badge_label;
  if (value.prune_neighbors !== undefined) kept.prune_neighbors = value.prune_neighbors;
  if (value.questions !== undefined) kept.questions = value.questions;
  if (value.column_flow !== undefined) kept.column_flow = value.column_flow;
  return kept;
}

/**
 * Applies the verdict-shape check to one flat per-mode object. A pure validator: it returns the
 * same flat shape unconverted (`z.output` equals `z.input`, one string field per angle), so
 * re-parsing a validated payload is a no-op. {@link toHopFinding} is the separate conversion step.
 * `summary` is required, served and checked, unless a held draft holds one. With a held draft
 * (`heldFailed` set) only the fields it failed are served as required; the engine restores the rest.
 */
function finalizeSubmitFindingsSchema(
  schema: typeof HopFindingBaseSchema | typeof HopFindingCtBaseSchema,
  fresh: boolean,
  classification?: ClassificationValue,
  heldFailed: readonly string[] | null = null,
): z.ZodType<FlatSubmitFindings> {
  const summaryRequired = fresh || heldFailed === null || heldFailed.includes('summary');
  const fields = Object.keys(schema.shape);
  const failed = heldFailed?.filter(field => fields.includes(field)) ?? null;
  const source = failed
    ? schema.extend(Object.fromEntries(fields.map(field => {
      const shape = schema.shape[field as keyof typeof schema.shape];
      if (!failed.includes(field)) return [field, shape.optional()];
      // The describe text sits on the outer optional; unwrapping keeps it on the required field.
      const required = shape instanceof z.ZodOptional ? shape.unwrap() : shape;
      return [field, shape.description ? required.describe(shape.description) : required];
    }))).strict()
    : schema;
  const validated = source
    .check(superRefineAll((value, ctx) => refineSubmitFindingsShape(value as FlatSubmitFindings, ctx, fresh, classification, summaryRequired))) as z.ZodType<FlatSubmitFindings>;
  if (failed) return validated.meta({ required: failed });
  const required = Object.entries(schema.shape)
    .filter(([, field]) => !field.isOptional())
    .map(([key]) => key);
  const sections = fresh && classification ? CLASSIFICATION_KEPT_ANGLES[classification].map(sectionField) : [];
  return validated.meta({ required: [...required, 'summary', ...sections] });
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
 * Memoized narrowed `submit_findings` schemas per (mode, classification), via
 * {@link submitFindingsSchemaForMode}.
 */
const submitFindingsSchemaCache = new Map<string, z.ZodType<FlatSubmitFindings>>();

/**
 * Per-hop column facts that narrow the served CT `column_flow` entry. `outCols` is the hop's
 * tracked columns when the validator accepts nothing else as `out_col` (an upstream trace), `[]`
 * when no tracked local output is eligible, `null` when any focus column is accepted. `writesTo` is
 * true only for a procedure focus, the one node that writes a column elsewhere.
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
   * The {@link columnSourceNodeIds} outside the approved scope: never served as a `node` value;
   * admitted by the parse so the scope check refuses them as `column_out_of_scope`.
   */
  readonly outOfScopeNodeIds?: readonly string[];
  /** A procedure focus's in-scope write targets: an empty list serves only the `writes_to: null`
   * exit. The ids are not served as a node enum. */
  readonly writesToNodeIds?: readonly string[];
}

/**
 * Advertises the `offered` ids as the served `node` enum while the parse admits every
 * metadata-eligible contributor (`sources`), so a source outside the approved scope reaches its own
 * scope refusal and a columnless function is refused here. Another spelling of an id is
 * canonicalized before the parse ({@link canonicalizeColumnFlowIds}), never admitted by it.
 */
function columnSourceNodeSchema(sources: readonly string[], offered: readonly string[]) {
  const admitted = new Set(sources);
  const node = ColumnNodeIdSchema.refine(
    value => admitted.has(value),
    { message: 'This node must name a served column-carrying source; a scalar function without stored columns is named in questions, not as a column source.' },
  );
  return offered.length ? node.meta({ enum: [...offered] }) : node;
}

/**
 * Projects {@link ColumnFlowSchema} onto one hop: `out_col` as the tracked-column enum, `writes_to`
 * for procedures. The `upstream_columns[].node` enum serves only the ids the approved-scope check
 * admits; with none, the field serves only its exit (`upstream_columns: []`). `writes_to` serves the
 * base object-or-null shape, or only its exit (`writes_to: null`) when no written object is in
 * scope. The parse still admits every metadata source and write target, so the scope check states
 * its own refusal.
 */
function columnFlowSchemaForHop(hop: SubmitFindingsHopColumns) {
  const [first, ...rest] = hop.outCols ?? [];
  const outCol = first === undefined
    ? ColumnFlowEntrySchema.shape.out_col
    : z.enum([first, ...rest]).describe(OUT_COL_DESCRIPTION);
  const sources = hop.columnSourceNodeIds;
  const offered = sources?.filter(id => !hop.outOfScopeNodeIds?.includes(id)) ?? [];
  const sourceRefs = sources && z.array(ColumnRefSchema.extend({ node: columnSourceNodeSchema(sources, offered) }).strict());
  const upstreamColumns = sourceRefs
    ? (offered.length ? sourceRefs : sourceRefs.meta({ maxItems: 0 })).describe(ColumnFlowEntrySchema.shape.upstream_columns.description ?? '')
    : ColumnFlowEntrySchema.shape.upstream_columns;
  const writeTargets = hop.writesToNodeIds;
  const anyWrite = ColumnFlowEntrySchema.shape.writes_to.unwrap();
  // No served node enum: nested in the null anyOf it induced bare-object column_flow on small
  // local models; the scope check refuses an out-of-scope destination on its own.
  const writesTo = writeTargets?.length === 0 ? anyWrite.meta({ anyOf: [{ type: 'null' }] }) : anyWrite;
  const shape = {
    out_col: outCol,
    upstream_columns: upstreamColumns,
    writes_to: writesTo.describe(ColumnFlowEntrySchema.shape.writes_to.description ?? ''),
  };
  if (hop.returnTargets?.length) {
    const destinations = hop.returnTargets.map(target => z.object({
      out_col: z.literal(target.col),
      returns_to: z.object({ node: z.literal(target.node), col: z.literal(target.col) }).strict(),
      upstream_columns: shape.upstream_columns,
    }).strict());
    const entry = destinations.length === 1 ? destinations[0]! : z.union(destinations as [typeof destinations[number], typeof destinations[number], ...Array<typeof destinations[number]>]);
    return z.array(entry).describe('One entry per qualified caller_output_target; returns_to is required. Read the supplied caller SQL and function body to identify real contributors; [] upstream only when the target terminates locally.');
  }
  const entry = (hop.writesTo
    ? z.object(shape)
    : z.object({ out_col: shape.out_col, upstream_columns: shape.upstream_columns })
  ).strict();
  const flow = z.array(entry).describe(COLUMN_FLOW_DESCRIPTION);
  return hop.outCols?.length === 0 ? flow.max(0) : flow;
}

/** The `column_flow` field a hop serves, for checking that field or one entry on its own. */
export function hopColumnFlowSchema(hop?: SubmitFindingsHopColumns) {
  return hop ? columnFlowSchemaForHop(hop) : ColumnFlowSchema;
}

/**
 * The `questions[]` item a hop serves: BB has no `caller_context`; a CT hop that names its
 * function neighbours serves `caller_context` for those ids only.
 */
export function hopQuestionSchema(mode: 'bb' | 'ct', hop?: SubmitFindingsHopColumns) {
  if (mode !== 'ct') return NeighborQuestionSchema;
  if (!hop?.callerContextNodeIds) return CtNeighborQuestionSchema;
  const [first, ...rest] = hop.callerContextNodeIds;
  return first === undefined ? NeighborQuestionSchema : z.union([
    NeighborQuestionSchema,
    CtNeighborQuestionSchema.extend({ nodeId: z.enum([first, ...rest]).describe(NEIGHBOR_ID_DESCRIPTION) }),
  ]);
}

/**
 * Selects the strict, mode-and-classification-locked `submit_findings` schema advertised during an
 * active SM hop. BB returns {@link SubmitFindingsBbInputSchema} (no `column_flow`); CT returns
 * {@link SubmitFindingsCtInputSchema} (`column_flow` always in the served `required` list, `[]`
 * allowed). With `classification`, only its kept section field(s) are served, so a surplus angle
 * fails Zod here as an unknown key instead of being dropped at commit. The host uses this at the
 * last seam before the model sees the tool set, so the contract is the form's shape, not prompt
 * prose. The static catalog and `package.json` manifest keep the permissive union.
 *
 * @param freshSubmission - Refuse a missing kept section field and an empty `summary`; unset so
 *   a held draft or archived angle still validates.
 * @param hop - CT only: the active hop's column facts; narrows `column_flow[].out_col`, offers
 *   `writes_to` for a procedure focus alone and, with column-source metadata, restricts
 *   `upstream_columns[].node` to the hop's column-carrying sources.
 * @param heldFailed - The fields a held draft of this focus failed: a retry must send those and may
 *   omit every other field, which the engine restores. `null` without a held draft.
 * @returns The strict provider schema; a pure validator whose output is the flat, angle-keyed shape
 *   it accepts ({@link toHopFinding} is the caller's separate step).
 */
export function submitFindingsSchemaForMode(
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
  hop?: SubmitFindingsHopColumns,
  heldFailed: readonly string[] | null = null,
): z.ZodType<FlatSubmitFindings> {
  const hopKey = mode === 'ct' && hop ? `${hop.writesTo}:${JSON.stringify(hop.outCols)}:${JSON.stringify(hop.returnTargets ?? [])}:${JSON.stringify(hop.callerContextNodeIds ?? null)}:${JSON.stringify(hop.columnSourceNodeIds ?? null)}:${JSON.stringify(hop.outOfScopeNodeIds ?? null)}:${JSON.stringify(hop.writesToNodeIds ?? null)}` : '';
  if (!classification && !hopKey && freshSubmission) {
    return mode === 'ct' ? SubmitFindingsCtInputSchema : SubmitFindingsBbInputSchema;
  }
  const cacheKey = `${mode}:${classification ?? ''}:${freshSubmission}:${JSON.stringify(heldFailed)}:${hopKey}`;
  const cached = submitFindingsSchemaCache.get(cacheKey);
  if (cached) return cached;
  let narrowed = (mode === 'ct' ? HopFindingCtBaseSchema : HopFindingBaseSchema) as typeof HopFindingCtBaseSchema;
  if (hopKey && hop) narrowed = narrowed.extend({ column_flow: columnFlowSchemaForHop(hop) }).strict() as typeof HopFindingCtBaseSchema;
  if (mode === 'ct' && hop?.callerContextNodeIds) {
    narrowed = narrowed.extend({ questions: z.array(hopQuestionSchema(mode, hop)).max(MAX_ID_LIST_LENGTH).optional().describe(CT_QUESTIONS_DESCRIPTION) }).strict() as typeof HopFindingCtBaseSchema;
  }
  if (classification) {
    const dropped = CLASSIFICATION_KEPT_ANGLES.both.filter(angle => !CLASSIFICATION_KEPT_ANGLES[classification].includes(angle));
    const mask: Partial<Record<keyof typeof SECTION_FIELDS, true>> = Object.fromEntries(dropped.map(angle => [sectionField(angle), true]));
    narrowed = narrowed.omit(mask) as unknown as typeof HopFindingCtBaseSchema;
  }
  const schema = finalizeSubmitFindingsSchema(narrowed, freshSubmission, classification, heldFailed);
  submitFindingsSchemaCache.set(cacheKey, schema);
  return schema;
}

/**
 * Validates the engine's internal finding representation against the current hop contract.
 * Shares field schemas and verdict requirements with wire admission while retaining section arrays.
 * No normalization, held-content merge or engine mutation occurs here.
 */
function internalKeptFindingSchema(
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
  hop?: SubmitFindingsHopColumns,
  requireColumnFlow = true,
) {
  const base = mode === 'ct' ? HopFindingCtBaseSchema : HopFindingBaseSchema;
  const angles = classification ? CLASSIFICATION_KEPT_ANGLES[classification] : CLASSIFICATION_KEPT_ANGLES.both;
  const section = z.object({ angle: z.enum(angles), text: z.string() }).strict();
  const flow = hopColumnFlowSchema(hop);
  return base.omit({ business_section: true, technical_section: true }).extend({
    verdict: z.enum(['analyze', 'passthrough']),
    summary: HopFindingBaseSchema.shape.summary.unwrap(),
    sections: z.array(section),
    ...(mode === 'ct' ? { column_flow: requireColumnFlow ? flow : flow.optional() } : {}),
  }).strict().superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.sections.forEach((entry, index) => {
      if (seen.has(entry.angle)) ctx.addIssue({ code: 'custom', path: ['sections', index, 'angle'], message: 'Each capture angle occurs once.' });
      seen.add(entry.angle);
    });
    refineSubmitFindingsShape({ ...value, ...Object.fromEntries(value.sections.map(entry => [sectionField(entry.angle), entry.text])) } as FlatSubmitFindings, ctx, freshSubmission, classification);
  });
}

/** Validates restorable held findings with the commit's fields, without resent CT flow. */
export function heldHopFindingSchemaForMode(mode: 'bb' | 'ct'): z.ZodType<HopFindingKept> {
  return internalKeptFindingSchema(mode, undefined, false, undefined, false) as z.ZodType<HopFindingKept>;
}

/** Validates a typed finding before held merge or mutation, with the wire fields and verdicts. */
export function validateHopSubmissionShape(
  input: unknown,
  mode: 'bb' | 'ct',
  classification?: ClassificationValue,
  freshSubmission = false,
  hop?: SubmitFindingsHopColumns,
): { readonly ok: true; readonly data: HopSubmission } | { readonly ok: false; readonly error: ToolRejection } {
  const schema = internalKeptFindingSchema(mode, classification, freshSubmission, hop);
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
  return ['focus_node_id', 'verdict', ...held.fields, ...(held.summary ? ['summary'] : []), ...held.sections.map(sectionField)]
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
  ids: z.array(z.string().min(1)).min(1).describe('Neighbor ids, not the focus.'),
}).strict();

/** `lineage_get_context` takes no input. */
export const GetContextInputSchema = z.object({}).strict();

/**
 * Optional page cursor: the previous result's `next_cursor`, echoed unchanged for the next page.
 */
const CursorSchema = z.string().regex(/^\d+$/, 'cursor must be the next_cursor value of the previous result, unchanged')
  .describe('Page cursor: the next_cursor of the previous result, sent unchanged to read the next page of the same list. Omit for the first page.');

/**
 * `lineage_get_screen_state` input: no field returns the screen card; `ids`/`filter` recalls the
 * run.
 */
export const GetScreenStateInputSchema = z.object({
  ids: z.array(z.string()).min(1).max(SCREEN_STATE_MAX_IDS).optional()
    .describe('Canonical object ids to recall, taken from the screen card\'s ai_run.analyzed_ids or node_ids.'),
  filter: z.enum(['pruned', 'open_leads', 'stale']).optional()
    .describe('Class of the stored run to list.'),
  cursor: CursorSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.ids && value.filter) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['filter'], message: 'Send either ids or filter, never both. Drop one of the two and call lineage_get_screen_state again.' });
  }
});

/** `lineage_search_objects` input. */
export const SearchObjectsInputSchema = z.object({
  query: z.string().describe('In substring mode: any part of an object or column name, without a schema prefix like \'[dbo].\'. In regex mode: the pattern, used verbatim. May be empty ONLY together with schemas[] to list everything in those schemas.'),
  types: z.array(z.enum(['table', 'view', 'procedure', 'function', 'external'])).optional().describe('Object-type filter.'),
  schemas: z.array(z.string()).optional().describe('Schema-name filter.'),
  mode: z.enum(['substring', 'regex']).optional().describe('"substring" (default) or "regex" (case-insensitive, matched against name and schema.name).'),
  cursor: CursorSchema.optional(),
}).strict();

/** `lineage_get_object_detail` input. */
export const GetObjectDetailInputSchema = z.object({
  id: z.string().describe('Canonical object ID returned by a lineage search or scope tool.'),
  cursor: CursorSchema.optional(),
}).strict();

/** `lineage_detect_graph_patterns` input. */
export const DetectGraphPatternsInputSchema = z.object({
  type: z.enum(['hubs', 'islands', 'orphans', 'longest-path', 'cycles', 'external-refs']).describe('Structural graph pattern to detect.'),
  min_degree: z.number().optional().describe('Minimum node degree for hub detection.'),
  max_size: z.number().optional().describe('Maximum number of pattern results to return.'),
}).strict();

/** `lineage_search_ddl` input. */
export const SearchDdlInputSchema = z.object({
  query: z.string().describe('Regular expression against SQL body text; case-insensitive; `^` and `$` match per line.'),
  types: z.array(z.enum(['view', 'procedure', 'function'])).optional().describe('Optional body-type filter; omit to search all three.'),
}).strict();

/** Hard cap on `name` (graph node label); its soft target is the field's own description. */
const PRESENT_RESULT_NAME_MAX = 90;
/** Hard cap on `title` (report heading); its soft target is the `title` output template. */
const PRESENT_RESULT_TITLE_MAX = 120;
/**
 * Hard cap on a `sections[].label`. The label's shape is owned by the field's own `.describe()`,
 * which states its role and deliberately no character target.
 */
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

/** Refinement for a `sections` list: each final label maps to one section text; `hint` repairs. */
function rejectDuplicateSectionLabels(hint: string) {
  return (sections: ReadonlyArray<{ label: string }>, ctx: z.core.$RefinementCtx): void => {
    if (!Array.isArray(sections)) return;
    const seen = new Set<string>();
    for (const [index, section] of sections.entries()) {
      const label = typeof section === 'object' && section !== null ? (section as { label?: unknown }).label : undefined;
      if (typeof label !== 'string') continue;
      const key = normalizePresentSectionLabel(label);
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'label'],
          message: `Duplicate section label "${label}" — each final label must map to exactly one section text`,
          params: { hint },
        });
      } else {
        seen.add(key);
      }
    }
  };
}
/** A non-empty `sections` list with unique labels; a duplicate is rejected with `hint`. */
function sectionListWithHint<T extends z.ZodType<{ label: string }>>(item: T, hint: string) {
  return z.array(item).min(1).check(superRefineAll(rejectDuplicateSectionLabels(hint)));
}
/** The `sections` list of every `present_result` stage: the one bound they share. */
function sectionList<T extends z.ZodType<{ label: string }>>(item: T) {
  return sectionListWithHint(item, 'Send one entry per section label. To correct a held section, resend its label with corrected content and omit remove; use remove: true only to delete that section.');
}

/** The merged held-draft `sections` field, held to the same bound as the served section arrays. */
export const MergedSectionsSchema = z.object({ sections: sectionList(z.looseObject({ label: z.string() })) });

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
const NodeIdSchema = z.string()
  .trim()
  .min(1, 'Node ID must not be blank.');

/**
 * One below-node caption. Its keys share nothing with a `sections[]` item's
 * `{label, node_ids, text}`, so `.strict()` names the offending keys when the two are conflated.
 */
const NoteSchema = z.object({
  node_id: NodeIdSchema.describe('Node ID the caption sits below.'),
  caption: z.string().trim().min(1, 'Note is missing its caption').describe('One-sentence caption, grounded in the evidence supplied for this stage.'),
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
    const captionByNode = new Map<string, string>();
    for (const [index, note] of notes.entries()) {
      const first = captionByNode.get(note.node_id);
      if (first === undefined) captionByNode.set(note.node_id, note.caption);
      else if (first !== note.caption) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'caption'],
          message: `notes gives "${note.node_id}" more than one caption — send one caption per node id.`,
        });
      }
    }
  });
}
const NotesModelSchema = notesList(NoteSchema).describe('Below-node captions, one per node.');

/** Schema for a visual highlight group, grouping nodes by a shared role or status. */
const HighlightGroupSchema = z.object({
  label: z.string().trim().min(1, 'Group label is required').max(PRESENT_RESULT_HIGHLIGHT_LABEL_MAX, overLength(PRESENT_RESULT_HIGHLIGHT_LABEL_MAX)).describe('Short legend label describing the shared graph role or status; length target: see the `highlights` output template.'),
  color: HighlightSchemeSchema.describe('Flow role or status. `source`: the deepest origins whose data feeds the answer. `target`: where the data lands — the queried object in an upstream trace. `transform`: nodes that create or change the answer\'s values. `good` / `warn` / `fail`: diagnostic status. One scheme per result.'),
  node_ids: z.array(NodeIdSchema).describe('Node IDs that share this graph role or status.'),
}).strict();

/** One report section: a label (heading and graph badge), the nodes it explains, its detail. */
const PresentResultSectionSchema = z.object({
  label: z.string().max(PRESENT_RESULT_SECTION_LABEL_MAX, overLength(PRESENT_RESULT_SECTION_LABEL_MAX)).trim().min(1, 'Section label is required — provide a short final label for this detail section').describe('What the section\'s nodes share, as heading and badge (30 chars). No object names.'),
  node_ids: z.array(NodeIdSchema).describe('Nodes this section documents; put each node in one section. Empty array when it documents none.'),
  text: SectionBodySchema.trim().min(1, 'Section is missing text — every final section label requires one detail body').describe('Required detail body for this section label.'),
}, {
  error: (issue) => issue.code === 'unrecognized_keys'
    ? 'A section holds only label, node_ids and text. Below-node captions go in the top-level notes array as {node_id, caption} objects, never inside a section.'
    : undefined,
}).strict();

/**
 * One section of a held repair draft: `node_ids` and `text` may each be omitted to keep the held
 * value under that label, so a repair that adds one node id never retypes a body the model cannot
 * see (the held-draft view shows labels and node ids only).
 */
const PresentResultSectionDeletionSchema = z.object({
  label: PresentResultSectionSchema.shape.label,
  remove: z.literal(true).describe('true drops the section under this label; omit replacement content.'),
}).strict();
const PresentResultSectionPatchSchema = z.union([
  PresentResultSectionSchema.extend({
    node_ids: PresentResultSectionSchema.shape.node_ids.optional(),
    text: PresentResultSectionSchema.shape.text.optional().describe('Detail body for this section label. Required when the label is not a held label; omit to keep a held label\'s text.'),
  }),
  PresentResultSectionDeletionSchema,
]);

const PRESENT_RESULT_SECTIONS_DESCRIPTION =
  'Required final report sections, at least one. Every node analysed and captured this turn '
  + '(anything with a detail slot) is linked into a section\'s node_ids, as that field describes — '
  + 'an analysed node absent from every section fails validation.';

/** Schema defining the shape of the final generated presentation result. */
export const PresentResultModelSchema = z.object({
  name: z.string().max(PRESENT_RESULT_NAME_MAX, overLength(PRESENT_RESULT_NAME_MAX)).trim().min(1, 'name is required').describe('Short name for the generated lineage view — aim for ~60 chars.'),
  summary: z.string().trim().min(1, 'summary is required — one-line graph purpose (~120 chars)').describe('One-line summary shown with the generated view.'),
  title: z.string().max(PRESENT_RESULT_TITLE_MAX, overLength(PRESENT_RESULT_TITLE_MAX)).optional().describe('Optional report heading.'),
  intro: SectionBodySchema.optional().describe('Optional grounded introduction to the final report.'),
  closing: SectionBodySchema.optional().describe('Closing synthesis. Length is never a rejection axis.'),
  prune_node_ids: z.array(NodeIdSchema).optional().describe('ONLY permitted during Completed Phase follow-ups. Strictly forbidden during the initial Synthesis Phase.'),
  add_node_ids: z.array(NodeIdSchema).optional().describe('ONLY permitted during Completed Phase follow-ups. Strictly forbidden during the initial Synthesis Phase.'),
  layout_direction: z.enum(['LR', 'TB']).optional().describe('Graph layout: left-to-right or top-to-bottom.'),
  highlight_groups: z.array(HighlightGroupSchema).min(1).describe(
    'REQUIRED, at least 1 group. For zero-trace or single-node results, use color "target" on the origin/result node.'
  ),
  sections: sectionList(PresentResultSectionSchema).describe(PRESENT_RESULT_SECTIONS_DESCRIPTION),
  notes: NotesModelSchema.optional(),
  is_update: z.boolean().optional().describe('True only when updating an existing presentation.'),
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

export const CreateGraphPreviewInputSchema = PresentResultModelSchema.pick({
  name: true, summary: true, layout_direction: true,
}).partial({ summary: true }).extend({
  ids: z.array(z.string()).min(1).max(DEFAULT_DISCOVERY_NODE_CAP).describe('Canonical object IDs the preview shows; highlight_groups, sections and notes reference only these.'),
  highlight_groups: z.array(PreviewHighlightGroupSchema).min(1).optional().describe('Color groups: each colors its nodes by role or status.'),
  sections: sectionListWithHint(PreviewSectionSchema, 'Send one entry per section label.').optional()
    .describe('Labelled sections: each label is a numbered badge on its nodes and a heading in the preview summary window.'),
  notes: notesList(PreviewNoteSchema).optional().describe('Below-node captions, one per node.'),
}).strict();

export type CreateGraphPreviewInput = z.infer<typeof CreateGraphPreviewInputSchema>;

/**
 * One section of a report that is already committed: `text` and `node_ids` may each be omitted to
 * keep the committed body or links under that label.
 */
const PresentResultRetainedSectionSchema = z.union([
  PresentResultSectionSchema.extend({
    node_ids: z.array(NodeIdSchema).optional().describe('Nodes this section documents; put each node in one section. Omit to keep the committed links for this label; an empty array unlinks them.'),
    text: SectionBodySchema.optional().describe('Detail body. Omit to keep the committed text for this label; supply it only to rewrite that section.'),
  }),
  PresentResultSectionDeletionSchema,
]);

/**
 * Projects a `present_result` schema onto a render that amends a committed report. DERIVED by
 * `.extend()` from the caller's stage schema so projection and retaining counterpart cannot drift.
 * The dispatcher resolves retention against committed sections before validation, so it still sees
 * a complete array: this relaxes what the model must resend, never what a render must contain.
 *
 * @returns The schema with `sections` optional and each section's `text` and `node_ids` optional.
 */
function withRetainableSections<T extends z.ZodObject<z.ZodRawShape>>(schema: T) {
  return schema.extend({
    sections: sectionList(PresentResultRetainedSectionSchema).optional()
      .describe('Sections to change, keyed by label; unnamed ones are kept.'),
  });
}

/**
 * Selects the model-facing `present_result` schema from the phase and held-draft authorization.
 * Synthesis uses the full new-render contract; either phase projects the strict patch schema while
 * a repairable draft is held. An unrecognized key rejects through `.strict()`, naming key and path.
 * `retainable` is a live session fact: a render amends a committed report only while the run that
 * authored it is still rendering.
 *
 * @param repairFields - Fields a held draft authorizes for repair, when one is held.
 * @param highlightLabelIndexes - Held highlight entries whose labels alone may be replaced.
 * @param sectionTextLeaves - Held section indexes and text leaves that alone may be replaced.
 * @param sectionsHeld - Whether the draft can supply omitted section fields.
 */
export function presentResultSchemaForPhase(
  phase?: string,
  repairFields: readonly PresentResultRepairField[] | null = null,
  retainable = false,
  highlightLabelIndexes?: readonly number[],
  sectionTextLeaves?: readonly { readonly index: number; readonly fields: readonly ('label' | 'text')[] }[],
  sectionsHeld?: boolean,
): z.ZodType {
  const synthesis = phase === 'synthesis';
  if (repairFields) return presentResultRepairPatchSchemaForFields(repairFields, highlightLabelIndexes, sectionTextLeaves, retainable, sectionsHeld, !synthesis);
  const schema = retainable
    ? (synthesis ? PresentResultRetainingSynthesisModelSchema : PresentResultRetainingModelSchema)
    : (synthesis ? PresentResultSynthesisModelSchema : PresentResultModelSchema);
  return schema;
}

/** How a resent `sections` list merges into the held draft is stated once, by the rejection. */
const REPAIR_SECTIONS_DESCRIPTION = 'Sections to add or change, keyed by label.';

/** One note of a held repair draft: a caption to add or replace under its node id, or removal. */
const PresentResultNotePatchSchema = z.union([
  NoteSchema,
  z.object({
    node_id: NoteSchema.shape.node_id,
    remove: z.literal(true).describe('true drops the held note for this node id.'),
  }).strict(),
]);

/**
 * Strict patch schema for repairing a held `present_result` draft, in the stage schema's field
 * order. The held-draft context is the authorization, so `is_update` need not be echoed (the merge
 * keeps the held one). Every field is optional; an omitted key keeps the held value. The graph-edit
 * fields are served only in the stage that serves them ({@link presentResultRepairPatchSchemaForFields}).
 * DERIVED from {@link PresentResultModelSchema} via `.partial()` so a new field cannot drift out of
 * the repair contract. `sections` is re-declared over {@link PresentResultSectionPatchSchema}: a
 * section may omit `text`/`node_ids` to keep held values, while the list keeps the non-empty bound
 * (an empty list is a boundary reject, never a silent no-op merge). The inferred type lives in
 * `presentResult.ts`, its sole consumer.
 */
export const PresentResultAuthorizableRepairSchema = PresentResultModelSchema.partial().extend({
  sections: sectionList(PresentResultSectionPatchSchema).optional().describe(REPAIR_SECTIONS_DESCRIPTION),
  notes: z.array(PresentResultNotePatchSchema).min(1).optional().describe('Notes to add or change, keyed by node_id.'),
  is_update: z.boolean().optional().describe('Optional — a repair keeps the held draft\'s own value; the value sent here is not applied.'),
}).strict();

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
  'notes',
] as const;

/** Graph-edit fields: sendable in the completed stage only, on every attempt. */
export const PRESENT_RESULT_GRAPH_EDIT_FIELDS = ['prune_node_ids', 'add_node_ids'] as const;

/** Every top-level field `lineage_present_result` defines in any stage; other keys are no field. */
export const PRESENT_RESULT_DEFINED_FIELDS: ReadonlySet<string> = new Set(Object.keys(PresentResultModelSchema.shape));

/** Presentation field that may be authorized in a held-draft repair patch. */
export type PresentResultRepairField = typeof PRESENT_RESULT_REPAIR_FIELDS[number] | typeof PRESENT_RESULT_GRAPH_EDIT_FIELDS[number];

/**
 * Per-field-set memo for {@link presentResultRepairPatchSchemaForFields}. A fresh
 * `.pick().strict()` is a new object identity even for a repeated field set, which defeats
 * `toModelJsonSchema`'s WeakMap cache (`jsonSchema.ts`) on every repair turn; keying on the sorted,
 * de-duplicated field list reuses the schema and its memoized JSON Schema.
 */
const repairPatchSchemaCache = new Map<string, z.ZodType>();

/** A fixed-length repair array of indexed leaf objects whose `index` values must not repeat. */
function indexedLeafList<T extends z.ZodType<{ index: number }>>(entries: readonly T[], kind: string) {
  const item = entries.length === 1
    ? entries[0]!
    : z.union(entries as unknown as [T, T, ...T[]]);
  return z.array(item).length(entries.length).superRefine((items, ctx) => {
    const seen = new Set<number>();
    for (const [entryIndex, entry] of items.entries()) {
      if (seen.has(entry.index)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [entryIndex, 'index'], message: `${kind} index ${entry.index} is duplicated. Send each index once.` });
      }
      seen.add(entry.index);
    }
  });
}

/**
 * Builds the strict provider/runtime patch schema for a held-draft repair. Every field of the
 * stage stays sendable and replaces the held value, so extra fields are merged, not refused; the
 * authorized fields are those the patch owes.
 * A sole authorized field is `required`, and so is every authorized field the stage schema
 * requires and a failed graph edit; with several, a `superRefine` rejects a patch naming none
 * (only `is_update`, or nothing) with one issue per authorized field, so `issuePaths` names the
 * whole set. The presentation handler admits raw arguments against this live schema; ports only
 * decode transport arguments.
 *
 * @param fields - Held presentation fields authorized by the rejection.
 * @param highlightLabelIndexes - Highlight entries restricted to `{index, label}` leaf repair.
 * @param sectionTextLeaves - Section entries restricted to indexed `label`/`text` leaf repair.
 * @param retainable - Whether a committed report exists whose sections an omitted `sections` keeps.
 * @param sectionsHeld - Whether the draft can supply omitted section fields.
 * @param graphEdits - Whether the stage serves the graph-edit fields (the completed stage).
 * @internal
 */
export function presentResultRepairPatchSchemaForFields(
  fields: readonly PresentResultRepairField[],
  highlightLabelIndexes?: readonly number[],
  sectionTextLeaves?: readonly { readonly index: number; readonly fields: readonly ('label' | 'text')[] }[],
  retainable = false,
  sectionsHeld = true,
  graphEdits = false,
): z.ZodType<z.infer<typeof PresentResultAuthorizableRepairSchema>> {
  const completeSections = !sectionsHeld && !retainable;
  const keys = [...new Set<PresentResultRepairField>(fields)].sort();
  const labelIndexes = highlightLabelIndexes ? [...new Set(highlightLabelIndexes)].sort((left, right) => left - right) : undefined;
  const sectionLeaves = sectionTextLeaves?.map(leaf => ({ index: leaf.index, fields: [...new Set(leaf.fields)].sort() }))
    .sort((left, right) => left.index - right.index);
  const cacheKey = `${graphEdits ? 'edit:' : ''}${retainable ? 'retain:' : ''}${completeSections ? 'complete-sections:' : ''}${keys.join(',')}${labelIndexes ? `:labels=${labelIndexes.join(',')}` : ''}${sectionLeaves ? `:sectionText=${sectionLeaves.map(leaf => `${leaf.index}.${leaf.fields.join('+')}`).join(',')}` : ''}`;
  const cached = repairPatchSchemaCache.get(cacheKey);
  if (cached) return cached as z.ZodType<z.infer<typeof PresentResultAuthorizableRepairSchema>>;
  const sendable = new Set<string>([...PRESENT_RESULT_REPAIR_FIELDS, ...(graphEdits ? PRESENT_RESULT_GRAPH_EDIT_FIELDS : []), ...keys, 'is_update']);
  // `pick` follows the mask's key order: the stage schema's order keeps one served field order.
  const mask = Object.fromEntries(Object.keys(PresentResultAuthorizableRepairSchema.shape).filter(key => sendable.has(key)).map(key => [key, true]));
  const picked = PresentResultAuthorizableRepairSchema.pick(
    mask as Partial<Record<keyof typeof PresentResultAuthorizableRepairSchema.shape, true>>,
  );
  let staged = picked as z.ZodObject<z.ZodRawShape>;
  if (completeSections) {
    staged = staged.extend({
      sections: sectionListWithHint(PresentResultSectionSchema, 'Send one entry per section label.')
        .optional().describe(PRESENT_RESULT_SECTIONS_DESCRIPTION),
    });
  }
  if (labelIndexes) {
    const entrySchemas = labelIndexes.map(index => z.object({
      index: z.literal(index).describe('Zero-based index of the held highlight group named by the rejection.'),
      label: HighlightGroupSchema.shape.label.describe('Replacement containing only this held group\'s short shared role or status, ending before any dash, colon, example or member list.'),
    }).strict());
    staged = staged.extend({
      highlight_groups: indexedLeafList(entrySchemas, 'Highlight label')
        .describe(`Correct only the held overlong highlight labels at zero-based indexes ${labelIndexes.join(', ')}. Send one {index, label} entry per listed index; colors, node_ids, other labels and group order remain held.`),
    });
  }
  if (sectionLeaves) {
    const entrySchemas = sectionLeaves.map(leaf => z.object({
      index: z.literal(leaf.index).describe('Zero-based index of the held section named by the rejection.'),
      ...(leaf.fields.includes('label') ? {
        label: PresentResultSectionSchema.shape.label.describe('Corrected held section label; unique after trimming, whitespace collapse and lowercasing.'),
      } : {}),
      ...(leaf.fields.includes('text') ? {
        text: PresentResultSectionSchema.shape.text.describe('Corrected held section body.'),
      } : {}),
    }).strict());
    staged = staged.extend({
      sections: indexedLeafList(entrySchemas, 'Section text')
        .describe(`Correct only rejected text leaves on held sections: ${sectionLeaves.map(leaf => `${leaf.index} (${leaf.fields.join(' + ')})`).join(', ')}. Node links, other text and order remain held.`),
    });
  }
  const stageRequired = new Set((toModelJsonSchema(presentResultSchemaForPhase(graphEdits ? 'completed' : 'synthesis', null, retainable)) as { required?: string[] }).required);
  const requiredFields = labelIndexes || sectionLeaves
    ? keys
    // A committed report keeps its sections when the repair omits them, so a lone `sections` field
    // stays optional, while an owed field the stage requires (the final check raises its absence;
    // held sections or a committed report supply `sections`) and a failed graph edit, which nothing
    // else asks for again, always stay required.
    : [...new Set([
        ...(keys.length === 1 && !(retainable && keys[0] === 'sections') ? keys : []),
        ...keys.filter(key => (stageRequired.has(key) && !(key === 'sections' && (retainable || sectionsHeld)))
          || (PRESENT_RESULT_GRAPH_EDIT_FIELDS as readonly string[]).includes(key)),
      ])];
  const declared = requiredFields.length > 0
    ? staged.required(Object.fromEntries(requiredFields.map(key => [key, true])) as Record<string, true>)
    : staged;
  const strict = declared.strict().superRefine((data, ctx) => {
    if (keys.length < 2) return;
    const touchesAuthorizedField = keys.some(
      key => (data as Record<string, unknown>)[key] !== undefined,
    );
    if (touchesAuthorizedField) return;
    const message = `Repair patch named no authorized field; send at least one of: ${keys.join(', ')}.`;
    for (const key of keys) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message });
    }
  });
  const schema = strict as z.ZodType<z.infer<typeof PresentResultAuthorizableRepairSchema>>;
  repairPatchSchemaCache.set(cacheKey, schema);
  return schema;
}

/**
 * Model-facing schema for a new synthesis render: a complete commit attempt, so it requires the
 * same authored fields as {@link PresentResultModelSchema} (`name`, `summary`, non-empty
 * `highlight_groups`). Graph-edit controls and `is_update` are omitted as illegal on a new render.
 * A narrow repair patch stays a session-authorized recovery contract, accepted only while the
 * session holds a full draft from a repairable validation failure. DERIVED via `.omit()` so
 * presentation fields cannot drift.
 */
const PresentResultSynthesisModelSchema = PresentResultModelSchema.omit({
  prune_node_ids: true,
  add_node_ids: true,
  is_update: true,
}).strict();

/**
 * Stage projections for a render that amends a committed report, built once per process. Declared
 * here because {@link PresentResultSynthesisModelSchema} is the last source to exist. A supplement
 * round exits through synthesis, not the completed stage, so both stages have one.
 */
const PresentResultRetainingModelSchema = withRetainableSections(PresentResultModelSchema);
const PresentResultRetainingSynthesisModelSchema = withRetainableSections(PresentResultSynthesisModelSchema);

/**
 * Model-facing `lineage_submit_findings` input (the permissive BB∪CT superset): verdict
 * `analyze | passthrough`, `prune_neighbors`, `questions`, `column_flow`. Instruction-plan
 * compilation advertises the strict locked schema (`submitFindingsSchemaForMode`) just before
 * dispatch and the handler validates against that same contract. Source of `TOOL_DEFS`; the tool
 * is dispatched internally and not registered with VS Code.
 */
export const SubmitFindingsModelSchema = z.object({
  focus_node_id: z.string().describe('`focus_node.id` from `<hop_context>`.'),
  verdict: HopVerdictSchema,
  summary: z.string().optional().describe(SUMMARY_DESCRIPTION),
  prune_neighbors: z.array(PruneNeighborSchema).max(MAX_ID_LIST_LENGTH).optional().describe(PRUNE_NEIGHBORS_DESCRIPTION),
  questions: z.array(CtNeighborQuestionSchema).max(MAX_ID_LIST_LENGTH).optional().describe(CT_QUESTIONS_DESCRIPTION),
  column_flow: ColumnFlowSchema.optional(),
  badge_label: z.string().max(SUBMIT_FINDINGS_BADGE_LABEL_MAX).min(1)
    .refine(value => value.trim().length > 0, 'badge_label must contain non-whitespace text')
    .optional()
    .describe(BADGE_LABEL_DESCRIPTION),
  ...SECTION_FIELDS,
}).strict();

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
