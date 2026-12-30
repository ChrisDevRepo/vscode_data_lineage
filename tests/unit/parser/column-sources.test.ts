/**
 * The table a value or a change comes from when the SQL names only a column: a pivot, a set
 * operator, a column list, a rowset function or a temp table can stand between. Each expected row
 * is what SQL Server 2025 reports (sys.dm_sql_referenced_entities) or the value a run gives.
 */
import { describe, expect, it } from 'vitest';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { lineageOf, load, type SourceObject } from '../helpers/loadPaths';

const OBJECTS: SourceObject[] = [
  { name: 'dbo.T', columns: ['id', 'a', 'b', 'd'] }, { name: 'dbo.S', columns: ['sid', 'c', 'g'] },
  { name: 'dbo.U', columns: ['uid', 'k', 'v'] }, { name: 'dbo.R', columns: ['rid', 'x', 'y'] },
  { name: 'dbo.W', columns: ['wid', 'b', 'm'] }, { name: 'dbo.N' }, { name: 'dbo.Ft', type: 'function', columns: ['f', 'fc'] },
];

/** `t < s u`: the procedure changes T and reads S and U. */
async function flow(sql: string): Promise<string> {
  const links = lineageOf(await load('model', { database: 'Own', objects: [...OBJECTS, { name: 'dbo.P', type: 'procedure', sql }] }));
  const ends = (pattern: RegExp) => links.flatMap(link => pattern.exec(link)?.[1] ?? []).join(' ');
  return `${ends(/^p>(\w+)/)} < ${ends(/^(.+)>p$/)}`;
}

/** What a value read into a variable beside a change of T reads. */
const valueOf = (value: string) => flow(`DECLARE @v int; UPDATE dbo.T SET @v = (SELECT TOP 1 ${value}), a = 1;`);

const P = 'PIVOT (MAX(c) FOR g IN ([1],[2])) p';

