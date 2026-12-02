/**
 * Shared prune validation and column-reference rejection policy for the Navigation Engine. Pure and
 * engine-state-free: builds a route fault from its kind's row ({@link routeFault}) and the
 * content-error rejection envelope, its code and hint from the envelope's `routeCode` and
 * `routeDirectives`. The engine consumes {@link isFatalRoute} and
 * {@link buildRouteValidationRejection}; a notice kind (a notice row) never reaches the envelope.
 */

import type { InvalidRouteKind, InvalidRoute } from './smTypes';
import { jsonPointer, makeRejection, routeCode, routeDirectives, routeRow, routeText, NOTICES, type NoticeCode, type RouteText, type ToolRejection } from '../support/toolErrorEnvelope';

/** A route failure that rejects the submission. */
export type FatalRoute = InvalidRoute & { kind: Exclude<InvalidRouteKind, NoticeCode> };

/** True for a fatal route failure: its kind has a fault row; a notice kind has a notice row. */
export function isFatalRoute(route: InvalidRoute): route is FatalRoute {
  return !(route.kind in NOTICES);
}

/** A route check's fault whose reason is its kind's row text for `variant` ({@link routeText}). */
export const routeFault = <K extends InvalidRouteKind>({ variant, facts, echo, ...route }: Omit<InvalidRoute, 'reason' | 'kind'> & RouteText<K>): InvalidRoute =>
  ({ ...route, reason: routeText({ kind: route.kind, variant, facts, echo }) });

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
  return makeRejection({
    code: routeCode(errors),
    reason: errors.map(routeErrorLine).join('\n'),
    hint: routeDirectives(errors).join(' '),
    detail: errors.map(e => ({
      id: e.id,
      ...(e.path ? { path: e.path } : {}),
      reason: e.reason,
      ...(e.available_columns ? { available_columns: e.available_columns } : {}),
      ...(e.actual_columns ? { actual_columns: e.actual_columns } : {}),
      ...(e.available_routes ? { available_routes: e.available_routes } : {}),
    })),
    // Each fault names its kind's row: levels classify per fault; reason and hint state repairs.
    faults: errors.map(e => ({ code: routeRow(e.kind), path: e.path?.split('.'), facts: e.listed !== undefined ? { listed: e.listed } : {}, stated: true })),
  });
}

