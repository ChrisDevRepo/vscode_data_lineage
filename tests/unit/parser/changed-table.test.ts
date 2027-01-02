import { describe, expect, it } from 'vitest';
import { buildGraph } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { LOADS, catalogOf, lineageOf, load } from '../helpers/loadPaths';

// A column prefix names the written table; without one, no write link and Write target is marked.
const cases: [string, string, string][] = [
  ['plain', 'WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = 1', ''],
  ['second', 'WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET c = 1', ''],
  ['star alias', 'WITH c AS (SELECT t.*, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET a = 1', 't'],
  ['star alias other', 'WITH c AS (SELECT t.*, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET c = 1', 's'],
  ['star', 'WITH c AS (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET a = 1', ''],
  ['star other', 'WITH c AS (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET d = 1', ''],
  ['list', 'WITH c (p, q) AS (SELECT t.a, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET p = 1', 't'],
  ['list plain', 'WITH c (p, q) AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET q = 1', ''],
  ['derived', 'UPDATE d SET a = 1 FROM (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) d', ''],
  ['derived list', 'UPDATE d SET q = 1 FROM (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) AS d (p, q)', ''],
  ['nested', 'WITH c1 AS (SELECT a, c, id FROM dbo.T JOIN dbo.S ON T.id = S.sid), c2 AS (SELECT a, c, x FROM c1 JOIN dbo.R ON R.rid = c1.id) UPDATE c2 SET a = 1', ''],
  ['nested star', 'WITH c1 AS (SELECT * FROM dbo.T JOIN dbo.S ON T.id = S.sid), c2 AS (SELECT * FROM c1 JOIN dbo.R ON R.rid = c1.id) UPDATE c2 SET c = 1', ''],
  ['merge update', 'WITH c AS (SELECT a, c, id FROM dbo.T JOIN dbo.S ON T.id = S.sid) MERGE c AS t USING dbo.R r ON r.rid = t.id WHEN MATCHED THEN UPDATE SET a = r.x;', ''],
  ['merge insert', 'WITH c AS (SELECT a, b, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) MERGE c AS t USING dbo.R r ON r.rid = t.a WHEN NOT MATCHED THEN INSERT (a, b) VALUES (r.x, 1);', ''],
  ['insert cols', 'WITH c AS (SELECT a, b, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT INTO c (a, b) SELECT x, 1 FROM dbo.R', ''],
  ['insert derived star', 'WITH c AS (SELECT * FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT INTO c (d) SELECT x FROM dbo.R', ''],
  ['variable and column', 'DECLARE @v int; WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET @v = a = 1', ''],
  ['variable then column', 'DECLARE @v int; WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET @v = a, c = 1', ''],
  ['function', 'UPDATE f SET a = 1 FROM dbo.fT() f', 'ft'],
  ['function join', 'UPDATE f SET a = 1 FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id', 'ft'],
  ['cte function join', 'WITH c AS (SELECT f.a, s.c FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id) UPDATE c SET a = 1', 'ft'],
  ['cte function join plain', 'WITH c AS (SELECT a, c FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id) UPDATE c SET a = 1', ''],
  ['pivot source', 'UPDATE t SET a = p.[1] FROM dbo.T t JOIN (SELECT sid, [1], [2] FROM (SELECT sid, c, d FROM dbo.S) q PIVOT (MAX(d) FOR c IN ([1], [2])) pv) p ON p.sid = t.id', 't'],
  ['pivot cte', 'WITH p AS (SELECT * FROM (SELECT sid, c, d FROM dbo.S) q PIVOT (MAX(d) FOR c IN ([1], [2])) pv), c AS (SELECT a, [1] AS v FROM dbo.T JOIN p ON p.sid = T.id) UPDATE c SET a = v', 't'],
  ['unpivot cte', 'WITH c AS (SELECT a, v FROM dbo.T JOIN (SELECT sid, v FROM dbo.S UNPIVOT (v FOR k IN (c, d)) u) z ON z.sid = T.id) UPDATE c SET a = v', 't'],
  ['label eq', 'WITH c AS (SELECT z = a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET z = 1', ''],
  ['label as', 'WITH c AS (SELECT a AS z, c AS y FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET y = 1', ''],
  ['computed beside', 'WITH c AS (SELECT a + 1 AS k, a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = k', ''],
  ['row number', 'WITH c AS (SELECT a, c, ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) AS n FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = n WHERE n > 1', ''],
  ['view member', 'WITH c AS (SELECT a, c FROM dbo.vT JOIN dbo.S ON vT.id = S.sid) UPDATE c SET a = 1', ''],
  ['apply', 'WITH c AS (SELECT a, m FROM dbo.T CROSS APPLY (SELECT MAX(c) AS m FROM dbo.S WHERE S.sid = T.id) q) UPDATE c SET a = m', ''],
  ['case', 'WITH c AS (SELECT [A], [C] FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET [a] = 1', ''],
  ['subquery from update', 'UPDATE c SET c.a = 1 FROM (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) AS c', ''],
  ['top', 'WITH c AS (SELECT TOP (10) a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid ORDER BY b) UPDATE c SET a = 0', ''],
  ['self join', 'WITH c AS (SELECT t.a, u.a AS a2 FROM dbo.T t JOIN dbo.T u ON u.id = t.id) UPDATE c SET a2 = 1', 't'],
  ['left join', 'WITH c AS (SELECT a, c FROM dbo.S LEFT JOIN dbo.T ON T.id = S.sid) UPDATE c SET a = 1', ''],
  ['write', "WITH c AS (SELECT e, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET e.WRITE('x', 0, 1)", ''],
  ['three', 'WITH c AS (SELECT a, c, x FROM dbo.T, dbo.S, dbo.R WHERE T.id = S.sid AND R.rid = T.id) UPDATE c SET x = 1', ''],
  ['INSERT without a column list', 'WITH c AS (SELECT T.a, T.id FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT c VALUES (1, 2)', 't'],
  ['column list beside a star', 'WITH c (p, q, r, s, u) AS (SELECT T.*, S.c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET u = 1', ''],
  ['function beside a grouped query', 'WITH c AS (SELECT f.a FROM dbo.fT() f JOIN (SELECT sid FROM dbo.S GROUP BY sid) g ON g.sid = f.id) UPDATE c SET a = 1', 'ft'],
  ['expression in a listed query', 'WITH c (p, q) AS (SELECT T.a, S.c + S.d FROM dbo.T JOIN dbo.S ON S.sid = T.id) UPDATE c SET p = 1', 't'],
  ['star of a listed query', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d (m, n) JOIN dbo.S ON S.sid = d.m) UPDATE c SET r = 1', ''],
  ['star of a listed query, inside', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d (m, n) JOIN dbo.S ON S.sid = d.m) UPDATE c SET q = 1', ''],
  ['star of a star', 'WITH c (p, q, r, s, u) AS (SELECT d.*, S.c FROM (SELECT * FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET u = 1', ''],
  ['star of a star, inside', 'WITH c (p, q, r, s, u) AS (SELECT d.*, S.c FROM (SELECT * FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET q = 1', ''],
  ['star of plain columns', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET r = 1', ''],
  ['star of a pivot', 'WITH c (p, q, r, s) AS (SELECT pv.*, S.c FROM (SELECT rid, x, y FROM dbo.R) k PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET s = 1', 's'],
  ['star of a pivoted table', 'WITH c (p, q, r, s) AS (SELECT pv.*, S.c FROM dbo.R PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET s = 1', 's'],
  ['column beside a pivot', 'WITH c AS (SELECT pv.[1], c FROM (SELECT rid, x, y FROM dbo.R) k PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET c = 1', 's'],
  ['names without schema', 'WITH c AS (SELECT a, c FROM T JOIN S ON S.sid = T.id) UPDATE c SET c = 1', ''],
  ['star of STRING_SPLIT', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", ''],
  ['star of STRING_SPLIT without ordinal', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with ordinal', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 1) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with (1)', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', (1)) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with +1', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', +1) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with 01', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 01) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with ((1))', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', ((1))) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of STRING_SPLIT with (0)', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', (0)) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of [STRING_SPLIT] with 0', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM [STRING_SPLIT]('1', ',', 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of string_split with NULL', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM string_split('1', ',', NULL) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", ''],
  ['star of OPENJSON', "WITH c (k, v, y, p, q, r, s, u, w, x) AS (SELECT * FROM OPENJSON('[]') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", ''],
  ['star of an own function named like a built-in one', 'WITH c (f, g, p, q, r, s, u, v, w) AS (SELECT * FROM REGEXP_MATCHES(@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', ''],
  ['star of the own function [OPENJSON]', 'WITH c (x1, x2, p, q, r, s, u, v, w) AS (SELECT * FROM [OPENJSON](@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', ''],
  ['star of the own function "openjson"', 'WITH c (x1, x2, p, q, r, s, u, v, w) AS (SELECT * FROM "openjson"(@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', ''],
  ['column of a qualified own function', "WITH c AS (SELECT T.b, r.a FROM dbo.T CROSS APPLY dbo.REGEXP_MATCHES(@w, 'x') r) UPDATE c SET a = 1", 'regexp_matches'],
  ['a built-in cannot write an own function', "WITH c AS (SELECT T.b, r.a FROM dbo.T CROSS APPLY REGEXP_MATCHES(@w, 'x') r) UPDATE c SET a = 1", ''],
  ['column beside an own function named like a built-in one', "WITH c AS (SELECT T.b, r.a FROM dbo.T CROSS APPLY REGEXP_MATCHES(@w, 'x') r) UPDATE c SET b = 1", 't'],
  ['star of an own function, width from the list', "WITH c (f, g, p, q, r, s) AS (SELECT z.*, T.* FROM STRING_SPLIT(@w, ',') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET p = 1", ''],
  ['star of an own function behind the tables', "UPDATE c SET s = 1 FROM (SELECT T.*, S.*, z.* FROM dbo.T CROSS JOIN dbo.S CROSS JOIN STRING_SPLIT(@w, ',') z) c (p, q, r, x, s, u, v, f)", ''],
  ['star with a calculated third argument', "WITH c (f, g, p, q, r, s, u, v, w) AS (SELECT * FROM STRING_SPLIT('1', ',', 1 + 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", ''],
  ['star of a pivot between two tables', 'WITH c (k, l, m, p, q, r, s, u, v, w) AS (SELECT * FROM (SELECT rid, x FROM dbo.R) d PIVOT (MAX(x) FOR rid IN ([1], [2], [3])) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1', ''],
  ['star of the outer table, width from the list', 'UPDATE z SET p6 = 7 FROM dbo.R CROSS APPLY (SELECT R.*, S.sid, S.d, S.c, T.a AS a2 FROM dbo.S CROSS JOIN dbo.T) z (p1, p2, p3, p4, p5, p6, p7)', ''],
  ['nested star of the outer table', 'UPDATE z SET p5 = 7 FROM dbo.R CROSS APPLY (SELECT i.*, S.c FROM (SELECT R.*, T.a FROM dbo.T) i CROSS JOIN dbo.S) z (p1, p2, p3, p4, p5)', ''],
  ['name with the own database', 'WITH c AS (SELECT a, c FROM dbo.T JOIN Own.dbo.S ON S.sid = T.id) UPDATE c SET c = 1', ''],
];