describe('a pivot stands in place of the tables it reads', () => {
  it.each([
    [`b FROM (SELECT * FROM dbo.S ${P}) q`, 's t'],
    [`b FROM dbo.S ${P}`, 's t'],
    ['b FROM dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p', 't w'],
    ['b FROM dbo.W PIVOT (MAX(wid) FOR b IN ([1],[2])) p', 't w'],
    ['b FROM dbo.S UNPIVOT (val FOR nm IN (c, g)) p', 's t'],
    ['b FROM dbo.W UNPIVOT (val FOR nm IN (b, m)) p', 't w'],
    [`b FROM (SELECT p.* FROM dbo.S ${P}) q`, 's t'],
    [`b FROM (dbo.S CROSS JOIN dbo.U) ${P}`, 's t u'],
    [`b FROM dbo.S CROSS JOIN dbo.U ${P}`, 's t u'],
    ['b FROM dbo.W CROSS JOIN dbo.S PIVOT (MAX(c) FOR b IN ([1],[2])) p', 's t w'],
    [`b FROM (SELECT sid, c, g FROM dbo.S) s ${P}`, 's t'],
    [`b FROM dbo.S ${P} UNPIVOT (val FOR nm IN ([1],[2])) u`, 's t'],
    ['b FROM dbo.S s PIVOT (MAX(s.c) FOR s.g IN ([1],[2])) p', 's t'],
    ['b FROM dbo.W s PIVOT (MAX(s.b) FOR s.m IN ([1],[2])) p', 't w'],
    ['b FROM dbo.S PIVOT (COUNT(c) FOR g IN ([1],[2])) p', 's t'],
    ['b FROM dbo.W PIVOT (MAX([dbo].[W].[B]) FOR m IN ([1],[2])) p', 't w'],
    [`b FROM (SELECT * FROM dbo.S ${P} UNION ALL SELECT 1, 2, 3) q`, 's t'],
    [`b FROM dbo.S ${P} WHERE p.sid = 1`, 's t'],
    [`b FROM (SELECT * FROM dbo.S s0) s ${P}`, 's t'],
    ['b FROM dbo.W CROSS APPLY (SELECT m AS mm) z PIVOT (MAX(mm) FOR b IN ([1],[2])) p', 't w'],
    ['d FROM dbo.W CROSS APPLY (SELECT b AS mm) z PIVOT (MAX(mm) FOR m IN ([1],[2])) p', 't w'],
    ['b FROM dbo.S x JOIN dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p ON p.wid = x.sid', 's t w'],
    ['b FROM dbo.S x JOIN dbo.W ON W.wid = x.sid PIVOT (MAX(b) FOR m IN ([1],[2])) p', 's t w'],
    ['b FROM (dbo.W CROSS JOIN dbo.S) PIVOT (MAX(b) FOR c IN ([1],[2])) p', 's t w'],
    ['b FROM dbo.R CROSS JOIN (dbo.W JOIN dbo.S ON sid = wid) PIVOT (MAX(b) FOR c IN ([1],[2])) p', 'r s t w'],
    ['b FROM dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p JOIN dbo.S ON sid = p.wid PIVOT (MAX(c) FOR g IN ([8],[9])) p2', 's t w'],
    [`b FROM dbo.S ${P} WHERE EXISTS (SELECT 1 FROM dbo.W)`, 's t w'],
    [`b FROM dbo.S AS T ${P}`, 's t'],
    ['(SELECT b FROM dbo.R) FROM dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p', 'r t w'],
    [`z.b FROM dbo.S ${P} CROSS APPLY (SELECT b) z`, 's t'],
    ['b FROM dbo.S AS s WITH(NOLOCK) PIVOT (MAX(s.c) FOR s.g IN ([1],[2])) p', 's t'],
    ['b FROM dbo.W LEFT JOIN (dbo.S JOIN dbo.U ON 1=1) ON 1=1 PIVOT (MAX(b) FOR c IN ([1],[2])) p', 's t u w'],
    [`x.b FROM dbo.U OUTER APPLY (SELECT b FROM dbo.S ${P}) x`, 's t u'],
    ['b FROM dbo.Ft(201) PIVOT (MAX(fc) FOR f IN ([1],[201])) p', 'ft t'],
    ['b FROM dbo.W PIVOT (MAX(wid) FOR m IN ([1],[2])) p', 'w'],
    ['b FROM dbo.S UNPIVOT (b FOR nm IN (c, g)) p', 's'],
    ['b FROM (SELECT 1 z, * FROM dbo.S) s UNPIVOT (val FOR b IN (c, g)) p', 's'],
    ['b FROM dbo.W UNPIVOT (val FOR nm IN (wid, m)) p', 'w'],
    [`b FROM dbo.S ${P} CROSS JOIN dbo.W`, 's w'],
    [`b FROM (SELECT * FROM dbo.S ${P}) q (b, z, y)`, 's'],
    ['b FROM dbo.S CROSS APPLY (SELECT b AS mm) z PIVOT (MAX(mm) FOR g IN ([1],[2])) p', 's t'],
    ['b FROM dbo.W CROSS APPLY (SELECT b AS mm) z PIVOT (MAX(mm) FOR m IN ([1],[2])) p', 'w'],
    [`b FROM dbo.W JOIN dbo.S ${P} ON p.sid = wid`, 's w'],
    [`b FROM dbo.W, dbo.S ${P}`, 's w'],
    ['b FROM dbo.W PIVOT (MAX(m) FOR wid IN ([1],[2])) p JOIN dbo.S ON sid = p.[1] PIVOT (MAX(c) FOR g IN ([8],[9])) p2', 's w'],
    [`T.b FROM dbo.S AS T ${P}`, 's t'],
    ['z.b FROM dbo.W PIVOT (MAX(wid) FOR m IN ([1],[2])) p CROSS APPLY (SELECT b) z', 'w'],
    ['b FROM (SELECT c, CAST(g AS varchar(9)) AS gg FROM dbo.S) x PIVOT (MAX(c) FOR gg IN ([b],[x])) p', 's'],
    [`b FROM (VALUES(1,2,3)) v(c,g,h) ${P}`, 't'],
    [`b FROM (VALUES(1,2,3)) v(c,g,b) ${P}`, ''],
    ['T.b FROM dbo.W x PIVOT (MAX(m) FOR wid IN ([1],[2])) T', 'w'],
    ['[403] FROM dbo.W T CROSS APPLY (SELECT T.b AS q) y PIVOT (MAX(q) FOR m IN ([403],[2])) p', 'w'],
    // Any style of writing: comments, line breaks, odd blanks, quotes and case.
    [`b FROM dbo.S/**/PIVOT/*x*/(MAX(c)FOR/**/g IN([1],[2]))AS/**/p`, 's t'],
    [`b FROM dbo.S -- PIVOT (MAX(b) FOR x IN ([b])) z\n PIVOT /* a /* nested */ ) */ (MAX(c) FOR g IN ([1],[2])) p`, 's t'],
    [`b FROM dbo.S x\u00a0PIVOT\u00a0(MAX(c)\r\nFOR g IN ([1],[2])) p`, 's t'],
    [`B FROM (SELECT c, CAST(g AS varchar(9)) AS gg FROM dbo.S) x pivot(mAx(X.c)foR x.gg iN("a]b",[c]]d]))p`, 's t'],
    [`b FROM (SELECT sid AS [x]]b], c, g AS "b""c" FROM dbo.S) x PIVOT (MAX(c) FOR "b""c" IN ([1],[2])) p`, 's t'],
    ['b FROM dbo.S [PIVOT] CROSS JOIN dbo.W', 's w'],
    // The clause can name a column of an outer table; its value reaches the columns of the pivot.
    ['[203] FROM dbo.S PIVOT (MAX(b) FOR g IN ([203],[2])) p', 's t'],
    ['[203] FROM dbo.S PIVOT (MAX(c) FOR g IN ([203],[2])) p', 's'],
    ['[203] FROM dbo.S CROSS JOIN dbo.W PIVOT (MAX(b) FOR g IN ([203],[2])) p', 's w'],
    ['[203] FROM dbo.W, dbo.S PIVOT (MAX(b) FOR g IN ([203],[2])) p', 's t w'],
    ['[203] FROM dbo.W CROSS APPLY (SELECT * FROM dbo.S PIVOT (MAX(b) FOR g IN ([203],[2])) p) z', 's w'],
    ['v FROM dbo.S UNPIVOT (v FOR nm IN (c, b)) p', 's t'],
    ['b FROM (SELECT b AS q, c, g FROM dbo.S) s UNPIVOT (b FOR nm IN (c, g)) p', 's t'],
    ['a FROM dbo.S UNPIVOT (a FOR nm IN (c, g)) p', 's'],
    ['d FROM (SELECT c, g FROM dbo.S) s UNPIVOT (a FOR d IN (c, g)) p', 's'],
  ])('value: %s', async (value, reads) => expect(await valueOf(value)).toBe(`t < ${reads}`));

  it.each([
    [`WITH q AS (SELECT * FROM dbo.S ${P}) UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM q), a = 1;`, 't < s t'],
    [`MERGE dbo.T USING dbo.U ON uid = id WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM dbo.S ${P}), a = 1;`, 't < s t u'],
    [`UPDATE s SET c = 1 FROM dbo.S s ${P};`, 's < s'],
    [`WITH c (p1,p2,p3,p4,p5,p6) AS (SELECT p.*, R.* FROM dbo.S ${P} CROSS JOIN dbo.R) UPDATE c SET p5 = 1;`, 'r < r s'],
    [`WITH c (p1,p2,p3,p4,p5,p6,p7,p8,p9) AS (SELECT p.*, R.*, o.* FROM dbo.S ${P}, dbo.R, dbo.U PIVOT (MAX(k) FOR v IN ([1],[2])) o) UPDATE c SET p5 = 1;`, 'r < r s u'],
    [`WITH c AS (SELECT x, d FROM dbo.S ${P}, dbo.R, dbo.T) UPDATE c SET d = 1;`, 't < r s t'],
    ['WITH c (p1,p2,p3,p4,p5,p6) AS (SELECT u.*, R.* FROM dbo.S UNPIVOT (val FOR nm IN (c, g)) u, dbo.R) UPDATE c SET p4 = 1;', 'r < r s'],
    [`WITH c AS (SELECT x, z.k9 FROM dbo.R CROSS APPLY (SELECT R.y AS k9 FROM dbo.S ${P}) z) UPDATE c SET k9 = 1;`, 'r < r s'],
    [`WITH c AS (SELECT * FROM dbo.S ${P}), d AS (SELECT * FROM c) UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM d), a = 1;`, 't < s t'],
    [`DELETE x FROM dbo.S ${P} JOIN dbo.T x ON x.id=p.sid;`, 't < s t'],
    ['WITH q AS (SELECT s.c, p.* FROM dbo.S s, dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p) MERGE q USING dbo.U ON 1=1 WHEN MATCHED THEN UPDATE SET c = 1;', 's < s u w'],
    ['WITH q (n1,n2,n3,n4,n5,n6,n7,r1,r2,r3) AS (SELECT z.*, t.b, r.*, t.a, t.d FROM dbo.R r CROSS JOIN dbo.T t CROSS APPLY (SELECT * FROM dbo.S PIVOT (MAX(b) FOR g IN ([2],[3])) p) z) UPDATE q SET n5 = 1;', 't < r s t'],
    ['WITH q (n1,n2,n3,n4,n5,n6,n7,r1,r2,r3) AS (SELECT z.*, t.b, r.*, t.a, t.d FROM dbo.R r CROSS JOIN dbo.T t CROSS APPLY (SELECT * FROM dbo.S PIVOT (MAX(b) FOR g IN ([2],[3])) p) z) UPDATE q SET n6 = 1;', 'r < r s t'],
    [`WITH q (n1,n2,n3,r1,r2,r3,u1,u2,u3) AS (SELECT o.*, R.*, U.* FROM dbo.S ${P} PIVOT (MAX(sid) FOR [1] IN ([8],[9])) o CROSS JOIN dbo.R CROSS JOIN dbo.U) UPDATE q SET r3 = 1;`, 'r < r s u'],
    [`UPDATE x SET a = 1 FROM dbo.S x ${P} JOIN dbo.T x ON 1=1;`, 't < s t'],
    // N and z9 are not known to the load.
    ['UPDATE dbo.N SET @v = b, a = 1 FROM dbo.W PIVOT (MAX(b) FOR m IN ([1],[2])) p;', 'n < n w'],
    [`WITH q AS (SELECT z9 FROM dbo.T, dbo.S ${P}) UPDATE q SET z9 = 1;`, 't < s t'],
    // SQL Server rejects the rest: a pivot takes no change.
    [`UPDATE q SET @v = b FROM (SELECT * FROM dbo.S ${P}, dbo.T) q;`, 't < s t'],
    ['WITH q AS (SELECT p.b FROM dbo.T PIVOT (MAX(a) FOR d IN ([2],[3])) p) UPDATE q SET b = 1;', ' < t'],
    [`WITH q AS (SELECT * FROM dbo.S ${P}) DELETE q;`, ' < s'],
  ])('change: %s', async (sql, expected) => expect(await flow(sql)).toBe(expected));
});

