import { describe, expect, it } from 'vitest';
import { buildGraph } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { LOADS, catalogOf, lineageOf, load } from '../helpers/loadPaths';

// Each row is the table SQL Server 2025 reports as updated (sys.dm_sql_referenced_entities).
const cases: [string, string, string][] = [
  ['plain', 'WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = 1', 't'],
  ['second', 'WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET c = 1', 's'],
  ['star alias', 'WITH c AS (SELECT t.*, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET a = 1', 't'],
  ['star alias other', 'WITH c AS (SELECT t.*, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET c = 1', 's'],
  ['star', 'WITH c AS (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET a = 1', 't'],
  ['star other', 'WITH c AS (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET d = 1', 's'],
  ['list', 'WITH c (p, q) AS (SELECT t.a, s.c FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) UPDATE c SET p = 1', 't'],
  ['list plain', 'WITH c (p, q) AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET q = 1', 's'],
  ['derived', 'UPDATE d SET a = 1 FROM (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) d', 't'],
  ['derived list', 'UPDATE d SET q = 1 FROM (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) AS d (p, q)', 's'],
  ['nested', 'WITH c1 AS (SELECT a, c, id FROM dbo.T JOIN dbo.S ON T.id = S.sid), c2 AS (SELECT a, c, x FROM c1 JOIN dbo.R ON R.rid = c1.id) UPDATE c2 SET a = 1', 't'],
  ['nested star', 'WITH c1 AS (SELECT * FROM dbo.T JOIN dbo.S ON T.id = S.sid), c2 AS (SELECT * FROM c1 JOIN dbo.R ON R.rid = c1.id) UPDATE c2 SET c = 1', 's'],
  ['merge update', 'WITH c AS (SELECT a, c, id FROM dbo.T JOIN dbo.S ON T.id = S.sid) MERGE c AS t USING dbo.R r ON r.rid = t.id WHEN MATCHED THEN UPDATE SET a = r.x;', 't'],
  ['merge insert', 'WITH c AS (SELECT a, b, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) MERGE c AS t USING dbo.R r ON r.rid = t.a WHEN NOT MATCHED THEN INSERT (a, b) VALUES (r.x, 1);', 't'],
  ['insert cols', 'WITH c AS (SELECT a, b, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT INTO c (a, b) SELECT x, 1 FROM dbo.R', 't'],
  ['insert derived star', 'WITH c AS (SELECT * FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT INTO c (d) SELECT x FROM dbo.R', 's'],
  ['variable and column', 'DECLARE @v int; WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET @v = a = 1', 't'],
  ['variable then column', 'DECLARE @v int; WITH c AS (SELECT a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET @v = a, c = 1', 's'],
  ['function', 'UPDATE f SET a = 1 FROM dbo.fT() f', 'ft'],
  ['function join', 'UPDATE f SET a = 1 FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id', 'ft'],
  ['cte function join', 'WITH c AS (SELECT f.a, s.c FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id) UPDATE c SET a = 1', 'ft'],
  ['cte function join plain', 'WITH c AS (SELECT a, c FROM dbo.fT() f JOIN dbo.S s ON s.sid = f.id) UPDATE c SET a = 1', 'ft'],
  ['pivot source', 'UPDATE t SET a = p.[1] FROM dbo.T t JOIN (SELECT sid, [1], [2] FROM (SELECT sid, c, d FROM dbo.S) q PIVOT (MAX(d) FOR c IN ([1], [2])) pv) p ON p.sid = t.id', 't'],
  ['pivot cte', 'WITH p AS (SELECT * FROM (SELECT sid, c, d FROM dbo.S) q PIVOT (MAX(d) FOR c IN ([1], [2])) pv), c AS (SELECT a, [1] AS v FROM dbo.T JOIN p ON p.sid = T.id) UPDATE c SET a = v', 't'],
  ['unpivot cte', 'WITH c AS (SELECT a, v FROM dbo.T JOIN (SELECT sid, v FROM dbo.S UNPIVOT (v FOR k IN (c, d)) u) z ON z.sid = T.id) UPDATE c SET a = v', 't'],
  ['label eq', 'WITH c AS (SELECT z = a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET z = 1', 't'],
  ['label as', 'WITH c AS (SELECT a AS z, c AS y FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET y = 1', 's'],
  ['computed beside', 'WITH c AS (SELECT a + 1 AS k, a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = k', 't'],
  ['row number', 'WITH c AS (SELECT a, c, ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) AS n FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET a = n WHERE n > 1', 't'],
  ['view member', 'WITH c AS (SELECT a, c FROM dbo.vT JOIN dbo.S ON vT.id = S.sid) UPDATE c SET a = 1', 'vt'],
  ['apply', 'WITH c AS (SELECT a, m FROM dbo.T CROSS APPLY (SELECT MAX(c) AS m FROM dbo.S WHERE S.sid = T.id) q) UPDATE c SET a = m', 't'],
  ['case', 'WITH c AS (SELECT [A], [C] FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET [a] = 1', 't'],
  ['subquery from update', 'UPDATE c SET c.a = 1 FROM (SELECT * FROM dbo.T t JOIN dbo.S s ON t.id = s.sid) AS c', 't'],
  ['top', 'WITH c AS (SELECT TOP (10) a, c FROM dbo.T JOIN dbo.S ON T.id = S.sid ORDER BY b) UPDATE c SET a = 0', 't'],
  ['self join', 'WITH c AS (SELECT t.a, u.a AS a2 FROM dbo.T t JOIN dbo.T u ON u.id = t.id) UPDATE c SET a2 = 1', 't'],
  ['left join', 'WITH c AS (SELECT a, c FROM dbo.S LEFT JOIN dbo.T ON T.id = S.sid) UPDATE c SET a = 1', 't'],
  ['write', "WITH c AS (SELECT e, c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET e.WRITE('x', 0, 1)", 't'],
  ['three', 'WITH c AS (SELECT a, c, x FROM dbo.T, dbo.S, dbo.R WHERE T.id = S.sid AND R.rid = T.id) UPDATE c SET x = 1', 'r'],
  ['INSERT without a column list', 'WITH c AS (SELECT T.a, T.id FROM dbo.T JOIN dbo.S ON T.id = S.sid) INSERT c VALUES (1, 2)', 't'],
  ['column list beside a star', 'WITH c (p, q, r, s, u) AS (SELECT T.*, S.c FROM dbo.T JOIN dbo.S ON T.id = S.sid) UPDATE c SET u = 1', 's'],
  ['function beside a grouped query', 'WITH c AS (SELECT f.a FROM dbo.fT() f JOIN (SELECT sid FROM dbo.S GROUP BY sid) g ON g.sid = f.id) UPDATE c SET a = 1', 'ft'],
  ['expression in a listed query', 'WITH c (p, q) AS (SELECT T.a, S.c + S.d FROM dbo.T JOIN dbo.S ON S.sid = T.id) UPDATE c SET p = 1', 't'],
  ['star of a listed query', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d (m, n) JOIN dbo.S ON S.sid = d.m) UPDATE c SET r = 1', 's'],
  ['star of a listed query, inside', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d (m, n) JOIN dbo.S ON S.sid = d.m) UPDATE c SET q = 1', 't'],
  ['star of a star', 'WITH c (p, q, r, s, u) AS (SELECT d.*, S.c FROM (SELECT * FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET u = 1', 's'],
  ['star of a star, inside', 'WITH c (p, q, r, s, u) AS (SELECT d.*, S.c FROM (SELECT * FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET q = 1', 't'],
  ['star of plain columns', 'WITH c (p, q, r) AS (SELECT d.*, S.c FROM (SELECT id, a FROM dbo.T) d JOIN dbo.S ON S.sid = d.id) UPDATE c SET r = 1', 's'],
  ['star of a pivot', 'WITH c (p, q, r, s) AS (SELECT pv.*, S.c FROM (SELECT rid, x, y FROM dbo.R) k PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET s = 1', 's'],
  ['star of a pivoted table', 'WITH c (p, q, r, s) AS (SELECT pv.*, S.c FROM dbo.R PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET s = 1', 's'],
  ['column beside a pivot', 'WITH c AS (SELECT pv.[1], c FROM (SELECT rid, x, y FROM dbo.R) k PIVOT (MAX(y) FOR x IN ([1], [2])) pv JOIN dbo.S ON S.sid = pv.rid) UPDATE c SET c = 1', 's'],
  ['names without schema', 'WITH c AS (SELECT a, c FROM T JOIN S ON S.sid = T.id) UPDATE c SET c = 1', 's'],
  ['star of STRING_SPLIT', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", 's'],
  ['star of STRING_SPLIT without ordinal', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with ordinal', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 1) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with (1)', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', (1)) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with +1', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', +1) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with 01', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', 01) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with ((1))', "WITH c (v, o, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', ((1))) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of STRING_SPLIT with (0)', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM STRING_SPLIT('1', ',', (0)) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of [STRING_SPLIT] with 0', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM [STRING_SPLIT]('1', ',', 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of string_split with NULL', "WITH c (v, p, q, r, s, u, w, x) AS (SELECT * FROM string_split('1', ',', NULL) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1", 't'],
  ['star of OPENJSON', "WITH c (k, v, y, p, q, r, s, u, w, x) AS (SELECT * FROM OPENJSON('[]') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", 's'],
  ['star of an own function named like a built-in one', 'WITH c (f, g, p, q, r, s, u, v, w) AS (SELECT * FROM REGEXP_MATCHES(@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', 's'],
  ['star of the own function [OPENJSON]', 'WITH c (x1, x2, p, q, r, s, u, v, w) AS (SELECT * FROM [OPENJSON](@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', 's'],
  ['star of the own function "openjson"', 'WITH c (x1, x2, p, q, r, s, u, v, w) AS (SELECT * FROM "openjson"(@w) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1', 's'],
  ['column of an own function named like a built-in one', "WITH c AS (SELECT T.b, r.a FROM dbo.T CROSS APPLY REGEXP_MATCHES(@w, 'x') r) UPDATE c SET a = 1", 'regexp_matches'],
  ['column beside an own function named like a built-in one', "WITH c AS (SELECT T.b, r.a FROM dbo.T CROSS APPLY REGEXP_MATCHES(@w, 'x') r) UPDATE c SET b = 1", 't'],
  ['star of an own function, width from the list', "WITH c (f, g, p, q, r, s) AS (SELECT z.*, T.* FROM STRING_SPLIT(@w, ',') z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET p = 1", 't'],
  ['star of an own function behind the tables', "UPDATE c SET s = 1 FROM (SELECT T.*, S.*, z.* FROM dbo.T CROSS JOIN dbo.S CROSS JOIN STRING_SPLIT(@w, ',') z) c (p, q, r, x, s, u, v, f)", 's'],
  ['star with a calculated third argument', "WITH c (f, g, p, q, r, s, u, v, w) AS (SELECT * FROM STRING_SPLIT('1', ',', 1 + 0) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET u = 1", 's'],
  ['star of a pivot between two tables', 'WITH c (k, l, m, p, q, r, s, u, v, w) AS (SELECT * FROM (SELECT rid, x FROM dbo.R) d PIVOT (MAX(x) FOR rid IN ([1], [2], [3])) z CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET s = 1', 't'],
  ['star of the outer table, width from the list', 'UPDATE z SET p6 = 7 FROM dbo.R CROSS APPLY (SELECT R.*, S.sid, S.d, S.c, T.a AS a2 FROM dbo.S CROSS JOIN dbo.T) z (p1, p2, p3, p4, p5, p6, p7)', 's'],
  ['nested star of the outer table', 'UPDATE z SET p5 = 7 FROM dbo.R CROSS APPLY (SELECT i.*, S.c FROM (SELECT R.*, T.a FROM dbo.T) i CROSS JOIN dbo.S) z (p1, p2, p3, p4, p5)', 's'],
  ['name with the own database', 'WITH c AS (SELECT a, c FROM dbo.T JOIN Own.dbo.S ON S.sid = T.id) UPDATE c SET c = 1', 's'],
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
    expect(lineageOf(model).filter(link => link.startsWith('p>'))).toEqual([`p>${changed}`]);
  });
});