describe.each(LOADS)('the table a change through a joining query reaches (%s)', path => {
  it.each(cases)('%s', async (form, sql, changed) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['id', 'a', 'b', 'e'] },
      { name: 'dbo.S', columns: ['sid', 'c', 'd'] },
      { name: 'dbo.R', columns: ['rid', 'x', 'y'] },
      { name: 'dbo.vT', type: 'view', columns: ['id', 'a'], sql: 'SELECT id, a FROM dbo.T' },
      { name: 'dbo.fT', type: 'function', columns: ['id', 'a'] },
      ...(form.includes('own function') ? ['REGEXP_MATCHES', 'OPENJSON', 'STRING_SPLIT'] : []).map(name => ({ name: `dbo.${name}`, type: 'function' as const, columns: ['id', 'a'] })),
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model).filter(link => link.startsWith('p>'))).toEqual(changed ? [`p>${changed}`] : []);
    if (!changed) expect(model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported).toContain('Write target');
  });
});

/** OUTPUT INTO or a nested change can hand off rows of the written table. */
const handedOn: [string, string, boolean][] = [
  ['MERGE with OUTPUT INTO', 'MERGE dbo.T AS t USING dbo.R r ON r.rid = t.id WHEN MATCHED THEN UPDATE SET a = r.x OUTPUT inserted.a INTO dbo.S;', true],
  ['MERGE that deletes with OUTPUT INTO', 'MERGE dbo.T AS t USING dbo.R r ON r.rid = t.id WHEN NOT MATCHED BY SOURCE THEN DELETE OUTPUT deleted.a INTO dbo.S;', true],
  ['MERGE that only inserts with OUTPUT INTO', 'MERGE dbo.T AS t USING dbo.R r ON r.rid = t.id WHEN NOT MATCHED THEN INSERT (a) VALUES (r.x) OUTPUT inserted.a INTO dbo.S;', false],
  ['INSERT from a MERGE that only inserts', 'INSERT dbo.S SELECT a FROM (MERGE dbo.T AS t USING dbo.R r ON r.rid = t.id WHEN NOT MATCHED THEN INSERT (a) VALUES (r.x) OUTPUT inserted.a) m', false],
  ['OUTPUT INTO a table variable', 'DECLARE @t TABLE (a int); UPDATE dbo.T SET a = 1 OUTPUT inserted.a INTO @t', true],
  ['OUTPUT to the caller', 'UPDATE dbo.T SET a = 1 OUTPUT inserted.a', false],
  ['INSERT with OUTPUT INTO', 'INSERT INTO dbo.T (a) OUTPUT inserted.a INTO dbo.S (c) SELECT x FROM dbo.R', false],
];

describe.each(LOADS)('the changed table that is also read (%s)', path => {
  it.each(handedOn)('%s', async (_form, sql, isRead) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['id', 'a', 'b', 'e'] }, { name: 'dbo.S', columns: ['sid', 'c'] }, { name: 'dbo.R' },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model).includes('t>p')).toBe(isRead);
  });
});

