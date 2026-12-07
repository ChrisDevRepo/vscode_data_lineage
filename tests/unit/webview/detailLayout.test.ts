/**
 * The detail panel uses stored view and table-function columns like table columns: an object with
 * columns and no body script shows its columns instead of an empty body view (DEF-1242).
 */
import { describe, expect, it } from 'vitest';
import { detailLayout } from '../../../src/detail/detailLayout';

const COLUMNS = [{ name: 'Id', type: 'int', nullable: 'NOT NULL', extra: '' }];

describe('detailLayout', () => {
  it.each(['view', 'function'] as const)('shows the columns of a %s that has no body script', (type) => {
    expect(detailLayout({ type, columns: COLUMNS })).toBe('columns');
  });

  it('keeps the body and columns tabs for an object with both', () => {
    expect(detailLayout({ type: 'view', columns: COLUMNS, bodyScript: 'SELECT 1' })).toBe('tabs');
  });

  it('shows the body view for an object without columns', () => {
    expect(detailLayout({ type: 'view', bodyScript: 'SELECT 1' })).toBe('body');
    expect(detailLayout({ type: 'view', columns: [] })).toBe('body');
  });

  it('shows the table layout for tables and external references', () => {
    expect(detailLayout({ type: 'table' })).toBe('table');
    expect(detailLayout({ type: 'external', columns: COLUMNS })).toBe('table');
  });
});
