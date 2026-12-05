import { z } from 'zod';

/**
 * Structural reject code: a `{upstream,downstream}` depth with both sides `levels: 0`, which would
 * seed an empty starting scope. Registered as `REJECTION_CODES.asymmetricDepthBothZero`; the Zod
 * issue below carries it.
 */
export const ASYMMETRIC_DEPTH_BOTH_ZERO = 'asymmetric_depth_both_zero';

/** One side's depth verdict: how far to start, and whether that count is a border. */
export interface DepthSideValue {
  /** Starting level count for this side, or `'all'` for the full chain. */
  levels: number | 'all';
  /**
   * `'exact'`: a limit the user stated, enforced as a border. `'approximate'`: your own estimate.
   */
  exactness: 'exact' | 'approximate';
}

/**
 * One side of the exploration border. `levels: 0` PERMANENTLY disables that direction for the
 * session (no starting seed, and every later route/contraction admission that way is rejected at
 * `isReachableInApprovedDirection` in `smBase.ts`), whatever the `exactness`. An `'exact'` side is
 * walked to `levels` as a hard border; an `'approximate'` side is the plan's estimate, not a
 * border: its walk and scope preview cover everything the active filters and the graph's edges
 * admit that way. `levels` is in the caller's encoding of the full chain.
 */
const depthSideSchema = (levels: z.ZodType<number | 'all'>, side: string): z.ZodType<DepthSideValue> => z.object({
  levels,
  exactness: z.enum(['exact', 'approximate']).describe('"exact": the user stated this count, or the side is closed; a hard border. "approximate": your own estimate, no border.'),
}).strict().describe(side);

/** True when the two sides carry different verdicts (`levels` or `exactness`). */
export function depthSidesDiffer(upstream: DepthSideValue, downstream: DepthSideValue): boolean {
  return upstream.levels !== downstream.levels || upstream.exactness !== downstream.exactness;
}

/** True when both sides are permanently closed — an empty starting scope. */
export function bothSidesClosed(upstream: DepthSideValue, downstream: DepthSideValue): boolean {
  return upstream.levels === 0 && downstream.levels === 0;
}

/**
 * Traversal direction a per-side depth implies: a closed side (`levels: 0`) is a hard border, so
 * direction is read off depth and never carried as a second field that could contradict it.
 * `'upstream'` when downstream is closed, `'downstream'` when upstream is closed, else
 * `'bidirectional'` (both closed is rejected before this is consulted).
 */
export function directionFromDepth(depth: { upstream: DepthSideValue; downstream: DepthSideValue }): 'upstream' | 'downstream' | 'bidirectional' {
  if (depth.downstream.levels === 0) return 'upstream';
  if (depth.upstream.levels === 0) return 'downstream';
  return 'bidirectional';
}

/**
 * Resolves per-side ceilings, published budget and enforcement of an approved depth intent. A
 * `levels: 0` side is closed; otherwise only an `'exact'` side binds and an `'approximate'` side
 * is `Infinity`. Budget is the larger finite ceiling; enforcement is `'strict'` once either side
 * is finite.
 * @internal
 */
export function resolveDepthBorder(depthIntent: { upstream: DepthSideValue; downstream: DepthSideValue }): {
  limits: { upstream: number; downstream: number };
  budget: number | null;
  enforcement: 'strict' | 'silent';
} {
  const sideCap = (side: DepthSideValue): number => {
    if (side.levels !== 0 && side.exactness !== 'exact') return Number.POSITIVE_INFINITY;
    return side.levels === 'all' ? Number.POSITIVE_INFINITY : side.levels;
  };
  const limits = { upstream: sideCap(depthIntent.upstream), downstream: sideCap(depthIntent.downstream) };
  const bothFinite = Number.isFinite(limits.upstream) && Number.isFinite(limits.downstream);
  return {
    limits,
    budget: bothFinite ? Math.max(limits.upstream, limits.downstream) : null,
    enforcement: Number.isFinite(limits.upstream) || Number.isFinite(limits.downstream) ? 'strict' : 'silent',
  };
}

/**
 * Required starting depth for `lineage_start_exploration`, one verdict per side, with `levels` in
 * the given encoding. There is no "unstated" side and no backend default: every call carrying
 * `depth` names a level and an exactness for both `upstream` and `downstream`. `bothClosed` is the
 * issue both sides at 0 raise: the approval card's own, a tool schema its rejection row's.
 */
export const explorationDepthSelectionSchema = (levels: z.ZodType<number | 'all'>, bothClosed: { message: string; params: Record<string, unknown> }) => z.object({
  upstream: depthSideSchema(levels, 'Sources: levels reach the objects that feed the origin.'),
  downstream: depthSideSchema(levels, 'Consumers: levels reach the objects that read the origin.'),
}).strict().superRefine((data, ctx) => {
  if (bothSidesClosed(data.upstream, data.downstream)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, ...bothClosed });
  }
});

/** The approval card's depth: `levels` a count or `'all'` for the full chain. */
export const ExplorationDepthSelectionSchema = explorationDepthSelectionSchema(z.union([z.number().int().min(0), z.literal('all')]), {
  message: 'Depth cannot be 0 in both directions.',
  params: { code: ASYMMETRIC_DEPTH_BOTH_ZERO, hint: 'At least one side must not be 0; both 0 would create an empty scope.' },
});
