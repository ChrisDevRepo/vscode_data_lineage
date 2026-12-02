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
}

/** Pure action classification consumed atomically by NavigationEngine. */
export interface CurrentHopActionPolicyResult {
  /** Nonfatal refused/unknown actions recorded for the next hop. */
  notices: InvalidRoute[];
  /** Resolved prune targets that are not the origin and not visited, queued, noted or removed. */
  acceptedPruneIds: string[];
}

/**
 * Classifies current-hop prune actions without mutating engine state. No-op prunes are notices;
 * the origin and queued, visited and removed targets are protected instead of becoming a
 * retry-loop rejection.
 */
export function evaluateCurrentHopActionPolicy(input: CurrentHopActionPolicyInput): CurrentHopActionPolicyResult {
  const notices: InvalidRoute[] = [];
  const acceptedPruneIds: string[] = [];

  for (const target of input.pruneTargets) {
    const id = target.resolved;
    // An unresolved id is a rejection of the route check, never a notice.
    if (!id) continue;
    const kind = id === input.originId ? 'prune_noop_visited'
      : input.removedIds.has(id) ? 'prune_noop_removed'
        : input.visitedIds.has(id) ? 'prune_noop_visited'
          : input.notedIds.has(id) ? 'prune_noop_analyzed'
            : input.agendaIds.has(id) ? 'prune_noop_queued' : undefined;
    const variant = id === input.originId ? 'origin' : undefined;
    if (kind) notices.push(routeFault({ kind, id, path: target.path, variant, echo: { id } }));
    else acceptedPruneIds.push(id);
  }

  return { notices, acceptedPruneIds };
}
