/** Every word of the reader's lists proves that it is needed: without it, its row fails. */
import { describe, expect, it } from 'vitest';

import { buildModel } from '../../../src/engine/modelBuilder';
import { splitStatements, START } from '../../../src/engine/shared/sqlStatements';
import { matchParens, tokenizeSql } from '../../../src/engine/shared/sqlTokens';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { PARSE_RULES } from '../helpers/testUtils';

const read = (sql: string) =>
  [...new Set(readSql(sql, false).names.map(({ use, parts }) => `${use} ${parts.join('.')}`))].sort();

/** The table is changed by its bare name, which the word behind it must not rename. */
const BEHIND_A_TABLE = (statement: string) => `UPDATE T SET a = 1 FROM dbo.T ${statement}`;
const TABLE = ['write dbo.T'];
/** Nothing behind DROP is read before the next statement starts. */
const BEHIND_A_DEFINITION = (statement: string) => `DROP TABLE #t ${statement}`;

const STATEMENTS: Record<string, [sql: string, links?: string[]]> = {
  ADD: ["ADD SENSITIVITY CLASSIFICATION TO dbo.X.a WITH (LABEL = 'x')"],
  ALTER: ['ALTER INDEX ix ON dbo.X REBUILD'],
  BACKUP: ["BACKUP DATABASE d TO DISK = 'x'"],
  BEGIN: ['BEGIN TRANSACTION t1'],
  CLOSE: ['CLOSE cur'],
  COMMIT: ['COMMIT TRANSACTION t1'],
  CREATE: ['CREATE INDEX ix ON dbo.X (a)'],
  DBCC: ["DBCC CHECKIDENT ('dbo.X', RESEED)"],
  DEALLOCATE: ['DEALLOCATE cur'],
  DENY: ['DENY SELECT ON dbo.X (a) TO u'],
  DROP: ['DROP SIGNATURE FROM dbo.X BY CERTIFICATE c'],
  FETCH: ['FETCH NEXT FROM cur INTO @a'],
  GOTO: ['GOTO done'],
  GRANT: ['GRANT SELECT ON dbo.X (a) TO u'],
  OPEN: ['OPEN cur'],
  RECONFIGURE: ['RECONFIGURE WITH OVERRIDE'],
  RESTORE: ["RESTORE DATABASE d FROM DISK = 'x'"],
  REVOKE: ['REVOKE SELECT ON dbo.X FROM u'],
  ROLLBACK: ['ROLLBACK TRANSACTION t1'],
  SAVE: ['SAVE TRANSACTION s1'],
  SHUTDOWN: ['SHUTDOWN WITH NOWAIT'],
  'UPDATE STATISTICS': ['UPDATE STATISTICS dbo.X (ix)'],
  USE: ['USE db2'],
  BULK: ["BULK INSERT dbo.X FROM 'c:/x'", ['write dbo.X']],
  COPY: ["COPY INTO dbo.X FROM 'https://store/x.csv' WITH (FILE_TYPE='CSV')", ['write dbo.X']],
  DECLARE: ['DECLARE @i int = dbo.f(1)', ['call dbo.f']],
  DELETE: ['DELETE dbo.X', ['delete dbo.X']],
  EXEC: ['EXEC dbo.q', ['exec dbo.q']],
  EXECUTE: ['EXECUTE dbo.q', ['exec dbo.q']],
  FROM: ['FROM dbo.X SELECT a', ['read dbo.X']],
  IF: ['IF dbo.f(1) = 1 PRINT 1', ['call dbo.f']],
  INSERT: ['INSERT dbo.X VALUES (1)', ['write dbo.X']],
  MERGE: ['MERGE dbo.X t USING dbo.Y s ON 1 = 1 WHEN MATCHED THEN DELETE;', ['read dbo.Y', 'write dbo.X']],
  PRINT: ['PRINT dbo.f(1)', ['call dbo.f']],
  RAISERROR: ["RAISERROR ('x', 16, 1) WITH NOWAIT, LOG"],
  RETURN: ['RETURN dbo.f(1)', ['call dbo.f']],
  SELECT: ['SELECT dbo.f(1)', ['call dbo.f']],
  SET: ['SET @a = dbo.f(1)', ['call dbo.f']],
  'SET IDENTITY_INSERT': ['SET IDENTITY_INSERT dbo.X ON'],
  TRUNCATE: ['TRUNCATE TABLE dbo.X', ['truncate dbo.X']],
  UPDATE: ['UPDATE dbo.X SET a = 1', ['write dbo.X']],
  WAITFOR: ["WAITFOR DELAY '00:00:01'"],
  WHILE: ['WHILE dbo.f(1) = 1 PRINT 1', ['call dbo.f']],
  READTEXT: ['READTEXT dbo.X.a @p 0 10', ['read dbo.X']],
  UPDATETEXT: ["UPDATETEXT dbo.X.a @p 0 NULL 'x'", ['write dbo.X']],
  WRITETEXT: ["WRITETEXT dbo.X.a @p 'x'", ['write dbo.X']],
  WITH: ['WITH z AS (SELECT a FROM dbo.X) SELECT a FROM z', ['read dbo.X']],
};

