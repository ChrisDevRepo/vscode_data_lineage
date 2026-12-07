/**
 * The scope-too-large reroute and notice read the budget refusal by its `code`, as the catalog
 * serves it: the rejection envelope (whose `reason` is prose).
 */
import { describe, expect, it, vi } from 'vitest';
import { detectOverBudget, queueDiscoveryBudgetNotice } from '../../../src/ai/agent/discoveryCapture';
import { REJECTION_CODES } from '../../../src/ai/support/rejectionCodes';
import { readToolError } from '../../../src/ai/support/toolErrorEnvelope';
import { checkScopeTokens } from '../../../src/ai/support/tokenBudget';
import { shippedTurnBudget } from '../../harness/turnBudget';

const budget = shippedTurnBudget(0);
const envelope = readToolError(checkScopeTokens(budget, 1_000_000, 0, 0))!;

describe('over-budget refusal readers', () => {
  it('reads the rejection envelope by its code, whatever its reason says', () => {
    expect(envelope.code).toBe(REJECTION_CODES.overDiscoveryBudget);
    expect(envelope.reason).not.toBe(envelope.code);
    expect(detectOverBudget('lineage_get_scope_bundle', envelope)).toBe(true);
    const queueClosingNotice = vi.fn();
    queueDiscoveryBudgetNotice({ queueClosingNotice }, false, 'lineage_get_object_detail', envelope);
    expect(queueClosingNotice).toHaveBeenCalledOnce();
  });

  it('reroutes only the over-budget refusal: no other code stands in for it', () => {
    expect(detectOverBudget('lineage_get_scope_bundle', { code: 'result_too_large', reason: 'r' })).toBe(false);
  });
});
