/**
 * The table a value or a change comes from when the SQL names only a column: a pivot, a set
 * operator, a column list, a rowset function or a temp table can stand between. Each expected row
 * is what SQL Server 2025 reports (sys.dm_sql_referenced_entities) or the value a run gives.
 */
import { describe, expect, it } from 'vitest';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { LOADS, catalogOf, lineageOf, load, type SourceObject } from '../helpers/loadPaths';

const OBJECTS: SourceObject[] = [
  { name: 'dbo.T', columns: ['id', 'a', 'b', 'd'] }, { name: 'dbo.S', columns: ['sid', 'c', 'g'] },
  { name: 'dbo.U', columns: ['uid', 'k', 'v'] }, { name: 'dbo.R', columns: ['rid', 'x', 'y'] },
  { name: 'dbo.W', columns: ['wid', 'b', 'm'] }, { name: 'dbo.N' },
  { name: 'dbo.Xa', columns: ['aid', 'xa:xml'] }, { name: 'dbo.Xb', columns: ['bid', 'xb:xml'] }, { name: 'dbo.Sp', columns: ['id', 's1', 's2', 'cs:xml'] },
 
  { name: 'dbo.D', columns: ['did', 'dbo:xml'] }, { name: 'dbo.H', columns: ['hid', 'dbo:hierarchyid'] },
  { name: 'dbo.Ck', columns: ['ckid', 'a', 'z'] }, { name: 'dbo.Ch' }, { name: 'dbo.J', columns: ['jid', 'j:nvarchar', 'vec:varbinary'] },
  { name: 'dbo.nodes', type: 'function', columns: ['c'] },
  { name: 'dbo.Ft', type: 'function', columns: ['f', 'fc'], sql: 'RETURNS TABLE AS RETURN SELECT uid AS f, k AS fc FROM dbo.U' },
  { name: 'dbo.Fr', type: 'function', columns: ['n'], sql: 'RETURNS TABLE AS RETURN SELECT value AS n FROM GENERATE_SERIES(1, 9)' },
  { name: 'dbo.Fw', type: 'function', columns: ['m'], sql: 'RETURNS TABLE AS RETURN SELECT (SELECT MAX(k) FROM dbo.U) AS m' },
  { name: 'dbo.Fp', type: 'function', columns: ['f'], sql: 'RETURNS TABLE AS RETURN (SELECT uid AS f FROM dbo.U)' },
  { name: 'dbo.Fc', type: 'function', columns: ['f'], sql: 'RETURNS TABLE AS RETURN WITH c AS (SELECT uid AS f FROM dbo.U) SELECT f FROM c' },
  { name: 'dbo.Fn', type: 'function', columns: ['m'], sql: 'RETURNS TABLE AS RETURN SELECT w.m FROM dbo.Fw() w, dbo.U u' },
  { name: 'dbo.Vv', type: 'view', columns: ['x'], sql: 'SELECT x FROM (VALUES (1)) q (x)' }, { name: 'dbo.Vt', type: 'view', columns: ['f'], sql: 'SELECT uid AS f FROM dbo.U' },
  { name: 'dbo.Vn', type: 'view', columns: ['x'], sql: 'SELECT x FROM dbo.Vv' },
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

describe('a set operator, DISTINCT and GROUP BY keep the names and pass on an outer column', () => {
  it.each([
    ['b FROM (SELECT 1 AS b UNION ALL SELECT 2) q', ''],
    ['b FROM (SELECT 1 AS b EXCEPT SELECT 2) q', ''],
    ['b FROM (SELECT 1 b UNION SELECT 2) q', ''],
    ['b FROM (SELECT 1 z UNION SELECT 2) q', 't'],
    ['b FROM (SELECT sid AS b FROM dbo.S UNION SELECT 2) q', 's'],
    ['b FROM (SELECT DISTINCT b FROM dbo.W) q', 'w'],
    ['b FROM (SELECT DISTINCT * FROM dbo.W) q', 'w'],
    ['b FROM (SELECT DISTINCT * FROM dbo.S) q', 's t'],
    ['b FROM (SELECT 1 AS z, 2 AS b HAVING 1 = 1) q', ''],
    ['b FROM (SELECT 1 AS b FOR XML PATH) q(z)', 't'],
    ['b FROM(SELECT 1 AS b/**/UNION/**/ALL SELECT 2)q', ''],
    ['b FROM (SELECT 1[b]INTERSECT SELECT 1)q', ''],
    ['b FROM (SELECT 1 AS "B" HAVING 1=1) q', ''],
    ['b FROM (SELECT 1 z,2 b EXCEPT SELECT 1,1) q', ''],
    ['b FROM (SELECT (SELECT 1 UNION SELECT 1) AS b UNION ALL SELECT 2) q', ''],
    ["b FROM (SELECT 'UNION' z, 1 AS b EXCEPT SELECT 'x', 2) q", ''],
    ['b FROM (SELECT DISTINCT 1 AS b UNION SELECT 2) q', ''],
    ['b FROM (SELECT ALL 1 AS b UNION SELECT 2) q', ''],
    ["b FROM (SELECT 1 + -- UNION\n 2 AS b UNION SELECT 2) q", ''],
    ['b FROM (SELECT 1 AS z UNION SELECT 2 AS b) q', 't'],
    ['b FROM (SELECT 1 z HAVING 1=1) q', 't'],
  ])('value: %s', async (value, reads) => expect(await valueOf(value)).toBe(`t < ${reads}`));

  it.each([
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k INTERSECT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k FROM dbo.U u EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT (SELECT u.uid FROM dbo.U u UNION SELECT 1)) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT DISTINCT t.b AS k) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT DISTINCT t.b AS k FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k FROM dbo.U u GROUP BY u.uid) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT * FROM (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) i) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY ((SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u)) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S u JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k, u.c AS m EXCEPT SELECT 1, 2) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.m FROM dbo.S u JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k, u.c AS m EXCEPT SELECT 1, 2) z) UPDATE q SET m = 1;', 's < s t'],
    ['WITH q AS (SELECT z.sid, t.a FROM dbo.T t JOIN (SELECT sid FROM dbo.S EXCEPT SELECT uid FROM dbo.U) z ON 1=1) UPDATE q SET a = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) DELETE q;', 't < t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) INSERT q (k) VALUES (1);', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 OUTER APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k INTERSECT SELECT x.c) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT * FROM (VALUES (t.b)) v(k) EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ['UPDATE d SET k = 1 FROM (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) d;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT 1) z) MERGE q USING dbo.U ON 1=1 WHEN MATCHED THEN UPDATE SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.sid AS s1, t.b AS k EXCEPT SELECT uid, k FROM dbo.U) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k, x.c FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET c = 1;', 's < s t u'],
    ['WITH q AS (SELECT z.*, x.c FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q (m) AS (SELECT * FROM (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) y) UPDATE q SET m = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid FROM dbo.U u) z) UPDATE q SET @v = k;', 's < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k/**/EXCEPT/**/SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ['with[Q]as(select z.K from dbo.S x,dbo.T t cross apply(select k=T.[b]intersect select 102)z)update Q set[k]=1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k EXCEPT SELECT 1 INTERSECT SELECT 2) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (((SELECT t.b AS k EXCEPT SELECT 1) EXCEPT SELECT 2)) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT TOP 1 t.b AS k FROM dbo.U) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k FROM dbo.U GROUP BY uid, v) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k FROM dbo.U GROUP BY ROLLUP(uid)) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k GROUP BY ()) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.n FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b EXCEPT SELECT 1) z(n)) UPDATE q SET n = 1;', 't < s t'],
    ['WITH q AS (SELECT * FROM dbo.S x, dbo.R r CROSS APPLY (SELECT r.y AS k EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 'r < r s'],
    ['WITH c AS (SELECT * FROM dbo.T), q AS (SELECT z.k FROM dbo.S x CROSS JOIN c CROSS APPLY (SELECT c.b AS k EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT i.k FROM (SELECT DISTINCT t.b AS k) i EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT y.k FROM dbo.U u CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid) y) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT y.k FROM dbo.U u CROSS APPLY (SELECT t.b AS k EXCEPT SELECT u.uid) y EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k EXCEPT SELECT 1) z) MERGE q AS g USING dbo.U ON 1=0 WHEN NOT MATCHED THEN INSERT (k) VALUES (1);', 't < s t u'],
    ['WITH q AS (SELECT z.b FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT t.* FROM dbo.U) z) UPDATE q SET b = 1;', 't < s t u'],
    ["WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k -- UNION ALL\n EXCEPT SELECT 1) z) UPDATE q SET k = 1;", 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS [k] EXCEPT /* UNION */ SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ["WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS 'k' EXCEPT SELECT 1) z) UPDATE q SET k = 1;", 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k EXCEPT (SELECT 1 UNION ALL SELECT 2)) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k FROM (SELECT 1 AS o UNION ALL SELECT 2) i EXCEPT SELECT 1) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT t.b AS k WHERE 1 IN (SELECT 1 UNION SELECT 2)) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT TOP (SELECT COUNT(*) FROM (SELECT 1 a UNION ALL SELECT 2) w) t.b AS k FROM dbo.U GROUP BY uid) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT b FROM (SELECT DISTINCT sid FROM dbo.S) d, dbo.T) UPDATE q SET b = 1;', 't < s t'],
    ['WITH q (z, i, a1, b1, d1) AS (SELECT * FROM (SELECT DISTINCT sid FROM dbo.S) d, dbo.T) UPDATE q SET b1 = 1;', 't < s t'],
    ['WITH q AS (SELECT * FROM dbo.S s CROSS APPLY (SELECT DISTINCT s.c AS k, uid FROM dbo.U) z CROSS JOIN dbo.T) UPDATE q SET k = 1;', 's < s t u'],
    ['WITH q (s1,s2,s3,k1,k2,i,a1,b1,d1) AS (SELECT * FROM dbo.S s CROSS APPLY (SELECT DISTINCT s.c AS k, uid FROM dbo.U) z CROSS JOIN dbo.T) UPDATE q SET k1 = 1;', 's < s t u'],
    ['WITH q AS (SELECT z.b FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.* EXCEPT SELECT 1,2,3,4) z) UPDATE q SET b = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT i.k FROM (SELECT t.b AS k FROM dbo.U GROUP BY uid) i) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k FROM dbo.U GROUP BY uid HAVING COUNT(*) > 0) z) UPDATE q SET k = 1;', 't < s t u'],
    ['WITH q AS (SELECT 1 AS b UNION ALL SELECT b+1 FROM q WHERE b<3) UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM q), a = 1;', 't < '],
    ['MERGE dbo.R USING dbo.U ON 1=0 WHEN MATCHED THEN UPDATE SET x=(SELECT TOP 1 y FROM (SELECT 1 y UNION ALL SELECT 2)q);', 'r < u'],
    ['WITH q (n1,n2,n3) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT * FROM (SELECT x.c AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET n1 = 1;', 't < s t'],
    ['WITH q (n1,n2,n3,n4) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT * FROM (SELECT x.sid AS j, x.c AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET n2 = 1;', 't < s t'],
    ['WITH q (n1,n2,n3,n4) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT * FROM (SELECT x.sid AS j, x.c AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET n1 = 1;', 's < s t'],
    ['WITH q (n1) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT p.k FROM (SELECT x.c AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET n1 = 1;', 't < s t'],
    ['WITH q AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT p.* FROM (SELECT t.*, x.c AS v, 2 AS g) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET b = 1;', 't < s t'],
    ['WITH q (a1,a2,a3,a4,a5,a6) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT p.* FROM (SELECT x.c AS v, t.*, 2 AS g) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET a3 = 1;', 't < s t'],
    ['WITH q (a1,a2,a3,a4,a5,a6) AS (SELECT z.* FROM dbo.S x CROSS JOIN dbo.T t CROSS APPLY (SELECT p.* FROM (SELECT x.c AS v, t.*, 2 AS g) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET a1 = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT * FROM (SELECT 1 AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET k = 1;', 't < s t'],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT * FROM (SELECT 1 AS v, 2 AS g, t.b AS k) s PIVOT (MAX(v) FOR g IN ([2],[3])) p) z) UPDATE q SET k = 1;', 't < t'],
    ['WITH q AS (SELECT z.b FROM dbo.T t CROSS APPLY (SELECT DISTINCT b, k FROM dbo.U) z) UPDATE q SET b = 1;', 't < t u'],
    ['WITH q AS (SELECT z.b FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT b, k FROM dbo.U) z) UPDATE q SET b = 1;', 't < s t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT b AS k FROM dbo.N) z) UPDATE q SET k = 1;', 't < n s t'],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT i.id AS k FROM (SELECT t.*, p.* FROM (SELECT 1 AS v, 2 AS g) s UNPIVOT (x FOR y IN (v, g)) p INTERSECT SELECT NULL, NULL, NULL, NULL, NULL, NULL) i) z) UPDATE q SET k = 1;', 't < t'],
    // SQL Server rejects the rest: UNION takes no change, the others none to their own tables.
    ['WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (SELECT t.b AS k UNION ALL SELECT 1) z) UPDATE q SET k = 1;', ' < s t'],
    ['WITH q AS (SELECT b FROM dbo.T EXCEPT SELECT uid FROM dbo.U) UPDATE q SET b = 1;', ' < t u'],
    ['WITH q AS (SELECT d.k, t.b FROM (SELECT DISTINCT k FROM dbo.U) d, dbo.T t) UPDATE q SET k = 1;', ' < t u'],
    ['WITH q AS (SELECT z.k FROM dbo.S x CROSS APPLY (SELECT DISTINCT 1 AS k FROM dbo.T) z) UPDATE q SET k = 1;', ' < s t'],
    ['WITH q AS (SELECT * FROM q) UPDATE q SET b = 1;', ' < '],
    ['WITH q AS (SELECT DISTINCT b FROM dbo.T) UPDATE q SET b = 1;', ' < t'],
    ['WITH c AS (SELECT * FROM dbo.T), q AS (SELECT DISTINCT b FROM c) UPDATE q SET b = 1;', ' < t'],
    ['WITH q AS (SELECT z.k FROM dbo.S x CROSS APPLY (SELECT DISTINCT u.k FROM dbo.U u) z) UPDATE q SET k = 1;', ' < s u'],
    ['WITH c AS (SELECT * FROM dbo.T), q AS (SELECT z.b FROM dbo.S CROSS APPLY (SELECT DISTINCT b FROM c) z) UPDATE q SET b = 1;', ' < s t'],
  ])('change: %s', async (sql, expected) => expect(await flow(sql)).toBe(expected));
});

