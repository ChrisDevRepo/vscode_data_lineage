/**
 * Executes active-hop submissions and self-prunes. Finding arguments are
 * normalized once at the boundary, then parsed once against the current hop's served contract
 * before internal conversion. Cancellation and effect serialization stay in the registry.
 */
import { z } from 'zod';
import { NavigationEngine } from '../../sm/smBase';
import { buildRouteValidationRejection } from '../../sm/smRouteValidation';
import { sanitizeForLog } from '../../../utils/log';
import { toHopFinding, heldSubmissionFields, missingOutColChecks, parseToolInput, PruneCurrentInputSchema, type FlatSubmitFindings } from '../../tools/toolSchemas';
import { combineToolRejections, makeRejection, rejectionFromZodError, type ToolRejection } from '../../support/toolErrorEnvelope';
import type { InvalidGeneratedToolCall } from '../../model/modelPort';
import { normalizeSubmitFindingsInput } from '../../support/inputNormalization';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import type { ColumnFlowEntry } from '../../sm/smTypes';
import { COLUMN_TRANSFORM_DIRECTION } from '../../../engine/shared/bridgeContract';
import type { ToolResult } from '../registry';
import { type ToolServices, getModelNodeMap } from './toolServices';

/**
 * Hop-log counters over the submitted column refs: `refs_no_note` counts refs without a `note`,
 * `role_mixed` counts refs pairing an INDIRECT class with a DIRECT one; zero when `column_flow` is
 * absent. Returns the suffix for the `[Hop N]` log line.
 * @internal
 */
export function columnRefSuffix(columnFlow: readonly ColumnFlowEntry[] | undefined): string {
  const refs = (columnFlow ?? []).flatMap(entry => entry.upstream_columns);
  const noNote = refs.filter(ref => !ref.note).length;
  const mixed = refs.filter(ref => {
    const rowRoles = (ref.transforms ?? []).filter(role => COLUMN_TRANSFORM_DIRECTION[role] === 'INDIRECT').length;
    return rowRoles > 0 && rowRoles < (ref.transforms ?? []).length;
  }).length;
  return ` refs=${refs.length} refs_no_note=${noNote} role_mixed=${mixed}`;
}

/** The one normalization of a hop submission: ids and columns spelled to the served values. */
function normalizeHopSubmission(input: unknown, engine: NavigationEngine, nodeMap: Map<string, unknown> | undefined) {
  return normalizeSubmitFindingsInput(input, { hop: engine.hopSubmitColumns, nodeMap, identifierCaseSensitive: engine.identifierCaseSensitive });
}

/**
 * The one rejection of a hop submission that failed its parse: the schema faults of the normalized
 * input (those at a `notation` path aside, the notation rejection names them), united with the
 * route faults, holding the valid fields for the retry.
 *
 * @param served - The parse of the normalized input against the served schema; absent when no
 *   schema is served.
 * @param notation - The pre-dispatch `tool_call_notation` fault of the call, when it carries one.
 */
function rejectSubmission(
  input: unknown,
  served: z.ZodSafeParseResult<unknown> | undefined,
  schema: z.ZodType | undefined,
  engine: NavigationEngine,
  notation?: Pick<InvalidGeneratedToolCall, 'code' | 'faults' | 'issuePaths'>,
): { readonly rejection: ToolRejection; readonly unsent?: readonly string[] } {
  const at = notation?.issuePaths ?? [];
  const own = (path: string) => at.some(owned => path === owned || path.startsWith(`${owned}.`));
  const issues = (served && !served.success ? served.error.issues : []).flatMap((issue): z.core.$ZodIssue[] => {
    if (issue.code !== 'unrecognized_keys') return own(issue.path.join('.')) ? [] : [issue];
    const keys = issue.keys.filter(key => !own([...issue.path, key].join('.')));
    return keys.length > 0 ? [{ ...issue, keys }] : [];
  });
  const faults = issues.length > 0 ? new z.ZodError(issues) : null;
  const routes = engine.submissionRouteFaults(input);
  const lead = notation && makeRejection({
    code: notation.code,
    faults: notation.faults,
    hintGroup: 'each',
    errors: at.map(path => ({ path, code: REJECTION_CODES.toolCallNotation, stated: true })),
  });
  const others = [
    ...(faults ? [rejectionFromZodError(faults, { code: REJECTION_CODES.invalidInput, input, schema, checks: missingOutColChecks(faults, input, engine.hopSubmitColumns) })] : []),
    ...(routes.length > 0 ? [buildRouteValidationRejection(routes)] : []),
  ];
  const parts = [...(lead ? [lead] : []), ...others];
  const held = engine.holdRejectedSubmission(input, parts.flatMap(part => part.issuePaths ?? []));
  const heldFields = held ? heldSubmissionFields(held) : undefined;
  // A notation fault alone is stated by its own faults, as the typed lines of a united rejection
  // would repeat it.
  const rejection = notation && others.length === 0
    ? makeRejection({ code: notation.code, faults: notation.faults, hintGroup: 'each', held: heldFields })
    : combineToolRejections(parts, { held: heldFields });
  return held ? { rejection, unsent: held.failed } : { rejection };
}

