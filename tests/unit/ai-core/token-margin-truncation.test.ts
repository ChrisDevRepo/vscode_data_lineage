import { describe, expect, it } from 'vitest';
import { TokenMargin } from '../../../src/ai/support/tokenBudget';

/**
 * Pins the input-truncated flag: the provider's input count is compared with the request's message
 * tokens alone, since a provider counts its own rendering of the tools, not the tools' JSON.
 */
describe('TokenMargin truncation flag', () => {
  it('does not flag a request whose tools are large and messages small', () => {
    const margin = new TokenMargin();
    // Messages 6,000 and tools 4,000 in o200k_base; the provider counts 7,900.
    expect(margin.observe(7_900, 10_000, 4_000)).toBe(false);
    // The calibration still reads the whole request.
    expect(margin.value).toBeCloseTo(0.79);
  });

  it('flags a request whose input is under the share of its messages', () => {
    const margin = new TokenMargin();
    // 0.9 of the 6,000 message tokens is 5,400.
    expect(margin.observe(5_300, 10_000, 4_000)).toBe(true);
    expect(margin.value).toBe(1.2);
  });

  it('does not flag input at the share of its messages', () => {
    expect(new TokenMargin().observe(5_400, 10_000, 4_000)).toBe(false);
  });

  it('flags a request without tools under the share of its messages', () => {
    expect(new TokenMargin().observe(4_400, 5_000, 0)).toBe(true);
  });
});