describe('a column list proves how many columns a `*` over an xml column gives', () => {
  // Without a column the INSERT takes the first one; the last `*` gives all that are left.
  it.each([
    ['WITH q AS (SELECT x.* FROM dbo.Xa x, dbo.T t) INSERT q VALUES (1, NULL)', 'xa < t xa'],
    ['WITH q AS (SELECT x.*, t.a FROM dbo.Xa x, dbo.T t) INSERT q VALUES (1, NULL, 1)', 'xa < t xa'],
    ['WITH q AS (SELECT t.a, x.* FROM dbo.Xa x, dbo.T t) INSERT q VALUES (1, 1, NULL)', 't < t xa'],
    ['WITH q AS (SELECT y.* FROM (SELECT x.* FROM dbo.Xa x, dbo.T t) y) INSERT q VALUES (1, NULL)', 'xa < t xa'],
  ])('%s', async (sql, links) => {
    expect(await flow(sql)).toBe(links);
  });

  it.each([
    ['WITH q (p1,p2,p3,p4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) UPDATE q SET p3 = NULL;', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) UPDATE q SET p1 = NULL;', 'xa < xa xb'],
    ['WITH q (p1,p2,p3,p4,p5) AS (SELECT a.*, U.uid, x.* FROM dbo.Xa a, dbo.U, dbo.Xb x) UPDATE q SET p3 = NULL;', 'u < u xa xb'],
    ['WITH b AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x), q (p1,p2,p3,p4) AS (SELECT * FROM b) UPDATE q SET p3 = 1;', 'xb < xa xb'],
    ['UPDATE d SET p3 = 1 FROM (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) d (p1,p2,p3,p4);', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT*FROM dbo.Xa/**/,/**/dbo.Xb) UPDATE q SET p3 = NULL;', 'xb < xa xb'],
    ['with[q](P1,[p2],"p3",p4)as(select A.*,x.*from dbo.xa a,dbo.XB x)update Q set[P3]=null;', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT x.*, a.* FROM dbo.Xa a, dbo.Xb x) UPDATE q SET p3 = NULL;', 'xa < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT * FROM dbo.Xa a CROSS JOIN dbo.Xb x) UPDATE q SET p2 = NULL;', 'xa < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) INSERT q (p3) VALUES (1);', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) MERGE q USING dbo.U ON 1=1 WHEN MATCHED THEN UPDATE SET p3 = 1;', 'xb < u xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x) MERGE q USING dbo.U ON 1=0 WHEN NOT MATCHED THEN INSERT (p1) VALUES (1);', 'xa < u xa xb'],
    ['UPDATE d SET d.p3 = 1 FROM (SELECT*FROM(SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x)i(a1,a2,a3,a4))d(p1,p2,p3,p4);', 'xb < xa xb'],
    ['WITH b(a1,a2,a3,a4) AS (SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x), q (p1,p2,p3,p4) AS (SELECT b.* FROM b) UPDATE q SET p1 = 1;', 'xa < xa xb'],
    ['WITH q (p1,p2,p3,p4,p5) AS (SELECT 1, a.*, x.* FROM dbo.Xa a, dbo.Xb x) UPDATE q SET p4 = 1;', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4,p5,p6,p7,p8) AS (SELECT * FROM dbo.Xa a, dbo.T t, dbo.Xb x) UPDATE q SET p4 = 1;', 't < t xa xb'],
    ['WITH q (p1,p2,p3,p4,p5) AS (SELECT p.*, x.* FROM dbo.Xb x, dbo.S PIVOT (MAX(c) FOR g IN ([1],[2])) p) UPDATE q SET p4 = 1;', 'xb < s xb'],
    ['WITH q (p1,p2,p3,p4,p5) AS (SELECT a.*, z.*, x.* FROM dbo.Xa a CROSS JOIN dbo.Xb x CROSS APPLY (SELECT a.aid AS m EXCEPT SELECT 1) z) UPDATE q SET p3 = 1;', 'xa < xa xb'],
    ['WITH q (p1,p2,p3,p4) AS (SELECT TOP 5 WITH TIES a.*, x.* FROM dbo.Xa a, dbo.Xb x ORDER BY a.aid) UPDATE q SET p4 = NULL;', 'xb < xa xb'],
    ['WITH q (p1,p2,p3,p4,p5,p6) AS (SELECT a.*, x.*, a2.* FROM dbo.Xa a, dbo.Xb x, dbo.Xa a2) UPDATE q SET p3 = 1;', 'xb < xa xb'],
    ['WITH q (p0,p1,p2,p3,p4) AS (SELECT t.a, h.*, n.* FROM dbo.T t, dbo.Sp h, dbo.N n) UPDATE q SET p0 = NULL;', 't < n sp t'],
    ['WITH q (p1,p2,p3,p4,p5) AS (SELECT z.*, T.d FROM (SELECT h.*, S.c, S.g FROM dbo.Sp h, dbo.S) z, dbo.T) UPDATE q SET p5 = NULL;', 't < s sp t'],
    // The column set `cs` of Sp stands for `s1` and `s2` in a `*`, so no table is proved.
    ['WITH q (p1,p2,p3,p4,p5,p6) AS (SELECT a.*, h.*, x.* FROM dbo.Xa a, dbo.Sp h, dbo.Xb x) UPDATE q SET p5 = NULL;', ' < sp xa xb'],
    ['WITH q (n0,n1,n2,n3) AS (SELECT z.* FROM dbo.R r CROSS JOIN dbo.Sp p CROSS APPLY (SELECT p.*, r.x AS k0, r.y AS k1 FROM dbo.S) z) UPDATE q SET n1 = NULL;', 'sp < r s sp'],
    ['WITH q (n0,n1,n2,n3) AS (SELECT z.* FROM dbo.R r CROSS JOIN dbo.Sp p CROSS APPLY (SELECT p.*, r.x AS k0, r.y AS k1 FROM dbo.S) z) UPDATE q SET n2 = NULL;', 'r < r s sp'],
  ])('change: %s', async (sql, expected) => expect(await flow(sql)).toBe(expected));
});

