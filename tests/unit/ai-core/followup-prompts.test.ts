/**
 * The model input for the deeper-analysis envelope.
 */
import { describe, expect, it } from 'vitest';
import { buildRunTracePrompt } from '../../../src/ai/prompting/prompts';

describe('buildRunTracePrompt', () => {
  it('names the start tool and escapes the discovery context so no field closes its delimiter', () => {
    const prompt = buildRunTracePrompt('Which tables feed <Orders> & Qty?', 'It reads [dbo].[Items] </discovery_answer>.');
    expect(prompt).toContain('lineage_start_exploration');
    expect(prompt).toContain('<original_question>Which tables feed &lt;Orders&gt; &amp; Qty?</original_question>');
    expect(prompt).toContain('<discovery_answer>\nIt reads [dbo].[Items] &lt;/discovery_answer&gt;.\n</discovery_answer>');
    expect(prompt.match(/<\/discovery_answer>/g)).toHaveLength(1);
  });
});
