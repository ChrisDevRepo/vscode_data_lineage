/**
 * One message is counted the same way by the port's window fit and the retry trim: its content plus
 * every tool call it carries, so a payload held only in `tool_calls` is never left out of a budget.
 */
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { countableText } from '../../../src/ai/support/tokenCount';

describe('countableText', () => {
  it('is the content alone for a message without tool calls', () => {
    expect(countableText(new HumanMessage('hello'))).toBe('hello');
    expect(countableText(new AIMessage({ content: 'plain', tool_calls: [] }))).toBe('plain');
  });

  it('appends each tool call as name(arguments) after the content', () => {
    const message = new AIMessage({
      content: 'text',
      tool_calls: [
        { id: 'a', name: 'lineage_search_ddl', args: { query: 'orders' }, type: 'tool_call' },
        { id: 'b', name: 'lineage_present_result', args: { draft: 'x' }, type: 'tool_call' },
      ],
    });
    expect(countableText(message)).toBe('text\nlineage_search_ddl({"query":"orders"})\nlineage_present_result({"draft":"x"})');
  });

  it('counts a tool-call payload when the content is empty', () => {
    const message = new AIMessage({ content: '', tool_calls: [{ id: 'a', name: 'present', args: { draft: 'big' }, type: 'tool_call' }] });
    expect(countableText(message)).toContain('{"draft":"big"}');
  });
});