// Exclude only the direct target occurrence. Every SELECT source is a read.
const places: [string, string, string][] = [
  ['DELETE', 'DELETE dbo.T WHERE a = 1', 'p>t:delete'],
  ['DELETE FROM', 'DELETE FROM dbo.T', 'p>t:delete'],
  ['DELETE FROM with a condition', 'DELETE FROM dbo.T WHERE a = 1', 'p>t:delete'],
  ['DELETE FROM without a schema', 'DELETE FROM T WHERE a = 1', 'p>t:delete'],
  ['DELETE TOP FROM', 'DELETE TOP (5) FROM dbo.T', 'p>t:delete'],
  ['DELETE and fill', 'DELETE FROM dbo.T; INSERT INTO dbo.T (a) SELECT c FROM dbo.S', 'p>t s>p'],
  ['DELETE by an alias', 'DELETE x FROM dbo.T x WHERE x.a = 1', 'p>t:delete'],
  ['DELETE by its name', 'DELETE T FROM dbo.T WHERE T.a = 1', 'p>t:delete'],
  ['DELETE with a join', 'DELETE x FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p'],
  ['DELETE FROM with a second FROM', 'DELETE FROM dbo.T FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p'],
  ['DELETE without a schema, its place with one', 'DELETE T FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p'],
  ['DELETE with the own database', 'DELETE FROM Own.dbo.T FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p'],
  ['DELETE by a subquery', 'DELETE FROM dbo.T WHERE a IN (SELECT c FROM dbo.S)', 'p>t:delete s>p'],
  ['DELETE by a subquery of itself', 'DELETE FROM dbo.T WHERE id NOT IN (SELECT MIN(id) FROM dbo.T GROUP BY a)', 'p>t:delete t>p'],
  ['DELETE joined to itself', 'DELETE x FROM dbo.T x JOIN dbo.T y ON y.a = x.a AND y.id < x.id', 'p>t:delete t>p'],
  ['DELETE by name, joined to itself', 'DELETE dbo.T FROM dbo.T JOIN dbo.T y ON y.a = T.a AND y.id < T.id', 'p>t:delete t>p'],
  ['DELETE that hands its rows on', 'DELETE FROM dbo.T OUTPUT deleted.a INTO dbo.S (c)', 'p>s p>t:delete t>p'],
  ['DELETE that shows its rows', 'DELETE FROM dbo.T OUTPUT deleted.a', 'p>t:delete'],
  ['DELETE beside a read of its own', 'DELETE FROM dbo.T; SELECT a FROM dbo.T', 'p>t:delete t>p'],
  ['DELETE through a CTE', 'WITH d AS (SELECT a, ROW_NUMBER() OVER (PARTITION BY a ORDER BY id) n FROM dbo.T) DELETE FROM d WHERE n > 1', 'p>t:delete t>p'],
  ['DELETE through a CTE of a CTE', 'WITH c AS (SELECT a, id FROM dbo.T), d AS (SELECT a FROM c) DELETE FROM d', 'p>t:delete t>p'],
  ['UPDATE through a CTE that joins', 'WITH d AS (SELECT x.a FROM dbo.T x JOIN dbo.V v ON v.id = x.id) UPDATE d SET a = 1', 'p>t v>p t>p'],
  ['DELETE through a CTE with an alias', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE x FROM d x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p t>p'],
  ['DELETE through a CTE that a subquery reads too', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE FROM d WHERE id IN (SELECT MAX(id) FROM d)', 'p>t:delete t>p'],
  ['DELETE through a CTE that a join reads too', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE x FROM d x JOIN d y ON y.a = x.a AND y.id < x.id', 'p>t:delete t>p'],
  ['DELETE through a CTE whose own CTE is read too', 'WITH c AS (SELECT a, id FROM dbo.T), d AS (SELECT a, id FROM c) DELETE FROM d WHERE id IN (SELECT MAX(id) FROM c)', 'p>t:delete t>p'],
  ['DELETE through a CTE beside another one read twice', 'WITH c AS (SELECT sid FROM dbo.S), d AS (SELECT a, id FROM dbo.T) DELETE d FROM d JOIN c x ON x.sid = d.id JOIN c y ON y.sid = d.a', 'p>t:delete s>p t>p'],
  ['DELETE through a subquery', 'DELETE d FROM (SELECT TOP (5) a FROM dbo.T ORDER BY id) d', 'p>t:delete t>p'],
  ['UPDATE', 'UPDATE dbo.T SET a = b WHERE a = 1', 'p>t'],
  ['UPDATE by an alias', 'UPDATE x SET a = x.b FROM dbo.T x WHERE x.a = 1', 'p>t'],
  ['UPDATE with a join', 'UPDATE x SET a = s.c FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t s>p'],
  ['UPDATE by its full name with a join', 'UPDATE dbo.T SET a = s.c FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t s>p'],
  ['UPDATE from itself', 'UPDATE x SET a = y.a FROM dbo.T x JOIN dbo.T y ON y.id = x.b', 'p>t t>p'],
  ['UPDATE from a subquery of itself', 'UPDATE dbo.T SET a = (SELECT MAX(a) FROM dbo.T)', 'p>t t>p'],
  ['UPDATE that gives a value to a variable', 'DECLARE @v int; UPDATE x SET @v = x.a, b = 1 FROM dbo.T x', 'p>t'],
  ['UPDATE through a CTE that a model also reads', 'DECLARE @m varbinary(max); WITH d AS (SELECT id, a FROM dbo.T) UPDATE x SET a = 1 FROM d x JOIN PREDICT(MODEL = @m, DATA = d AS y) WITH (s float) AS p ON p.id = x.id', 'p>t t>p'],
  ['UPDATE beside a model that reads another CTE', 'DECLARE @m varbinary(max); WITH c AS (SELECT sid FROM dbo.S), d AS (SELECT id, a FROM dbo.T) UPDATE x SET a = 1 FROM d x JOIN PREDICT(MODEL = @m, DATA = c AS y) WITH (s float) AS p ON p.sid = x.id', 'p>t s>p t>p'],
  ['UPDATE through a view', 'UPDATE x SET a = 1 FROM dbo.V x', 'p>v'],
  ['UPDATE of a same-named table in another schema', 'UPDATE dbo.T SET a = x.a FROM stg.T x WHERE x.id = 1', 'p>t stg.t>p'],
  ['UPDATE of a table beside a CTE of its name', 'WITH T AS (SELECT sid AS id FROM dbo.S) UPDATE dbo.T SET a = 1 FROM dbo.T x JOIN T ON T.id = x.id', 'p>t s>p'],
  ['MERGE', 'MERGE dbo.T AS x USING dbo.S s ON s.sid = x.id WHEN MATCHED THEN UPDATE SET a = s.c;', 'p>t s>p'],
  ['MERGE from itself', 'MERGE dbo.T AS x USING (SELECT MAX(id) id FROM dbo.T) s ON s.id = x.id WHEN MATCHED THEN DELETE;', 'p>t t>p'],
  ['MERGE into a CTE', 'WITH d AS (SELECT id, a FROM dbo.T) MERGE d USING dbo.S s ON s.sid = d.id WHEN MATCHED THEN UPDATE SET a = s.c;', 'p>t s>p t>p'],
  ['INSERT into a CTE', 'WITH d AS (SELECT a FROM dbo.T) INSERT INTO d (a) SELECT c FROM dbo.S', 'p>t s>p t>p'],
  ['INSERT from itself', 'INSERT INTO dbo.T (a) SELECT b FROM dbo.T', 'p>t t>p'],
];

describe.each(LOADS)('direct targets and independent sources (%s)', path => {
  it.each(places)('%s', async (_form, sql, links) => {
    const table = { name: 'dbo.T', columns: ['id', 'a', 'b'] };
    const model = await load(path, { database: 'Own', objects: [
      table, ...(sql.includes('stg.T') ? [{ ...table, name: 'stg.T' }] : []), { name: 'dbo.S', columns: ['sid', 'c'] },
      { name: 'dbo.V', type: 'view', columns: ['id', 'a'] }, { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model).sort()).toEqual(links.split(' ').sort());
  });
});

// A variable has no object identity. Named relations and calls inside its expression still count.
describe.each(LOADS)('objects in SET expressions (%s)', path => {
  it.each([
    ['UPDATE dbo.T SET @v = a', 'p>t'],
    ['UPDATE dbo.T SET @v = a = 1', 'p>t'],
    ['UPDATE dbo.T SET @v += a, b = 1', 'p>t'],
    ['UPDATE dbo.T SET @v = CASE WHEN b=1 THEN a ELSE 0 END, b=1', 'p>t'],
    ['UPDATE dbo.T SET @v = dbo.f(a), b=1', 'f>p p>t'],
    ['UPDATE dbo.T SET @v = (SELECT MAX(a) FROM dbo.T), b=1', 'p>t t>p'],
    ['UPDATE dbo.T SET @v = IIF(EXISTS (SELECT T.a FROM dbo.S),1,0), b=1', 'p>t s>p'],
    ['UPDATE dbo.T SET @v = (SELECT MAX(T.a) FROM (dbo.S JOIN dbo.U ON sid = id)), b=1', 'p>t s>p u>p'],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 f.a FROM dbo.fT2(a) f), b=1', 'ft2>p p>t'],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 c FROM dbo.S CROSS APPLY dbo.fT2(c) f), b=1', 'ft2>p p>t s>p'],
    ['UPDATE t SET @v=z.k,b=1 FROM dbo.T t CROSS APPLY (SELECT t.a k) z', 'p>t'],
    ['UPDATE t SET @v=z.k,b=1 FROM dbo.T t CROSS APPLY (VALUES (1),(t.a)) z(k)', 'p>t'],
    ["UPDATE t SET @v=z.value,b=1 FROM dbo.T t CROSS APPLY STRING_SPLIT(CAST(t.a AS varchar(9)), ',') z", 'p>t'],
    ['UPDATE t SET @v=z.value,b=1 FROM dbo.T t CROSS APPLY OPENJSON(t.payload) z', 'p>t'],
    ["UPDATE t SET @v=n.x.value('.', 'int'),b=1 FROM dbo.T t CROSS APPLY t.doc.nodes('/x') n(x)", 'p>t'],
    ['UPDATE t SET @v=z.k,b=1 FROM dbo.T t CROSS APPLY (SELECT 1 k EXCEPT SELECT t.a UNION ALL SELECT t.b) z', 'p>t'],
    ['WITH q AS (SELECT t.b, 1 k FROM dbo.T t CROSS JOIN dbo.S s) UPDATE q SET @v=k,b=1', 'p>t s>p t>p'],
    ['UPDATE q SET @v=k,b=1 FROM (SELECT t.b, s.c k FROM dbo.T t CROSS JOIN dbo.S s) q', 'p>t s>p t>p'],
    ['MERGE dbo.T AS t USING dbo.S s ON s.sid=t.id WHEN MATCHED THEN UPDATE SET @v=t.b;', 'p>t s>p'],
    ['MERGE dbo.T AS t USING dbo.S s ON s.sid=t.id WHEN MATCHED THEN UPDATE SET @v=(SELECT MAX(a) FROM dbo.U), b=1;', 'p>t s>p u>p'],
  ])('%s', async (sql, links) => {
    const model = await load(path, { objects: [
      { name: 'dbo.T', columns: ['id', 'a', 'b', 'payload:nvarchar', 'doc:xml'] },
      { name: 'dbo.S', columns: ['sid', 'c'] }, { name: 'dbo.U', columns: ['id', 'a'] },
      { name: 'dbo.f', type: 'function' }, { name: 'dbo.fT2', type: 'function', columns: ['a'] },
      { name: 'dbo.P', type: 'procedure', sql: `DECLARE @v int; ${sql}` },
    ] });
    expect(lineageOf(model)).toEqual(links.split(' '));
  });
});

it('reads nested assignments and independent subqueries in linear time', () => {
  const steps = (n: number) => readSql(`UPDATE dbo.T SET @v = ${'('.repeat(n)}a${')'.repeat(n)}${' + (SELECT MAX(c) FROM dbo.S)'.repeat(n)}`
    + `${', @v = a'.repeat(n)}`, false).steps;
  expect(steps(2_000) / steps(1_000)).toBeLessThan(2.1);
});

it('follows a write through chained queries in linear time', () => {
  const steps = (n: number) => readSql(`WITH q0 AS (SELECT t.b, s.c + 1 AS k FROM dbo.T t CROSS JOIN dbo.S s)${
    Array.from({ length: n }, (_, i) => `, q${i + 1} AS (SELECT b, k + k AS k FROM q${i})`).join('')} UPDATE q${n} SET @v = k, b = 1`, false).steps;
  expect(steps(2_000) / steps(1_000)).toBeLessThan(2.1);
});

describe.each(LOADS)('columns of a table that is not certain (%s)', path => {
  const run = async (sql: string) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['id', 'a'] }, { name: 'stg.Only', columns: ['oid', 'z'] }, { name: 'dbo.P', type: 'procedure', sql },
    ] });
    return {
      writes: lineageOf(model).filter(link => link.startsWith('p>')),
      unsupported: model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported ?? [],
    };
  };

  it('requires a prefix on a joined table without a schema and marks Write target without one', async () => {
    expect(await run('WITH c AS (SELECT a, z FROM dbo.T JOIN Only ON oid = id) UPDATE c SET z = 1'))
      .toEqual({ writes: [], unsupported: ['Write target'] });
    expect(await run('WITH c AS (SELECT a, Only.z FROM dbo.T JOIN Only ON oid = id) UPDATE c SET z = 1'))
      .toEqual({ writes: ['p>stg.only'], unsupported: [] });
  });

  it('does not guess from catalog columns beside a table not loaded', async () =>
    expect(await run('WITH c AS (SELECT a, z9 FROM dbo.T JOIN dbo.Missing ON 1 = 1) UPDATE c SET a = 1'))
      .toEqual({ writes: [], unsupported: ['Write target'] }));

  it('gives an unprefixed column to the only table, but marks Write target across two tables', async () => {
    expect(await run('WITH c AS (SELECT a, added, k FROM dbo.T CROSS JOIN (SELECT 1 AS k) z) UPDATE c SET added = 1'))
      .toEqual({ writes: ['p>t'], unsupported: [] });
    expect(await run('WITH c AS (SELECT z.added FROM stg.Only CROSS APPLY (SELECT added FROM dbo.T) z) UPDATE c SET added = 1'))
      .toEqual({ writes: [], unsupported: ['Write target'] });
  });

  it('does not count pivot star width from a column list', async () =>
    expect(await run('WITH c (p, q, r, s, u) AS (SELECT pv.*, S.c, T.a FROM dbo.R PIVOT (MAX(y) FOR x IN ([1], [2])) pv '
      + 'JOIN dbo.S ON S.sid = pv.rid JOIN dbo.T ON T.id = pv.rid) UPDATE c SET u = 1'))
      .toEqual({ writes: [], unsupported: ['Write target'] }));

  it.each(['v', 'p'])('does not count back from the end behind a star across joined tables: %s', async column =>
    expect(await run(`WITH c (p, q, r, s, u, v) AS (SELECT * FROM dbo.Missing a CROSS JOIN dbo.Gone b CROSS JOIN dbo.T) UPDATE c SET ${column} = 1`))
      .toEqual({ writes: [], unsupported: ['Write target'] }));

  it('RESULT SETS (AS OBJECT T) reads no rows', async () =>
    expect(await run('EXEC dbo.Other WITH RESULT SETS (AS OBJECT dbo.T)'))
      .toEqual({ writes: [], unsupported: [] }));
});

