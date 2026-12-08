/**
 * Shared prune validation and column-reference rejection policy for the Navigation Engine. Pure and
 * engine-state-free: builds a route fault from its kind's row ({@link routeFault}) and the
 * content-error rejection envelope from the envelope's route group. The engine consumes
 * {@link isFatalRoute} and {@link buildRouteValidationRejection}; a notice kind (a notice row)
 * never reaches the envelope.
 */

import type { InvalidRouteKind, InvalidRoute } from './smTypes';
import { makeRejection, renderRoutes, routeText, NOTICES, type NoticeCode, type RouteText, type ToolRejection } from '../support/toolErrorEnvelope';

/** A route failure that rejects the submission. */
export type FatalRoute = InvalidRoute & { kind: Exclude<InvalidRouteKind, NoticeCode> };

/** True for a fatal route failure: its kind has a fault row; a notice kind has a notice row. */
export function isFatalRoute(route: InvalidRoute): route is FatalRoute {
  return !(route.kind in NOTICES);
}

/** A route check's fault whose reason is its kind's row text for `variant` ({@link routeText}). */
export const routeFault = <K extends InvalidRouteKind>({ facts, ...route }: Omit<InvalidRoute, 'reason' | 'kind' | 'variant'> & RouteText<K>): InvalidRoute =>
  ({ ...route, reason: routeText({ kind: route.kind, variant: route.variant, facts }) });

/**
 * Builds the content/action rejection envelope after nonfatal notices were removed, from the route
 * group ({@link renderRoutes}): each kind is emitted by one policy owner, so no message-text
 * inference or mode branch is needed.
 *
 * @param errors - Field-resolved validation failures accumulated before commit; at least one.
 */
export function buildRouteValidationRejection(errors: FatalRoute[]): ToolRejection {
  return makeRejection({ group: renderRoutes(errors) });
}
