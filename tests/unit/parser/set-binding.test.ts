import { describe, expect, it } from 'vitest';
import { LOADS, lineageOf, load } from '../helpers/loadPaths';

describe.each(LOADS)('object roles across projections (%s)', path => {
  it.each([
    ['UNION ALL', ''], ['UNION', ''], ['EXCEPT', ''], ['INTERSECT', ''], ['UNION ALL', 'INSERT dbo.Target '],
  ])('keeps aliases local to the arm before %s in %sSELECT', async (op, prefix) => {
    const sql = prefix + 'SELECT id FROM dbo.T AS OtherDb ' + op + ' SELECT OtherDb.sales.GetValue() FROM dbo.S';
    const model = await load(path, { database: 'Self', objects: [
      { name: 'dbo.S', columns: ['id'] }, { name: 'dbo.T', columns: ['id', 'sales'] }, { name: 'dbo.Target' },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    const expected = ['otherdb.sales.getvalue>p', 's>p', 't>p'];
    if (prefix) expected.push('p>target');
    expect(lineageOf(model)).toEqual(expected.sort());
  });

  // A correlated column never adds a read. Each named FROM source does.
  it.each([
    ['1,t.a,t.b,21', ['p>t', 's>p', 'u>p']],
    ['1,d.*,21 FROM (SELECT t.a x,2 y UNION ALL SELECT 3,t.b) d', ['p>t', 's>p', 'u>p']],
    ['1,d.*,21 FROM (SELECT t.a x,2 y UNION ALL SELECT 3,v.b FROM dbo.V v) d', ['p>t', 's>p', 'u>p', 'v>p']],
    ['1,x.a,x.b,21 FROM dbo.T x', ['p>t', 's>p', 't>p', 'u>p']],
  ] as const)('collects independent source occurrences in %s', async (arm, roles) => {
    const sql = `DECLARE @v int;
      UPDATE t SET @v=z.k,a=2 FROM dbo.T t CROSS APPLY (
        SELECT s.*,31 k,u.* FROM dbo.S s CROSS JOIN dbo.U u WHERE 1=0
        UNION ALL SELECT ${arm}
      ) z;`;
    const model = await load(path, { objects: [
      { name: 'dbo.S' }, { name: 'dbo.U' }, { name: 'dbo.T' }, { name: 'dbo.V' },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(roles);
  });

  // Without a prefix, star width is not consulted: sources stay reads, Write target is marked.
  it.each([
    ['s1', 'u1 u2'],
    ['s1 s2', 'u1'],
    [undefined, undefined],
  ] as const)('marks Write target instead of using catalog star width (%s)', async (s, u) => {
    const sql = `WITH q(a,b,k,d,e,f) AS (
      SELECT s.*,x.*,u.* FROM dbo.S s
      CROSS JOIN (SELECT t.a,v.b,v.c FROM dbo.T t CROSS JOIN dbo.V v) x
      CROSS JOIN dbo.U u
    ) UPDATE q SET k=78;`;
    const model = await load(path, { objects: [
      { name: 'dbo.S', columns: s?.split(' ') }, { name: 'dbo.U', columns: u?.split(' ') },
      { name: 'dbo.T', columns: ['a'] }, { name: 'dbo.V', columns: ['b', 'c'] },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(['s>p', 't>p', 'u>p', 'v>p']);
    expect(model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported).toContain('Write target');
  });
});