it('ends a star over stars that doubles its columns', () => {
  const nested = Array.from({ length: 20 }, (_, i) => `c${i + 1} AS (SELECT a.*, b.* FROM c${i} a JOIN c${i} b ON 1 = 1)`);
  const sql = `WITH c0 AS (SELECT * FROM dbo.T), ${nested.join(', ')}, c (p, q) AS (SELECT c20.*, S.c FROM c20 JOIN dbo.S ON 1 = 1) UPDATE c SET q = 1`;
  const catalog = catalogOf(() => ['id', 'a']);
  expect(readSql(sql, false, catalog).steps).toBeLessThan(50_000);
});

it.each([
  ['a read-only query', 'WITH q AS (SELECT z.a FROM dbo.T t CROSS APPLY (SELECT a, c FROM (SELECT * FROM dbo.S UNION SELECT * FROM dbo.S) s) z) UPDATE q SET a = 1', ['T']],
  ['a DISTINCT beside a star, INSERT', 'WITH q AS (SELECT x.* FROM dbo.X x CROSS JOIN (SELECT DISTINCT i FROM dbo.S) l) INSERT INTO q SELECT 1, 2', ['X']],
  ['a UNION beside a star, MERGE', 'WITH q AS (SELECT x.* FROM (SELECT i FROM dbo.S UNION SELECT f FROM dbo.L2) l CROSS JOIN dbo.X x) MERGE q USING dbo.L2 h ON 1=1 WHEN MATCHED THEN DELETE;', ['X']],
  ['a CTE that names itself', 'WITH q AS (SELECT a FROM q) DELETE q', []],
])('ends the search for the changed table behind %s, without a catalog', (_form, sql, changed) =>
  expect(readSql(sql, false).names.filter(({ use }) => use === 'write' || use === 'delete').map(({ parts }) => parts.at(-1))).toEqual(changed));

it('passes over a pivot beside the only table a change can reach, without a catalog', () =>
  expect(readSql('WITH q (p, m, r) AS (SELECT pv.*, t.* FROM (SELECT c, 1 AS y FROM dbo.S) k PIVOT (MAX(y) FOR c IN ([303])) pv CROSS JOIN dbo.T t) UPDATE q SET r = 1', false).names
    .filter(({ use }) => use === 'write').map(({ parts }) => parts)).toEqual([['dbo', 'T']]));

it('keeps the text around a damaged column list', () =>
  expect(readSql('WITH c (1, q) AS (SELECT T.a, S.c FROM dbo.T JOIN dbo.S ON 1 = 1) UPDATE c SET q = 1', false).names
    .filter(({ use }) => use === 'write').map(({ parts }) => parts)).toEqual([['dbo', 'S']]));

it.each([
  ['a change of variables', (tables: string) => `WITH q AS (SELECT 1 AS a FROM ${tables}) UPDATE q SET @v = a`],
  ['a value behind a star', (tables: string) => `UPDATE dbo.T SET @v = (SELECT TOP 1 0 + b FROM (SELECT * FROM ${tables}) y)`],
  ['a column list', (tables: string) => `WITH q (a, b) AS (SELECT * FROM (SELECT * FROM ${tables}) y) UPDATE q SET a = 1`],
])('reads one list of 150,000 tables in %s', (_form, sql) =>
  expect(readSql(sql(Array(150_000).fill('dbo.T').join()), false).names.length).toBeGreaterThanOrEqual(150_000));

