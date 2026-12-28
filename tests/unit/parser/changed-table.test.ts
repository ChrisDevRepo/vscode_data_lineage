import { describe, expect, it } from 'vitest';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { LOADS, lineageOf, load } from '../helpers/loadPaths';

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
  const catalog = { resolveFile: (_: string, path: string) => path, targetSchema: () => 'dbo', localFunction: () => false, hasXmlColumn: () => false,
    columns: (parts: readonly string[]) => columns[parts.slice(-2).join('.').toLowerCase()] };
  const reads = (sql: string) => readSql(sql, false, catalog).names.some(({ use, parts }) => use === 'read' && parts.join('.') === 'dbo.T');
  const rows = [...takesValue.map((set): [string, boolean] => [set, true]), ...takesNone.map((set): [string, boolean] => [set, false])];

  it.each(rows)('UPDATE %s', (set, isRead) => expect(reads(`UPDATE dbo.T ${set}`)).toBe(isRead));

  it.each(rows.filter(([set]) => !/OUTPUT|FROM dbo\.S( s)?$/.test(set)))('MERGE %s', (set, isRead) =>
    expect(reads(`MERGE dbo.T USING dbo.S s ON s.sid = T.id WHEN MATCHED THEN UPDATE ${set};`)).toBe(isRead));

  it.each([['z', true], ['c', false], ['q.z', false], ['f(z)', false], ['f(1 + z)', true]])('column %s of a changed table that is not loaded', (column, isRead) =>
    expect(readSql(`UPDATE dbo.Missing SET @v = 1 + ${column} FROM dbo.S`, false, catalog).names
      .some(({ use, parts }) => use === 'read' && parts.at(-1) === 'Missing')).toBe(isRead));

  it('is read in linear time', () => {
    const steps = (n: number) => readSql(`UPDATE dbo.T SET @v = ${'('.repeat(n)}a${')'.repeat(n)}${' + (SELECT MAX(c) FROM dbo.S)'.repeat(n)}`
      + `${', @v = a'.repeat(n)}`, false, catalog).steps;
    expect(steps(2_000) / steps(1_000)).toBeLessThan(2.1);
  });

  it.each([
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
});

describe.each(LOADS)('columns of a table that is not certain (%s)', path => {
  const changes = async (sql: string) => lineageOf(await load(path, { database: 'Own', objects: [
    { name: 'dbo.T', columns: ['id', 'a'] }, { name: 'stg.Only', columns: ['oid', 'z'] }, { name: 'dbo.P', type: 'procedure', sql },
  ] })).filter(link => link.startsWith('p>'));

  it('finds the only table of a name without a schema', async () =>
    expect(await changes('WITH c AS (SELECT a, z FROM dbo.T JOIN Only ON oid = id) UPDATE c SET z = 1')).toEqual(['p>stg.only']));

  it('gives a column no loaded table has to the only table not loaded', async () =>
    expect(await changes('WITH c AS (SELECT a, z9 FROM dbo.T JOIN dbo.Missing ON 1 = 1) UPDATE c SET a = 1')).toEqual(['p>t']));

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
  const catalog = { resolveFile: (_: string, path: string) => path, targetSchema: () => 'dbo', localFunction: () => false, hasXmlColumn: () => false,
    columns: () => ['id', 'a'] };
  expect(readSql(sql, false, catalog).steps).toBeLessThan(50_000);
});

it('keeps the text around a damaged column list', () =>
  expect(readSql('WITH c (1, q) AS (SELECT T.a, S.c FROM dbo.T JOIN dbo.S ON 1 = 1) UPDATE c SET q = 1', false).names
    .filter(({ use }) => use === 'write').map(({ parts }) => parts)).toEqual([['dbo', 'S']]));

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
    change('Beside', `WITH c (p, q, r, s, t, u) AS (SELECT h.*, y.*, T.a, S.c ${from} CROSS JOIN STRING_SPLIT(@w, ',') y) UPDATE c SET r = 1`),
    change('Absorbed', `WITH c (p, q, r, s, t, u, v, w) AS (SELECT h.*, T.a, S.c, x.* ${from} CROSS JOIN OPENXML(@h, '/r') x) UPDATE c SET r = 1`),
    change('Named', `WITH c AS (SELECT h.*, T.a, S.c ${from}) UPDATE c SET a = 1`),
    change('Within', "WITH b (p, q, r) AS (SELECT y.*, T.a FROM dbo.T CROSS JOIN STRING_SPLIT(@w, ',') y), c (x, y, z) AS (SELECT * FROM b) UPDATE c SET z = 1"),
  ] });
  expect(lineageOf(model).filter(link => />(sparse|t|s)$/.test(link))).toEqual(['deeper>t', 'listed>t', 'named>t', 'within>t']);
});
