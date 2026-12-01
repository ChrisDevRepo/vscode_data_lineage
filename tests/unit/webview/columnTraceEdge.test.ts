import { describe, expect, it } from 'vitest';
import { describeColumnEdge } from '../../../src/components/ColumnTraceEdge';

describe('describeColumnEdge', () => {
  it('names both the value and the key class of one solid edge', () => {
    const text = describeColumnEdge({ sourceColumn: 'CustId', targetColumn: 'CustId', transforms: ['pass_through', 'combine'] });
    expect(text.split('\n')[0]).toBe('Pass through + Combine:');
  });

  it('leaves a value-only pass-through edge unmarked', () => {
    const text = describeColumnEdge({ sourceColumn: 'A', targetColumn: 'B', transforms: ['pass_through'] });
    expect(text).not.toContain('Pass through');
  });
});