it.each(LOADS)('a table of another server stays there when its database is named like the own one (%s)', async path => {
  const model = await load(path, { database: 'Own', objects: [
    { name: 'dbo.T' }, { name: 'dbo.S' }, { name: 'dbo.P', type: 'procedure',
      sql: "INSERT INTO OPENDATASOURCE('p', 'c').Own.dbo.T (a) SELECT a FROM OPENROWSET('p', 'c', Own.dbo.S) s" },
  ] });
  expect(lineageOf(model)).toEqual(['openrowset.own.dbo.s>p', 'p>opendatasource.own.dbo.t']);
});

it.each(LOADS)('COPY INTO a table named without its schema writes it, and a query behind it reads it (%s)', async path => {
  const model = await load(path, { database: 'Own', objects: [
    { name: 'stg.Only' }, { name: 'dbo.P', type: 'procedure',
      sql: "COPY INTO Only FROM 'https://x.blob.core.windows.net/a/b.csv'; SELECT * FROM Only" },
  ] });
  expect(lineageOf(model)).toEqual(expect.arrayContaining(['p>stg.only', 'stg.only>p']));
});

it.each(LOADS)('an own function named like a built-in one is found in the schema of the caller, then in dbo (%s)', async path => {
  const own = (name: string) => ({ name, type: 'function' as const, columns: ['line', 'item'] });
  const model = await load(path, { database: 'Own', objects: [
    own('dbo.STRING_SPLIT'), own('stg.STRING_SPLIT'), { name: 'dbo.T', columns: ['id', 'line'] }, { name: 'dbo.S', columns: ['sid', 'c'] },
    { name: 'dbo.P', type: 'procedure', sql: "UPDATE dbo.T SET @v = (SELECT TOP 1 line FROM STRING_SPLIT(@w, ',')), id = 1" },
    { name: 'dbo.Q', type: 'procedure', sql: "WITH c AS (SELECT T.id, z.item FROM dbo.T CROSS APPLY STRING_SPLIT(@w, ',') z) UPDATE c SET item = 1" },
  ] });
  expect(lineageOf(model)).toEqual(['p>t', 't>q']);
});

it.each(LOADS)('a built-in rowset never hides the sole table beside the call (%s)', async path => {
  const own = (name: string) => ({ name, type: 'function' as const, columns: ['id', 'a'] });
  const change = (name: string, sql: string) => ({ name: `dbo.${name}`, type: 'procedure' as const, sql });
  const model = await load(path, { database: 'Own', objects: [own('dbo.STRING_SPLIT'), own('dbo.OPENJSON'), { name: 'dbo.U' }, { name: 'dbo.V' },
    change('Named', "WITH c AS (SELECT z9, value FROM dbo.U CROSS APPLY STRING_SPLIT(@w, ',')) UPDATE c SET z9 = 7"),
    change('Star', 'WITH c AS (SELECT * FROM dbo.U CROSS APPLY OPENJSON(@w)) UPDATE c SET z9 = 7'),
    change('Either', "WITH c AS (SELECT value FROM dbo.V CROSS APPLY STRING_SPLIT(@w, ',')) UPDATE c SET value = 7"),
  ] });
  expect(lineageOf(model).filter(link => !/>(named|star|either)$/.test(link))).toEqual(['either>v', 'named>u', 'star>u']);
});

it('a case-sensitive catalog distinguishes a qualified function from the built-in rowset', async () => {
  const model = await load('model', { database: 'Own', caseSensitive: true, objects: [
    { name: 'dbo.string_split', type: 'function', columns: ['id', 'a'] }, { name: 'dbo.T', columns: ['id', 'b'] },
    { name: 'dbo.P', type: 'procedure', sql: "WITH c AS (SELECT string_split.a, T.b FROM dbo.T CROSS APPLY string_split(@w, ',')) UPDATE c SET a = 7" },
    { name: 'dbo.Q', type: 'procedure', sql: "WITH c AS (SELECT r.a, T.b FROM dbo.T CROSS APPLY dbo.string_split(@w, ',') r) UPDATE c SET a = 7" },
  ] });
  expect(lineageOf(model)).toEqual(['Q>string_split', 'T>P', 'T>Q', 'string_split>Q']);
});

it.each(LOADS)('a star in a value does not supply an object (%s)', async path => {
  const change = (name: string, sql: string) => ({ name: `dbo.${name}`, type: 'procedure' as const, sql });
  const model = await load(path, { database: 'Own', objects: [
    { name: 'dbo.T', columns: ['id', 'a', 'b'] }, { name: 'dbo.U', columns: ['id', 'a'] }, { name: 'dbo.S', columns: ['sid', 'c'] },
    change('Outer', 'UPDATE dbo.T SET @v = (SELECT MAX(a + c) FROM (SELECT x.*, S.c FROM dbo.S) q), b = 7 FROM dbo.U x'),
    change('Changed', 'UPDATE dbo.T SET @v = (SELECT MAX(a + c) FROM (SELECT T.*, S.c FROM dbo.S) q), b = 7'),
  ] });
  expect(lineageOf(model)).toEqual(['changed>t', 'outer>t', 's>changed', 's>outer', 'u>outer']);
});

it.each(LOADS)('a column list over a single table and built-in rowsets still writes that table (%s)', async path => {
  const change = (name: string, list: string, select: string, column: string) => ({ name: `dbo.${name}`, type: 'procedure' as const,
    sql: `WITH c (${list}) AS (SELECT ${select} FROM dbo.T CROSS JOIN STRING_SPLIT(@w, ',') y CROSS JOIN STRING_SPLIT(@w, ',') z) UPDATE c SET ${column} = 1` });
  const model = await load(path, { database: 'Own', objects: [
    { name: 'dbo.STRING_SPLIT', type: 'function', columns: ['line', 'item'] }, { name: 'dbo.T', columns: ['id', 'a'] },
    change('Behind', 'p, q, r, s, a', 'y.*, z.*, T.a', 'a'),
    change('Before', 'a, p, q, r, s', 'T.a, y.*, z.*', 'a'),
    change('Around', 'i, p, q, a, r, s, j, b', 'T.id, y.*, T.a, z.*, T.*', 'b'),
    change('Between', 'p, q, a, r, s', 'y.*, T.a, z.*', 'a'),
    change('Within', 'p, q, r, s, a', 'y.*, z.*, T.a', 'p'),
  ] });
  expect(lineageOf(model).filter(link => link.endsWith('>t'))).toEqual(['around>t', 'before>t', 'behind>t', 'between>t', 'within>t']);
});

it.each(LOADS)('a star before a column-listed position across joined tables marks Write target (%s)', async path => {
  const change = (name: string, sql: string) => ({ name: `dbo.${name}`, type: 'procedure' as const, sql });
  // With a column set, `*` gives only `id` and `cs`.
  const from = 'FROM dbo.Sparse h CROSS JOIN dbo.T CROSS JOIN dbo.S';
  const model = await load(path, { database: 'Own', objects: [
    { name: 'dbo.STRING_SPLIT', type: 'function', columns: ['line', 'item'] },
    { name: 'dbo.Sparse', columns: ['id', 's1', 's2', 's3', 'cs:xml'] }, { name: 'dbo.T', columns: ['tid', 'a'] }, { name: 'dbo.S', columns: ['sid', 'c'] },
    change('Listed', `WITH c (p, q, r, s) AS (SELECT h.*, T.a, S.c ${from}) UPDATE c SET r = 1`),
    change('Deeper', `WITH b (p, q, r, s) AS (SELECT h.*, T.a, S.c ${from}), c (p, q, r, s) AS (SELECT * FROM b) UPDATE c SET r = 1`),
    change('Nested', `WITH c (p, q, r, s) AS (SELECT * FROM (SELECT h.*, T.a, S.c ${from}) z) UPDATE c SET r = 1`),
    change('Twice', `WITH c (p, q, r, s) AS (SELECT * FROM (SELECT * FROM (SELECT h.*, T.a, S.c ${from}) y) z) UPDATE c SET s = 1`),
    change('Beside', `WITH c (p, q, r, s, t, u) AS (SELECT h.*, y.*, T.a, S.c ${from} CROSS JOIN STRING_SPLIT(@w, ',') y) UPDATE c SET r = 1`),
    change('Absorbed', `WITH c (p, q, r, s, t, u, v, w) AS (SELECT h.*, T.a, S.c, x.* ${from} CROSS JOIN OPENXML(@h, '/r') x) UPDATE c SET r = 1`),
    change('Named', `WITH c AS (SELECT h.*, T.a, S.c ${from}) UPDATE c SET a = 1`),
    change('Within', "WITH b (p, q, r) AS (SELECT y.*, T.a FROM dbo.T CROSS JOIN STRING_SPLIT(@w, ',') y), c (x, y, z) AS (SELECT * FROM b) UPDATE c SET z = 1"),
  ] });
  expect(lineageOf(model).filter(link => />(sparse|t|s)$/.test(link))).toEqual(['named>t', 'within>t']);
  for (const name of ['listed', 'deeper', 'nested', 'twice', 'beside', 'absorbed']) {
    expect(model.nodes.find(n => n.id === `[dbo].[${name}]`)?.unsupported).toContain('Write target');
  }
});