/*
 * The statements stand beside each other without `;` too. SQL Server demands one before `WITH`; the
 * reader finds the border without it.
 */
it('names a statement for every start word', () => {
  const starts = Object.values(STATEMENTS).map(([sql]) => sql.split(' ')[0]);
  expect(new Set(starts)).toEqual(START);
});

describe.each(Object.entries(STATEMENTS))('%s starts a statement', (word, [sql, links = []]) => {
  it('starts at the first word after DROP TABLE', () => {
    const tokens = tokenizeSql(BEHIND_A_DEFINITION(sql));
    const [drop, next] = splitStatements(tokens, matchParens(tokens));
    expect(drop.to).toBe(3);
    expect(next.from).toBe(drop.to);
    expect(tokens[next.from].key).toBe(word.split(' ')[0]);
  });

  it('behind a table', () => expect(read(BEHIND_A_TABLE(sql))).toEqual([...links, ...TABLE].sort()));

  it('behind a definition', () => expect(read(BEHIND_A_DEFINITION(sql))).toEqual(links));
});

/** Longer forms: a word of the lists stands inside them and starts nothing there. */
const FORMS: [sql: string, links?: string[]][] = [
  ...Object.values(STATEMENTS),
  ['BEGIN TRY PRINT 1 END TRY BEGIN CATCH THROW END CATCH'],
  ['CREATE TABLE #n (a int REFERENCES R (a) ON DELETE SET NULL ON UPDATE CASCADE, b int REFERENCES S (b) ON DELETE NO ACTION)'],
  ['ALTER TABLE N ADD FOREIGN KEY (a) REFERENCES R (a) ON DELETE CASCADE, FOREIGN KEY (b) REFERENCES S (b)'],
  ["DBCC SHOW_STATISTICS ('N', ix) WITH STAT_HEADER JOIN DENSITY_VECTOR, HISTOGRAM"],
  ["BEGIN DIALOG @h FROM SERVICE N TO SERVICE 'x' ON CONTRACT C WITH ENCRYPTION = OFF"],
  ['GRANT ADMINISTER BULK OPERATIONS TO u WITH GRANT OPTION'],
  ['CREATE USER u FROM LOGIN N'],
  ["CREATE ASSEMBLY N FROM 'x' WITH PERMISSION_SET = SAFE"],
  ['CREATE TYPE N FROM int'],
  ["ALTER ASSEMBLY N FROM 'x'"],
  ["CREATE EXTERNAL LIBRARY N FROM (CONTENT = 'x') WITH (LANGUAGE = 'R')"],
  ['CREATE FULLTEXT STOPLIST N FROM SYSTEM STOPLIST'],
  ['ALTER FULLTEXT INDEX ON N START UPDATE POPULATION'],
  ['IF UPDATE (a) PRINT 1'],
  ['SELECT a FROM dbo.X WITH (NOLOCK) UNION ALL SELECT a FROM dbo.Y ORDER BY a OPTION (RECOMPILE)', ['read dbo.X', 'read dbo.Y']],
  ["SELECT a FROM dbo.X FOR XML PATH, ROOT('r')", ['read dbo.X']],
  ['INSERT dbo.X EXEC dbo.q', ['exec dbo.q', 'write dbo.X']],
  ['UPDATE x SET a = 1 OUTPUT inserted.a INTO dbo.Y FROM dbo.X x', ['read dbo.X', 'write dbo.X', 'write dbo.Y']],
];

