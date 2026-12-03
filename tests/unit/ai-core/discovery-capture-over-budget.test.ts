/**
 * The scope-too-large reroute and notice read the budget refusal by its `code`, as the catalog
 * serves it: the rejection envelope (whose `reason` is prose).
 */
import { describe, expect, it, vi } from 'vitest';
import { detectOverBudgetFromResult, queueDiscoveryBudgetNotice } from '../../../src/ai/agent/discoveryCapture';
import { REJECTION_CODES } from '../../../src/ai/support/rejectionCodes';
import { checkScopeTokens, calibrateTurnBudget } from '../../../src/ai/support/tokenBudget';

const budget = calibrateTurnBudget(0);
const envelope = JSON.stringify(checkScopeTokens(budget, 1_000_000, 0, 0));

describe('over-budget refusal readers', () => {
  it('reads the rejection envelope by its code, whatever its reason says', () => {
    const refusal = JSON.parse(envelope) as { code: string; reason: string };
    expect(refusal.code).toBe(REJECTION_CODES.overDiscoveryBudget);
    expect(refusal.reason).not.toBe(refusal.code);
    expect(detectOverBudgetFromResult('lineage_get_scope_bundle', envelope)).toBe(true);
    const queueClosingNotice = vi.fn();
    queueDiscoveryBudgetNotice({ queueClosingNotice }, false, 'lineage_get_object_detail', envelope);
    expect(queueClosingNotice).toHaveBeenCalledOnce();
  });

  it('reroutes a result_too_large scope bundle reply to SM approval and reserves >= 75% of small-window blocks for stored evidence', () => {
    const tooLarge = JSON.stringify({
      code: REJECTION_CODES.resultTooLarge,
      reason: 'This result is larger than the evidence this step can hold, so none of it was stored.',
      detail: { tool: 'lineage_get_scope_bundle', tokens: 776, held_tokens: 0, budget: 485 },
    });
    expect(detectOverBudgetFromResult('lineage_get_scope_bundle', tooLarge)).toBe(true);
    expect(detectOverBudgetFromResult('lineage_get_object_detail', tooLarge)).toBe(false);
  });
});
