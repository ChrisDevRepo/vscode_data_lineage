/**
 * The refusal text that names a setting takes its name from the host: a host-supplied
 * `settingName` prefixes the key; the VS Code namespace served text stays byte-identical.
 */
import { describe, expect, it, vi } from 'vitest';
import { queueDiscoveryBudgetNotice } from '../../../src/ai/agent/discoveryCapture';
import { REJECTION_CODES } from '../../../src/ai/support/rejectionCodes';
import { readToolError } from '../../../src/ai/support/toolErrorEnvelope';
import { calibrateTurnBudget, checkScopeAdmission, checkScopeTokens } from '../../../src/ai/support/tokenBudget';
import { readTurnSettings } from '../../../src/configCore';
import { shippedTurnBudget } from '../../harness/turnBudget';

const settings = readTurnSettings({ get: () => undefined });
const vsCodeName = (key: string) => `dataLineageViz.${key}`;
const hostName = (key: string) => `X.${key}`;

function roundsRefusal(budget: ReturnType<typeof shippedTurnBudget>) {
  return checkScopeAdmission(budget, { nodes: 1, rounds: budget.exploration.maxRounds + 1, columns: 0 })!;
}
function columnsRefusal(budget: ReturnType<typeof shippedTurnBudget>) {
  return checkScopeAdmission(budget, { nodes: 1, rounds: 1, columns: budget.exploration.maxTraceColumns + 1 })!;
}
function discoveryNotice(budget: ReturnType<typeof shippedTurnBudget>): string {
  const queueClosingNotice = vi.fn();
  const rejection = readToolError(checkScopeTokens(budget, 1_000_000, 0, 0))!;
  expect(rejection.code).toBe(REJECTION_CODES.overDiscoveryBudget);
  queueDiscoveryBudgetNotice({ queueClosingNotice, phase: { kind: 'idle' } }, budget, 'lineage_get_object_detail', true, rejection);
  return queueClosingNotice.mock.calls[0]![1] as string;
}

describe('host-supplied setting names in refusal text', () => {
  const host = calibrateTurnBudget(0, { ...settings, settingName: hostName });

  it('names the rounds and column settings through the host', () => {
    expect(roundsRefusal(host).wayOut).toBe('narrow the scope (exclude a schema, one direction, fewer levels) or raise `X.ai.maxRounds`');
    expect(columnsRefusal(host).wayOut).toBe('trace fewer columns or raise `X.ai.maxTraceColumns`');
  });

  it('names the discovery settings in the notice through the host', () => {
    const notice = discoveryNotice(host);
    expect(notice).toContain('(`X.ai.discoveryNodeCap`, `X.ai.discoveryTokenBudget`)');
    expect(notice).not.toContain('dataLineageViz');
  });

  it('names the bare key when the host supplies no name', () => {
    const bare = calibrateTurnBudget(0, settings);
    expect(roundsRefusal(bare).wayOut).toContain('raise `ai.maxRounds`');
    expect(discoveryNotice(bare)).toContain('(`ai.discoveryNodeCap`, `ai.discoveryTokenBudget`)');
  });
});

describe('VS Code served text is unchanged', () => {
  const vsCode = calibrateTurnBudget(0, { ...settings, settingName: vsCodeName });
  const served = [vsCode, shippedTurnBudget(0)];

  it.each(served.map((budget, i) => [i === 0 ? 'VS Code budget' : 'harness budget', budget] as const))('%s serves the pre-change strings', (_label, budget) => {
    expect(roundsRefusal(budget).wayOut).toBe('narrow the scope (exclude a schema, one direction, fewer levels) or raise `dataLineageViz.ai.maxRounds`');
    expect(columnsRefusal(budget).wayOut).toBe('trace fewer columns or raise `dataLineageViz.ai.maxTraceColumns`');
    expect(discoveryNotice(budget)).toBe(
      '**Discovery budget reached** — `lineage_get_object_detail` was rejected (1000000 projected nodes): the requested scope is more than a quick answer loads (`dataLineageViz.ai.discoveryNodeCap`, `dataLineageViz.ai.discoveryTokenBudget`). Ask for a detailed analysis to cover it.',
    );
  });
});