/**
 * Handles a pre-dispatch `tool_call_notation` rejection for `lineage_submit_findings`:
 * normalizes raw arguments once at the boundary, runs the served schema and route checks,
 * unites non-notation faults with the notation fault, and holds valid fields in the repair draft.
 */
export function rejectSubmitFindingsNotation(
  call: Pick<InvalidGeneratedToolCall, 'code' | 'faults' | 'input' | 'issuePaths'>,
  schema: z.ZodType | undefined,
  engine: NavigationEngine,
  nodeMap?: Map<string, unknown>,
): { readonly rejection: ToolRejection; readonly unsent?: readonly string[] } {
  const { input } = normalizeHopSubmission(call.input, engine, nodeMap);
  return rejectSubmission(input, schema?.safeParse(input), schema, engine, call);
}

/**
 * Validates and submits findings for the current exploration focus; returns an empty result when
 * accepted (the step ends there) or a structured rejection.
 *
 * @param servedSchema - The schema the model was served for this call (the plan's live resolver);
 *   the input is parsed against it (its output is the flat {@link FlatSubmitFindings} shape) and a
 *   rejection names its fields.
 */
export function executeSubmitFindings(input: unknown, s: ToolServices, servedSchema: z.ZodType): ToolResult {
  const sess = s.getSession();
  const engine = sess.stateMachine as NavigationEngine | null;
  if (!engine) return s.logAndReturn('lineage_submit_findings', makeRejection({ fault: { code: REJECTION_CODES.noActiveSession } }), input);

  const model = s.requireModel();
  const modelNodeMap = getModelNodeMap(model);
  const { input: normalizedInput, normalizations } = normalizeHopSubmission(input, engine, modelNodeMap);
  for (const { field, from, to } of normalizations) {
    s.logger.debug(
      `[Normalize] tool=submit_findings field=${field} from=${sanitizeForLog(from)} to=${sanitizeForLog(to)}`,
    );
  }
  const parsed = servedSchema.safeParse(normalizedInput);
  if (!parsed.success) return s.logAndReturn('lineage_submit_findings', rejectSubmission(normalizedInput, parsed, servedSchema, engine).rejection, input);
  const finding = toHopFinding(parsed.data as FlatSubmitFindings);

  const result = engine.submitFindings(finding);
  if ('code' in result) {
    const detail = result.detail as Array<{ id?: string; reason?: string }> | undefined;
    if (Array.isArray(detail)) {
      for (const d of detail) {
        if (d.reason) s.logger.debug(`[CT] rejection: id=${d.id ?? '?'} — ${d.reason}`);
      }
    }
    return s.logAndReturn('lineage_submit_findings', result, normalizedInput);
  }

  const diag = engine.getHopDiagnostics();
  const ctSuffix = diag.columnEdgeCount !== undefined
    ? ` ct_edges=${diag.columnEdgeCount} cols=${diag.activeColumnCount} flow=${diag.columnFlowEntries}${columnRefSuffix(finding.column_flow)}`
    : '';
  s.logger.debug(
    `[Hop ${diag.hop}] focus=${diag.focus} schema=${diag.schema} depth=${diag.depth}/${diag.depthBudget ?? '∞'} verdict=${diag.verdict ?? 'none'} ` +
    `detail=${diag.detailChars} summary=${diag.summaryChars} archive=${diag.archiveChars} ` +
    `routed=${diag.routedNew}/${diag.routedRejected} agenda=${diag.agendaRemaining} ` +
    `tally=R${diag.tally.analyze}/P${diag.tally.passthrough}/I${diag.tally.prune} expansions=${diag.scopeExpansions} allowed_schemas=${diag.allowedSchemaCount}${ctSuffix}`
  );

  return endAcceptedHop(s, engine, 'lineage_submit_findings', normalizedInput);
}

/** Validates the self-prune and commits it through the ordinary active-hop handoff. */
export function executePruneCurrent(input: unknown, s: ToolServices): ToolResult {
  const name = 'lineage_prune_current';
  const parsed = parseToolInput(PruneCurrentInputSchema, input);
  if (!parsed.ok) return s.logAndReturn(name, parsed.error, input);
  const engine = s.getSession().stateMachine;
  if (!engine) return s.logAndReturn(name, makeRejection({ fault: { code: REJECTION_CODES.noActiveSession } }), input);
  const result = engine.pruneCurrent();
  if ('code' in result) return s.logAndReturn(name, result, input);
  return endAcceptedHop(s, engine, name, input);
}

/** Step-ending: the next stage renders its hop or envelope; an accepted call returns nothing. */
function endAcceptedHop(s: ToolServices, engine: NavigationEngine, name: 'lineage_submit_findings' | 'lineage_prune_current', input: unknown): ToolResult {
  if (engine.getHopContext().done) s.getSession().storeSmResult(engine.getResult());
  return s.logAndReturn(name, {}, input);
}
