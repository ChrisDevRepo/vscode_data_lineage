/**
 * Rules for reading a SQL body. Each row is the body of the procedure `dbo.Main` and the links it
 * gives, the same whether the objects come from the model builder, a `.dacpac` or a live database.
 */

import { describe, expect, it } from 'vitest';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';
import type { Load, Source, SourceObject } from '../helpers/loadPaths';

const CATALOG: SourceObject[] = [
  ...tables('dbo.T dbo.S dbo.R dbo.L sales.T dbo.output dbo.window dbo.Z'),
  { name: '[a b].Existing' },
  { name: 'dbo.V', type: 'view', sql: 'SELECT 1 AS a' },
  { name: 'dbo.fn', type: 'function' },
  { name: 'dbo.tvf', type: 'function', columns: ['a'] },
  { name: 'dbo.P', type: 'procedure', sql: 'SELECT 1' },
  { name: 'dbo.Q', type: 'procedure', sql: 'SELECT 1' },
];
const source = (sql: string): Source =>
  ({ objects: [...CATALOG, { name: 'dbo.Main', type: 'procedure', sql }], database: 'Own' });

/** `[rule, body, links, loads]`; the loads default to all three. */
type Row = [string, string, string, (readonly Load[])?];
const MERGE_DELETE = 'MERGE dbo.T t USING dbo.S s ON 1=1 WHEN MATCHED THEN DELETE;';
const manyColumns = Array.from({ length: 60 }, (_, index) => `inserted.c${index}`).join(', ');