/** Read `dbo.T`: `OUTPUT` hands its rows on, or `SET @v = column` takes a value of them. */
const handedOn: [string, string, boolean][] = [
  ['a variable takes a column', 'DECLARE @v int; UPDATE dbo.T SET @v = a', true],
  ['a variable beside a column', 'DECLARE @v int; UPDATE dbo.T SET @v = a, b = 2', true],
  ['a variable takes the new value', 'DECLARE @v int; UPDATE dbo.T SET @v = a = 1', false],
  ['a variable takes a constant', 'DECLARE @v int; UPDATE dbo.T SET @v = 1, b = 2', false],
  ...['a = a + 1', 'a += 1', 'CONVERT(varchar(10), a)', 'DATEADD(day, 1, a)', 'CAST(a AS decimal(5, 2))', 'dbo.f(a)', '(a)',
    'CASE WHEN b = 1 THEN 1 ELSE 2 END', "e.value('/x', 'int')", 'dbo.T.a FROM dbo.S', 'T.a FROM dbo.S', 'b FROM dbo.S', 'b FROM dbo.R'].map(
    (value): [string, string, boolean] => [`a variable takes ${value}`, `DECLARE @v int; UPDATE dbo.T SET @v = ${value}`, true]),
  ...['@x', '@x + 1', 'CAST(@x AS int)', 'CAST(@x AS dbo.Kind)', 'CONVERT(int, @x)', 'CONVERT(varchar(10), 5)', 'DATEADD(day, 1, @x)', 'DATEDIFF(second, @x, GETDATE())',
    "@x AT TIME ZONE 'UTC'", "N'a' COLLATE Latin1_General_CI_AS", 'NEXT VALUE FOR dbo.Seq', "geometry::Parse('POINT(1 1)')", "{d '2026-01-01'}",
    "JSON_VALUE(@x, '$.a' RETURNING int)", '(SELECT MAX(c) FROM dbo.S)', '((SELECT 1))', 'b = @v + 1', 's.c FROM dbo.S s WHERE s.sid = 1',
    'c FROM dbo.S', 'x FROM dbo.R'].map((value): [string, string, boolean] => [`a variable takes ${value}`,
    `DECLARE @v int, @x int; UPDATE dbo.T SET ${value.includes('FROM dbo.S s') || value.startsWith('c ') ? 'b = 2, ' : ''}@v = ${value}`, false]),
  ['a variable adds a column', 'DECLARE @v int = 0; UPDATE dbo.T SET @v += a', true],
  ['a variable adds a constant', 'DECLARE @v int = 0; UPDATE dbo.T SET @v += 1, b = 2', false],
  ['a variable takes a column of an own function named like a built-in one', 'UPDATE dbo.T SET @v = (SELECT TOP 1 a FROM REGEXP_MATCHES(@w)), b = 1', false],
  ...['[OPENJSON](@w)', 'OPENJSON(@w)', 'STRING_SPLIT(@w, 1)', 'GENERATE_SERIES(1, 2)', "REGEXP_MATCHES(@w, 'x')"].map((call): [string, string, boolean] =>
    [`a variable takes a column of the own function ${call}`, `UPDATE dbo.T SET @v = (SELECT TOP 1 a FROM ${call}), b = 1`, false]),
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
      ...['REGEXP_MATCHES', 'OPENJSON', 'STRING_SPLIT', 'GENERATE_SERIES'].map(name => ({ name: `dbo.${name}`, type: 'function' as const, columns: ['id', 'a'] })),
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model).includes('t>p')).toBe(isRead);
  });
});

