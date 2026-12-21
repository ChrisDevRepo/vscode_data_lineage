/**
 * The turn budget a headless or unit run sizes its turn with: the manifest-default turn settings,
 * read through the shipped reader of an empty configuration.
 */
import { readTurnSettings, type TurnSettings } from '../../src/configCore';
import { calibrateTurnBudget, type TokenMargin, type TurnTokenBudget } from '../../src/ai/support/tokenBudget';

/**
 * `calibrateTurnBudget` over the manifest defaults of the turn settings; `overrides` sizes a case
 * (a cap, a round limit, a token margin).
 */
export function shippedTurnBudget(
  windowTokens: number,
  overrides: Partial<TurnSettings> & { readonly tokenMargin?: TokenMargin } = {},
): TurnTokenBudget {
  return calibrateTurnBudget(windowTokens, { ...readTurnSettings({ get: () => undefined }), settingName: (key) => `dataLineageViz.${key}`, ...overrides });
}
