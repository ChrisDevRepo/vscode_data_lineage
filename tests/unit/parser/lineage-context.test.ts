import { describe, expect, it } from 'vitest';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { extractExternalRefs } from '../helpers/bodyNames';
import { PARSE_RULES } from '../helpers/testUtils';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';

// SQL Server 2025, Azure SQL and Fabric Warehouse, 27 December. Names like w2 and z are
// real objects, so a misplaced clause boundary also fails on an extra read.
const joined = 'FROM dbo.A a JOIN dbo.B b ON a.id=b.id';
const nested = (select: string, output: string) =>
  `INSERT dbo.H SELECT ${select} FROM (UPDATE dbo.A SET v=99 OUTPUT ${output}) d`;
const changesA = 'b>p, p>a', throughA = 'a>p, b>p, p>a', throughB = 'a>p, b>p, p>b';
const archive = 'a>p, p>a, p>h';
const cases: [string, string][] = [
  ['INSERT dbo.H SELECT x.c4 FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.*, inserted.*) AS x(c1,c2,c3,c4)', archive],
  [nested('ISNULL(d.fresh, 0) old', 'deleted.v AS old, inserted.v AS fresh'), archive],
  [nested('CASE WHEN d.fresh>0 THEN 1 ELSE 0 END old', 'deleted.v AS old, inserted.v AS fresh'), archive],
  [nested('d.fresh * 2', 'deleted.v AS old, inserted.v AS fresh'), archive],
  ['UPDATE dbo.A SET v=99 OUTPUT deleted.g.STAsText() INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=(1+1), w=7 OUTPUT inserted.w INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=(SELECT MAX(b.v) FROM dbo.B b) OUTPUT inserted.v INTO dbo.H', 'a>p, b>p, p>a, p>h'],
  ['UPDATE dbo.A SET v=A.v.Plus(1) OUTPUT inserted.v INTO dbo.H', 'a>p, p>a, p>h'],
  ['UPDATE dbo.A SET v=dbo.Bump(1) OUTPUT inserted.v INTO dbo.H', 'a>p, bump>p, p>a, p>h'],
  ['WITH B AS (SELECT * FROM dbo.C) MERGE dbo.A t USING.B s ON t.id=s.id WHEN MATCHED THEN UPDATE SET v=99;',
    'b>p, c>p, p>a'],
  ['INSERT dbo.H SELECT d.old FROM (MERGE dbo.A t USING dbo.B inserted_data ON t.id=inserted_data.id '
    + 'WHEN MATCHED THEN UPDATE SET v=99 OUTPUT deleted.v AS old, inserted_data.*) d;', 'a>p, b>p, p>a, p>h'],
  ['INSERT dbo.H SELECT x.old FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v, inserted.v) AS x(old, fresh)', archive],
  // The number of aliases gives the width of deleted.*. The final field comes from inserted.v.
  ['INSERT dbo.H SELECT x.c3 FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.*, inserted.v) AS x(c1,c2,c3,c4)', archive],
  ['INSERT dbo.H SELECT x.c3 FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.*, inserted.v) AS x(c1,c2,c3)', archive],
  ["INSERT OPENQUERY(srv,'SELECT id FROM dbo.Archive') SELECT id FROM dbo.A", 'a>p'],
  ["SELECT * FROM REGEXP_MATCHES('a','a')", ''],
  ['SELECT 1eFROM dbo.A', 'a>p'],
  ...['at', 'time', 'zone'].flatMap((column): [string, string][] => [
    [`UPDATE dbo.A SET [${column}]=SYSDATETIME() AT TIME ZONE 'UTC' OUTPUT inserted.[${column}] INTO dbo.H`, archive],
    [`UPDATE dbo.A SET [${column}]=${column} AT TIME ZONE 'UTC' OUTPUT inserted.[${column}] INTO dbo.H`, archive],
  ]),
  [`WITH c AS (SELECT a.v AS 'val', b.k ${joined}) UPDATE c SET val=9`, throughA],
  [`WITH c AS (SELECT 'val'=b.k, a.v ${joined}) UPDATE c SET val=9`, throughB],
  [`UPDATE c SET val=9 FROM (SELECT a.v N'val', b.k ${joined}) c`, throughA],
  [`DECLARE @p int; WITH c AS (SELECT a.v, b.k ${joined}) UPDATE c SET @p=COALESCE(k,1), v=9`, throughA],
  [`DECLARE @p int; WITH c AS (SELECT a.v, b.k ${joined}) UPDATE c SET @p=k=9`, throughB],
  [`DECLARE @p int; WITH c AS (SELECT a.v, b.k ${joined}) UPDATE c SET @p=v`, throughA],
  ["UPDATE dbo.A SET v.WRITE(N'new',0,NULL) OUTPUT inserted.v INTO dbo.H", archive],
  ['UPDATE dbo.A SET v+=1 OUTPUT inserted.v INTO dbo.H', archive],
  ['UPDATE dbo.A WITH (ROWLOCK) SET v=v+1 OUTPUT (inserted.v) INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=v+1 OUTPUT inserted.v+0 AS changed INTO dbo.H', archive],
  ['UPDATE dbo.A WITH (TABLOCK) SET v=99 OUTPUT inserted.id INTO dbo.H', archive],
  ['UPDATE dbo.A WITH (ROWLOCK) SET v=99 OUTPUT inserted.v AS changed INTO dbo.H', archive],
  ['UPDATE dbo.A SET v+=1 OUTPUT 0 AS changed INTO dbo.H', archive],
  ['UPDATE dbo.A SET [output]=99 OUTPUT inserted.[output] INTO dbo.H', archive],
  ['UPDATE dbo.A SET output=99 OUTPUT inserted.output INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=v=v+1 OUTPUT inserted.v INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=v=99 OUTPUT inserted.v INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=v+=1 OUTPUT inserted.v INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=v OUTPUT inserted.v INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=1 OUTPUT inserted.id INTO dbo.H', archive],
  ['DECLARE @p int; UPDATE dbo.A SET @p=v OUTPUT 0 INTO dbo.H', archive],
  [`DECLARE @p int; WITH c AS (SELECT a.v,b.k ${joined}) UPDATE c SET @p=v+=1`, throughA],
  ['DECLARE @p int; UPDATE dbo.A SET @p=1, v=99 OUTPUT inserted.v INTO dbo.H', archive],
  [nested("d.[pr'ev]", "deleted.v AS N'pr''ev'"), archive],
  [nested('d.curr', "deleted.v AS N'prev', inserted.v AS N'curr'"), archive],
  [`UPDATE q SET v=9 FROM (((SELECT d.v FROM (((SELECT (((a.v))) AS v,b.id ${joined}))) d))) q`, throughA],
  [`WITH c AS (SELECT ALL TOP (1) a.v,b.k ${joined}) UPDATE c SET v=99`, throughA],
  [`WITH c AS (SELECT TOP (2) PERCENT WITH TIES a.v ${joined} ORDER BY a.v) UPDATE c SET v=42`, throughA],
  [`WITH c AS (SELECT a.v,a.id ${joined}) INSERT c VALUES (1,2)`, throughA],
  [`WITH c AS (SELECT (a.v + 1) AS n, b.k ${joined}) UPDATE c SET k=1`, throughB],
  [`WITH c AS (SELECT a.v + 1 AS v ${joined}) UPDATE c SET v=1`, 'a>p, b>p'],
  ['SELECT {fn EXTRACT(hour FROM getdate())}', ''],
  [`SELECT * FROM "STRING_SPLIT"('x,y',',')`, ''],
  ['WITH A AS (SELECT 0 AS v) SELECT TOP 1 PERCENT WITH TIES (v) FROM A ORDER BY v', ''],
  [`SELECT * FROM dbo.A CROSS APPLY CHANGETABLE(CASE WHEN VERSION = v THEN 1 ELSE 0 END) t`, 'a>p, changetable>p'],
  ['SELECT * FROM CHANGETABLE(CHANGES dbo.A,0) c', 'a>p'],
  ['MERGE dbo.A t USING dbo.B usingä ON t.id=usingä.id WHEN MATCHED THEN UPDATE SET v=usingä.k;', 'b>p, p>a'],
  ['UPDATE dbo.A SET [int]=CAST(99 AS int) OUTPUT inserted.[int] INTO dbo.H', archive],
  ['UPDATE dbo.A SET year=DATEPART(year,@d) OUTPUT inserted.year INTO dbo.H', archive],
  ['UPDATE dbo.A SET year=DATEPART(year,[year]) OUTPUT inserted.year INTO dbo.H', archive],
  [`UPDATE q SET v=99 FROM (SELECT d.k AS v FROM (SELECT a.v,b.k ${joined}) d) q`, throughB],
  [`UPDATE q SET v=99 FROM (SELECT d.k AS v FROM (SELECT b.v,a.k ${joined}) d) q`, throughA],
  ['WITH C AS (SELECT id FROM dbo.A) SELECT TOP (1) (SELECT id FROM C) AS v FROM C', 'a>p'],
  ['WITH C AS (SELECT id FROM dbo.A) SELECT TOP 1 (SELECT id FROM C) AS v FROM C', 'a>p'],
  ['WITH C AS (SELECT * FROM dbo.A) UPDATE C SET v=99 FROM dbo.C AS q', 'a>p, p>c'],
  ['WITH C AS (SELECT * FROM dbo.A) UPDATE C SET v=99 FROM dbo.B AS C', 'a>p, p>b'],
  ['UPDATE\u0085dbo.A SET v=1', 'p>a'],
  ['UPDATE dbo.A\u2060B SET v=1', 'p>a\u2060b'],
  ['UPDATE [@] SET v=1 FROM dbo.A [@]', 'p>a'],
  ['SELECT * FROM [@]', '@>p'],
  ['UPDATE a SET v=42 FROM dbo.B AS ſet JOIN dbo.A a ON a.id=ſet.id', changesA],
  ['UPDATE ＿x SET v=b.v FROM dbo.A ＿x JOIN dbo.B b ON b.id=＿x.id', changesA],
  ['WITH c AS (SELECT using .v FROM dbo.A AS using JOIN dbo.B b ON using.id=b.id) UPDATE c SET v=1', throughA],
  ['WITH c AS (SELECT [ ].v FROM dbo.A AS [ ] JOIN dbo.B b ON [ ].id=b.id) UPDATE c SET v=1', throughA],
  ['WITH c AS (SELECT dbo.A.v FROM .A JOIN dbo.B b ON A.id=b.id) UPDATE c SET v=1', throughA],
  [`WITH c AS (SELECT (a.v) AS v ${joined}) UPDATE c SET v=1`, throughA],
  [`WITH c AS (SELECT a.v ${joined}) INSERT c VALUES (1)`, throughA],
  [`UPDATE q SET v=9 FROM (SELECT d.v FROM (SELECT a.v, b.id ${joined}) d) q`, throughA],
  [`UPDATE q SET v=9 FROM (SELECT d.v FROM (SELECT b.v, a.id ${joined}) d) q`, throughB],
  ['WITH c AS (SELECT a.v FROM dbo.A a JOIN dbo.B PIVOT(MAX(v) FOR k IN([1])) b ON a.id=b.id) UPDATE c SET v=1', throughA],
  ['UPDATE contained SET v=d.v FROM dbo.B FOR SYSTEM_TIME CONTAINED IN (@lo,@hi) d JOIN dbo.A contained ON d.id=contained.id', changesA],
  ['MERGE dbo.B t USING.A a ON 1=0 WHEN NOT MATCHED THEN INSERT(v) VALUES(a.v);', 'a>p, p>b'],
  ['WITH oj AS (SELECT * FROM dbo.A) UPDATE x SET v=1 FROM (oj x JOIN dbo.B b ON x.id=b.id)', throughA],
  ['SELECT * FROM {oj dbo.A a LEFT JOIN dbo.B b ON a.id=b.id}', 'a>p, b>p'],
  ['SELECT 1 AS TRIM (SELECT * FROM A)', 'a>p'],
  ['WITH A AS (SELECT 0 AS v) SELECT v FROM A WHERE v=0 (SELECT * FROM A)', 'a>p'],
  ['WITH A AS (SELECT 0 AS v) (SELECT v FROM A) SELECT * FROM A', 'a>p'],
  ['WITH A AS (SELECT 0 AS v) SELECT v FROM A WHERE v=@v (SELECT * FROM A)', 'a>p'],
  ['WITH A AS (SELECT 0 AS v) SELECT v FROM A WHERE v IS NULL (SELECT * FROM A)', 'a>p'],
  ['UPDATE dbo.A SET v=COALESCE(v,0)+1 OUTPUT inserted.v INTO dbo.H', archive],
  ['WITH A AS (SELECT 0 AS v) SELECT v FROM A WHERE v IN (SELECT v FROM A)', ''],
  ['WITH A AS (SELECT 0 AS v) SELECT TOP 1. WITH TIES (v) FROM A ORDER BY v', ''],
  ['WITH A AS (SELECT 0 AS v) SELECT v AS ıf FROM A', ''],
  ['SELECT SUM(v) OVER w2 FROM dbo.A WINDOW[w]AS(ORDER BY id), w2 AS (ORDER BY v)', 'a>p'],
  ['SELECT * FROM dbo.A AS window, dbo.B', 'a>p, b>p'],
  ['SELECT {fn EXTRACT(YEAR FROM z)} FROM dbo.A', 'a>p'],
  ["SELECT value FROM [STRING_SPLIT]('x,y',',')", ''],
  // At compatibility level 160 the single-argument call resolves to the user's TVF.
  ['SELECT * FROM REGEXP_MATCHES(1)', 'regexp_matches>p'],
  ['SELECT * FROM [OPENJSON](1)', 'openjson>p'],
  ["SELECT * FROM OPENJSON('[]')", ''],
  ["SELECT * FROM dbo.A CROSS APPLY PREDICT(DATA AT TIME ZONE 'UTC') t", 'a>p, predict>p'],
  ['SELECT Own.dbo.Bump(Own.v) FROM dbo.A AS Own', 'a>p, bump>p'],
  ['SELECT a.g.AsTextZM() FROM dbo.A a', 'a>p'],
  ["SELECT a.g.value('.','int') FROM dbo.A a", 'a>p'],
  ["INSERT dbo.H(v) (SELECT d.prev FROM (UPDATE dbo.A SET v=42 OUTPUT deleted.v AS prev) d)", archive],
  [nested('d.prev', "deleted.v AS 'prev'"), archive],
  [nested('d.v', 'deleted.v WHERE output=1'), archive],
  [nested("d.prev.value('.','int')", 'deleted.v AS prev'), archive],
  [nested('d.[*]', 'deleted.v AS oldv, 7 AS [*]'), archive],
  [nested('@batch', 'deleted.*'), archive],
  [nested('NULL prev', 'deleted.v AS prev'), archive],
  [nested("DATALENGTH(N'a' COLLATE DATABASE_DEFAULT)", 'deleted.*'), archive],
  [nested('CAST(7 AS varchar(max))', 'deleted.v AS [max]'), archive],
  [nested("JSON_VALUE(@j,'$.v' RETURNING int)", 'deleted.v AS [returning]'), archive],
  [nested("d.curr AT TIME ZONE 'UTC'", 'deleted.v AS zone, inserted.v AS curr'), archive],
  ['UPDATE dbo.A SET v=v+1 OUTPUT inserted.v INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=a.v+1 OUTPUT inserted.v INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=b.v OUTPUT inserted.v INTO dbo.H FROM dbo.B b WHERE b.id=dbo.A.id', 'a>p, b>p, p>a, p>h'],
  ['UPDATE dbo.A SET v=NEXT VALUE FOR dbo.v OUTPUT inserted.v INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=99 OUTPUT inserted.id INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=99 OUTPUT inserted.v INTO dbo.H WHERE v=1', archive],
  ['SELECT * FROM dbo.A explain INSERT dbo.B SELECT v FROM dbo.A', 'a>p, p>b'],
  ['EXPLAIN WITH_RECOMMENDATIONS INSERT dbo.H SELECT v FROM dbo.A', 'a>p'],
  ['EXPLAIN INSERT dbo.H SELECT v FROM dbo.A; INSERT dbo.B VALUES(1)', 'a>p, p>b'],
  ['EXPLAIN UPDATE dbo.A SET v=1; EXPLAIN DELETE FROM dbo.B', ''],
  ['EXPLAIN CREATE TABLE dbo.H AS SELECT v FROM dbo.A', 'a>p'],
  // A string names an output field without AS.
  [nested('d.prev', "deleted.v 'prev'"), archive],
  [nested('GETDATE() AT TIME ZONE d.old', 'deleted.v AS old'), archive],
  [nested('d.old.STSrid', 'deleted.g AS old'), archive],
  [nested('old.STSrid', 'deleted.g AS old'), archive],
  [nested('{fn CONVERT(d.old, SQL_VARCHAR)}', 'deleted.v AS old'), archive],
  [nested('d.fresh.STSrid', 'deleted.g AS old, inserted.g AS fresh'), archive],
  ['UPDATE dbo.A SET v=99 OUTPUT inserted.g.STAsText() INTO dbo.H', archive],
  ['UPDATE dbo.A SET v=99 OUTPUT inserted.v.STSrid INTO dbo.H', archive],
  // Nested DML keeps an old value through inserted.* as OUTPUT INTO does.
  [nested('d.id', 'inserted.id'), archive],
  ['INSERT dbo.H SELECT d.v FROM (UPDATE dbo.A SET v=v+1 OUTPUT inserted.v) d', archive],
  // The rows of the changed table go on, whatever field or value the OUTPUT names.
  [nested('d.v', 'inserted.v'), archive],
  [nested('7', 'inserted.id'), archive],
  [nested('d.id', 'inserted.id, inserted.v'), archive],
  ['INSERT dbo.H SELECT d.id FROM (MERGE dbo.A t USING dbo.B s ON t.id=s.id WHEN MATCHED THEN UPDATE SET v=99 OUTPUT inserted.id) d',
    'a>p, b>p, p>a, p>h'],
  // A column named output before the clause.
  ['UPDATE dbo.A SET x=output+x OUTPUT inserted.x INTO dbo.H', archive],
  ['UPDATE dbo.A SET output=1+output OUTPUT inserted.output INTO dbo.H', archive],
  ['UPDATE dbo.A SET x=99 OUTPUT -deleted.v INTO dbo.H', archive],
  // The query behind a CTE list may stand in two pairs of parentheses.
  ['WITH A AS (SELECT v FROM dbo.B) ((SELECT v FROM A)) UPDATE A SET v=5', 'b>p, p>a'],
  // A CTE is known only behind its own place: the first query reads the table C.
  ['WITH x AS (SELECT v FROM C), C AS (SELECT v FROM dbo.B) SELECT * FROM x, C', 'b>p, c>p'],
  // The source of MERGE written without its schema keeps its alias.
  ['MERGE dbo.A t USING .B s ON t.id=s.id WHEN MATCHED THEN UPDATE SET v=s.v.MyMethod();',
    'b>p, p>a'],
  ['MERGE dbo.A t USING .B ON t.id=B.id WHEN MATCHED THEN UPDATE SET v=B.v.MyMethod();',
    'b>p, p>a'],
];

