import type { InteractionRuleResult } from '../types';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { ISSUES, makeRejection } from '../../support/toolErrorEnvelope';

/**
 * Evaluates phase policy for a requested tool call.
 *
 * @returns A rule result error if the tool is off-policy, otherwise null.
 */
export function evaluateToolPhaseRule(
  toolName: string,
  allowed: ReadonlySet<string>,
): InteractionRuleResult {
  if (allowed.has(toolName)) return null;
  return makeRejection({
    code: REJECTION_CODES.offPolicy,
    reason: `Tool ${toolName} is not offered in this step.`,
    hint: ISSUES[REJECTION_CODES.offPolicy].correction,
  });
}
