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

  it('reroutes only the over-budget refusal: no other code stands in for it', () => {
    expect(detectOverBudgetFromResult('lineage_get_scope_bundle', JSON.stringify({ code: 'result_too_large', reason: 'r' }))).toBe(false);
  });
});