/**
 * The place a change writes is its target and no source, as in ScriptDom, sqlglot and SQLLens: its
 * own condition and join make no read. Naming the table a second time reads it too.
 */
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
  ['DELETE through a CTE', 'WITH d AS (SELECT a, ROW_NUMBER() OVER (PARTITION BY a ORDER BY id) n FROM dbo.T) DELETE FROM d WHERE n > 1', 'p>t:delete'],
  ['DELETE through a CTE of a CTE', 'WITH c AS (SELECT a, id FROM dbo.T), d AS (SELECT a FROM c) DELETE FROM d', 'p>t:delete'],
  ['UPDATE through a CTE that joins', 'WITH d AS (SELECT x.a FROM dbo.T x JOIN dbo.V v ON v.id = x.id) UPDATE d SET a = 1', 'p>t v>p'],
  ['DELETE through a CTE with an alias', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE x FROM d x JOIN dbo.S s ON s.sid = x.id', 'p>t:delete s>p'],
  ['DELETE through a CTE that a subquery reads too', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE FROM d WHERE id IN (SELECT MAX(id) FROM d)', 'p>t:delete t>p'],
  ['DELETE through a CTE that a join reads too', 'WITH d AS (SELECT a, id FROM dbo.T) DELETE x FROM d x JOIN d y ON y.a = x.a AND y.id < x.id', 'p>t:delete t>p'],
  ['DELETE through a CTE whose own CTE is read too', 'WITH c AS (SELECT a, id FROM dbo.T), d AS (SELECT a, id FROM c) DELETE FROM d WHERE id IN (SELECT MAX(id) FROM c)', 'p>t:delete t>p'],
  ['DELETE through a CTE beside another one read twice', 'WITH c AS (SELECT sid FROM dbo.S), d AS (SELECT a, id FROM dbo.T) DELETE d FROM d JOIN c x ON x.sid = d.id JOIN c y ON y.sid = d.a', 'p>t:delete s>p'],
  ['DELETE through a subquery', 'DELETE d FROM (SELECT TOP (5) a FROM dbo.T ORDER BY id) d', 'p>t:delete'],
  ['UPDATE', 'UPDATE dbo.T SET a = b WHERE a = 1', 'p>t'],
  ['UPDATE by an alias', 'UPDATE x SET a = x.b FROM dbo.T x WHERE x.a = 1', 'p>t'],
  ['UPDATE with a join', 'UPDATE x SET a = s.c FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t s>p'],
  ['UPDATE by its full name with a join', 'UPDATE dbo.T SET a = s.c FROM dbo.T x JOIN dbo.S s ON s.sid = x.id', 'p>t s>p'],
  ['UPDATE from itself', 'UPDATE x SET a = y.a FROM dbo.T x JOIN dbo.T y ON y.id = x.b', 'p>t t>p'],
  ['UPDATE from a subquery of itself', 'UPDATE dbo.T SET a = (SELECT MAX(a) FROM dbo.T)', 'p>t t>p'],
  ['UPDATE that gives a value to a variable', 'DECLARE @v int; UPDATE x SET @v = x.a, b = 1 FROM dbo.T x', 'p>t t>p'],
  ['UPDATE through a CTE that a model also reads', 'DECLARE @m varbinary(max); WITH d AS (SELECT id, a FROM dbo.T) UPDATE x SET a = 1 FROM d x JOIN PREDICT(MODEL = @m, DATA = d AS y) WITH (s float) AS p ON p.id = x.id', 'p>t t>p'],
  ['UPDATE beside a model that reads another CTE', 'DECLARE @m varbinary(max); WITH c AS (SELECT sid FROM dbo.S), d AS (SELECT id, a FROM dbo.T) UPDATE x SET a = 1 FROM d x JOIN PREDICT(MODEL = @m, DATA = c AS y) WITH (s float) AS p ON p.sid = x.id', 'p>t s>p'],
  ['UPDATE through a view', 'UPDATE x SET a = 1 FROM dbo.V x', 'p>v'],
  ['UPDATE of a same-named table in another schema', 'UPDATE dbo.T SET a = x.a FROM stg.T x WHERE x.id = 1', 'p>t stg.t>p'],
  ['UPDATE of a table beside a CTE of its name', 'WITH T AS (SELECT sid AS id FROM dbo.S) UPDATE dbo.T SET a = 1 FROM dbo.T x JOIN T ON T.id = x.id', 'p>t s>p'],
  ['MERGE', 'MERGE dbo.T AS x USING dbo.S s ON s.sid = x.id WHEN MATCHED THEN UPDATE SET a = s.c;', 'p>t s>p'],
  ['MERGE from itself', 'MERGE dbo.T AS x USING (SELECT MAX(id) id FROM dbo.T) s ON s.id = x.id WHEN MATCHED THEN DELETE;', 'p>t t>p'],
  ['MERGE into a CTE', 'WITH d AS (SELECT id, a FROM dbo.T) MERGE d USING dbo.S s ON s.sid = d.id WHEN MATCHED THEN UPDATE SET a = s.c;', 'p>t s>p'],
  ['INSERT into a CTE', 'WITH d AS (SELECT a FROM dbo.T) INSERT INTO d (a) SELECT c FROM dbo.S', 'p>t s>p'],
  ['INSERT from itself', 'INSERT INTO dbo.T (a) SELECT b FROM dbo.T', 'p>t t>p'],
];

describe.each(LOADS)('the place a change writes is no source (%s)', path => {
  it.each(places)('%s', async (_form, sql, links) => {
    const table = { name: 'dbo.T', columns: ['id', 'a', 'b'] };
    const model = await load(path, { database: 'Own', objects: [
      table, ...(sql.includes('stg.T') ? [{ ...table, name: 'stg.T' }] : []), { name: 'dbo.S', columns: ['sid', 'c'] },
      { name: 'dbo.V', type: 'view', columns: ['id', 'a'] }, { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model).sort()).toEqual(links.split(' ').sort());
  });
});

/** SQL Server 2025 reports `dbo.T` as selected for the values of the first list only. */
const takesValue = [
  'SET @v = a',
  'SET @v = a = a + 1',
  'SET @v += a',
  'SET b = 1, @v = a',
  'SET @w = CONVERT(varchar(max), a), b = 1',
  'SET @v = (SELECT MAX(q) FROM (VALUES (a), (b)) z (q))',
  'SET @v = (SELECT c + T.a FROM dbo.S)',
  'SET @v = (SELECT c + a FROM dbo.S)',
  'SET @v = (SELECT a)',
  "SET @v = (SELECT MAX(value) FROM STRING_SPLIT(a, ','))",
  'SET @v = TRIM(@x FROM a)',
  'SET @v = {fn LENGTH(a)}',
  'SET @v = CASE WHEN @x = 1 THEN a ELSE 0 END, b = 1',
  'SET @v = CASE WHEN @x = 1 THEN 0 ELSE 1 END, @w = a',
  "SET @v = JSON_OBJECT('k': a ABSENT ON NULL)",
  'SET @v = g.Lat',
  'SET @v = T.g.Lat',
  "SET @v = e.value('/x', 'int')",
  "SET @v = dbo.T.e.value('/x', 'int')",
  'SET @v = -a',
  'SET @v = IIF(a > 1, 1, 0)',
  'SET @v = (SELECT c FROM dbo.S UNION ALL SELECT a)',
  'SET @v = COALESCE(@x, a)',
  'SET @v = ISNULL(NULLIF(a, 0), 1), b = 1',
  'SET @v = CASE a WHEN 1 THEN 2 ELSE 3 END, b = 1',
  'SET @v = CASE WHEN @x = 1 THEN CASE WHEN @x > 0 THEN a ELSE 1 END ELSE 0 END, b = 1',
  'SET @v = [a]',
  'SET @v = ~a',
  'SET @v = @x + (a)',
  'SET @v = DATEDIFF(day, d, GETDATE()), b = 1',
  'SET @v = DATEPART(year, d), b = 1',
  "SET @w = CONCAT(@w, a, ',')",
  "SET @w = @w + CAST(a AS varchar(max)) + ','",
  "SET @w = JSON_VALUE(w, '$.a'), b = 1",
  "SET @w = STUFF(w, 1, 1, ''), b = 1",
  'SET @v = (SELECT TOP 1 q FROM (SELECT a AS q UNION ALL SELECT b) z), id = 1',
  'SET @v = (SELECT MAX(z.q) FROM (VALUES (T.a), (T.b)) AS z(q))',
  'SET @w = (SELECT a, b FOR JSON PATH)',
  "SET @w = (SELECT T.a AS x FOR XML PATH(''))",
  'SET @v = (SELECT TOP 1 T.a + c FROM dbo.S), b = 1',
  'SET @v = (SELECT TOP (1) T.a FROM dbo.S), b = 1',
  'SET @v = (SELECT TOP (1) WITH TIES T.a FROM dbo.S ORDER BY c), b = 1',
  'SET @v = (SELECT TOP (1) ISNULL(T.a, 0) FROM dbo.S), b = 1',
  'SET @v = (SELECT T.* FOR JSON PATH), b = 1',
  'SET @v = @d AT TIME ZONE T.w, b = 1',
  'SET @v = @d AT TIME ZONE w, b = 1',
  'SET @v = TRIM(BOTH w FROM @w), b = 1',
  'SET @v = (SELECT MAX(z.q) FROM dbo.S CROSS APPLY (SELECT c + a AS q) z), b = 1',
  'SET @v = (SELECT MAX(z.q) FROM dbo.S CROSS APPLY (VALUES (a), (c)) z (q)), b = 1',
  "SET @v = (SELECT MAX(n.v.value('.', 'int')) FROM T.e.nodes('/x') n(v)), b = 1",
  'SET @v = (SELECT MAX(q) FROM (SELECT (SELECT T.a) AS q) z), b = 1',
  'SET @v = (SELECT MAX(c) + MAX(T.a) FROM dbo.S), b = 1',
  'SET @v = (SELECT c FROM dbo.S UNION ALL SELECT T.a), b = 1',
  'SET @v = (SELECT MAX(T.a) FROM (dbo.S JOIN dbo.U ON sid = id)), b = 1',
  'SET @v = (SELECT TOP (1) T.a FROM dbo.Address), b = 1',
  'SET @v = (SELECT TOP 1 a + Pin FROM dbo.Address), b = 1',
  'SET @v = @d AT TIME ZONE Zone, b = 1',
  'SET @v = (SELECT TOP 1 q.sid FROM dbo.S q CROSS JOIN (VALUES (dbo.T.a), (T.b)) T (x)), b = 1',
  'SET @v = (SELECT TOP 1 c FROM dbo.S T, (VALUES (T.b)) q (v)), b = 1',
  'SET @v = (SELECT MAX(dbo.T.a) FROM (SELECT c FROM dbo.S) T), b = 1',
  'SET @v = (SELECT TOP (1) (T.a) FROM dbo.S), b = 1',
  'SET @v = (SELECT T.a * 2 FROM dbo.S), b = 1',
  'SET @v = (FROM dbo.S SELECT c, a), b = 1',
  "SET @v = (SELECT TOP 1 a + value FROM STRING_SPLIT('1,2', ',')), b = 1",
  "SET @v = (SELECT TOP 1 n.v.value('.', 'int') + a FROM @m.nodes('/x') n (v)), b = 1",
  "SET @v = (SELECT TOP 1 n.v.value('.', 'int') FROM e.nodes('/x') n (v)), b = 1",
  "SET @v = (SELECT COUNT(*) FROM dbo.S CROSS APPLY e.nodes('/x') n (v)), b = 1",
  'SET @v = (SELECT TOP 1 f.a FROM dbo.fT2(a) f), b = 1',
  "SET @v = (SELECT TOP 1 a + value FROM STRING_SPLIT('1,2', ',')), b = 1",
  'SET @v = (SELECT TOP 1 a FROM OPENJSON(@w)), b = 1',
  "SET @v = (SELECT TOP 1 id FROM OPENJSON(@w) WITH (b decimal(5, 2) '$.b', a int '$.a') j), b = 1",
  'SET @v = (SELECT MAX(c + a) FROM GENERATE_SERIES(1, 5) CROSS APPLY (SELECT c FROM dbo.S) z), b = 1',
  'SET @v = (SELECT TOP 1 q FROM CHANGETABLE(CHANGES dbo.S, 1) ct CROSS APPLY (VALUES (T.a)) z (q)), b = 1',
  "SET @v = (SELECT TOP 1 ordinal FROM STRING_SPLIT('1,2', ',')), b = 1",
  "SET @v = (SELECT TOP 1 ordinal FROM STRING_SPLIT('1,2', ',', NULL)), b = 1",
  "SET @v = (SELECT TOP 1 a FROM REGEXP_SPLIT_TO_TABLE('1,2', ',')), b = 1",
  "SET @v = (SELECT TOP 1 ordinal FROM STRING_SPLIT('1,2', ',', (0))), b = 1",
  "SET @v = (SELECT TOP 1 ordinal FROM [STRING_SPLIT]('1,2', ',')), b = 1",
];
const takesNone = [
  'SET @v = (SELECT MAX(z.y) FROM (SELECT * FROM @tv) t CROSS APPLY (VALUES (a)) z (y)), b = 1',
  'SET @v = (SELECT TOP 1 1 FROM (SELECT * FROM @tv) t WHERE a = 1), b = 1',
  'SET @v = (SELECT MAX(z.y) FROM OPENXML(@h, N\'/x\') t CROSS APPLY (VALUES (id)) z (y)), b = 1',
  'SET @v = (SELECT MAX(z.y) FROM (SELECT x.* FROM dbo.S) q CROSS APPLY (VALUES (a)) z (y)), b = 1 FROM dbo.U x',
  'SET @w = CONVERT(varchar(max), @x), b = 1',
  'SET @w = TRY_CONVERT(nvarchar(max), @x), b = 1',
  "SET @w = HASHBYTES('MD5', CONVERT(varbinary(max), @x)), b = 1",
  "SET @w = JSON_OBJECT('k': @x ABSENT ON NULL), b = 1",
  'SET @w = JSON_ARRAY(@x, 1 ABSENT ON NULL), b = 1',
  'SET @d = {fn NOW()}, b = 1',
  'SET @v = {fn EXTRACT(YEAR FROM @d)}, b = 1',
  'SET @w = {fn CONVERT(@x, SQL_VARCHAR)}, b = 1',
  'SET @v = {fn TIMESTAMPDIFF(SQL_TSI_DAY, @x, @y)}, b = 1',
  'SET @v = geography::Point(1, 2, 4326).Lat, b = 1',
  'SET @v = hierarchyid::GetRoot().GetLevel(), b = 1',
  "SET @v = CAST(@m AS xml).value('(/a)[1]', 'int'), b = 1",
  'SET @v = (SELECT c FROM dbo.S WHERE sid = T.id), b = 1',
  'SET @v = (SELECT MAX(id) FROM dbo.U), b = 1',
  'SET @v = (SELECT MAX(id) FROM dbo.S, dbo.U), b = 1',
  'SET @v = (SELECT MAX(id) FROM dbo.S s JOIN dbo.U u ON u.id = s.sid), b = 1',
  'SET @v = (SELECT TOP 1 id FROM dbo.U ORDER BY id, a), b = 1',
  "SET @v = (SELECT c FROM dbo.S FOR XML PATH(''), TYPE).value('.', 'int'), b = 1",
  'SET @v = ((SELECT 1) UNION SELECT c FROM dbo.S), b = 1',
  'SET @v = ((SELECT 1) UNION SELECT id FROM dbo.U), b = 1',
  'SET @v = (SELECT MAX(id) FROM (SELECT id FROM dbo.U) z), b = 1',
  'SET @v = s.g.Lat FROM dbo.S s',
  'SET @v = TRIM(LEADING @x FROM @y), b = 1',
  'SET a = 1 OUTPUT inserted.id, @x AS batch_id',
  'SET a = 1 OUTPUT inserted.id, a',
  'SET @v = c FROM dbo.S',
  'SET @v = (SELECT MAX(a) FROM #t), b = 1',
  'SET @v = NEXT VALUE FOR dbo.sq, b = 1',
  "SET @v = @d AT TIME ZONE 'UTC', b = 1",
  'SET @v = b = @v + 1',
  'SET @v = b = 1',
  'SET @v = (SELECT COUNT(*) FROM dbo.U WHERE a > 1), b = 1',
  'SET @v = CASE WHEN EXISTS (SELECT 1 FROM dbo.S WHERE sid = 1) THEN 1 ELSE 0 END, b = 1',
  'SET @w = LEFT(@w, 5), b = 1',
  "SET @w = REPLACE(@w, 'a', 'b'), b = 1",
  'SET @v = DATEDIFF(day, @d, GETDATE()), b = 1',
  "SET @w = FORMAT(@d, 'yyyy' COLLATE Latin1_General_BIN2), b = 1",
  'SET @v = TRY_CAST(@w AS int), b = 1',
  "SET @v = PARSE('1' AS int USING 'en-US'), b = 1",
  'SET @d = CURRENT_TIMESTAMP, b = 1',
  'SET @w = SYSTEM_USER, b = 1',
  'SET @w = SESSION_USER + USER, b = 1',
  'SET @w = NULL, b = 1',
  'SET @v = $PARTITION.pf(1), b = 1',
  'SET @v = @@ROWCOUNT, b = 1',
  'SET @v = ERROR_NUMBER(), b = 1',
  'SET @v = (SELECT COUNT(*) FROM dbo.S s WHERE s.c BETWEEN 1 AND 2), b = 1',
  "SET @w = (SELECT STRING_AGG(CAST(c AS varchar(max)), ',') WITHIN GROUP (ORDER BY sid) FROM dbo.S), b = 1",
  "SET @w = STUFF((SELECT ',' + CAST(c AS varchar(10)) FROM dbo.S ORDER BY sid FOR XML PATH(''), TYPE).value('.', 'varchar(max)'), 1, 1, ''), b = 1",
  'SET @w = (SELECT c, sid FROM dbo.S FOR JSON PATH, INCLUDE_NULL_VALUES), b = 1',
  "SET @w = (SELECT c AS a FROM dbo.S FOR XML RAW('x'), ELEMENTS, ROOT('r')), b = 1",
  'SET @v = (SELECT TOP 1 ROW_NUMBER() OVER (PARTITION BY c ORDER BY sid) FROM dbo.S), b = 1',
  'SET @v = (SELECT MAX(c) FROM dbo.S WITH (NOLOCK)), b = 1',
  'SET @v = (SELECT TOP 1 c FROM dbo.S AS s GROUP BY c HAVING COUNT(*) > 1), b = 1',
  "SET @v = (SELECT MAX(j.v) FROM OPENJSON(@w) WITH (v int '$.v') j), b = 1",
  "SET @v = (SELECT MAX(value) FROM STRING_SPLIT(@w, ',')), b = 1",
  "SET @w = LOWER(CONVERT(char(32), HASHBYTES('SHA2_256', @w), 2)), b = 1",
  'SET @u = NEWID(), b = 1',
  'SET @w = CONVERT(nvarchar(max), DECOMPRESS(COMPRESS(@w))), b = 1',
  "SET @w = REGEXP_REPLACE(@w, 'a', 'b'), b = 1",
  'SET @v = CASE WHEN @x IS NULL THEN 1 WHEN @x IN (1, 2) THEN 2 ELSE 3 END, b = 1',
  "SET @w = CASE WHEN @w LIKE 'a!%' ESCAPE '!' THEN 'x' ELSE 'y' END, b = 1",
  'SET @v = DATETRUNC(month, @d), b = 1',
  'SET @v = (SELECT MAX(t.id) FROM dbo.U t), b = 1',
  'SET @v = (SELECT MAX(T.oid) FROM stg.T), b = 1',
  'SET @v = (SELECT MAX(Status.sid) FROM dbo.Status), b = 1',
  "SET @v = (SELECT MAX(j.a) FROM OPENJSON(@w) WITH (a int '$.a') j), b = 1",
  "SET @v = (SELECT MAX(a) FROM OPENJSON(@w) WITH (a int '$.a')), b = 1",
  'SET @v = (SELECT MAX(z.a) FROM (VALUES (1), (2)) z (a)), b = 1',
  'SET @v = (SELECT MAX(a) FROM (VALUES (1), (2)) z (a)), b = 1',
  "SET @v = (SELECT MAX(a.value('.', 'int')) FROM @m.nodes('/r') AS n(a)), b = 1",
  "SET @v = (SELECT MAX(n.a.value('.', 'int')) FROM @m.nodes('/r') AS n(a)), b = 1",
  'SET @v = (SELECT MAX(c) FROM (dbo.S JOIN dbo.U ON sid = id)), b = 1',
  'SET @v = (SELECT a = MAX(c) FROM dbo.S), b = 1',
  'SET @v = (SELECT MAX(z.a) FROM (SELECT CASE WHEN c = 1 THEN 1 END a FROM dbo.S) z), b = 1',
  'SET @v = (SELECT MAX(a) FROM (SELECT c AS a FROM dbo.S) z), b = 1',
  'SET @v = (SELECT MAX(z.a) FROM dbo.S CROSS APPLY (SELECT c AS a) z), b = 1',
  'SET @v = (SELECT TOP (1) S.c FROM dbo.S), b = 1',
  'SET @v = (SELECT TOP (1) c FROM dbo.S ORDER BY sid), b = 1',
  'SET @v = (SELECT TOP (1) ISNULL(c, 0) FROM dbo.S), b = 1',
  'SET @v = (SELECT MAX(x.c) FROM dbo.S x WHERE EXISTS (SELECT T.a)), b = 1',
  'SET @v = (SELECT c FROM dbo.S UNION ALL SELECT id FROM dbo.U), b = 1',
  'SET @v = (SELECT MAX(c) OVER (PARTITION BY sid) FROM dbo.S), b = 1',
  'SET @v = (SELECT MAX(p.[1]) FROM dbo.S PIVOT (MAX(sid) FOR c IN ([1], [2])) p), b = 1',
  'SET @v = (SELECT MAX(Address.Pin) FROM dbo.Address), b = 1',
  'SET @v = (SELECT MAX(q.Pin) FROM (SELECT Address.Pin FROM dbo.Address) q), b = 1',
  'SET @v = (SELECT SUM(Zone.Code) FROM dbo.Region AS Zone), b = 1',
  'SET @v = (SELECT MAX(T.Pin) FROM dbo.Address T), b = 1',
  'SET @v = (SELECT a = MAX(Pin) FROM dbo.Address), b = 1',
  'SET @v = (SELECT MAX(Pin) FROM dbo.Address), b = 1',
  'SET @v = (SELECT MAX(Pin) FROM dbo.Address WHERE CustomerId = T.Id), b = 1',
  'SET @v = CONVERT(varchar(max), @x), b = 1',
  'SET @v = (SELECT MAX(Code) FROM (dbo.Address JOIN dbo.Region ON Pin = Code)), b = 1',
  'SET @v = (SELECT TOP 1 v FROM dbo.S T CROSS APPLY (VALUES (T.c)) q (v)), b = 1',
  'SET @v = (FROM dbo.S SELECT c), b = 1',
  'SET @v = (SELECT MAX(T.c) FROM dbo.S FOR SYSTEM_TIME AS OF @d T), b = 1',
  'SET @v = (SELECT c FROM dbo.S T UNION SELECT T.id FROM dbo.U T), b = 1',
  'SET @v = (SELECT MAX(p.[1]) FROM (SELECT id, a FROM dbo.U) q PIVOT (MAX(a) FOR id IN ([1], [2])) p), b = 1',
  'SET @v = (SELECT MAX(p.v) FROM (SELECT id, a FROM dbo.U) q UNPIVOT (v FOR k IN (id, a)) p), b = 1',
  'SET @v = (SELECT TOP 1 SUM(c) OVER w FROM dbo.S WINDOW w AS (PARTITION BY sid)), b = 1',
  "SET @v = (SELECT TOP 1 value + ordinal FROM STRING_SPLIT('1,2', ',', 1)), b = 1",
  'SET @v = (SELECT TOP 1 [key] FROM OPENJSON(@w)), b = 1',
  "SET @v = (SELECT TOP 1 a FROM OPENJSON(@w) WITH (b decimal(5, 2) '$.b', a int '$.a') j), b = 1",
  "SET @v = (SELECT MAX(a) FROM STRING_SPLIT('1,2', ',') AS z CROSS JOIN dbo.U), b = 1",
  'SET @v = (SELECT MAX(c) FROM GENERATE_SERIES(1, 5) CROSS APPLY (SELECT c FROM dbo.S) z), b = 1',
  'SET @v = (SELECT TOP 1 c FROM dbo.S CROSS APPLY dbo.fT2(c) f), b = 1',
  'SET @v = (SELECT TOP 1 q FROM dbo.Missing CROSS APPLY (VALUES (a)) z (q)), b = 1',
  "SET @v = (SELECT TOP 1 value FROM STRING_SPLIT('1,2', ',', 0)), b = 1",
  "SET @v = (SELECT MAX(ordinal) FROM STRING_SPLIT('1,2', ',', 1)), b = 1",
  "SET @v = (SELECT TOP 1 ordinal FROM STRING_SPLIT('1,2', ',', 1 + 0)), b = 1",
  "SET @v = (SELECT TOP 1 match_id FROM REGEXP_MATCHES('1,2', ',')), b = 1",
  "SET @v = (SELECT TOP 1 ordinal FROM STRING_SPLIT('1,2', ',', (1))), b = 1",
  "SET @v = (SELECT TOP 1 value FROM [STRING_SPLIT]('1,2', ',')), b = 1",
];

describe('the value SET gives to a variable', () => {
  // `dbo.T` has columns that are named like a table, an alias or a type.
  const columns: Record<string, string[]> = {
    'dbo.t': ['id', 'a', 'b', 'd', 'e', 'g', 'w', 'status', 'address', 'zone', 'max', 'year', 'value', 'ordinal', 'match_id'], 'dbo.s': ['sid', 'c', 'g'], 'dbo.u': ['id', 'a'],
    'stg.t': ['oid', 'a'], 'dbo.status': ['sid'], 'dbo.address': ['id', 'pin', 'customerid'], 'dbo.region': ['code'],
  };
  const catalog = catalogOf(parts => columns[parts.slice(-2).join('.').toLowerCase()]);
  const reads = (sql: string) => readSql(sql, false, catalog).names.some(({ use, parts }) => use === 'read' && parts.join('.') === 'dbo.T');
  const rows = [...takesValue.map((set): [string, boolean] => [set, true]), ...takesNone.map((set): [string, boolean] => [set, false])];

  it.each(rows)('UPDATE %s', (set, isRead) => expect(reads(`UPDATE dbo.T ${set}`)).toBe(isRead));

  it.each(rows.filter(([set]) => !/OUTPUT|FROM dbo\.S( s)?$/.test(set)))('MERGE %s', (set, isRead) =>
    expect(reads(`MERGE dbo.T USING dbo.S s ON s.sid = T.id WHEN MATCHED THEN UPDATE ${set};`)).toBe(isRead));

  it.each([['z', true], ['c', false], ['q.z', false], ['f(z)', false], ['f(1 + z)', true]])('column %s of a changed table that is not loaded', (column, isRead) =>
    expect(readSql(`UPDATE dbo.Missing SET @v = 1 + ${column} FROM dbo.S`, false, catalog).names
      .some(({ use, parts }) => use === 'read' && parts.at(-1) === 'Missing')).toBe(isRead));

  it('comes from a changed table that is not loaded and stands in the table list', () =>
    expect(readSql('UPDATE m SET @v = 1 + z FROM (SELECT * FROM dbo.Missing) m', false, catalog).names.map(({ use }) => use)).toEqual(['read', 'write']));

  it('is read in linear time', () => {
    const steps = (n: number) => readSql(`UPDATE dbo.T SET @v = ${'('.repeat(n)}a${')'.repeat(n)}${' + (SELECT MAX(c) FROM dbo.S)'.repeat(n)}`
      + `${', @v = a'.repeat(n)}`, false, catalog).steps;
    expect(steps(2_000) / steps(1_000)).toBeLessThan(2.1);
  });

  it.each([
    ['a target with another name', 'MERGE dbo.T AS goal USING dbo.S s ON s.sid = goal.id WHEN MATCHED THEN UPDATE SET @v = goal.b;', true],
    ['a target with a hint', 'MERGE dbo.T WITH (HOLDLOCK) USING dbo.S s ON s.sid = T.id WHEN MATCHED THEN UPDATE SET @v = T.b;', true],
    ['a table named like a column', 'UPDATE dbo.T SET @v = status.sid, b = 1 FROM dbo.S status', false],
    ['its alias', 'MERGE dbo.T AS t USING dbo.S s ON s.sid = t.id WHEN MATCHED THEN UPDATE SET @v = t.b;', true],
    ['the source', 'MERGE dbo.T AS t USING dbo.S s ON s.sid = t.id WHEN MATCHED THEN UPDATE SET @v = s.c, b = 1;', false],
    ['a later branch', 'MERGE dbo.T AS t USING dbo.S s ON s.sid = t.id WHEN MATCHED AND s.c = 1 THEN UPDATE SET b = 1 WHEN MATCHED THEN UPDATE SET @v = b;', true],
    ['a source glued to USING', 'MERGE dbo.T AS t USING.S s ON s.sid = t.id WHEN MATCHED THEN UPDATE SET @v = s.c, b = 1;', false],
    ['a table of a remote query', "MERGE OPENQUERY(L, 'x') USING.S s ON s.sid = 1 WHEN MATCHED THEN UPDATE SET @v = a;", false],
    ['a field behind one named like the clause', 'UPDATE dbo.T SET output = 99, @v = a', true],
    ['a CTE named like a table', 'WITH S AS (SELECT sid AS a FROM dbo.S) UPDATE dbo.T SET @v = (SELECT MAX(a) FROM S), b = 1', false],
    ['a function without a name', "UPDATE dbo.T SET @v = (SELECT a FROM 'x'(1)), b = 1", false],
    ['a function with a damaged column list', "UPDATE dbo.T SET @v = (SELECT a FROM OPENJSON(@w) WITH ('x', a int)), b = 1", false],
    ['a target without a table', 'MERGE @t USING.S s ON s.sid = 1 WHEN MATCHED THEN UPDATE SET @v = a;', false],
  ])('takes the value of %s', (_form, sql, isRead) => expect(reads(sql)).toBe(isRead));

  // `q` joins the changed table with another one; the value is of the table its column comes from.
  it.each([
    ['t.a', 'q.a', true], ['t.a', 'a', true], ['s.c', 'c', false], ['s.c', 'q.c', false], ['s.c AS k', 'k', false], ['1 AS k', 'k', false], ['NULL AS k', 'k', false],
    ['t.a + 1 AS k', 'k', true], ['s.c + 1 AS k', 'k', false], ['s.c + t.a AS k', 'k', true], ['k = s.c * 2', 'k', false], ['GETDATE() AS k', 'k', false],
    ['ISNULL(s.c, 0) AS k', 'k', false], ['ISNULL(s.c, t.a) AS k', 'k', true], ['UPPER(a) AS k', 'k', true], ['DATEPART(year, s.c) AS k', 'k', false],
    ['CASE WHEN s.c = 1 THEN 2 ELSE t.a END AS k', 'k', true], ['CASE WHEN s.c = 1 THEN 2 END AS k', 'k', false],
    ['(SELECT MAX(u.a) FROM dbo.U u) AS k', 'k', false], ['(SELECT MAX(u.a + t.a) FROM dbo.U u) AS k', 'k', true], ['s.*', 'c', false], ['t.*', 'a', true], ['*', 'c', false], ['*', 'd', true],
  ])('of a query that gives %s, asked for %s', (given, value, isRead) => {
    const query = `SELECT t.b AS w, ${given} FROM dbo.T t CROSS JOIN dbo.S s`;
    expect(reads(`WITH q AS (${query}) UPDATE q SET @v = ${value}, w = 1`), 'CTE').toBe(isRead);
    expect(reads(`UPDATE q SET @v = ${value}, w = 1 FROM (${query}) q`), 'subquery').toBe(isRead);
    expect(reads(`WITH n AS (${query}), q AS (SELECT * FROM n) UPDATE q SET @v = ${value}, w = 1`), 'two CTEs').toBe(isRead);
    expect(reads(`WITH q AS (${query}) MERGE q USING dbo.U o ON 1 = 1 WHEN MATCHED THEN UPDATE SET @v = ${value}, w = 1;`), 'MERGE').toBe(isRead);
  });

  it.each([
    ['a named column', 'WITH q (w, k) AS (SELECT t.b, s.c + 1 FROM dbo.T t CROSS JOIN dbo.S s) UPDATE q SET @v = k, w = 1', false],
    ['a named column of the changed table', 'WITH q (w, k) AS (SELECT t.b, t.a + 1 FROM dbo.T t CROSS JOIN dbo.S s) UPDATE q SET @v = k, w = 1', true],
    ['a column by its position', 'WITH n AS (SELECT t.b, s.c + 1 AS m FROM dbo.T t CROSS JOIN dbo.S s), q (w, k) AS (SELECT * FROM n) UPDATE q SET @v = k, w = 1', false],
    ['a table that is not loaded', 'WITH q AS (SELECT * FROM dbo.T t CROSS JOIN dbo.Missing m) UPDATE q SET @v = z, b = 1', false],
    ['a function of a table that is not loaded', 'WITH q AS (SELECT t.b, ABS(z) AS k FROM dbo.T t CROSS JOIN dbo.Missing m) UPDATE q SET @v = k, b = 1', false],
    ['one of two tables that are not loaded', 'WITH q (w, x, y, k) AS (SELECT t.b, m.*, g.* FROM dbo.T t CROSS JOIN dbo.Missing m CROSS JOIN dbo.Gone g) UPDATE q SET @v = k, w = 1', true],
    ['a column by its position behind a `*`', 'WITH q (x, y, u, k, j, w) AS (SELECT s.*, t.a, 1, t.b FROM dbo.T t CROSS JOIN dbo.S s) UPDATE q SET @v = k, w = 1', true],
    ['a row beside it', 'WITH q AS (SELECT t.b, z.k FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY (VALUES (s.c + 1)) z(k)) UPDATE q SET @v = k, b = 1', false],
    ['a row made of the changed table', 'WITH q AS (SELECT t.b, z.k FROM dbo.T t CROSS APPLY (VALUES (t.a + 1)) z(k)) UPDATE q SET @v = k, b = 1', true],
    ['a pivot beside it', 'WITH q AS (SELECT t.b, p.[1] FROM dbo.T t CROSS JOIN (SELECT * FROM dbo.S PIVOT (MAX(sid) FOR c IN ([1], [2])) x) p) UPDATE q SET @v = [1], b = 1', false],
  ])('of %s behind the changed query', (_form, sql, isRead) => expect(reads(sql)).toBe(isRead));

  // `k` comes from an entry that is made of the changed table, however it hands the value on.
  it.each([
    ['(SELECT t.a + 1 AS k) z', true], ['(SELECT t.a AS k) z', true], ['(SELECT 5 AS k) z', false], ['(SELECT s.c AS k) z', false],
    ['(VALUES (t.a)) z (k)', true], ['(VALUES (1), (t.a)) z (k)', true], ['(VALUES (1), (2), (t.a + 1)) z (k)', true], ['(VALUES (1), (s.c)) z (k)', false], ['(VALUES (1, t.a), (2, 3)) z (k, o)', false],
    ['(VALUES (1, 2), (t.a, 3)) z (o, k)', false], ['(SELECT 1 AS k UNION ALL SELECT t.a) z', true], ['(SELECT c AS k FROM dbo.S UNION SELECT t.a) z', true], ['(SELECT 1 AS k UNION ALL (SELECT 2 UNION ALL SELECT t.a)) z', true],
    ['(SELECT 1 AS k UNION (SELECT t.a)) z', true], ['((SELECT 1 AS k UNION ALL SELECT t.a) UNION ALL SELECT 2) z', true], ['(SELECT 1 AS k UNION ALL SELECT 2 UNION ALL SELECT s.c) z', false], ['(SELECT 1 AS k EXCEPT SELECT t.a) z', false],
    ['(SELECT 1 AS k EXCEPT SELECT t.a UNION ALL SELECT t.a) z', true], ['(SELECT 1 AS o, 2 AS k UNION ALL SELECT t.a, 3) z', false], ['(SELECT s.*, 2 AS k UNION ALL SELECT t.a, 3, 4, 5) z', true],
    ['(SELECT * FROM (VALUES (1), (t.a)) y (k)) z', true], ['(SELECT CASE WHEN 1 = 1 THEN y.k END AS k FROM (VALUES (1), (t.a)) y (k)) z', true],
    ['(SELECT value AS k FROM STRING_SPLIT(t.a, \',\')) z', true], ['(SELECT value AS k FROM STRING_SPLIT(s.c, \',\')) z', false], ['(SELECT value AS k FROM OPENJSON(t.a)) z', true],
    ['(SELECT f.x AS k FROM dbo.fn(t.a) f) z', true], ['(SELECT f.x AS k FROM dbo.fn(s.c) f) z', false], ['t.a.nodes(\'/x\') n (x) CROSS APPLY (SELECT n.x.value(\'.\', \'int\') AS k) z', true],
    ['s.c.nodes(\'/x\') n (x) CROSS APPLY (SELECT n.x.value(\'.\', \'int\') AS k) z', false],
  ])('of an entry beside the changed table: %s', (entry, isRead) => {
    const from = `FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY ${entry}`;
    expect(reads(`UPDATE t SET @v = z.k, b = 1 ${from}`), 'beside').toBe(isRead);
    expect(reads(`UPDATE t SET @v = k + 1, b = 1 ${from}`), 'bare').toBe(isRead);
    expect(reads(`WITH q AS (SELECT t.b, z.k ${from}) UPDATE q SET @v = k, b = 1`), 'CTE').toBe(isRead);
    expect(reads(`UPDATE q SET @v = q.k, b = 1 FROM (SELECT t.b, z.k ${from}) q`), 'subquery').toBe(isRead);
  });

  it('of a chain of queries is followed in linear time', () => {
    const steps = (n: number) => readSql(`WITH q0 AS (SELECT t.b, s.c + 1 AS k FROM dbo.T t CROSS JOIN dbo.S s)${
      Array.from({ length: n }, (_, i) => `, q${i + 1} AS (SELECT b, k + k AS k FROM q${i})`).join('')} UPDATE q${n} SET @v = k, b = 1`, false, catalog).steps;
    expect(steps(2_000) / steps(1_000)).toBeLessThan(2.1);
  });
});

describe.each(LOADS)('columns of a table that is not certain (%s)', path => {
  const changes = async (sql: string) => lineageOf(await load(path, { database: 'Own', objects: [
    { name: 'dbo.T', columns: ['id', 'a'] }, { name: 'stg.Only', columns: ['oid', 'z'] }, { name: 'dbo.P', type: 'procedure', sql },
  ] })).filter(link => link.startsWith('p>'));

  it('finds the only table of a name without a schema', async () =>
    expect(await changes('WITH c AS (SELECT a, z FROM dbo.T JOIN Only ON oid = id) UPDATE c SET z = 1')).toEqual(['p>stg.only']));

  it('gives a column no loaded table has to the only table not loaded', async () =>
    expect(await changes('WITH c AS (SELECT a, z9 FROM dbo.T JOIN dbo.Missing ON 1 = 1) UPDATE c SET a = 1')).toEqual(['p>t']));

  it('gives a column the catalog does not know yet to the only table, but never to one of two it can come from', async () => {
    expect(await changes('WITH c AS (SELECT a, added, k FROM dbo.T CROSS JOIN (SELECT 1 AS k) z) UPDATE c SET added = 1')).toEqual(['p>t']);
    expect(await changes('WITH c AS (SELECT z.added FROM stg.Only CROSS APPLY (SELECT added FROM dbo.T) z) UPDATE c SET added = 1')).toEqual([]);
  });

  it('takes the width of a pivot from the column list', async () =>
    expect(await changes('WITH c (p, q, r, s, u) AS (SELECT pv.*, S.c, T.a FROM dbo.R PIVOT (MAX(y) FOR x IN ([1], [2])) pv '
      + 'JOIN dbo.S ON S.sid = pv.rid JOIN dbo.T ON T.id = pv.rid) UPDATE c SET u = 1')).toEqual(['p>t']));

  it.each([['v', ['p>t']], ['p', []]])('counts back from the end behind two tables that are not known: %s', async (column, links) =>
    expect(await changes(`WITH c (p, q, r, s, u, v) AS (SELECT * FROM dbo.Missing a CROSS JOIN dbo.Gone b CROSS JOIN dbo.T) UPDATE c SET ${column} = 1`)).toEqual(links));

  it('RESULT SETS (AS OBJECT T) reads no rows', async () =>
    expect(await changes('EXEC dbo.Other WITH RESULT SETS (AS OBJECT dbo.T)')).toEqual([]));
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

it.each(LOADS)('a column neither function of that name has belongs to the table beside the call (%s)', async path => {
  const own = (name: string) => ({ name, type: 'function' as const, columns: ['id', 'a'] });
  const change = (name: string, sql: string) => ({ name: `dbo.${name}`, type: 'procedure' as const, sql });
  const model = await load(path, { database: 'Own', objects: [own('dbo.STRING_SPLIT'), own('dbo.OPENJSON'), { name: 'dbo.U' }, { name: 'dbo.V' },
    change('Named', "WITH c AS (SELECT z9, value FROM dbo.U CROSS APPLY STRING_SPLIT(@w, ',')) UPDATE c SET z9 = 7"),
    change('Star', 'WITH c AS (SELECT * FROM dbo.U CROSS APPLY OPENJSON(@w)) UPDATE c SET z9 = 7'),
    change('Either', "WITH c AS (SELECT value FROM dbo.V CROSS APPLY STRING_SPLIT(@w, ',')) UPDATE c SET value = 7"),
  ] });
  expect(lineageOf(model).filter(link => !/>(named|star|either)$/.test(link))).toEqual(['named>u', 'star>u']);
});

it('an own function named like a built-in one keeps its spelling with case-sensitive names', async () => {
  const model = await load('model', { database: 'Own', caseSensitive: true, objects: [
    { name: 'dbo.string_split', type: 'function', columns: ['id', 'a'] }, { name: 'dbo.T', columns: ['id', 'b'] },
    { name: 'dbo.P', type: 'procedure', sql: "WITH c AS (SELECT string_split.a, T.b FROM dbo.T CROSS APPLY string_split(@w, ',')) UPDATE c SET a = 7" },
  ] });
  expect(lineageOf(model)).toEqual(['P>string_split', 'T>P']);
});

it.each(LOADS)('a star of the outer table inside a value can supply the column (%s)', async path => {
  const change = (name: string, sql: string) => ({ name: `dbo.${name}`, type: 'procedure' as const, sql });
  const model = await load(path, { database: 'Own', objects: [
    { name: 'dbo.T', columns: ['id', 'a', 'b'] }, { name: 'dbo.U', columns: ['id', 'a'] }, { name: 'dbo.S', columns: ['sid', 'c'] },
    change('Outer', 'UPDATE dbo.T SET @v = (SELECT MAX(a + c) FROM (SELECT x.*, S.c FROM dbo.S) q), b = 7 FROM dbo.U x'),
    change('Changed', 'UPDATE dbo.T SET @v = (SELECT MAX(a + c) FROM (SELECT T.*, S.c FROM dbo.S) q), b = 7'),
  ] });
  expect(lineageOf(model).filter(link => /^t>/.test(link))).toEqual(['t>changed']);
});

it.each(LOADS)('a column list counts from both ends around stars of unknown width (%s)', async path => {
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
  expect(lineageOf(model).filter(link => link.endsWith('>t'))).toEqual(['around>t', 'before>t', 'behind>t']);
});

it.each(LOADS)('a star that gives fewer columns than the catalog lists names no wrong table (%s)', async path => {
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
  expect(lineageOf(model).filter(link => />(sparse|t|s)$/.test(link))).toEqual(['deeper>t', 'listed>t', 'named>t', 'nested>t', 'twice>s', 'within>t']);
});

it.each(LOADS)('a star without a column that was dropped behind the load names no wrong table (%s)', async path =>
  // H has only `id` and `a` on the server, which changes T.
  expect(lineageOf(await load(path, { database: 'Own', objects: [
    { name: 'dbo.H', columns: ['id', 'a', 'dropped'] }, { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.S', columns: ['i', 'c'] },
    { name: 'dbo.P', type: 'procedure', sql: 'WITH c (p, q, r, s) AS (SELECT h.*, T.a, S.c FROM dbo.H h CROSS JOIN dbo.T CROSS JOIN dbo.S) UPDATE c SET r = 1' },
  ] }))).not.toContain('p>h'));

describe.each(LOADS)('projected columns in correlated queries (%s)', path => {
  // Each pair of writes is checked independently against SQL Server's updated object.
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
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT b AS a,s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.S s CROSS JOIN dbo.L2 l) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT b AS a,s.c FROM dbo.S s CROSS JOIN dbo.L2 l) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT a,s.c FROM dbo.U u CROSS JOIN dbo.S s) z', 'u'],
    ['dbo.T CROSS APPLY (SELECT dbo.T.*,s.c FROM (SELECT * FROM dbo.U) T CROSS JOIN dbo.S s) z', 't'],
    ['dbo.T CROSS APPLY (SELECT dbo.T.a,s.c FROM (SELECT * FROM dbo.U) T CROSS JOIN dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT z1.* FROM dbo.L2 l CROSS APPLY (SELECT a,s.c FROM dbo.S s) z1) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT z1.* FROM dbo.U u CROSS APPLY (SELECT a,s.c FROM dbo.S s) z1) z', 'u'],
    ['dbo.T t CROSS JOIN dbo.L2 l CROSS APPLY (SELECT a,s.c FROM dbo.S s) z', 't'],
    ['dbo.T t CROSS APPLY (SELECT p.a,p.c FROM (SELECT a,s.c FROM dbo.S s) p) z', 't'],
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
    expect(lineageOf(model).filter(link => /^(a|c)write>/.test(link))).toEqual([`awrite>${source}`, `cwrite>${other}`]);
  });

  it.each([
    ['SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q', 'FROM dbo.L2 x', ['l2>p', 'p>t', 's>p', 't>p']],
    ['SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) FROM dbo.L2 x', '', ['l2>p', 'p>t', 's>p', 't>p']],
    ['SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) FROM dbo.U x', 'FROM dbo.L2 x', ['l2>p', 'p>t', 's>p', 'u>p']],
    ['SELECT TOP 1 b FROM (SELECT dbo.X.*,s.c FROM (SELECT f FROM dbo.L2) X CROSS JOIN dbo.S s) q', 'FROM dbo.X', ['l2>p', 'p>t', 's>p', 'x>p']],
  ])('reads the target only when the nearest correlated star lacks b in %s', async (value, tables, links) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.L2', columns: ['f'] }, { name: 'dbo.S', columns: ['i', 'c'] },
      { name: 'dbo.X', columns: ['a', 'b'] }, { name: 'dbo.U', columns: ['a', 'b'] },
      { name: 'dbo.P', type: 'procedure', sql: `DECLARE @v int; UPDATE dbo.T SET @v = (${value}), a = 1 ${tables};` },
    ] });
    expect(lineageOf(model)).toEqual(links);
  });
});