const ROWS: Row[] = [
  // Where a name ends, and what is no name.
  ['a bracketed name ends at its bracket', 'SELECT a FROM [dbo].[T]WHERE a=1', 't>main'],
  ['a name ends at a comment', 'SELECT a FROM dbo.T--x', 't>main'],
  // These two loads know the database name; a package read without it took the equal local name.
  ['no name starts again inside a longer name', 'SELECT x.[dbo].fn(1)', 'x.dbo.fn>main', ['model', 'live']],
  ['a two-part name behind a blank in brackets', 'SELECT [a b].fn(1)', '?a b.fn'],
  ['an empty last part is no name', 'SELECT a FROM dbo.[] CROSS JOIN dbo.T', 't>main'],
  ['an empty first part is no name', 'SELECT a FROM [].T', ''],
  ['a column called from is no FROM', 'SELECT s.[from], 2 FROM dbo.S s', 's>main'],
  ['a column called from, not delimited, is no FROM', 'SELECT s.from, dbo.x FROM dbo.S s', 's>main'],
  ['columns named like keywords do not end an UPDATE', 'UPDATE x SET x.[delete]=1, x.[select]=2 FROM dbo.T x WHERE x.a=1', 'main>t'],
  ['a column named merge does not end an UPDATE', 'UPDATE x SET a=x.merge FROM dbo.T x', 'main>t'],

  // MERGE and OUTPUT.
  ['MERGE writes its target and reads its source', MERGE_DELETE, 'main>t, s>main'],
  ['the source of a MERGE is found behind a very long text',
    `MERGE dbo.T WITH (HOLDLOCK /*${'x'.repeat(10)}*/) AS t /*c*/ USING dbo.S s ON '${'y'.repeat(5100)}'='' WHEN MATCHED THEN DELETE;`, 'main>t, s>main'],
  ['a semicolon in a string does not cut a MERGE', "MERGE dbo.T t USING dbo.S s ON s.a=';' WHEN MATCHED THEN DELETE;", 'main>t, s>main'],
  ['OUTPUT INTO writes its table', 'UPDATE dbo.T SET a=1 OUTPUT inserted.a INTO dbo.L', 't>main, main>t, main>l'],
  ['OUTPUT INTO behind a long column list', `UPDATE dbo.T SET a=1 OUTPUT ${manyColumns} INTO dbo.L`, 't>main, main>t, main>l'],

  // Names with a database or a server, and system names.
  ['a statement sent to another server names nothing here', "EXEC ('select 1') AT Srv", ''],
  ['a system procedure of master is no object', "EXEC master..xp_cmdshell 'dir'", ''],
  ['INFORMATION_SCHEMA is a system schema', 'SELECT a FROM INFORMATION_SCHEMA.TABLES', ''],
  ['INFORMATION_SCHEMA in any case and in brackets', 'SELECT a FROM [information_schema].[COLUMNS]', ''],
  ['a function of another database named like a method', 'SELECT Oth.dbo.Write(1)', 'oth.dbo.write>main'],
  ['another function of another database named like a method', 'SELECT Oth.dbo.InstanceOf(a) FROM dbo.S', 'oth.dbo.instanceof>main, s>main'],

  // A query of Fabric Warehouse can start with FROM, and its SELECT can be left out.
  ['a subquery that starts with FROM', 'SELECT x.a FROM (FROM dbo.S SELECT a) AS x', 's>main'],
  ['a joined subquery of FROM alone', 'SELECT r.a FROM dbo.R r JOIN (FROM dbo.S) x ON x.a = r.a', 'r>main, s>main'],
  ['a doubly parenthesized union of queries that start with FROM', 'SELECT u.a FROM ((FROM dbo.S SELECT a) UNION ALL (FROM dbo.R SELECT a)) u, dbo.L', 's>main, r>main, l>main'],
  ['SELECT ends the table list before it', 'INSERT INTO dbo.T FROM dbo.S AS s JOIN dbo.R ON s.a = R.a SELECT s.a, dbo.R.b, s.c', 's>main, r>main, main>t'],
  ['a common table expression that starts with FROM', 'WITH c AS (FROM dbo.S SELECT dbo.S.a, dbo.S.b) FROM c SELECT a, b', 's>main'],

  // The column a SET clause changes through a query that joins.
  ['column.WRITE changes the table of the column', "WITH c AS (SELECT t.id, t.n, s.b FROM dbo.T t JOIN dbo.S s ON s.id = t.id) UPDATE c SET n.WRITE(N'x', 0, 1)", 'main>t, s>main, t>main'],
  ['column.modify changes the table of the column', "UPDATE d SET [doc].modify('delete /a') FROM (SELECT t.doc, s.b FROM dbo.T t JOIN dbo.S s ON s.id = t.id) d", 's>main, t>main, main>t'],

  // A statement ends where the next one starts, with or without a semicolon.
  ['VALUES completes an INSERT, so its target is no alias of the next query', 'INSERT INTO dbo.L (a) VALUES (1) SELECT L.dbo.fx(a) FROM dbo.S', 'main>l, l.dbo.fx>main, s>main', ['model', 'live']],
  ['DEFAULT VALUES completes an INSERT', 'INSERT INTO dbo.L DEFAULT VALUES SELECT L.dbo.fx(a) FROM dbo.S', 'main>l, l.dbo.fx>main, s>main', ['model', 'live']],

  // A query in parentheses ends the CTE named like the table S.
  ['behind a DELETE', 'WITH S AS (SELECT a FROM dbo.T) DELETE FROM S WHERE a = 1 (SELECT a FROM S)', 'main>t:delete, s>main, t>main'],
  ['behind ORDER BY ASC, in two pairs', 'WITH S AS (SELECT a FROM dbo.T) SELECT a FROM S ORDER BY a ASC ((SELECT a FROM S))', 's>main, t>main'],
  ['behind ORDER BY DESC', 'WITH S AS (SELECT a FROM dbo.T) SELECT a FROM S ORDER BY a DESC (SELECT a FROM S)', 's>main, t>main'],
  ['a query in parentheses gives an INSERT its rows', 'WITH S AS (SELECT a FROM dbo.T) INSERT INTO dbo.L (a) (SELECT a FROM S) SELECT a FROM S', 's>main, t>main, main>l'],
  ['two pairs of parentheses give an INSERT its rows', 'WITH S AS (SELECT a FROM dbo.T) INSERT INTO dbo.L (a) ((SELECT a FROM S)) SELECT a FROM S', 's>main, t>main, main>l'],
  ['a second query in parentheses is no more rows of the INSERT', 'WITH S AS (SELECT a FROM dbo.T) INSERT INTO dbo.L (a) (SELECT a FROM S) (SELECT a FROM S)', 's>main, t>main, main>l'],
  ['a subquery of TOP is no row source of the INSERT', 'WITH c AS (SELECT a FROM dbo.S) INSERT TOP ((SELECT 1)) INTO dbo.L SELECT a FROM c', 's>main, main>l'],

  // Calls.
  ['a numbered procedure', 'EXEC dbo.P;1', 'main>p:exec'],
  ['a numbered procedure with blanks', 'EXEC dbo.P ; 2', 'main>p:exec'],
  ['two calls without a semicolon', 'EXEC dbo.P EXEC dbo.Q', 'main>p:exec, main>q:exec'],
  ['a name given as an argument is no call', 'EXEC dbo.P @a=1, @b=dbo.Q', 'main>p:exec'],

  // CREATE TABLE AS SELECT.
  ['CTAS that starts with a CTE', 'CREATE TABLE dbo.T AS WITH c AS (SELECT a FROM dbo.S) SELECT a FROM c', 'main>t, s>main'],
  ['CTAS with a column list and options', 'CREATE TABLE dbo.T (a, b) WITH (HEAP) AS SELECT a,b FROM dbo.S', 'main>t, s>main'],
  ['CREATE TABLE with columns writes nothing', 'CREATE TABLE dbo.T (a int); SELECT 1 AS x', ''],
  ['a plain CREATE TABLE does not take a later AS SELECT', 'CREATE TABLE dbo.Z (a int) CREATE TABLE dbo.T AS SELECT a FROM dbo.S', 'main>t, s>main'],
  ['an unclosed CREATE TABLE writes nothing', 'CREATE TABLE dbo.Z (a int', ''],

  // UPDATE through an alias.
  ['an alias of another statement is not used', 'UPDATE x SET a=1 SELECT 1 FROM dbo.T x', 't>main'],
  ['an alias behind a semicolon is not used', 'UPDATE x SET a=1; SELECT 1 FROM dbo.T x', 't>main'],
  ['an UPDATE behind an unclosed parenthesis', 'SELECT (1 UPDATE x SET a=1 FROM dbo.T x', 'main>t'],
  ['a table hint behind the alias', 'UPDATE x SET a=1 FROM dbo.T x WITH (NOLOCK) WHERE x.a=1', 'main>t'],
  ['an alias in another case', 'UPDATE X SET a=1 FROM dbo.T x WHERE x.a=1', 'main>t'],
  ['an unclosed TOP parenthesis', 'UPDATE TOP (5 dbo.T SET a=1', ''],
  ['another unclosed TOP parenthesis', 'UPDATE TOP ((5) dbo.T SET a=1', ''],

  // UPDATE through a CTE.
  ['a CTE over a join with a function writes the table of the column',
    'WITH c AS (SELECT t.a FROM dbo.T t JOIN dbo.tvf(1) f ON 1=1) UPDATE c SET a=1', 'main>t, t>main, tvf>main'],
  ['a CTE over one function writes to it', 'WITH c AS (SELECT a FROM dbo.tvf(1) f) UPDATE c SET a=1', 'main>tvf, tvf>main'],
  ['a computed result in a CTE has no writable base',
    'WITH c AS (SELECT (SELECT MAX(a) FROM dbo.S) AS a FROM dbo.T) UPDATE c SET a=1', 's>main, t>main'],
  ['a direct field next to the subquery keeps its writable base',
    'WITH c AS (SELECT t.a, (SELECT MAX(a) FROM dbo.S) AS x FROM dbo.T t) UPDATE c SET a=1', 'main>t, s>main, t>main'],
  ['a CTE with only a subquery writes nothing', 'WITH c AS (SELECT (SELECT MAX(a) FROM dbo.S) AS a) UPDATE c SET a=1', 's>main'],
  ['a CTE holds for one statement', 'WITH T AS (SELECT a FROM dbo.S) UPDATE T SET a=1 UPDATE T SET a=2', 'main>s, s>main'],
  ['a CTE ends at the semicolon', 'WITH c AS (SELECT a FROM dbo.T) UPDATE c SET a=1; UPDATE c SET a=2', 'main>t, t>main'],
  ['a CTE name in another case', 'WITH C AS (SELECT a FROM dbo.T) UPDATE c SET a=1', 'main>t, t>main'],
  ['a CTE name in brackets and in another case', 'WITH c AS (SELECT a FROM dbo.T) UPDATE [C] SET a=1', 'main>t, t>main'],

  // Comma joins.
  ['tables named output and window in a comma list', 'SELECT 1 FROM dbo.S, dbo.output, dbo.window', 'output>main, s>main, window>main'],
  ['a name without schema in a comma list', 'SELECT 1 FROM dbo.S s, output o', 'output>main, s>main'],
  ['a comma list ends at ORDER BY', 'SELECT a, b FROM dbo.S ORDER BY a, b', 's>main'],
  ['a comma list ends at GROUP BY', 'SELECT a FROM dbo.S GROUP BY a, b', 's>main'],

  // Where a statement without a semicolon ends.
  ['an UPDATE ends at a following INSERT', 'UPDATE x SET a=1 INSERT INTO dbo.L SELECT 1 FROM dbo.T x', 'main>l, t>main'],
  ['an UPDATE ends at DECLARE', 'UPDATE x SET a=1 DECLARE @a int = (SELECT 1 FROM dbo.T x)', 't>main'],
  ['an UPDATE ends at DROP', 'UPDATE x SET a=1 DROP TABLE #t SELECT 1 FROM dbo.T x', 't>main'],
  ['an UPDATE of an unknown name writes nothing', 'UPDATE x SET a=1 IF 1=1 PRINT 1 ELSE PRINT 2', ''],
  ['an UPDATE ends at IF', 'UPDATE x SET a=1 IF EXISTS (SELECT 1 FROM dbo.T x) PRINT 1', 't>main'],

  // Trigger text in a body: the table it is defined on is not read.
  ['a trigger header is no reference', 'CREATE TRIGGER dbo.tr ON dbo.T AFTER INSERT, UPDATE AS SELECT a FROM inserted', ''],
  ['the body of a trigger text is read', 'CREATE TRIGGER dbo.tr ON dbo.T FOR DELETE AS IF UPDATE(a) INSERT INTO dbo.L SELECT a FROM deleted', 'main>l'],
];

