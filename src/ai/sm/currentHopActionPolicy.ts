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
  /** Prune targets that are not an inapplicable prune (a fault of the route check). */
  pruneTargets: CurrentHopActionTarget[];
  /** Nodes already removed by an earlier accepted prune. */
  removedIds: ReadonlySet<string>;
  /** Nodes already queued for a hop of their own. */
  agendaIds: ReadonlySet<string>;
}

/** Pure action classification consumed atomically by NavigationEngine. */
export interface CurrentHopActionPolicyResult {
  /** Nonfatal no-op prunes recorded for the next hop. */
  notices: InvalidRoute[];
  /** Resolved prune targets that are not removed or queued. */
  acceptedPruneIds: string[];
}

/**
 * Classifies current-hop prune actions without mutating engine state. A removed target is a
 * no-op and a queued target a valid losing vote (spec 06:15): both are notices. A prune the
 * backend cannot apply (spec 06:10) never reaches it: the route check rejects it.
 */
export function evaluateCurrentHopActionPolicy(input: CurrentHopActionPolicyInput): CurrentHopActionPolicyResult {
  const notices: InvalidRoute[] = [];
  const acceptedPruneIds: string[] = [];

  for (const target of input.pruneTargets) {
    const id = target.resolved;
    // An unresolved id is a rejection of the route check, never a notice.
    if (!id) continue;
    const kind = input.removedIds.has(id) ? 'prune_noop_removed' : input.agendaIds.has(id) ? 'prune_noop_queued' : undefined;
    if (kind) notices.push(routeFault({ kind, id, path: target.path }));
    else acceptedPruneIds.push(id);
  }

  return { notices, acceptedPruneIds };
}
