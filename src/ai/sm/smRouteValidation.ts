/**
 * Shared prune validation and column-reference rejection policy for the Navigation Engine. Pure and
 * engine-state-free: maps a fatal {@link InvalidRouteKind} to its machine error code and builds the
 * content-error rejection envelope, its hint from the envelope's `routeDirectives`. The engine
 * consumes {@link isFatalRoute} and {@link buildRouteValidationRejection}; absent/no-op references
 * are nonfatal notices and never reach the envelope.
 */

import type { InvalidRouteKind, InvalidRoute } from './smTypes';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { ISSUES, jsonPointer, makeRejection, routeDirectives, type IssueCode, type ToolRejection } from '../support/toolErrorEnvelope';

/** Nonfatal drop/refuse-with-notice kinds: a ring notice, never a rejection. */
const NOTICE_KINDS = ['absent_contributor', 'prune_noop_removed', 'prune_noop_visited', 'prune_noop_analyzed', 'prune_noop_queued', 'prune_noop_out_of_scope'] as const satisfies readonly InvalidRouteKind[];

/** A route failure that rejects the submission. */
export type FatalRoute = InvalidRoute & { kind: Exclude<InvalidRouteKind, typeof NOTICE_KINDS[number]> };

/** True for a fatal route failure; the {@link NOTICE_KINDS} are nonfatal notices. */
export function isFatalRoute(route: InvalidRoute): route is FatalRoute {
  return !NOTICE_KINDS.some(kind => kind === route.kind);
}

/**
 * Machine error code per fatal kind, used when one kind dominates the rejection (mixed kinds fall
 * back to the generic code).
 * @internal
 */
export const ROUTE_REJECTION_CODE: Record<FatalRoute['kind'], string> = {
  bad_out_col: REJECTION_CODES.outColNotOnNode,
  untracked_out_col: REJECTION_CODES.outColNotTracked,
  bad_contributor_col: REJECTION_CODES.contributorColNotOnSource,
  self_loop_column: REJECTION_CODES.columnSelfLoop,
  bad_return_target: REJECTION_CODES.routeValidationFailed,
  bad_caller_context: REJECTION_CODES.routeValidationFailed,
  bad_writes_to_target: REJECTION_CODES.writesToNamesReader,
  pruned_contributor: REJECTION_CODES.prunedContributor,
  column_out_of_scope: REJECTION_CODES.columnOutOfScope,
  prune_absent: REJECTION_CODES.invalidInput,
  question_not_neighbor: REJECTION_CODES.invalidInput,
  prune_question_conflict: REJECTION_CODES.routeValidationFailed,
  prune_column_conflict: REJECTION_CODES.routeValidationFailed,
  question_closed: REJECTION_CODES.routeValidationFailed,
};

/**
 * One model-facing reason line per validation failure: the offending path and what was wrong. The
 * ids a check accepts ride `detail` for feedback 2.
 */
function routeErrorLine(error: InvalidRoute): string {
  return error.path ? `${jsonPointer(error.path.split('.'))}: ${error.reason}` : error.reason;
}

/**
 * Builds the content/action rejection envelope after nonfatal notices were removed. Each kind is
 * emitted by one policy owner, so no message-text inference or mode branch is needed. `code` is the
 * per-kind code when one kind dominates; `hint` is the verb-led order(s), the held line being the
 * engine's to add where it holds the draft; `reason` states each
 * failure with its valid set, one line per error; `detail` carries the same facts as data.
 *
 * @param errors - Field-resolved validation failures accumulated before commit; at least one.
 */
export function buildRouteValidationRejection(errors: FatalRoute[]): ToolRejection {
  const distinctKinds = [...new Set(errors.map(e => e.kind))];
  const code = distinctKinds.length === 1 ? ROUTE_REJECTION_CODE[distinctKinds[0]] : REJECTION_CODES.routeValidationFailed;
  const hint = routeDirectives(errors).join(' ');
  return makeRejection({
    code,
    reason: errors.map(routeErrorLine).join('\n'),
    hint,
    detail: errors.map(e => ({
      id: e.id,
      ...(e.path ? { path: e.path } : {}),
      reason: e.reason,
      ...(e.available_columns ? { available_columns: e.available_columns } : {}),
      ...(e.actual_columns ? { actual_columns: e.actual_columns } : {}),
      ...(e.available_routes ? { available_routes: e.available_routes } : {}),
    })),
    issuePaths: errors.flatMap(e => (e.path ? [e.path] : [])),
    // Each fault names its kind's own row, else its kind's code, so the feedback levels classify per fault; the reason and hint state each repair.
    errors: errors.flatMap(e => (e.path ? [{ path: e.path, code: (e.kind in ISSUES ? e.kind : ROUTE_REJECTION_CODE[e.kind]) as IssueCode, stated: true as const, ...(e.listed !== undefined ? { listed: e.listed } : {}) }] : [])),
  });
}