describe('a call in three parts is a method of a column in sight, else a function of a database', () => {
  it.each([
    ["Oth.dbo.value('a','b')", 'oth.dbo.value'],
    ["OTH.DBO.VALUE('a','b')", 'oth.dbo.value'],
    ["Oth.dbo.value('a','b') FROM dbo.S Oth", 'oth.dbo.value s'],
    ["\"Oth\"/**/./*x*/[dbo].\r\n\u00a0value('a','b') FROM dbo.D x", 'd oth.dbo.value'],
    ["Oth.dbo.VALUE('(/r)[1]','int') FROM dbo.D AS Oth", 'd oth.dbo.value'],
    ['Oth.dbo.getlevel() FROM dbo.H Oth', 'h oth.dbo.getlevel'],
    ['Oth.dbo.f1(1) FROM dbo.D Oth', 'd oth.dbo.f1'],
    ["Oth.app.value('a','b') FROM dbo.S Oth", 'oth.app.value s'],
    ["Oth.app.f9('a') FROM dbo.S Oth", 'oth.app.f9 s'],
    ["Oth.app.f9('a') WHERE EXISTS (SELECT 1 FROM dbo.S Oth)", 'oth.app.f9 s'],
    ["Oth.dbo.value('a','b') WHERE EXISTS (SELECT 1 FROM dbo.D Oth)", 'd oth.dbo.value'],
    ["Oth.dbo.value('a','b') FROM (SELECT sid FROM dbo.S) Oth", 'oth.dbo.value s'],
    ["1 FROM dbo.S s JOIN dbo.S Oth ON (s.sid = Oth.dbo.value('a','b'))", 'oth.dbo.value s'],
    ["* FROM Oth.dbo.nodes('/r') AS n", 'oth.dbo.nodes'],
    ["1 FROM dbo.D Oth CROSS APPLY Oth.dbo.nodes('/r') AS n", 'd oth.dbo.nodes'],
    ["1 FROM dbo.nodes('/r') AS n", 'nodes'],
    // The column is there, so this is its method.
    ["x.dbo.value('(/r)[1]','int') FROM dbo.D x", 'd'],
    ["D.dbo.value('(/r)[1]','int') FROM dbo.D", 'd'],
    ["n.c.value('.','int') FROM dbo.D Oth CROSS APPLY Oth.dbo.nodes('/r') AS n(c)", 'd'],
    ["1 FROM dbo.D CROSS APPLY dbo.nodes('/r') n(c)", 'd'],
    ["z.dbo.value('(/r)[1]','int') FROM (SELECT x AS y, dbo FROM (SELECT did AS x, dbo FROM dbo.D) i) z", 'd'],
    ["1, (SELECT x.dbo.value('(/r)[1]','int')) FROM dbo.D x", 'd'],
    ["1 FROM dbo.S s JOIN dbo.D x ON (s.sid = x.dbo.value('(/r)[1]','int'))", 'd s'],
    ["1 FROM dbo.D x ORDER BY x.dbo.value('(/r)[1]','int')", 'd'],
    ["x.dbo.value('(/r)[1]','int') FROM dbo.N x", 'n'],
    ["d.dbo.value('(/r)[1]','int') FROM (DELETE dbo.D OUTPUT deleted.dbo) d", 'd'],
  ])('SELECT %s', async (value, reads) => expect((await flow(`SELECT ${value}`)).split('<')[1].trim()).toBe(reads));

  it.each([
    ["UPDATE dbo.D SET did = D.dbo.value('(/r)[1]','int');", 'd < '],
    ["UPDATE dbo.D SET did = 1 OUTPUT inserted.dbo.value('(/r)[1]','int');", 'd < '],
    ["MERGE dbo.D AS x USING dbo.S s ON s.sid = x.did WHEN MATCHED THEN UPDATE SET did = (SELECT TOP 1 x.dbo.value('(/r)[1]','int') FROM dbo.U);", 'd < s u'],
    ["MERGE dbo.T AS Oth USING dbo.S s ON s.sid = Oth.id WHEN MATCHED THEN UPDATE SET a = Oth.dbo.value('a','b');", 't < oth.dbo.value s'],
    ["UPDATE dbo.T SET a = Oth.dbo.value('a','b') FROM dbo.S Oth;", 't < oth.dbo.value s'],
    ["UPDATE dbo.N SET @v = dbo.VALUE('a','b'), a = 1;", 'n < '],
  ])('change: %s', async (sql, expected) => expect(await flow(sql)).toBe(expected));
});

