import { describe, expect, it } from 'vitest';

import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';

// A Fabric query can start with FROM; it gives the links of its twin with SELECT first.
// https://learn.microsoft.com/sql/t-sql/queries/from-select-transact-sql?view=fabric
// CREATE TABLE AS FROM is not on that page; a Fabric Warehouse accepted it.
describe.each(LOADS)('a query that starts with FROM (%s)', path => {
  const links = async (sql: string) => lineageOf(await load(path, { database: 'Own', objects: [
    ...tables('dbo.A dbo.B dbo.C dbo.T dbo.L'), { name: 'dbo.p', type: 'procedure', sql }] }));

  it.each<[string, string, string, string]>([
    ['one table', 'CREATE TABLE dbo.T AS FROM dbo.A SELECT a', 'CREATE TABLE dbo.T AS SELECT a FROM dbo.A', 'a>p, p>t'],
    ['a join', 'CREATE TABLE dbo.T AS FROM dbo.A a JOIN dbo.B b ON a.i = b.i SELECT a.i',
      'CREATE TABLE dbo.T AS SELECT a.i FROM dbo.A a JOIN dbo.B b ON a.i = b.i', 'a>p, b>p, p>t'],
    ['no SELECT', 'CREATE TABLE dbo.T AS FROM dbo.A', 'CREATE TABLE dbo.T AS SELECT * FROM dbo.A', 'a>p, p>t'],
    ['UNION ALL', 'CREATE TABLE dbo.T AS FROM dbo.A SELECT a UNION ALL SELECT a FROM dbo.B',
      'CREATE TABLE dbo.T AS SELECT a FROM dbo.A UNION ALL SELECT a FROM dbo.B', 'a>p, b>p, p>t'],
    ['a temporary table', 'CREATE TABLE #e AS FROM dbo.A SELECT a; INSERT INTO dbo.T SELECT a FROM #e',
      'CREATE TABLE #e AS SELECT a FROM dbo.A; INSERT INTO dbo.T SELECT a FROM #e', 'a>p, p>t'],
    ['CLUSTER BY', 'CREATE TABLE dbo.T WITH (CLUSTER BY (a)) AS FROM dbo.A SELECT a',
      'CREATE TABLE dbo.T WITH (CLUSTER BY (a)) AS SELECT a FROM dbo.A', 'a>p, p>t'],
    ['an external table', "CREATE EXTERNAL TABLE dbo.T WITH (LOCATION = '/x/', DATA_SOURCE = s, FILE_FORMAT = f) AS FROM dbo.A SELECT a",
      "CREATE EXTERNAL TABLE dbo.T WITH (LOCATION = '/x/', DATA_SOURCE = s, FILE_FORMAT = f) AS SELECT a FROM dbo.A", 'a>p, p>t'],
    ['a table, then a change without a semicolon', 'CREATE TABLE dbo.T AS FROM dbo.A INSERT INTO dbo.L SELECT b FROM dbo.B',
      'CREATE TABLE dbo.T AS SELECT * FROM dbo.A INSERT INTO dbo.L SELECT b FROM dbo.B', 'a>p, b>p, p>l, p>t'],
    ['a table from a CTE, then a change', 'CREATE TABLE dbo.T AS WITH c AS (SELECT a FROM dbo.A) FROM c INSERT INTO dbo.L SELECT 1',
      'CREATE TABLE dbo.T AS WITH c AS (SELECT a FROM dbo.A) SELECT * FROM c INSERT INTO dbo.L SELECT 1', 'a>p, p>l, p>t'],
    ['a CTE, then an INSERT', "WITH c AS (SELECT i FROM dbo.A) FROM c INSERT INTO dbo.L SELECT 'x'",
      "WITH c AS (SELECT i FROM dbo.A) SELECT * FROM c INSERT INTO dbo.L SELECT 'x'", 'a>p, p>l'],
    ['a CTE, then an UPDATE', 'WITH c AS (SELECT i FROM dbo.A) FROM c UPDATE dbo.L SET a = 1',
      'WITH c AS (SELECT i FROM dbo.A) SELECT * FROM c UPDATE dbo.L SET a = 1', 'a>p, p>l'],
    ['a CTE with its SELECT, then an INSERT', 'WITH c AS (SELECT i FROM dbo.A) FROM c SELECT i INSERT INTO dbo.L SELECT 1',
      'WITH c AS (SELECT i FROM dbo.A) SELECT i FROM c INSERT INTO dbo.L SELECT 1', 'a>p, p>l'],
    ['two queries without SELECT', 'FROM dbo.A UNION ALL FROM dbo.B', 'SELECT * FROM dbo.A UNION ALL SELECT * FROM dbo.B', 'a>p, b>p'],
    ['a query behind a query', 'SELECT a FROM dbo.A FROM dbo.B SELECT b', 'SELECT a FROM dbo.A SELECT b FROM dbo.B', 'a>p, b>p'],
    ['a query behind a join', 'SELECT 1 FROM dbo.A a JOIN dbo.C c ON a.i = c.i FROM dbo.B SELECT b',
      'SELECT 1 FROM dbo.A a JOIN dbo.C c ON a.i = c.i SELECT b FROM dbo.B', 'a>p, b>p, c>p'],
    ['a query behind INSERT .. SELECT', 'INSERT INTO dbo.T SELECT a FROM dbo.A FROM dbo.B SELECT b',
      'INSERT INTO dbo.T SELECT a FROM dbo.A SELECT b FROM dbo.B', 'a>p, b>p, p>t'],
    ['a query behind a definition', 'CREATE TABLE #t (a int) FROM dbo.B SELECT b', 'CREATE TABLE #t (a int) SELECT b FROM dbo.B', 'b>p'],
    ['a query behind DROP', 'DROP TABLE #t FROM dbo.B SELECT b', 'DROP TABLE #t SELECT b FROM dbo.B', 'b>p'],
    ['two queries without a semicolon', 'FROM dbo.A FROM dbo.B', 'SELECT * FROM dbo.A SELECT * FROM dbo.B', 'a>p, b>p'],
    ['a CTE behind a further query', 'WITH c AS (FROM dbo.A) FROM c SELECT a UNION ALL FROM dbo.B SELECT a UNION ALL FROM c SELECT a',
      'WITH c AS (SELECT * FROM dbo.A) SELECT a FROM c UNION ALL SELECT a FROM dbo.B UNION ALL SELECT a FROM c', 'a>p, b>p'],
    ['a query behind COPY INTO', "COPY INTO dbo.T FROM 'https://x.blob.core.windows.net/a/b.csv' WITH (FILE_TYPE = 'CSV') FROM dbo.B SELECT b",
      "COPY INTO dbo.T FROM 'https://x.blob.core.windows.net/a/b.csv' WITH (FILE_TYPE = 'CSV') SELECT b FROM dbo.B", 'b>p, p>t, https://x.blob.core.windows.net/a/b.csv>p'],
    ['queries in parentheses behind a definition', 'DROP TABLE #t (FROM dbo.A) UNION FROM dbo.B', 'DROP TABLE #t (SELECT * FROM dbo.A) UNION SELECT * FROM dbo.B', 'a>p, b>p'],
    ['two pairs of parentheses behind a definition', 'UPDATE STATISTICS dbo.T ((FROM dbo.A)) UNION (FROM dbo.B)',
      'UPDATE STATISTICS dbo.T ((SELECT * FROM dbo.A)) UNION (SELECT * FROM dbo.B)', 'a>p, b>p'],
    ['a change of a CTE that joins', 'WITH c AS (FROM dbo.A t JOIN dbo.B u ON t.i = u.i SELECT t.a, u.b) UPDATE c SET a = 1',
      'WITH c AS (SELECT t.a, u.b FROM dbo.A t JOIN dbo.B u ON t.i = u.i) UPDATE c SET a = 1', 'a>p, b>p, p>a'],
    ['a change of a CTE that joins and filters', 'WITH c AS (FROM dbo.A t JOIN dbo.B u ON t.i = u.i SELECT t.a, u.b WHERE t.a > 1) UPDATE c SET b = 1',
      'WITH c AS (SELECT t.a, u.b FROM dbo.A t JOIN dbo.B u ON t.i = u.i WHERE t.a > 1) UPDATE c SET b = 1', 'a>p, b>p, p>b'],
    ['a change of a CTE that joins, without a list', 'WITH c AS (FROM dbo.A t JOIN dbo.B u ON t.i = u.i) UPDATE c SET b = 1',
      'WITH c AS (SELECT * FROM dbo.A t JOIN dbo.B u ON t.i = u.i) UPDATE c SET b = 1', 'a>p, b>p'],
  ])('%s', async (_case, fromFirst, selectFirst, result) => {
    expect(await links(selectFirst)).toEqual(expected(result));
    expect(await links(fromFirst)).toEqual(expected(result));
  });

  it.each([
    ['a table of another warehouse', 'CREATE TABLE dbo.T AS FROM Lake.dbo.Employee SELECT a', 'CREATE TABLE dbo.T AS SELECT a FROM Lake.dbo.Employee'],
    ['a file', "CREATE TABLE dbo.T AS FROM OPENROWSET(BULK 'https://x.dfs.core.windows.net/a/b.parquet') AS r SELECT a",
      "CREATE TABLE dbo.T AS SELECT a FROM OPENROWSET(BULK 'https://x.dfs.core.windows.net/a/b.parquet') AS r"],
    ['a method on an alias', "FROM dbo.A AS x SELECT x.doc.value('.', 'int')", "SELECT x.doc.value('.', 'int') FROM dbo.A AS x"],
    ['a method on two aliases', 'FROM dbo.A AS x JOIN dbo.B y ON 1 = 1 SELECT x.geo.STDistance(y.geo)',
      'SELECT x.geo.STDistance(y.geo) FROM dbo.A AS x JOIN dbo.B y ON 1 = 1'],
  ])('%s', async (_case, fromFirst, selectFirst) => {
    const twin = await load(path, { database: 'Own', objects: [...tables('dbo.A dbo.B dbo.T'), { name: 'dbo.p', type: 'procedure', sql: selectFirst }] });
    const model = await load(path, { database: 'Own', objects: [...tables('dbo.A dbo.B dbo.T'), { name: 'dbo.p', type: 'procedure', sql: fromFirst }] });
    expect(twin.edges.length).toBeGreaterThan(0);
    expect(model.edges).toEqual(twin.edges);
    expect(model.nodes.map(n => n.id).sort()).toEqual(twin.nodes.map(n => n.id).sort());
  });
});
