import type { InvalidRoute } from './smTypes';
import { routeFault } from './smRouteValidation';

/** One model-authored prune target after identifier resolution. */
interface CurrentHopActionTarget {
  /** Verbatim model-authored identifier used in notices. */
  raw: string;
  /** Canonical model id, or null when the reference is unresolved. */
  resolved: string | null;
  /** Exact submit_findings field path. */
  path: string;
}

/** Immutable facts needed to classify current-hop prune actions. */
export interface CurrentHopActionPolicyInput {
  /** Canonical exploration origin. */
  originId: string;
  pruneTargets: CurrentHopActionTarget[];
  /** Nodes already processed: analyzed on their own hop, or the carrier passed into this focus. */
  visitedIds: ReadonlySet<string>;
  /** Nodes already removed by an earlier accepted prune. */
  removedIds: ReadonlySet<string>;
  /** Nodes whose authored detail is already committed. */
  notedIds: ReadonlySet<string>;
  /** Nodes already queued for a hop of their own. */
  agendaIds: ReadonlySet<string>;
  /** The focus's neighbors open to a prune: the ids a rejection accepts. */
  prunableIds: string[];
}

/** Pure action classification consumed atomically by NavigationEngine. */
export interface CurrentHopActionPolicyResult {
  /** Notices (removed or queued target) and faults (inapplicable prune, rejected by the caller). */
  routes: InvalidRoute[];
  /** Resolved prune targets that are not the origin and not visited, queued, noted or removed. */
  acceptedPruneIds: string[];
}

/**
 * Classifies current-hop prune actions without mutating engine state. A prune the backend cannot
 * apply (the origin, a visited or analyzed target) is a fault the caller rejects (spec 06, 08); a
 * removed or queued target stays a notice: a queued target is a valid losing vote.
 */
export function evaluateCurrentHopActionPolicy(input: CurrentHopActionPolicyInput): CurrentHopActionPolicyResult {
  const routes: InvalidRoute[] = [];
  const acceptedPruneIds: string[] = [];

  for (const target of input.pruneTargets) {
    const id = target.resolved;
    // An unresolved id is a rejection of the route check, never a notice.
    if (!id) continue;
    const state = id === input.originId ? 'origin'
      : input.removedIds.has(id) ? 'removed'
        : input.visitedIds.has(id) ? 'visited'
          : input.notedIds.has(id) ? 'analyzed'
            : input.agendaIds.has(id) ? 'queued' : undefined;
    if (!state) acceptedPruneIds.push(id);
    else if (state === 'removed') routes.push(routeFault({ kind: 'prune_noop_removed', id, path: target.path }));
    else if (state === 'queued') routes.push(routeFault({ kind: 'prune_noop_queued', id, path: target.path }));
    else routes.push(routeFault({ kind: 'prune_inapplicable', id, path: target.path, variant: state, accepts: input.prunableIds }));
  }

  return { routes, acceptedPruneIds };
}