describe('a name that ends in Pivot is an alias, and so is the keyword in delimiters', () => {
  it.each([
    ['WITH q AS (SELECT k1 FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.c, t.b) MyPivot(k1, k2)) UPDATE q SET k1 = 1;', 's < s t'],
    ['WITH q AS (SELECT k1 FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.c, t.b) MyPivot(k2, k1)) UPDATE q SET k1 = 1;', 't < s t'],
    ['WITH q AS (SELECT k1 FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.c, t.b) AS MyUnpivot(k2, k1)) UPDATE q SET k1 = 1;', 't < s t'],
    ['WITH q AS (SELECT b FROM dbo.S x JOIN dbo.T RowPivot (NOLOCK) ON 1=1) UPDATE q SET b = 1;', 't < s t'],
    ['WITH q AS (SELECT * FROM (SELECT id, a, b FROM dbo.T) TPivot (i, j, l) JOIN dbo.S ON sid = i) UPDATE q SET l = 1;', 't < s t'],
    ['WITH q AS (SELECT * FROM dbo.S x CROSS APPLY (SELECT x.c, x.g, x.sid) MyPivot(k1, k2, k3) JOIN dbo.T ON 1=1) UPDATE q SET k1 = 1;', 's < s t'],
    ['WITH q AS (SELECT k1 FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.c, t.b) [Pivot](k2, k1)) UPDATE q SET k1 = 1;', 't < s t'],
    ['WITH q AS (SELECT k1 FROM dbo.S x JOIN dbo.T t ON 1=1 CROSS APPLY (SELECT x.c, t.b) "UNPIVOT"(k2, k1)) UPDATE q SET k1 = 1;', 't < s t'],
    ['WITH q AS (SELECT b FROM dbo.S x JOIN dbo.T [PIVOT] WITH (NOLOCK) ON 1=1) UPDATE q SET b = 1;', 't < s t'],
  ])('%s', async (sql, expected) => expect(await flow(sql)).toBe(expected));
});

