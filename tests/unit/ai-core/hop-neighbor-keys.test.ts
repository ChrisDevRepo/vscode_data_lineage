/**
 * A table neighbor of a hop carries its declared keys as complete column lists. A key the platform
 * does not enforce, or whose enforcement is unknown, says so in its field name.
 */
import { describe, expect, it } from 'vitest';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import { presentColumnCompact } from '../../../src/ai/support/aiPresenter';
import type { ColumnDef, ForeignKeyInfo, LineageNode } from '../../../src/engine/types';
import { makeGraph, modelOf } from '../helpers/testUtils';

const col = (name: string, over: Partial<ColumnDef> = {}): ColumnDef => ({ name, type: 'int', nullable: 'NOT NULL', extra: '', ...over });
const fk = (columns: string[], refTable: string): ForeignKeyInfo =>
  ({ name: `FK_${refTable}`, columns, refSchema: 'dbo', refTable, refColumns: columns, onDelete: 'NO ACTION' });
const table = (name: string, over: Partial<LineageNode>): LineageNode =>
  ({ id: `[dbo].[${name.toLowerCase()}]`, schema: 'dbo', name, fullName: `[dbo].[${name}]`, type: 'table', ...over });

function neighbors(mode: 'bb' | 'ct', dbPlatform?: string) {
  const load = '[dbo].[load]';
  const nodes: LineageNode[] = [
    { id: load, schema: 'dbo', name: 'Load', fullName: '[dbo].[Load]', type: 'procedure', columns: [], bodyScript: 'INSERT dbo.Target SELECT 1;' },
    table('Target', {
      columns: [col('LineNo', { pkOrdinal: 2, unique: 'UQ_B' }), col('OrderID', { pkOrdinal: 1 }), col('SourceID', { unique: 'UQ_B' })],
      uniqueKeys: [['SourceID', 'LineNo'], ['SourceID', 'OrderID']],
      fks: [fk(['SourceID', 'LineNo'], 'Source'), fk(['OrderID'], 'Elsewhere')],
    }),
    table('Source', { columns: [col('SourceID', { pkOrdinal: 1 }), col('LineNo')] }),
    table('Plain', { columns: [col('SourceID')] }),
    table('Elsewhere', { columns: [col('OrderID', { pkOrdinal: 1 })] }),
  ];
  const pairs: Array<[string, string]> = [['[dbo].[source]', load], ['[dbo].[plain]', load], [load, '[dbo].[target]']];
  const model = modelOf({
    nodes, edges: pairs.map(([source, target]) => ({ source, target, type: 'body' })), ...(dbPlatform && { dbPlatform }),
  });
  const engine = new NavigationEngine(model, makeGraph(nodes, pairs), undefined, {});
  engine.classification = 'technical';
  expect(engine.init({
    origin: '[dbo].[target]', question: 'What fills it?', direction: 'upstream', analysisMode: mode,
    ...(mode === 'ct' ? { targetColumns: ['SourceID'] } : {}),
    depthIntent: { upstream: { levels: 'all', exactness: 'exact' }, downstream: { levels: 0, exactness: 'exact' } },
  })).toMatchObject({ ok: true });
  engine.getHopContext();
  const list = engine.peekHopContext()?.neighbors;
  return (name: string) => list?.find(n => n.id === `[dbo].[${name}]`);
}

describe('declared keys of a hop neighbor', () => {
  it.each(['bb', 'ct'] as const)('serves complete key lists of read and written tables, and only what exists (%s)', mode => {
    const at = neighbors(mode, 'SQL Server 2022');
    // The foreign key to dbo.Elsewhere stays out: the hop does not show that table.
    expect(at('target')).toMatchObject({
      primary_key: ['OrderID', 'LineNo'],
      unique: [['SourceID', 'LineNo'], ['SourceID', 'OrderID']],
      foreign_keys: ['SourceID, LineNo → dbo.Source'],
    });
    expect(at('source')).toMatchObject({ primary_key: ['SourceID'] });
    for (const field of ['unique', 'foreign_keys']) expect(at('source')).not.toHaveProperty(field);
    for (const field of ['primary_key', 'unique', 'foreign_keys']) expect(at('plain')).not.toHaveProperty(field);
  });

  it.each([
    ['Fabric Data Warehouse', '_not_enforced'], ['Synapse Dedicated Pool', '_not_enforced'],
    ['Enterprise Edition (64-bit)', '_enforcement_unknown'], [undefined, '_enforcement_unknown'],
  ])('names the keys of platform %s with %s and serves no plain key field', (platform, suffix) => {
    const target = neighbors('bb', platform)('target');
    expect(target).toMatchObject({
      [`primary_key${suffix}`]: ['OrderID', 'LineNo'],
      [`unique${suffix}`]: [['SourceID', 'LineNo'], ['SourceID', 'OrderID']],
      [`foreign_keys${suffix}`]: ['SourceID, LineNo → dbo.Source'],
    });
    for (const field of ['primary_key', 'unique', 'foreign_keys']) expect(target).not.toHaveProperty(field);
  });

  it('marks no key on a single column: one column of a composite key is not unique', () => {
    expect(presentColumnCompact(col('LineNo', { pkOrdinal: 2, unique: 'UQ_B' }))).toBe('LineNo, int, not null');
  });

  it.each([
    ['none declared', undefined, 'Note, int, nullable, no DEFAULT'], ['declared', '(0)', 'Note, int, nullable, DEFAULT (0)'],
    ['not told by the source', '', 'Note, int, nullable'],
  ])('says whether a nullable column has a default: %s', (_, defaultExpression, line) => {
    expect(presentColumnCompact(col('Note', { nullable: 'NULL', defaultExpression }))).toBe(line);
  });

  it('reads nullability from the declaration, not from a column named nullable', () => {
    expect(presentColumnCompact(col('nullable'))).toBe('nullable, int, not null');
  });
});