// Written tables and values as SQL Server 2025 gives them (dm_sql_referenced_entities, a run).
describe.each(LOADS)('the scope a name is looked up in (%s)', path => {
  const links = async (sql: string) => lineageOf(await load(path, { database: 'Own', objects: [
    { name: 'dbo.T', columns: ['a', 'b'] }, { name: 'dbo.U', columns: ['a', 'b'] }, { name: 'dbo.X', columns: ['a', 'b'] },
    { name: 'dbo.S', columns: ['i', 'c', 'g'] }, { name: 'dbo.L2', columns: ['f'] },
    { name: 'dbo.Ft', type: 'function', columns: ['r'] }, { name: 'dbo.P', type: 'procedure', sql: `DECLARE @v int; ${sql}` },
    { name: 'dbo.Fn', type: 'function', columns: ['r'], sql: 'RETURNS TABLE AS RETURN SELECT 1 AS r' },
  ] }));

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
    // APPLY sees its left operand, then the scopes around it.
    ['WITH q AS (SELECT z.a, z.c FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.a, z.c FROM dbo.T t JOIN dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z ON t.a > 0) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.a FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a) z) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.a FROM dbo.T t CROSS JOIN (dbo.U u CROSS APPLY (SELECT a) z)) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.a FROM dbo.T t, dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.a FROM dbo.T t CROSS APPLY (SELECT a, s.c FROM (SELECT * FROM dbo.S UNION SELECT * FROM dbo.S) s) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t INNER JOIN (dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z) ON 1=1) UPDATE q SET a=50;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z CROSS JOIN dbo.T t) UPDATE q SET a=50;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.S s CROSS JOIN (SELECT t.a) z)) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t JOIN dbo.X x JOIN dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z ON 1=1 ON 1=1) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.T t JOIN dbo.L2 l ON 1=1 CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM ((dbo.T t CROSS JOIN dbo.L2 l)) CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS JOIN (dbo.L2 l CROSS JOIN dbo.S s) CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.L2 l CROSS JOIN (dbo.S s CROSS JOIN (SELECT t.a) y)) CROSS APPLY (SELECT y.a) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY ((SELECT a FROM dbo.S)) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t, (SELECT a FROM dbo.X) x CROSS APPLY (SELECT a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>x'],
    ['WITH q AS (SELECT z.* FROM dbo.T t LEFT JOIN dbo.U u OUTER APPLY (SELECT a FROM dbo.S) z ON 1=1) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM (dbo.T t JOIN dbo.U u CROSS APPLY (SELECT a FROM dbo.S) z ON 1=1)) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.L2 l CROSS APPLY (SELECT a, s.c FROM dbo.S s) z)) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (dbo.U u CROSS APPLY (SELECT a, s.c FROM dbo.S s) z)) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (SELECT x.a, s.c FROM dbo.S s, dbo.U u CROSS APPLY (SELECT a) x) z) UPDATE q SET a = 1;', 'p>u'],
    ['WITH q AS (SELECT z.* FROM dbo.T t CROSS APPLY (SELECT x.a, s.c FROM dbo.U u, dbo.S s CROSS APPLY (SELECT a) x) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT z.* FROM {oj dbo.T t LEFT OUTER JOIN dbo.U u ON 1=1} CROSS APPLY (SELECT t.a FROM dbo.S) z) UPDATE q SET a = 1;', 'p>t'],
    ['WITH q AS (SELECT y.a FROM dbo.X x CROSS APPLY (dbo.S s JOIN dbo.L2 t CROSS APPLY (SELECT a) y ON 1=1)) UPDATE q SET a = 1;', 'p>x'],
    // A row of VALUES passes its columns on.
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) UPDATE q SET k = 1;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t OUTER APPLY (VALUES (t.b)) v(k)) UPDATE q SET k = 1;', 'p>t'],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS APPLY (VALUES (t.a, t.b)) v(k, m)) UPDATE q SET m = 1;', 'p>t'],
    ['UPDATE q SET k = 1 FROM (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) q;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET k = l.f;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) INSERT q (k) SELECT f FROM dbo.L2;', 'p>t'],
    ['WITH q AS (SELECT v.k FROM dbo.T t CROSS APPLY (VALUES (t.b)) v(k)) INSERT INTO q SELECT f FROM dbo.L2;', 'p>t'],
    ['WITH q AS (SELECT t.a, z.k FROM dbo.T t CROSS APPLY (SELECT x AS k FROM (VALUES (t.b)) m(x)) z) UPDATE q SET k = 1;', 'p>t'],
    ['WITH q AS (SELECT v.k FROM dbo.T t JOIN dbo.U u ON 1=1 CROSS APPLY (VALUES (u.b)) v(k)) UPDATE q SET k = 1;', 'p>u'],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY (VALUES (t.a, (s.c))) v(k, m)) UPDATE q SET m = 1;', 'p>s'],
    ['WITH q AS (SELECT v.* FROM dbo.T t CROSS JOIN dbo.S s CROSS APPLY (VALUES (t.a, s.c)) v(k, m)) UPDATE q SET k = 1;', 'p>t'],
    ['WITH q AS (SELECT v.m FROM dbo.S s CROSS JOIN dbo.T t CROSS APPLY (VALUES (COALESCE(s.c, 1), t.b)) v(k, m)) UPDATE q SET m = 1;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.T t CROSS APPLY (VALUES (t.a), (t.b)) v(k)) UPDATE q SET a = k;', 'p>t'],
    ['WITH q AS (SELECT t.a, v.k FROM dbo.S s CROSS JOIN dbo.T t CROSS APPLY (VALUES (t.a), (s.c)) v(k)) UPDATE q SET a = k;', 'p>t'],
    // Only variables change: the server takes the first table, or a function that stands on one.
    ['WITH q AS (SELECT z.r FROM dbo.Ft(1) z) UPDATE q SET @v = r;', 'p>ft'],
    ['UPDATE q SET @v = r FROM (SELECT * FROM dbo.Ft(1)) q;', 'p>ft'],
    ['WITH q AS (SELECT r FROM dbo.Ft(1)) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = r;', 'p>ft'],
    ["WITH q AS (SELECT y.r, s.value FROM STRING_SPLIT('1', ',') s CROSS JOIN (SELECT z.r FROM dbo.Ft(1) z) y) UPDATE q SET @v = r;", 'p>ft'],
    ['WITH q AS (SELECT y.k, z.r FROM (SELECT 1 AS k) y CROSS JOIN dbo.Ft(1) z CROSS APPLY dbo.Fn(z.r) n) UPDATE q SET @v = k;', 'p>ft'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = i;', 'p>x'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.S s CROSS JOIN dbo.X x) UPDATE q SET @v = b, @v = b + i;', 'p>s'],
    ['UPDATE q SET @v = 1 FROM (SELECT x.b, s.i FROM dbo.X x JOIN dbo.S s ON 1=1) q;', 'p>x'],
    ['WITH q AS (SELECT u.f FROM (SELECT x.a AS f FROM dbo.X x CROSS JOIN dbo.S s) u CROSS JOIN dbo.U w) UPDATE q SET @v = f;', 'p>x'],
    ['WITH q AS (SELECT x.a, l.f FROM (SELECT TOP 1 f FROM dbo.L2) l CROSS JOIN dbo.X x) UPDATE q SET @v = f;', 'p>l2'],
    ['WITH q AS (SELECT x.a, r.r FROM dbo.Fn(1) r CROSS JOIN dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = r;', 'p>x'],
    ['WITH q AS (SELECT x.b, s.i FROM (dbo.S s CROSS JOIN dbo.L2 l) CROSS JOIN dbo.X x) UPDATE q SET @v = b;', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = i;', 'p>x'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.S s RIGHT JOIN dbo.X x ON 1=1) UPDATE q SET @v = i;', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x JOIN (dbo.S s JOIN dbo.L2 l ON 1=1) ON 1=1) UPDATE q SET @v = i;', 'p>x'],
    ['WITH q AS (SELECT v.k FROM dbo.X x CROSS JOIN dbo.S s CROSS APPLY (VALUES (s.i)) v(k)) UPDATE q SET @v = k;', 'p>x'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED AND b=0 THEN DELETE WHEN MATCHED THEN UPDATE SET @v = i;', 'p>x'],
    ['WITH q AS (SELECT x.a, z.* FROM dbo.X x CROSS APPLY (SELECT x.b AS k) z) UPDATE q SET @v = k;', 'p>x'],
    ['UPDATE q SET @v = k FROM (SELECT x.a, z.* FROM dbo.X x CROSS JOIN (SELECT 1 AS k) z) q;', 'p>x'],
    ['WITH q AS (SELECT u.a FROM (SELECT x.a FROM dbo.X x CROSS APPLY dbo.Fn(x.b) s) u) UPDATE q SET @v = a;', 'p>x'],
    ['WITH q AS (SELECT x.a, z.* FROM dbo.X x CROSS APPLY (SELECT x.b AS k) z) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = k;', 'p>x'],
    ['WITH q AS (SELECT x.* FROM dbo.S x CROSS JOIN dbo.L2 s) UPDATE q SET @v = i;', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) MERGE q USING dbo.L2 l ON 1=1 WHEN MATCHED THEN UPDATE SET @v = i WHEN NOT MATCHED THEN INSERT (i) VALUES (1);', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = b, i = 1;', 'p>s'],
    ['WITH q AS (SELECT x.b, s.i FROM dbo.X x CROSS JOIN dbo.S s) UPDATE q SET @v = i = 1;', 'p>s'],
  ])('changes the table behind %s', async (sql, changed) =>
    expect((await links(sql)).filter(link => link.startsWith('p>')).join(' ')).toBe(changed));

  it.each([
    // Each branch of a set operator has its own tables.
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT x.* FROM dbo.U x UNION ALL SELECT s.i, s.c FROM dbo.S s) q), a = 1 FROM dbo.L2 x;', false],
    ['UPDATE dbo.T SET @v = (SELECT MAX(b) FROM (SELECT x.* FROM dbo.U x UNION SELECT s.i, s.c FROM dbo.S s) q), a = 1 FROM dbo.S x;', false],
    ['UPDATE dbo.T SET @v = (SELECT MAX(b) FROM (SELECT x.* FROM dbo.X x EXCEPT SELECT s.i, s.c FROM dbo.S s) q), a = 1 FROM dbo.L2 x;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 (SELECT MAX(b) FROM (SELECT x.* FROM dbo.U x UNION ALL SELECT s.i, s.c FROM dbo.S s) q) FROM dbo.L2 x), a = 1 ;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM dbo.L2 x CROSS APPLY (SELECT x.* FROM dbo.U x UNION ALL SELECT s.i, s.c FROM dbo.S s) q), a = 1 ;', false],
    ['UPDATE dbo.T SET @v = (SELECT (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) FROM dbo.L2 x UNION SELECT NULL FROM dbo.U x WHERE 1=0), a = 1 ;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT x.* FROM dbo.L2 x UNION ALL SELECT s.c FROM dbo.S s) q), a = 1 ;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM ((SELECT x.* FROM dbo.U x) UNION ALL (SELECT s.i, s.c FROM dbo.S s)) q), a = 1 FROM dbo.L2 x;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM ((SELECT x.* FROM dbo.L2 x) UNION ALL (SELECT s.c FROM dbo.S s)) q), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT u.a FROM dbo.U u WHERE 1=0 UNION ALL SELECT TOP 1 z.k FROM dbo.S s CROSS APPLY (SELECT b AS k) z), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT u.a FROM dbo.U u WHERE 1=0 UNION ALL SELECT TOP 1 z.k FROM dbo.U s CROSS APPLY (SELECT b AS k) z), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT MIN(v) FROM (SELECT (SELECT TOP 1 b FROM (SELECT x.*,s.c FROM dbo.S s) q) AS v FROM dbo.L2 x UNION ALL SELECT x.a FROM dbo.U x) r), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (((SELECT x.* FROM dbo.L2 x) UNION (SELECT s.c FROM dbo.S s)) EXCEPT SELECT u.a FROM dbo.U u) q), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT u.a FROM dbo.U u WHERE 1=0 UNION (SELECT b FROM dbo.S)), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT u.a FROM dbo.U u WHERE 1=0 UNION ALL SELECT b FROM dbo.S), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT * FROM dbo.L2 UNION SELECT a FROM dbo.U) q), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT * FROM dbo.L2 EXCEPT SELECT a FROM dbo.U) q), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT * FROM dbo.L2 INTERSECT SELECT f FROM dbo.L2, dbo.U) q), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 k FROM ((SELECT u.b AS k FROM dbo.U u WHERE 1=0 UNION ALL SELECT b FROM dbo.S)) q), a = 1;', true],
    // A value behind APPLY.
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u, dbo.S s CROSS APPLY (SELECT b AS k) z), a = 1;', true],
    ["UPDATE dbo.T SET @v = (SELECT TOP 1 z.value FROM dbo.U u, dbo.S s CROSS APPLY STRING_SPLIT(CAST(b AS varchar(9)), ',') z), a = 1;", true],
    ["UPDATE dbo.T SET @v = (SELECT TOP 1 z.value FROM dbo.U u CROSS APPLY STRING_SPLIT(CAST(b AS varchar(9)), ',') z), a = 1;", false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.S s CROSS APPLY (SELECT b AS k) z CROSS JOIN dbo.U u), a = 1;', true],
    ['UPDATE dbo.T SET @v = ((SELECT TOP 1 0 * a FROM dbo.U) + b), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*) q) FROM dbo.S s, dbo.U x), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 (SELECT TOP 1 b FROM (SELECT x.*) q) FROM dbo.U u, dbo.L2 x), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u JOIN dbo.S s CROSS APPLY (SELECT b AS k) z ON 1=1), a = 1;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u JOIN dbo.S s ON 1=1 CROSS APPLY (SELECT b AS k) z), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u CROSS APPLY (dbo.L2 l CROSS JOIN (SELECT b AS k) z)), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.L2 m CROSS APPLY (dbo.L2 l CROSS JOIN (SELECT b AS k) z) CROSS JOIN dbo.U u), a = 1;', true],
    ['UPDATE dbo.T SET @v = ((SELECT TOP 1 b FROM (SELECT x.*, s.c FROM dbo.S s) q)), a = 1 FROM dbo.L2 x;', true],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u CROSS APPLY (SELECT f AS k FROM dbo.L2 WHERE 1=0 UNION ALL SELECT b FROM dbo.S) z), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.S s, dbo.U u CROSS APPLY dbo.Fn(b) z), a = 1;', false],
    ['UPDATE dbo.T SET @v = (SELECT TOP 1 z.k FROM dbo.U u, dbo.S s CROSS APPLY dbo.Fn(b) z), a = 1;', true],
    // MERGE target and source.
    ['MERGE dbo.T AS t USING dbo.L2 AS x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT t.*) q), a = 1;', true],
    ['MERGE dbo.T AS t USING dbo.L2 AS x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', true],
    ['MERGE dbo.T AS t USING dbo.L2 AS x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*, s.c FROM dbo.S s) q), a = 1;', true],
    ['WITH c AS (SELECT a, b FROM dbo.T) MERGE c AS t USING dbo.L2 x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', true],
    ['MERGE dbo.T AS t USING dbo.L2 AS x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 k FROM (SELECT b AS k) q), a = 1;', true],
    ['MERGE dbo.T AS t USING (SELECT x.* FROM dbo.L2 x UNION SELECT s.c FROM dbo.S s) AS x ON x.f = 606 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', true],
    ['MERGE dbo.T AS t USING (dbo.L2 AS x CROSS APPLY (SELECT x.f AS b2) y) ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*, y.*) q), a = 1;', true],
    ['MERGE dbo.T AS t USING dbo.U AS x ON 1=1 WHEN MATCHED THEN UPDATE SET @v = (SELECT TOP 1 b FROM (SELECT x.*) q), a = 1;', false],
  ])('reads the changed table for a value of its own in %s', async (sql, isRead) => {
    const all = await links(sql);
    expect([all.includes('p>t'), all.includes('t>p')]).toEqual([true, isRead]);
  });
});

