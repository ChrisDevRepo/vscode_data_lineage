/**
 * Executes active-hop submissions for the `lineage_submit_findings` tool. Raw arguments are
 * normalized once at the boundary, then parsed once against the current hop's served contract
 * before internal conversion. Cancellation and effect serialization stay in the registry.
 */
import { z } from 'zod';
import { NavigationEngine } from '../../sm/smBase';
import { sanitizeForLog } from '../../../utils/log';
import { toHopFinding, heldSubmissionFields, type FlatSubmitFindings } from '../../tools/toolSchemas';
import { buildSmCompletionEnvelope } from '../../prompting/smPrompts';
import { combineToolRejections, makeRejection, rejectionFromZodError, zodFieldRepairHint, type ToolRejection } from '../../support/toolErrorEnvelope';
import { routeDirectives } from '../../sm/smRouteValidation';
import { normalizeSubmitFindingsInput } from '../../support/inputNormalization';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import type { ColumnFlowEntry } from '../../sm/smTypes';
import { COLUMN_TRANSFORM_DIRECTION } from '../../../engine/shared/bridgeContract';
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

/**
 * Handles a pre-dispatch `tool_call_notation` rejection for `lineage_submit_findings`:
 * normalizes raw arguments once at the boundary, runs the served schema and route checks,
 * unites non-notation faults with the notation fault, and holds valid fields in the repair draft.
 */
export function rejectSubmitFindingsNotation(
  call: {
    readonly code: string;
    readonly reason: string;
    readonly hint?: string;
    readonly input?: unknown;
    readonly issuePaths?: readonly string[];
  },
  schema: z.ZodType | undefined,
  engine: NavigationEngine,
  nodeMap?: Map<string, unknown>,
): { readonly rejection: ToolRejection; readonly unsent?: readonly string[] } {
  const { input: normalizedInput } = normalizeSubmitFindingsInput(call.input, {
    hop: engine.hopSubmitColumns,
    nodeMap,
    identifierCaseSensitive: engine.identifierCaseSensitive,
  });
  const served = schema?.safeParse(normalizedInput);
  const notation = call.issuePaths ?? [];
  const own = (path: string) => notation.some(at => path === at || path.startsWith(`${at}.`));
  const issues = (served && !served.success ? served.error.issues : []).flatMap((issue): z.core.$ZodIssue[] => {
    if (issue.code !== 'unrecognized_keys') return own(issue.path.join('.')) ? [] : [issue];
    const keys = issue.keys.filter(key => !own([...issue.path, key].join('.')));
    return keys.length > 0 ? [{ ...issue, keys }] : [];
  });
  const routes = engine.submissionRouteFaults(normalizedInput);
  const routeRejection = routes.length > 0 ? engine.routeRejection(routes) : null;
  const schemaPaths = served && !served.success ? served.error.issues.map(issue => issue.path.join('.')) : [];
  const routePaths = routeRejection?.issuePaths ?? [];
  const held = engine.holdRejectedSubmission(normalizedInput, [...notation, ...schemaPaths, ...routePaths]);

  let rejection: ToolRejection;
  if (issues.length > 0 || routeRejection) {
    const faults = issues.length > 0 ? new z.ZodError(issues) : null;
    rejection = combineToolRejections([
      makeRejection({
        code: call.code,
        reason: call.reason,
        hint: call.hint,
        errors: notation.map(path => ({ path, code: REJECTION_CODES.toolCallNotation, stated: true })),
      }),
      ...(faults ? [{
        ...rejectionFromZodError(faults, { code: REJECTION_CODES.invalidInput, input: normalizedInput, schema }),
        hint: zodFieldRepairHint(faults, normalizedInput, schema),
      }] : []),
      ...(routeRejection ? [{
        ...routeRejection,
        hint: routeDirectives(routes).join(' '),
      }] : []),
    ]);
  } else {
    rejection = makeRejection({
      code: call.code,
      reason: call.reason,
      ...(call.hint !== undefined ? { hint: call.hint } : {}),
      ...(notation.length > 0 ? { issuePaths: [...notation] } : {}),
    });
  }

  if (held) {
    rejection.held = heldSubmissionFields(held);
    return { rejection, unsent: held.failed };
  }
  return { rejection };
}