describe('the first entry behind DISTINCT, ALL and TOP can start with its label', () => {
  it.each([
    ['TOP 1 b FROM (SELECT DISTINCT b = sid, c FROM dbo.S) q', 's'],
    ['TOP 1 b FROM (SELECT ALL b = 1) q', ''],
    ['DISTINCT b = 5', ''],
    ['ALL b = sid FROM dbo.S WHERE sid = 201', 's'],
    ['DISTINCT/**/[b]/*x*/=/**/sid FROM dbo.S WHERE sid = 201', 's'],
    ['TOP 1 b FROM (SELECT TOP 1 b = sid FROM dbo.S) q', 's'],
    ['TOP 1 b FROM (SELECT TOP (1) PERCENT b = sid FROM dbo.S) q', 's'],
    ['TOP 1 b FROM (SELECT DISTINCT TOP 50 PERCENT WITH TIES b = sid, c FROM dbo.S ORDER BY c) q', 's'],
    ['TOP 1 b FROM (SELECT ALL TOP (1) WITH TIES b = sid, c FROM dbo.S ORDER BY c) q', 's'],
    ['DISTINCT sid = b FROM dbo.S', 's t'],
    ['DISTINCT b', 't'],
    ['DISTINCT TOP 1 b FROM dbo.S', 's t'],
    ['TOP 1 q FROM (SELECT DISTINCT q = b, c FROM dbo.S) z', 's t'],
  ])('SELECT %s', async (value, reads) =>
    expect(await flow(`UPDATE dbo.T SET @v = (SELECT ${value}), a = 1;`)).toBe(`t < ${reads}`));
});