/** `[rule, body, file URLs as written, the other links]`. */
type FileRow = [string, string, string[], string?];
const FILES: FileRow[] = [
  ['a path in double quotes', 'SELECT a FROM OPENROWSET(BULK "c:\\a.csv", SINGLE_CLOB) r', ['c:\\a.csv']],
  ['a query for another provider names no file', "SELECT a FROM OPENROWSET('SQLNCLI', 'server=x', 'SELECT a FROM dbo.X') r", []],
  ['one file read twice is one object', "BULK INSERT dbo.T FROM 'c:\\a.csv' BULK INSERT dbo.S FROM 'c:\\a.csv'", ['c:\\a.csv'], 'main>s, main>t'],
  ['paths that differ in case are two files', "BULK INSERT dbo.T FROM 'c:\\a.csv' BULK INSERT dbo.S FROM 'c:\\A.csv'", ['c:\\A.csv', 'c:\\a.csv'], 'main>s, main>t'],
  ['a drive letter and a blank stay as written', "BULK INSERT dbo.T FROM 'D:\\My Data\\x.csv'", ['D:\\My Data\\x.csv'], 'main>t'],
  ['host, port and blank of a URL stay as written', "COPY INTO dbo.T FROM 'https://Host.Example.com:443/Raw/a b.csv'", ['https://Host.Example.com:443/Raw/a b.csv'], 'main>t'],
];

describe.each(LOADS)('SQL reading rules, loaded through %s', path => {
  it.each(ROWS.filter(([, , , loads]) => !loads || loads.includes(path)))('%s', async (_rule, sql, links) => {
    expect(lineageOf(await load(path, source(sql)))).toEqual(expected(links));
  });

  it.each(FILES)('%s', async (_rule, sql, urls, others = '') => {
    const model = await load(path, source(sql));
    expect(model.nodes.flatMap(node => node.externalUrl ?? []).sort()).toEqual([...urls].sort());
    expect(lineageOf(model)).toEqual(expected([...urls.map(url => `${url}>main`), ...others.split(', ')].filter(Boolean).join(', ')));
  });
});