it('resolves repeated and chained APPLY, set operators and MERGE values in linear time', () => {
  const columns: Record<string, string[]> = { T: ['a', 'b'], S: ['i', 'c'], L2: ['f'], U: ['a', 'b'] };
  const catalog = catalogOf(parts => columns[parts.at(-1)!]);
  const each = (n: number, part: (i: number) => string, between = ' ') => Array.from({ length: n }, (_, i) => part(i)).join(between);
  const forms: [(n: number) => string, string][] = [
    [n => `WITH q AS (SELECT t.a FROM dbo.T t ${each(n, i => `CROSS APPLY (SELECT t.b AS k) z${i}`)}) DELETE q`, 'T'],
    [n => `WITH q AS (SELECT z0.a FROM ${each(n, i => `dbo.U u${i} CROSS APPLY (SELECT a FROM dbo.S) z${i}`, ', ')}) UPDATE q SET a = 1`, 'U'],
    [n => `WITH q AS (SELECT z${n}.* FROM dbo.T z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.* FROM dbo.S) z${i + 1}`)}) UPDATE q SET a = 1`, 'T'],
    [n => `WITH q AS (SELECT k${n} FROM (SELECT a AS k0 FROM dbo.T) z0 ${each(n, i => `CROSS APPLY (SELECT k${i} AS k${i + 1} FROM dbo.S) z${i + 1}`)}) UPDATE q SET k${n} = 1`, 'T'],
    [n => `WITH q AS (SELECT z${n}.a FROM dbo.T z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.*, l.* FROM dbo.L2 l) z${i + 1}`)}) UPDATE q SET a = 1`, 'T'],
    [n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM (SELECT x.* FROM dbo.U x${each(n, () => ' UNION ALL SELECT s.i, s.c FROM dbo.S s')}) q), a = 1`, 'T'],
    [n => `UPDATE dbo.T SET @v = (SELECT TOP 1 b FROM dbo.L2 z0 ${each(n, i => `CROSS APPLY (SELECT z${i}.*) z${i + 1}`)}), a = 1`, 'T'],
    [n => `MERGE dbo.T AS t USING dbo.U AS x ON 1 = 1 WHEN MATCHED THEN UPDATE SET ${each(n, () => '@v = (SELECT TOP 1 b FROM (SELECT x.*) q)', ', ')}, a = 1;`, 'T'],
  ];
  for (const [form, changed] of forms) {
    const cost = (n: number) => {
      const sql = form(n), { names, steps } = readSql(sql, false, catalog);
      expect(names.filter(({ use }) => use === 'write' || use === 'delete').map(({ parts }) => parts.at(-1))).toEqual([changed]);
      return steps / sql.length;
    };
    expect(cost(2_000) / cost(500), form(2)).toBeLessThan(1.1);
  }
});

describe.each(LOADS)('a target without a schema (%s)', path => {
  it('is the table of its schema in the table list', async () => {
    const model = await load(path, { objects: [
      { name: 's.T', columns: ['a'] }, { name: 'dbo.T', columns: ['a'] }, { name: 's.P', type: 'procedure', sql: 'UPDATE T SET a = 1 FROM s.T x' },
    ] });
    expect(lineageOf(model)).toEqual(['s.p>s.t']);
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

// A loads B, B fills C and D. A read of C that is none would make D depend on C.
describe.each(LOADS)('a trace from a table a procedure fills does not reach what else it fills (%s)', path => {
  it.each([
    ['DELETE before the load', 'DELETE FROM dbo.C WHERE a = 1; INSERT INTO dbo.C (a) SELECT a FROM dbo.A', ''],
    ['UPDATE through an alias', 'UPDATE x SET a = s.a FROM dbo.C x JOIN dbo.A s ON s.id = x.id WHERE x.a > 1', ''],
    ['MERGE', 'MERGE dbo.C x USING dbo.A s ON s.id = x.id WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED BY SOURCE THEN DELETE;', ''],
    ['UPDATE through a CTE', 'WITH q AS (SELECT c.a, s.a AS n FROM dbo.C c JOIN dbo.A s ON s.id = c.id) UPDATE q SET a = n', ''],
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