it('reads many of these forms in one statement in linear time', () => {
  const catalog = catalogOf(parts => OBJECTS.find(({ name }) => name === parts.join('.'))?.columns);
  const each = (n: number, part: (i: number) => string, between = ' ') => Array.from({ length: n }, (_, i) => part(i)).join(between);
  const forms: ((n: number) => string)[] = [
    n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT c AS x0, g AS y0 FROM dbo.S) s ${
      each(n, i => `PIVOT (MAX(x${i}) FOR y${i} IN (x${i + 1}, y${i + 1})) p${i}`)})`,
    n => `WITH q AS (SELECT z.k FROM dbo.S x, dbo.T t CROSS APPLY (${each(n, () => 'SELECT DISTINCT * FROM (')}SELECT t.b AS k${
      each(n, i => ` EXCEPT SELECT ${i}) z${i}`, '')}) z) UPDATE q SET k = 1`,
    n => `WITH q AS (SELECT z.k${n} FROM dbo.S x, dbo.T t CROSS APPLY (SELECT DISTINCT t.b AS k0) y ${
      each(n, i => `CROSS APPLY (SELECT k${i} AS k${i + 1} EXCEPT SELECT 1) z${i}`)} CROSS APPLY (SELECT k${n}) z) UPDATE q SET k${n} = 1`,
    n => `${"SELECT 1 AS k WHERE Oth.dbo.value('a', 'b') = (".repeat(n)}1${')'.repeat(n)}`,
    n => `WITH q (a, b) AS (${'SELECT *, * FROM ('.repeat(n)}SELECT c FROM dbo.S${each(n, i => `) z${i}`, '')}) UPDATE q SET b = 1`,
    n => `WITH q (a, b, c, d) AS (${'SELECT * FROM ('.repeat(n)}SELECT a.*, x.* FROM dbo.Xa a, dbo.Xb x${each(n, i => `) z${i}`, '')}) UPDATE q SET c = 1`,
    n => `UPDATE dbo.T SET @v = (SELECT TOP 1 k${n} FROM (SELECT c AS k0 FROM dbo.S) z ${
      each(n, i => `CROSS APPLY (SELECT k${i} AS k${i + 1}, 1 AS v, 2 AS g) z${i} PIVOT (MAX(v) FOR g IN ([a${i}])) p${i}`)})`,
  ];
  for (const form of forms) {
    const cost = (n: number) => readSql(form(n), false, catalog).steps / form(n).length;
    expect(cost(2_000) / cost(500), form(2)).toBeLessThan(1.1);
  }
});

describe('a table variable, a temp table and a rowset function have the columns that the SQL or the function gives', () => {
  const FROM_BULK = "FROM OPENROWSET(BULK 'f', SINGLE_CLOB) x";
  it.each([
    // [declaration in front, value of the variable, tables read]
    ['DECLARE @t TABLE (x int, y int)', 'b FROM @t', 't'],
    ['DECLARE @t TABLE (x int, b int)', 'b FROM @t', ''],
    ['DECLARE @t AS TABLE (x int IDENTITY(1,1), [b] decimal(5,2) DEFAULT (1), INDEX ix (x))', 'B FROM @T', ''],
    ['DECLARE @t TABLE (x int, y int, PRIMARY KEY (x), CHECK (y > 0))', 'b FROM @t t1 WHERE x = 1', 't'],
    ['DECLARE @t TABLE (x int)', 'b FROM (SELECT * FROM @t) q', 't'],
    ['DECLARE @t dbo.Type', 'b FROM @t', ''],
    ['CREATE TABLE #t (x int, y int)', 'b FROM #t', 't'],
    ['CREATE TABLE tempdb..#t (x int, y int)', 'b FROM [#t] AS q', 't'],
    ['CREATE TABLE #t (x int, b int)', 'b FROM #t', ''],
    ['CREATE TABLE #t (x int); ALTER TABLE #t ADD b int', 'b FROM #t', ''],
    ['IF 1 = 1 CREATE TABLE #t (x int) ELSE CREATE TABLE #t (b int)', 'b FROM #t', ''],
    ['CREATE TABLE #t (x int); EXEC dbo.Alters', 'b FROM #t', ''],
    ["CREATE TABLE #t (x int); EXEC ('ALTER TABLE #t ADD b int')", 'b FROM #t', ''],
    ['DECLARE @t TABLE (x int); EXEC dbo.Alters', 'b FROM @t', 't'],
    ['SELECT sid, c INTO #t FROM dbo.S', 'b FROM #t', 's t'],
    ['SELECT sid, c AS b INTO #t FROM dbo.S', 'b FROM #t', 's'],
    ['SELECT * INTO #t FROM dbo.S', 'b FROM #t', 's t'],
    ['SELECT * INTO #t FROM dbo.N', 'b FROM #t', 'n'],
    ['', 'b FROM #made_elsewhere', ''],
    ['', "b FROM OPENXML(@h, '/r')", 't'],
    ['', "id FROM OPENXML(@h, '/r')", ''],
    ['', "b FROM OPENXML(@h, '/r') WITH (b int)", ''],
    ['', "b FROM OPENXML(@h, '/r') WITH dbo.S", 's t'],
    ['', "b FROM OPENXML(@h, '/r') WITH dbo.W", 'w'],
    ['', "b FROM OPENXML(@h, '/r') WITH dbo.N", 'n'],
    ['', "b FROM OPENXML(@h, '/r') x CROSS JOIN dbo.W", 'w'],
    ['', `b ${FROM_BULK}`, 'f t'],
    ['', `bulkcolumn + b ${FROM_BULK}`, 'f t'],
    ['', `BulkColumn ${FROM_BULK}`, 'f'],
    ['', `b ${FROM_BULK} (b)`, 'f'],
    ['', "b FROM OPENROWSET(BULK 'f', FORMATFILE = 'g') x", 'f'],
    ['', 'b FROM dbo.J CROSS APPLY AI_GENERATE_CHUNKS(SOURCE = j, CHUNK_TYPE = FIXED, CHUNK_SIZE = 10) c', 'j t'],
    ['', 'chunk_order FROM dbo.J CROSS APPLY AI_GENERATE_CHUNKS(SOURCE = j, CHUNK_TYPE = FIXED, CHUNK_SIZE = 10) c', 'j'],
    ['', 'ckid FROM CHANGETABLE(CHANGES dbo.Ck, 0) ct', 'ck'],
    ['', 'SYS_CHANGE_OPERATION FROM CHANGETABLE(CHANGES dbo.Ck, 0) ct', 'ck'],
    ['', 'b FROM CHANGETABLE(CHANGES dbo.Ck, 0) ct (v, w, o, c, x, b)', 'ck'],
    ['', 'b FROM CHANGETABLE(CHANGES dbo.Ch, 0) ct', 'ch'],
    ['', 'b FROM CHANGETABLE(VERSION dbo.Ch, (id), (1)) ct', 'ch t'],
    ['', 'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY b) OVER (PARTITION BY c) FROM dbo.S', 's t'],
    ['', 'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY c DESC) OVER (PARTITION BY g) FROM dbo.S', 's'],
  ])('%s; %s', async (before, value, read) => {
    expect(await flow(`${before}; DECLARE @v int, @h int; UPDATE dbo.T SET @v = (SELECT TOP 1 ${value}), a = 1;`)).toBe(`t < ${read}`);
  });

  it('gives each table variable of a body its own columns', async () => {
    const second = 'DECLARE @b TABLE (b int)';
    expect(await flow(`DECLARE @v int; DECLARE @a TABLE (x int); ${second}; UPDATE dbo.T SET @v = (SELECT b FROM @b), a = 1`)).toBe('t < ');
    expect(await flow(`DECLARE @v int; DECLARE @a TABLE (x int); ${second}; UPDATE dbo.T SET @v = (SELECT b FROM @a), a = 1`)).toBe('t < t');
  });
});

describe('a MERGE that only deletes takes the rows of the first table, a named column names its own', () => {
  const merge = (query: string, action: string) => flow(`WITH q AS (${query}) MERGE q USING dbo.R r ON r.rid = q.sid WHEN MATCHED ${action};`);
  const JOIN = 'dbo.U u JOIN dbo.S s ON u.uid = s.sid';
  it.each([
    ['SELECT s.* FROM dbo.U u CROSS JOIN dbo.S s', 'THEN DELETE', 'u'], ['SELECT s.* FROM dbo.S s CROSS JOIN dbo.U u', 'THEN DELETE', 's'],
    [`SELECT s.sid, u.k FROM ${JOIN}`, 'THEN DELETE', 'u'], ['SELECT s.sid FROM (SELECT * FROM dbo.U) u JOIN dbo.S s ON u.uid = s.sid', 'THEN DELETE', 'u'],
    ['SELECT s.sid FROM (VALUES (1)) v (x) CROSS JOIN dbo.S s', 'THEN DELETE', 's'],
    ['SELECT s.sid FROM GENERATE_SERIES(1, 1) g, dbo.S s', 'THEN DELETE', 's'], ['SELECT s.sid FROM dbo.S s, dbo.Ft(1) f', 'THEN DELETE', 's'],
    // A function that reads a table is changed like a view, one that only makes rows is not.
    ['SELECT s.sid FROM dbo.Ft(1) f, dbo.S s', 'THEN DELETE', 'ft'], ['SELECT s.sid FROM (SELECT * FROM dbo.Ft(1)) f, dbo.S s', 'THEN DELETE', 'ft'],
    ['SELECT s.sid FROM dbo.Fr(1) f, dbo.S s', 'THEN DELETE', 's'],
    // A value of its SELECT list names no table of it; a view or function in it is followed.
    ['SELECT s.sid FROM dbo.Fw() f, dbo.S s', 'THEN DELETE', 's'], ['SELECT s.sid FROM dbo.Fn() f, dbo.S s', 'THEN DELETE', 'fn'],
    ['SELECT s.sid FROM dbo.Fp() f, dbo.S s', 'THEN DELETE', 'fp'], ['SELECT s.sid FROM dbo.Fc() f, dbo.S s', 'THEN DELETE', 'fc'],
    ['SELECT s.sid FROM dbo.Vt f, dbo.S s', 'THEN DELETE', 'vt'], ['SELECT s.sid FROM dbo.Vv f, dbo.S s', 'THEN DELETE', 's'],
    ['SELECT s.sid FROM dbo.Vn f, dbo.S s', 'THEN DELETE', 's'],
    // Nothing tells what a function that is not loaded reads, so no other table is named for it.
    ['SELECT s.sid FROM dbo.Gone() f, dbo.S s', 'THEN DELETE', ''], ["SELECT s.sid FROM @x.nodes('/r') n (c), dbo.S s", 'THEN DELETE', 's'],
    ['SELECT s.sid FROM CHANGETABLE(VERSION dbo.Ck, (ckid), (1)) f, dbo.S s', 'THEN DELETE', 's'],
    ['SELECT s.sid FROM CHANGETABLE(CHANGES dbo.Ck, 0) f, dbo.S s', 'THEN DELETE', 's'],
    [`SELECT s.sid, u.k FROM ${JOIN}`, 'AND q.k = 7 THEN UPDATE SET sid = 9 WHEN MATCHED THEN DELETE', 's'],
    [`SELECT s.sid, u.k FROM ${JOIN}`, 'AND q.k = 7 THEN DELETE WHEN MATCHED THEN UPDATE SET sid = 9', 's'],
    [`SELECT s.sid, u.k FROM ${JOIN}`, 'THEN DELETE WHEN NOT MATCHED THEN INSERT (sid) VALUES (5)', 's'],
  ])('%s: %s', async (query, action, changed) => {
    expect((await merge(query, action)).split(' <')[0]).toBe(changed);
  });
});

describe('a DELETE through a query takes its only table', () => {
  it.each([
    ['dbo.Vv f, dbo.S s', 's'], ['dbo.Vn f, dbo.S s', 's'], ['dbo.S s, dbo.Vv f', 's'], ['dbo.Fr(1) f, dbo.S s', 's'], ['dbo.Fw() f, dbo.S s', 's'],
    ['dbo.Ft(1) f, dbo.Vv v, dbo.Fr(1) r', 'ft'], ['dbo.Gone(1) f, dbo.S s', 's'], ['dbo.Gone(1) f, dbo.S s, dbo.Vv v', 's'],
    // SQL Server refuses a query with two tables, one of them behind a view or a function.
    ['dbo.Vt f, dbo.S s', ''], ['dbo.Ft(1) f, dbo.S s', ''],
  ])('%s', async (from, changed) => expect((await flow(`WITH q AS (SELECT 1 AS k FROM ${from}) DELETE q`)).split(' <')[0]).toBe(changed));
});

describe('the words around a name decide what it is', () => {
  it('a compound assignment behind a variable names the written column', async () =>
    expect(await flow('DECLARE @v int; WITH q AS (SELECT s.c, u.k, s.sid FROM dbo.U u, dbo.S s) UPDATE q SET @v = c += 1')).toBe('s < s u'));
  it('a reserved word that is a value takes a name behind it', async () => expect(await valueOf('CURRENT_TIMESTAMP b FROM dbo.S')).toBe('t < s'));
  it('`$IDENTITY` is a value and takes a name behind it', async () => expect(await valueOf('$IDENTITY b FROM dbo.S')).toBe('t < s'));
  it('`output` is a column where a value is expected', async () =>
    expect(await flow('DECLARE @v int; UPDATE dbo.N SET @v = output, a = 1')).toBe('n < n'));
  it('a static method names its type, no column', async () =>
    expect(await flow("DECLARE @g geometry; UPDATE dbo.N SET @g = geometry::Parse('POINT(1 1)'), a = 1")).toBe('n < '));
  // The database lists both names; neither hands on a row.
  it.each([
    ['EXEC dbo.Q WITH RESULT SETS (AS OBJECT dbo.T)', 'dbo.T', undefined], ['INSERT dbo.S (c) VALUES (NEXT VALUE FOR Oth.dbo.Seq)', 'dbo.Seq', 'Oth'],
  ] as const)('%s reads nothing', async (sql, name, database) => {
    const model = await load('model', { database: 'Own', objects: [...OBJECTS, { name: 'dbo.P', type: 'procedure', sql }], listed: [['dbo.P', name, database]] });
    expect(lineageOf(model).filter(link => link.endsWith('>p'))).toEqual([]);
  });
  // The value of a constant condition is not worked out: the server writes S here.
  it.each([['CASE WHEN 1=0 THEN u.k ELSE s.c END'], ['IIF(1=0, u.k, s.c)']])('%s names no wrong table', async entry =>
    expect((await flow(`WITH q AS (SELECT ${entry} AS k FROM dbo.U u, dbo.S s) UPDATE q SET k = 1`)).split(' <')[0]).toBe(''));
});

describe('an entry that only converts or signs one column passes it on, a string names an entry without AS', () => {
  it.each([
    ['CAST(c AS int)'], ['TRY_CAST(c AS int)'], ['CONVERT(int, c)'], ['TRY_CONVERT(int, c)'], ['{fn CONVERT(c, SQL_INTEGER)}'], ['+c'], ['(c)'], ['((CAST((c) AS int)))'],
  ])('UPDATE through %s', async entry => {
    expect(await flow(`WITH q AS (SELECT ${entry} AS k, uid FROM dbo.U, dbo.S) UPDATE q SET k = 1`)).toBe('s < s u');
    expect(await flow(`UPDATE z SET k = 1 FROM dbo.U CROSS APPLY (SELECT ${entry} AS k FROM dbo.S) z`)).toBe('s < s u');
  });

  it.each([
    ["b 'c' FROM dbo.S", 's t'], ["sid 'b' FROM dbo.S", 's'], ["z.b FROM (SELECT sid 'b' FROM dbo.S) z", 's'], ["b FROM (SELECT sid 'x', 1 'b' FROM dbo.S) z", 's'],
    ["b FROM (SELECT sid N'x' FROM dbo.S) z", 's t'],
  ])('SELECT TOP 1 %s', async (value, reads) => expect(await valueOf(value)).toBe(`t < ${reads}`));
});

describe('`*` leaves out hidden columns in SELECT and INSERT and counts them in UPDATE, DELETE and MERGE', () => {
  const objects: SourceObject[] = [
    { name: 'dbo.Hid', columns: ['a', 'b', 'vf:datetime2:hidden', 'vt:datetime2:hidden'] },
    { name: 'dbo.X4', columns: ['c', 'd', 'e', 'f'] }, { name: 'dbo.XV', columns: ['c', 'vf:datetime2'] },
  ];
  const BOTH = 'SELECT h.*, x.* FROM dbo.Hid h, dbo.X4 x', VALUE = 'UPDATE dbo.XV SET @v = (SELECT TOP 1 vf FROM';
  describe.each(LOADS)('%s', by => {
    it.each([
      [`WITH q (a,b,c,d,e,f) AS (${BOTH}) INSERT q (c) VALUES (1)`, 'hid>p p>x4 x4>p'],
      [`WITH q (a,b,s,t,c,d,e,f) AS (${BOTH}) UPDATE q SET c = 1`, 'hid>p p>x4 x4>p'],
      [`WITH q (a,b,s,t,c,d,e,f) AS (${BOTH}) UPDATE q SET b = 1`, 'hid>p p>hid x4>p'],
      [`WITH q (a,b,s,t,c,d,e,f) AS (${BOTH}) MERGE q USING (SELECT 1 z) s ON 1 = 0 WHEN MATCHED THEN UPDATE SET c = 1;`, 'hid>p p>x4 x4>p'],
      [`WITH p AS (${BOTH}), q (a,b,c,d,e,f) AS (SELECT * FROM p) INSERT q (c) VALUES (1)`, 'hid>p p>x4 x4>p'],
      [`WITH p AS (${BOTH}), q (a,b,s,t,c,d,e,f) AS (SELECT * FROM p) UPDATE q SET c = 1`, 'hid>p p>x4 x4>p'],
      [`UPDATE q SET c = 1 FROM (${BOTH}) q (a,b,s,t,c,d,e,f)`, 'hid>p p>x4 x4>p'],
      // An UPDATE inside an INSERT follows its own verb.
      [`INSERT dbo.XV (c) SELECT z.c FROM (UPDATE q SET c = 1 OUTPUT inserted.c FROM (${BOTH}) q (a,b,s,t,c,d,e,f)) z`, 'hid>p p>x4 p>xv x4>p'],
      ['WITH q AS (SELECT h.*, x.* FROM dbo.Hid h, dbo.XV x) INSERT q (vf) VALUES (NULL)', 'hid>p p>xv xv>p'],
      ['WITH q AS (SELECT vf, d FROM dbo.Hid h, dbo.X4 x) INSERT q (vf) VALUES (DEFAULT)', 'hid>p p>hid x4>p'],
      [`${VALUE} dbo.Hid), c = 1`, 'hid>p p>xv'],
      [`${VALUE} (SELECT * FROM dbo.Hid) q), c = 1`, 'hid>p p>xv'],
      [`${VALUE} (SELECT a, b FROM dbo.Hid) q), c = 1`, 'hid>p p>xv xv>p'],
      [`WITH p AS (SELECT * FROM dbo.Hid) ${VALUE} p), c = 1`, 'hid>p p>xv'],
      [`SELECT * INTO #t FROM dbo.Hid; ${VALUE} #t), c = 1`, 'hid>p p>xv xv>p'],
    ])('%s', async (sql, links) => {
      expect(lineageOf(await load(by, { objects: [...objects, { name: 'dbo.P', type: 'procedure', sql }] })).join(' ')).toBe(links);
    });
  });
});