it.each(LOADS)('a star without a column that was dropped behind the load names no wrong table (%s)', async path =>
  // H has only `id` and `a` on the server, which changes T.
  expect(lineageOf(await load(path, { database: 'Own', objects: [
    { name: 'dbo.H', columns: ['id', 'a', 'dropped'] }, { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.S', columns: ['i', 'c'] },
    { name: 'dbo.P', type: 'procedure', sql: 'WITH c (p, q, r, s) AS (SELECT h.*, T.a, S.c FROM dbo.H h CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET r = 1' },
  ] }))).not.toContain('p>h'));

describe.each(LOADS)('projected columns in correlated queries (%s)', path => {
  // Prefixed columns identify their target; unprefixed columns across joins mark Write target.
  it.each([
    ['dbo.T t CROSS APPLY (SELECT t.*, s.c FROM dbo.S s) z', 't'],
    ['dbo.T AS [t] CROSS APPLY (SELECT [t].*, [s].c FROM dbo.S AS [s]) AS [z]', 't'],
    ['dbo.T t CROSS APPLY (SELECT t.*, s.c FROM dbo.U t CROSS JOIN dbo.S s) z', 'u'],
    ['dbo.T t CROSS APPLY (SELECT t.*, s.c FROM dbo.S s WHERE EXISTS (SELECT 1 FROM dbo.U t)) z', 't'],
    ['dbo.U u CROSS JOIN dbo.T t CROSS APPLY (SELECT t.*, s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS JOIN dbo.U u CROSS APPLY (SELECT t.*, s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT t.a, s.* FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT t.a, * FROM dbo.S s) z', 't'],
    ['dbo.T t OUTER APPLY (SELECT t.*, s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT d.* FROM (SELECT t.*, s.c FROM dbo.S s) d) z', 't'],
    ['(SELECT x.* FROM dbo.T x) t CROSS APPLY (SELECT t.*, s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT s.c, t.* FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.S s) z', ''],
    ['dbo.T t CROSS APPLY (SELECT b AS a,s.c FROM dbo.S s) z', ''],
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.S s CROSS JOIN dbo.L2 l) z', ''],
    ['dbo.T t CROSS APPLY (SELECT b AS a,s.c FROM dbo.S s CROSS JOIN dbo.L2 l) z', ''],
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.U u CROSS JOIN dbo.S s) z', ''],
    ['dbo.T CROSS APPLY (SELECT dbo.T.*,s.c FROM (SELECT * FROM dbo.U) T CROSS JOIN dbo.S s) z', 't'],
    ['dbo.T CROSS APPLY (SELECT dbo.T.a,s.c FROM (SELECT * FROM dbo.U) T CROSS JOIN dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT z1.* FROM dbo.L2 l CROSS APPLY (SELECT a,s.c FROM dbo.S s) z1) z', ''],
    ['dbo.T t CROSS APPLY (SELECT z1.* FROM dbo.U u CROSS APPLY (SELECT a,s.c FROM dbo.S s) z1) z', ''],
    ['dbo.T t CROSS JOIN dbo.L2 l CROSS APPLY (SELECT a,s.c FROM dbo.S s) z', ''],
    ['dbo.T t CROSS APPLY (SELECT p.a,p.c FROM (SELECT a,s.c FROM dbo.S s) p) z', ''],
    ['dbo.T t CROSS JOIN dbo.U u CROSS APPLY (SELECT t.a,u.b AS c) z', 't', 'u'],
    ['dbo.T t CROSS JOIN dbo.U u CROSS APPLY (SELECT t.*,u.b AS c) z', 't', 'u'],
  ])('updates each projected column at its source in %s', async (tables, source, other = 's') => {
    const sql = (column: string) => `WITH q AS (SELECT z.* FROM ${tables}) UPDATE q SET ${column}=50;`;
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.U', columns: ['a', 'b'] },
      { name: 'dbo.S', columns: ['i', 'c', 'g'] }, { name: 'dbo.L2', columns: ['f'] },
      { name: 'dbo.AWrite', type: 'procedure', sql: sql('a') },
      { name: 'dbo.CWrite', type: 'procedure', sql: sql('c') },
    ] });
    const expected = source ? [`awrite>${source}`, `cwrite>${other}`] : [`cwrite>${other}`];
    expect(lineageOf(model).filter(link => /^(a|c)write>/.test(link))).toEqual(expected);
    if (!source) expect(model.nodes.find(n => n.id === '[dbo].[awrite]')?.unsupported).toContain('Write target');
  });

  it.each([
    ['SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q', 'FROM dbo.L2 x', ['l2>p', 'p>t', 's>p']],
    ['SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) FROM dbo.L2 x', '', ['l2>p', 'p>t', 's>p']],
    ['SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) FROM dbo.U x', 'FROM dbo.L2 x', ['l2>p', 'p>t', 's>p', 'u>p']],
    ['SELECT TOP 1 b FROM (SELECT dbo.X.*,s.c FROM (SELECT f FROM dbo.L2) X CROSS JOIN dbo.S s) q', 'FROM dbo.X', ['l2>p', 'p>t', 's>p', 'x>p']],
  ])('keeps independent sources inside %s', async (value, tables, links) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.L2', columns: ['f'] }, { name: 'dbo.S', columns: ['i', 'c'] },
      { name: 'dbo.X', columns: ['a', 'b'] }, { name: 'dbo.U', columns: ['a', 'b'] },
      { name: 'dbo.P', type: 'procedure', sql: `DECLARE @v int; UPDATE dbo.T SET @v = (${value}), a = 1 ${tables};` },
    ] });
    expect(lineageOf(model)).toEqual(links);
  });
});

