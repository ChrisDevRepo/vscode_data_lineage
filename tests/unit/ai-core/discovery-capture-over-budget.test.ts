/**
 * The scope-too-large notice reads the budget refusal by its `code`, as the catalog serves it: the
 * rejection envelope (whose `reason` is prose).
 */
import { describe, expect, it, vi } from 'vitest';
import { queueDiscoveryBudgetNotice } from '../../../src/ai/agent/discoveryCapture';
import { REJECTION_CODES } from '../../../src/ai/support/rejectionCodes';
import { readToolError } from '../../../src/ai/support/toolErrorEnvelope';
import { checkScopeTokens } from '../../../src/ai/support/tokenBudget';
import { shippedTurnBudget } from '../../harness/turnBudget';

const budget = shippedTurnBudget(0);
const envelope = readToolError(checkScopeTokens(budget, 1_000_000, 0, 0))!;

describe('over-budget refusal notice', () => {
  it('reads the rejection envelope by its code, whatever its reason says', () => {
    expect(envelope.code).toBe(REJECTION_CODES.overDiscoveryBudget);
    expect(envelope.reason).not.toBe(envelope.code);
    const queueClosingNotice = vi.fn();
    queueDiscoveryBudgetNotice({ queueClosingNotice }, budget, 'lineage_get_object_detail', false, envelope);
    expect(queueClosingNotice).not.toHaveBeenCalled();
    queueDiscoveryBudgetNotice({ queueClosingNotice }, budget, 'lineage_get_object_detail', true, envelope);
    expect(queueClosingNotice).toHaveBeenCalledOnce();
  });
});