/**
 * Validates and submits findings for the current exploration focus; returns the accepted-hop
 * result, completion envelope or structured rejection.
 *
 * @param servedSchema - The schema the model was served for this call (the plan's live resolver);
 *   the input is parsed against it (its output is the flat {@link FlatSubmitFindings} shape) and a
 *   rejection names its fields.
 */
export function executeSubmitFindings(input: unknown, s: ToolServices, servedSchema: z.ZodType): string {
    try {
      const sess = s.getSession();
      const engine = sess.stateMachine as NavigationEngine | null;
      if (!engine) return s.logAndReturn('lineage_submit_findings', makeRejection({
        code: REJECTION_CODES.noActiveSession,
        reason: 'No exploration is active.',
      }), input);

      const model = s.requireModel();
      const modelNodeMap = getModelNodeMap(model);
      const hop = engine.hopSubmitColumns;
      const { input: normalizedInput, normalizations } = normalizeSubmitFindingsInput(input, {
        hop,
        nodeMap: modelNodeMap,
        identifierCaseSensitive: engine.identifierCaseSensitive,
      });
      for (const { field, from, to } of normalizations) {
        s.logger.debug(
          `[Normalize] tool=submit_findings field=${field} from=${sanitizeForLog(from)} to=${sanitizeForLog(to)}`,
        );
      }
      const parsed = servedSchema.safeParse(normalizedInput);
      if (!parsed.success) {
        const schemaFault = rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidInput, input: normalizedInput, schema: servedSchema });
        const routes = engine.submissionRouteFaults(normalizedInput);
        // A sent focus_node_id the schema passed is checked as the engine checks it: one rejection names every fault.
        const sentFocus = (normalizedInput as { focus_node_id?: unknown } | null)?.focus_node_id;
        const focus = typeof sentFocus === 'string' && !(schemaFault.issuePaths ?? []).some(path => path.split('.')[0] === 'focus_node_id')
          ? engine.checkFocusNodeId(sentFocus) : undefined;
        const rejection = combineToolRejections([schemaFault, ...(focus && !focus.ok ? [focus.error] : []), ...(routes.length > 0 ? [engine.routeRejection(routes)] : [])]);
        const held = engine.holdRejectedSubmission(normalizedInput, rejection.issuePaths ?? []);
        if (held) {
          rejection.hint = [zodFieldRepairHint(parsed.error, normalizedInput, servedSchema), ...routeDirectives(routes)].filter(Boolean).join(' ');
          rejection.held = heldSubmissionFields(held);
        }
        return s.logAndReturn('lineage_submit_findings', rejection, input);
      }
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

      const nextHop = engine.getHopContext();
      if (nextHop.done) {
        const finalResult = engine.getResult();
        sess.storeSmResult(finalResult);
        if (!sess.classification) throw new Error('classification missing at synthesis handoff — start_exploration contract violated');
        const envelope = buildSmCompletionEnvelope(
          finalResult,
          sess.memory.getUserQuestion(),
          sess.stateMachine?.deferredQuestions ?? [],
          model.identifierCaseSensitive,
        );
        return s.logAndReturn('lineage_submit_findings', { ok: true, done: true, ...envelope }, normalizedInput);
      }
      return s.logAndReturn('lineage_submit_findings', {
        ok: true,
        done: false,
        accepted_focus: finding.focus_node_id,
        hop: nextHop.hop,
        next_focus: nextHop.focus_node?.id,
        ...(result.unaccounted_columns ? { unaccounted_columns: result.unaccounted_columns } : {}),
      }, normalizedInput);
    } catch (err) { return s.toolError('submit_findings', err); }
}