// Prefixed or single-table targets resolve; unprefixed multi-table writes mark Write target.
describe.each(LOADS)('the scope a name is looked up in (%s)', path => {
  const run = async (sql: string) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.U', columns: ['a', 'b'] }, { name: 'dbo.X', columns: ['a', 'b'] },
      { name: 'dbo.S', columns: ['i', 'c', 'g'] }, { name: 'dbo.L2', columns: ['f'] },
      { name: 'dbo.Ft', type: 'function', columns: ['r'] }, { name: 'dbo.P', type: 'procedure', sql: `DECLARE @v int; ${sql}` },
      { name: 'dbo.Fn', type: 'function', columns: ['r'], sql: 'RETURNS TABLE AS RETURN SELECT 1 AS r' },
    ] });
    return {
      links: lineageOf(model),
      unsupported: model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported ?? [],
    };
  };

  it.each([
    // A source without a table never hides the changed one.
    ['WITH q AS (SELECT t.* FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z WHERE z.k > 0) DELETE FROM q WHERE k = 202;', 'p>t:delete'],
    ['DELETE d FROM (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z) d WHERE d.k = 202;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t OUTER APPLY (SELECT t.b AS k) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z CROSS APPLY (SELECT z.k AS k2) z2 WHERE z2.k2=202) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, r.k FROM dbo.T t CROSS APPLY (SELECT x.b AS k FROM (SELECT t.b) x) r) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT TOP (1) t.b AS k) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z) UPDATE q SET @v = k;', 'p>t'],
    ['DELETE q FROM (SELECT t.a, z.a2 FROM dbo.T t CROSS APPLY (SELECT t.a AS a2, ROW_NUMBER() OVER (ORDER BY t.b) AS n) z) q;', 'p>t:delete'],
    ['WITH d AS (SELECT t.a, n.k, ROW_NUMBER() OVER (PARTITION BY n.k ORDER BY t.b) AS rn FROM dbo.T t CROSS APPLY (SELECT t.a AS k) n) DELETE FROM d WHERE rn = 1;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k, z.k2 FROM dbo.T t CROSS APPLY (SELECT t.b AS k, t.a + 1 AS k2) z) DELETE TOP (1) FROM q OUTPUT deleted.k INTO dbo.L2;', 'p>l2 p>t:delete'],
    ['WITH i AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z), o AS (SELECT * FROM i WHERE k > 1) DELETE o;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k FROM (VALUES (1)) v(n)) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT d.b AS k FROM (SELECT t.b) d) z) DELETE q;', 'p>t:delete'],
    ['WITH c AS (SELECT a, b FROM dbo.T), q AS (SELECT c.a, z.k FROM c CROSS APPLY (SELECT c.b AS k) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a FROM dbo.T t CROSS APPLY (SELECT y.k FROM (SELECT x.k FROM (SELECT t.b AS k) x) y) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, t.b, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z) MERGE q USING dbo.L2 x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = k;', 'p>t'],
    ['WITH q AS (SELECT t.a, t.b, z.k FROM dbo.T t CROSS APPLY (SELECT t.b AS k) z) MERGE q USING dbo.L2 x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = k WHEN NOT MATCHED THEN INSERT (a, b) VALUES (1, 2);', 'p>t'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t OUTER APPLY (SELECT d.k FROM (VALUES (t.a), (t.b)) d(k) CROSS APPLY (SELECT d.k AS k2) e) z) DELETE q;', 'p>t:delete'],
    ['WITH q AS (SELECT t.a, t.b FROM dbo.T t CROSS JOIN (SELECT 1 AS k) z) INSERT q VALUES (1, 2);', 'p>t'],
    // Behind APPLY, prefixed columns resolve; unprefixed multi-table writes mark Write target.
    ['WITH q AS (SELECT z.a, z.c FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.a, z.c FROM dbo.T t JOIN dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z ON t.a > 0) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.a FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.a FROM dbo.T t CROSS JOIN (dbo.U u CROSS APPLY (SELECT a) z)) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.a FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.a FROM dbo.T t CROSS APPLY (SELECT a, s.c FROM (SELECT * FROM dbo.S UNION SELECT * FROM dbo.S) s) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t INNER JOIN (dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z) ON 1=1) UPDATE q SET a=50;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z CROSS JOIN dbo.T t) UPDATE q SET a=50;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.S s CROSS JOIN (SELECT t.a) z)) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t JOIN dbo.X x JOIN dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z ON 1=1 ON 1=1) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t JOIN dbo.L2 l ON 1=1 CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM ((dbo.T t CROSS JOIN dbo.L2 l)) CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS JOIN (dbo.L2 l CROSS JOIN dbo.S s) CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.L2 l CROSS JOIN (dbo.S s CROSS JOIN (SELECT t.a) y)) CROSS APPLY (SELECT y.a) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY ((SELECT a FROM dbo.S)) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t, (SELECT a FROM dbo.X) x CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t LEFT JOIN dbo.U u OUTER APPLY (SELECT a FROM dbo.S) z ON 1=1) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM (dbo.T t JOIN dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z ON 1=1)) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.L2 l CROSS APPLY (SELECT a, s.c FROM dbo.S s) z)) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z)) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (SELECT x.a, s.c FROM dbo.S s, dbo.U u CROSS APPLY (SELECT a) x) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (SELECT x.a, s.c FROM dbo.U u, dbo.S s CROSS APPLY (SELECT a) x) z) UPDATE q SET a = 1;', ''],
    ['WITH q AS (SELECT z.* FROM {oj dbo.T t LEFT OUTER JOIN dbo.U u ON 1=1} CROSS APPLY (SELECT t.a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT y.a FROM dbo.X x CROSS APPLY (dbo.S s JOIN dbo.L2 t CROSS APPLY (SELECT a) y ON 1=1)) UPDATE q SET a = 1;', ''],
    // A row of VALUES is read-only; writes through its columns mark Write target.
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) UPDATE q SET k = 1;', ''],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t OUTER APPLY (VALUES (t.b)) v(k)) UPDATE q SET k = 1;', ''],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS APPLY (VALUES (t.a, t.b)) v(k, m)) UPDATE q SET m = 1;', ''],
    ['UPDATE q SET k = 1 FROM (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) q;', ''],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET k = l.f;', ''],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) INSERT q (k) SELECT f FROM dbo.L2;', ''],
    ['WITH q AS (SELECT v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) INSERT INTO q SELECT f FROM dbo.L2;', ''],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT x AS k FROM (VALUES (t.b)) m(x)) z) UPDATE q SET k = 1;', 'p>t'],
    ['WITH q AS (SELECT v.k FROM dbo.T t JOIN dbo.U u ON 1=1 CROSS APPLY (VALUES (u.b)) v(k)) UPDATE q SET k = 1;', ''],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY (VALUES (t.a, (s.c))) v(k, m)) UPDATE q SET m = 1;', ''],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY (VALUES (t.a, s.c)) v(k, m)) UPDATE q SET k = 1;', ''],
    ['WITH q AS (SELECT v.m FROM dbo.S s CROSS JOIN dbo.T t CROSS APPLY (VALUES (COALESCE(s.c, 1), t.b)) v(k, m)) UPDATE q SET m = 1;', ''],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.a), (t.b)) v(k)) UPDATE q SET a = k;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.S s CROSS JOIN dbo.T t CROSS APPLY (VALUES (t.a), (s.c)) v(k)) UPDATE q SET a = k;', 'p>t'],
    // Only variables change: resolves with one object in reach; multiple mark Write target.
    ['WITH q AS (SELECT z.r FROM dbo.Ft(1) z) UPDATE q SET @v = r;', 'p>ft'],
    ['UPDATE q SET @v = r FROM (SELECT * FROM dbo.Ft(1)) q;', 'p>ft'],
    ['WITH q AS (SELECT r FROM dbo.Ft(1)) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = r;', 'p>ft'],
    ["WITH q AS (SELECT y.r, s.value FROM STRING_SPLIT('1', ',') s CROSS JOIN (SELECT z.r FROM dbo.Ft(1) z) y) UPDATE q SET @v = r;", 'p>ft'],
    ['WITH q AS (SELECT y.k, z.r FROM (SELECT 1 AS k) y CROSS JOIN dbo.Ft(1) z CROSS APPLY dbo.Fn(z.r) n) UPDATE q SET @v = k;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = i;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.S s CROSS JOIN dbo.X x) UPDATE q SET @v = b, @v = b + i;', ''],
    ['UPDATE q SET @v = 1 FROM (SELECT x.b, s.i FROM dbo.X x JOIN dbo.S s ON 1=1) q;', ''],
    ['WITH q AS (SELECT u.f FROM (SELECT x.a AS f FROM dbo.X x CROSS JOIN dbo.S s) u CROSS JOIN dbo.U w) UPDATE q SET @v = f;', ''],
    ['WITH q AS (SELECT x.a, l.f FROM (SELECT TOP 1 f FROM dbo.L2) l CROSS JOIN dbo.X x) UPDATE q SET @v = f;', ''],
    ['WITH q AS (SELECT x.a, r.r FROM dbo.Fn(1) r CROSS JOIN dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = r;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM (dbo.S s CROSS JOIN dbo.L2 l) CROSS JOIN dbo.X x) UPDATE q SET @v = b;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = i;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.S s RIGHT JOIN dbo.X x ON 1=1) UPDATE q SET @v = i;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x JOIN (dbo.S s JOIN dbo.L2 l ON 1=1) ON 1=1) UPDATE q SET @v = i;', ''],
    ['WITH q AS (SELECT v.k FROM dbo.X x CROSS JOIN dbo.S s CROSS APPLY (VALUES (s.i)) v(k)) UPDATE q SET @v = k;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED AND b=0 THEN DELETE WHEN MATCHED THEN UPDATE SET @v = i;', ''],
    ['WITH q AS (SELECT x.a, z.* FROM dbo.X x CROSS APPLY (SELECT x.b AS k) z) UPDATE q SET @v = k;', 'p>x'],
    ['UPDATE q SET @v = k FROM (SELECT x.a, z.* FROM dbo.X x CROSS JOIN (SELECT 1 AS k) z) q;', 'p>x'],
    ['WITH q AS (SELECT u.a FROM (SELECT x.a FROM dbo.X x CROSS APPLY dbo.Fn(x.b) s) u) UPDATE q SET @v = a;', ''],
    ['WITH q AS (SELECT x.a, z.* FROM dbo.X x CROSS APPLY (SELECT x.b AS k) z) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = k;', 'p>x'],
    ['WITH q AS (SELECT x.* FROM dbo.S x CROSS JOIN dbo.L2 s) UPDATE q SET @v = i;', ''],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = i WHEN NOT MATCHED THEN INSERT (i) VALUES (1);', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = b, i = 1;', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = i = 1;', 'p>s'],
  ])('changes the table behind %s', async (sql, changed) => {
    const result = await run(sql);
    expect(result.links.filter(link => link.startsWith('p>')).join(' ')).toBe(changed);
    if (!changed) expect(result.unsupported).toContain('Write target');
  });

  it.each([
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT x.* FROM dbo.U x UNION ALL SELECT s.i, s.c FROM dbo.S s) q), a = 1 FROM dbo.L2 x;', 'l2>p p>t s>p u>p'],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (((SELECT x.* FROM dbo.L2 x) UNION (SELECT s.c FROM dbo.S s)) EXCEPT SELECT u.a FROM dbo.U u) q), a = 1;', 'l2>p p>t s>p u>p'],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT * FROM dbo.L2 INTERSECT SELECT a FROM dbo.U) q), a = 1;', 'l2>p p>t u>p'],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u JOIN dbo.S s CROSS APPLY (SELECT b AS k) z ON 1=1), a = 1;', 'p>t s>p u>p'],
    ['MERGE dbo.T AS t USING (SELECT x.* FROM dbo.L2 x UNION SELECT s.c FROM dbo.S s) AS x ON x.f = 606 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', 'l2>p p>t s>p'],
    ['WITH c AS (SELECT a, b FROM dbo.T) MERGE c AS t USING dbo.L2 x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', 'l2>p p>t t>p'],
  ])('keeps the objects of each branch in %s', async (sql, roles) => {
    expect((await run(sql)).links).toEqual(roles.split(' '));
  });
});