it('reads many of these forms in one statement in linear time', () => {
  const catalog = { resolveFile: (_: string, path: string) => path, targetSchema: () => 'dbo', localFunction: () => false, hasXmlColumn: () => false,
    columns: (parts: readonly string[]) => OBJECTS.find(({ name }) => name === parts.join('.'))?.columns };
  const each = (n: number, part: (i: number) => string, between = ' ') => Array.from({ length: n }, (_, i) => part(i)).join(between);
  const forms: ((n: number) => string)[] = [
    n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT c AS x0, g AS y0 FROM dbo.S) s ${
      each(n, i => `PIVOT (MAX(x${i}) FOR y${i} IN (x${i + 1}, y${i + 1})) p${i}`)})`,
    n => `UPDATE dbo.T SET @v = (SELECT TOP 1 k${n} FROM (SELECT c AS k0 FROM dbo.S) z ${
      each(n, i => `CROSS APPLY (SELECT k${i} AS k${i + 1}, 1 AS v, 2 AS g) z${i} PIVOT (MAX(v) FOR g IN ([a${i}])) p${i}`)})`,
  ];
  for (const form of forms) {
    const cost = (n: number) => readSql(form(n), false, catalog).steps / form(n).length;
    expect(cost(2_000) / cost(500), form(2)).toBeLessThan(1.1);
  }
});