it.each(FORMS)('%s keeps its links beside every other statement', (sql, links = []) => {
  for (const [other, more = []] of FORMS) {
    expect(read(`${sql};\n${other}`), `${sql}; ${other}`).toEqual([...new Set([...links, ...more])].sort());
    // A FROM directly behind DELETE or UPDATE belongs to it: the table there is its target
    const own = other.startsWith('FROM') && /^(DELETE|UPDATE) dbo/.test(sql);
    if (!other.startsWith('WITH')) expect(read(`${sql}\n${other}`), `${sql} ${other}`).toEqual([...new Set([...links, ...(own ? [] : more)])].sort());
  }
});

it.each(['BEGIN', 'BEGIN TRY', 'BEGIN TRANSACTION', 'COMMIT', 'ROLLBACK', 'OPEN cur', 'CLOSE cur', 'DEALLOCATE cur',
  'IF @a = 1', 'WHILE @a = 1', 'IF @a = 1 PRINT 1 ELSE', 'SET NOCOUNT ON', 'DECLARE @i int'])('a query that starts with FROM is read behind %s', sql => {
  expect(read(`${sql}\nFROM dbo.X SELECT a`)).toEqual(['read dbo.X']);
});

it.each(['BREAK', 'CHECKPOINT 5', 'CONTINUE', 'KILL 53', 'REVERT', "SETUSER 'u'"])('%s needs no word of the list', sql => {
  expect(read(BEHIND_A_TABLE(sql))).toEqual(TABLE);
  expect(read(`${BEHIND_A_DEFINITION(sql)} UPDATE T SET a = 1 FROM dbo.T`)).toEqual(TABLE);
});

it.each(['DISTINCT a FROM dbo.A', 'a FROM dbo.A UNION SELECT a FROM dbo.B', 'a FROM dbo.A EXCEPT SELECT a FROM dbo.B',
  'a FROM dbo.A INTERSECT SELECT a FROM dbo.B', 'a FROM dbo.A GROUP BY a', 'a FROM dbo.A PIVOT (MAX(b) FOR c IN ([1])) p',
  'a FROM dbo.A UNPIVOT (b FOR c IN (d, e)) p'])('only one side of a join can be changed beside SELECT %s', query => {
  expect(read(`WITH c AS (SELECT x FROM dbo.T, (SELECT ${query}) q WHERE q.a = T.a) UPDATE c SET x = 1`)).toContain('write dbo.T');
});

it.each(['NOLOCK', 'READUNCOMMITTED', 'UPDLOCK', 'REPEATABLEREAD', 'SERIALIZABLE', 'READCOMMITTED', 'TABLOCK', 'TABLOCKX',
  'PAGLOCK', 'ROWLOCK', 'NOWAIT', 'READPAST', 'XLOCK', 'HOLDLOCK', 'SNAPSHOT', 'NOEXPAND', 'READCOMMITTEDLOCK', 'FORCESCAN', 'FORCESEEK'])('%s is a hint on a loaded table or view, no function call', hint => {
  const objects = [
    { fullName: '[dbo].[T]', type: 'table' as const },
    { fullName: '[dbo].[V]', type: 'view' as const },
    { fullName: '[dbo].[P]', type: 'procedure' as const, bodyScript: `SELECT * FROM dbo.T (${hint}) t JOIN dbo.V (${hint}) v ON 1 = 1` },
  ];
  const model = buildModel(PARSE_RULES, objects, [], objects);
  expect(model.edges.map(({ source, target }) => `${source}>${target}`).sort()).toEqual(['[dbo].[t]>[dbo].[p]', '[dbo].[v]>[dbo].[p]']);
});

it.each(['binary', 'char', 'datetime2', 'datetimeoffset', 'dec', 'decimal', 'float', 'nchar', 'numeric', 'nvarchar', 'time',
  'varbinary', 'varchar', 'vector'])('sys.%s is a system type, no link or missing object', type => {
  const objects = [
    { fullName: '[dbo].[P]', type: 'procedure' as const, bodyScript: `DECLARE @a sys.${type}(5), @b sys.xml(dbo.c)` },
  ];
  const model = buildModel(PARSE_RULES, objects, [], objects);
  expect(model.edges).toEqual([]);
  expect(model.nodes[0].notLoaded).toBeUndefined();
});