it('resolves repeated and chained APPLY, set operators and MERGE values in linear time', () => {
  const columns: Record<string, string[]> = { T: ['a', 'b'], S: ['i', 'c'], L2: ['f'], U: ['a', 'b'] };
  const catalog = catalogOf(parts => columns[parts.at(-1)!]);
  const each = (n: number, part: (i: number) => string, between = ' ') => Array.from({ length: n }, (_, i) => part(i)).join(between);
  const forms: [(n: number) => string, string][] = [
    [n => `WITH q AS (SELECT t.a FROM dbo.T t ${each(n, i => `CROSS APPLY (SELECT t.b AS k) z${i}`)}) DELETE q`, 'T'],
    [n => `WITH q AS (SELECT z0.a FROM ${each(n, i => `dbo.U u${i} CROSS APPLY (SELECT a FROM dbo.S) z${i}`, ', ')}) UPDATE q SET a = 1`, ''],
    [n => `WITH q AS (SELECT z${n}.* FROM dbo.T z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.* FROM dbo.S) z${i + 1}`)}) UPDATE q SET a = 1`, 'T'],
    [n => `WITH q AS (SELECT k${n} FROM (SELECT a AS k0 FROM dbo.T) z0 ${each(n, i => `CROSS APPLY (SELECT k${i} AS k${i + 1} FROM dbo.S) z${i + 1}`)}) UPDATE q SET k${n} = 1`, ''],
    [n => `WITH q AS (SELECT z${n}.a FROM dbo.T z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.*, l.* FROM dbo.L2 l) z${i + 1}`)}) UPDATE q SET a = 1`, ''],
    [n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT x.* FROM dbo.U x${each(n, () => ' UNION ALL SELECT s.i, s.c FROM dbo.S s')}) q), a = 1`, 'T'],
    [n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM dbo.L2 z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.*) z${i + 1}`)}), a = 1`, 'T'],
    [n => `MERGE dbo.T AS t USING dbo.U AS x ON 1 = 1 WHEN MATCHED THEN UPDATE SET ${each(n, () => '@v = (SELECT TOP 1 b FROM (SELECT x.*) q)', ', ')}, a = 1;`, 'T'],
  ];
  for (const [form, changed] of forms) {
    const cost = (n: number) => {
      const sql = form(n), { names, steps, unsupported } = readSql(sql, false, catalog);
      expect(names.filter(({ use }) => use === 'write' || use === 'delete').map(({ parts }) => parts.at(-1))).toEqual(changed ? [changed] : []);
      if (!changed) expect(unsupported.has('Write target')).toBe(true);
      return steps / sql.length;
    };
    expect(cost(2_000) / cost(500), form(2)).toBeLessThan(1.1);
  }
});

describe.each(LOADS)('a target without a schema (%s)', path => {
  it('does not choose between two schemas from the schema of the procedure', async () => {
    const model = await load(path, { objects: [
      { name: 's.T', columns: ['a'] }, { name: 'dbo.T', columns: ['a'] }, { name: 's.P', type: 'procedure', sql: 'UPDATE T SET a = 1 FROM s.T x' },
    ] });
    expect(lineageOf(model)).toEqual(['s.t>s.p']);
  });
});

describe.each(LOADS)('what the database lists changes no direction the SQL tells (%s)', path => {
  it.each([
    ['UPDATE', 'UPDATE Own.dbo.T SET a = 1', 'p>t', 'Own.dbo.T'],
    ['DELETE', 'DELETE FROM Own.dbo.T WHERE a = 1', 'p>t:delete', 'Own.dbo.T'],
    ['MERGE', 'MERGE Own.dbo.T x USING dbo.S s ON s.sid = x.id WHEN MATCHED THEN UPDATE SET a = s.c;', 'p>t s>p', 'Own.dbo.T dbo.S'],
    ['INSERT', 'INSERT INTO Own.dbo.T (a) SELECT c FROM dbo.S', 'p>t s>p', 'Own.dbo.T dbo.S'],
    ['UPDATE of another database', 'UPDATE Oth.dbo.T SET a = 1', 'p>oth.dbo.t', 'Oth.dbo.T'],
    ['UPDATE of itself joined', 'UPDATE x SET a = 1 FROM Own.dbo.T x JOIN Own.dbo.T y ON y.a = x.id', 'p>t t>p', 'Own.dbo.T'],
  ])('%s', async (_form, sql, links, names) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['id', 'a'] }, { name: 'dbo.S', columns: ['sid', 'c'] }, { name: 'dbo.P', type: 'procedure', sql },
    ], listed: names.split(' ').map(name => {
      const parts = name.split('.');
      return parts.length === 3 ? ['dbo.P', parts.slice(1).join('.'), parts[0]] as const : ['dbo.P', name] as const;
    }) });
    expect(lineageOf(model).sort()).toEqual(links.split(' ').sort());
  });
});

// A fills B. B fills C and D. Only a separate read of C should make D depend on C.
describe.each(LOADS)('a trace follows only the sources of a procedure (%s)', path => {
  it.each([
    ['DELETE before the load', 'DELETE FROM dbo.C WHERE a = 1; INSERT INTO dbo.C (a) SELECT a FROM dbo.A', ''],
    ['UPDATE through an alias', 'UPDATE x SET a = s.a FROM dbo.C x JOIN dbo.A s ON s.id = x.id WHERE x.a > 1', ''],
    ['MERGE', 'MERGE dbo.C x USING dbo.A s ON s.id = x.id WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED BY SOURCE THEN DELETE;', ''],
    ['UPDATE through a CTE', 'WITH q AS (SELECT c.a, s.a AS n FROM dbo.C c JOIN dbo.A s ON s.id = c.id) UPDATE q SET a = n', 'b d'],
    ['rows of C moved to D', 'INSERT INTO dbo.C (a) SELECT a FROM dbo.A; DELETE FROM dbo.C OUTPUT deleted.a INTO dbo.D (a) WHERE a = 1', 'b d'],
    ['C read again', 'INSERT INTO dbo.C (a) SELECT a FROM dbo.A; UPDATE dbo.C SET a = 0 WHERE id IN (SELECT id FROM dbo.C)', 'b d'],
  ])('%s', async (_form, sql, below) => {
    const model = await load(path, { objects: [
      ...['dbo.A', 'dbo.C', 'dbo.D'].map(name => ({ name, columns: ['id', 'a'] })),
      { name: 'dbo.B', type: 'procedure', sql: `${sql}; INSERT INTO dbo.D (a) SELECT a FROM dbo.A` },
    ] });
    const { graph } = buildGraph(model);
    const trace = (up: number, down: number) => [...traceNodeWithLevels(graph, '[dbo].[c]', up, down).nodeIds].map(id => id.slice(7, -1)).filter(id => id !== 'c').sort().join(' ');
    expect({ above: trace(Infinity, 0), below: trace(0, Infinity) }).toEqual({ above: 'a b', below });
  });
});
