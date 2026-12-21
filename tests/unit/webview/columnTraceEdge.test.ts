/**
 * A column pair that is both a value and a key relation draws one solid edge whose tooltip names
 * both classes, and a value-only pass-through edge is left unmarked. The class names are read from
 * the label table the edge renders them with, so the test never pins their wording.
 */
import { describe, expect, it } from 'vitest';
import { COLUMN_TRANSFORM_CLASS_LABELS, describeColumnEdge } from '../../../src/components/ColumnTraceEdge';

const { pass_through: PASS_THROUGH, combine: COMBINE } = COLUMN_TRANSFORM_CLASS_LABELS;

describe('describeColumnEdge', () => {
  it('names both the value and the key class of one solid edge, in the recorded order', () => {
    const head = describeColumnEdge({ sourceColumn: 'CustId', targetColumn: 'CustId', transforms: ['pass_through', 'combine'] }).split('\n')[0];
    expect(head.startsWith(PASS_THROUGH)).toBe(true);
    expect(head.indexOf(COMBINE)).toBeGreaterThan(PASS_THROUGH.length);
  });

  it('leaves a value-only pass-through edge unmarked', () => {
    const text = describeColumnEdge({ sourceColumn: 'A', targetColumn: 'B', transforms: ['pass_through'] });
    expect(text).not.toContain(PASS_THROUGH);
  });
});