describe.each(LOADS)('T-SQL context (%s)', path => {
  it.each(cases)('%s', async (sql, links) => {
    const model = await load(path, { database: 'Own', objects: [
      ...tables('dbo.A dbo.B dbo.C dbo.H dbo.A\u2060B dbo.W2 dbo.Z dbo.[@] dbo.STRING_SPLIT dbo.AT'),
      { name: 'dbo.Bump', type: 'function' },
      ...['PREDICT', 'REGEXP_MATCHES', 'CHANGETABLE', 'OPENJSON'].map(name => ({ name: 'dbo.' + name, type: 'function' as const, columns: ['value'] })),
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(expected(links));
  });
});

// Damaged procedure text may end inside the path or its options.
it.each([
  ["SELECT * FROM OPENROWSET(BULK @path, FORMAT='CSV') t", []],
  ["BULK INSERT dbo.A FROM 'a.csv' WITH (", ['a.csv']],
  ["BULK INSERT dbo.A FROM 'a.csv' WITH (DATA_SOURCE=)", ['a.csv']],
] as const)('only literal file paths survive incomplete SQL: %s', (sql, paths) => {
  expect(extractExternalRefs(PARSE_RULES, sql).map(file => file.url)).toEqual(paths);
});

it('binds only the literal paths of each OPENROWSET to its own data source', () => {
  const sql = "SELECT * FROM OPENROWSET(BULK ('a.csv','b.csv'),DATA_SOURCE='landing',FORMAT='CSV') a "
    + "JOIN OPENROWSET(BULK 'c.csv',DATA_SOURCE='archive',FORMAT='CSV') b ON 1=1";
  expect(readSql(sql, false).files.map(({ url, dataSource }) => [url, dataSource])).toEqual([
    ['a.csv', 'landing'], ['b.csv', 'landing'], ['c.csv', 'archive'],
  ]);
});

// SQL Server takes these format characters inside a name without quotes.
it.each(LOADS)('keeps a name with a format character whole, and binds a trailing one, through %s', async path => {
  const model = await load(path, { objects: [
    ...tables('dbo.Sales dbo.Sales\u200eArchive dbo.Src'),
    { name: 'dbo.P', type: 'procedure', sql: 'INSERT INTO dbo.Sales\u200eArchive (id) SELECT id FROM dbo.Src' },
    { name: 'dbo.Q', type: 'procedure', sql: 'UPDATE dbo.Sales\u202c SET id = 1 FROM dbo.Src\u200e' },
  ] });
  expect(lineageOf(model)).toEqual(expected('src>p, p>sales\u200earchive, src>q, q>sales'));
});

it.each(LOADS)('resolves a Unicode schema resembling SELECT through %s', async path => {
  const model = await load(path, { caseSensitive: true, objects: [
    ...tables('ſELECT.T'), { name: 'dbo.P', type: 'procedure', sql: 'SELECT id FROM ſELECT.T' },
  ] });
  expect(lineageOf(model)).toEqual(expected('ſELECT.T>P'));
});

it('recognizes SQL regex table functions when reading without catalog metadata', () => {
  expect(readSql('SELECT * FROM REGEXP_MATCHES(3)', false).names).toEqual([]);
});

it('retains the write targets of a damaged UPDATE with a numeric assignment target', () => {
  const found = readSql('UPDATE dbo.A SET 7=4 OUTPUT inserted.v INTO dbo.H', false);
  expect(found.names.map(({ parts, use }) => [parts, use]).sort()).toEqual([
    [['dbo', 'A'], 'read'], [['dbo', 'A'], 'write'], [['dbo', 'H'], 'write'],
  ].sort());
});
