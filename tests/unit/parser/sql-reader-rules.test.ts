/**
 * Rules of the statement reader: names that look like syntax, type methods and the limits of a
 * statement.
 */
import { describe, expect, it } from 'vitest';
import { parseSqlBody } from '../helpers/bodyNames';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { PARSE_RULES, expectLinks } from '../helpers/testUtils';

// name, SQL, links, package dependencies
type Row = [shape: string, sql: string, links: string, listed?: string];

describe('a word of the language that is a legal name stays a name', () => {
  it.each<Row>([
    ['receive as alias in a comma list', 'SELECT * FROM dbo.S1 receive, dbo.S2', 's1>p s2>p'],
    ['receive as the alias UPDATE names', 'UPDATE receive SET a = 1 FROM dbo.T1 receive JOIN dbo.S1 s ON s.id = receive.id', 'p>t1 s1>p'],
    ['receive as the first column set', 'UPDATE t SET receive = 1, b = 2 FROM dbo.T1 t JOIN dbo.S1 ON 1 = 1', 'p>t1 s1>p'],
    ['receive as a later column set', 'UPDATE t SET b = 2, receive = 1 FROM dbo.T1 t JOIN dbo.S1 ON 1 = 1', 'p>t1 s1>p'],
    ['receive as alias behind a join condition', 'SELECT * FROM dbo.S1 a JOIN dbo.S2 receive ON a.id = receive.id, dbo.S3', 's1>p s2>p s3>p'],
    ['receive as the alias DELETE names', 'DELETE receive FROM dbo.T1 receive', 'p>t1:delete'],
    ['repeatable as the alias UPDATE names', 'UPDATE repeatable SET a = 1 FROM dbo.T1 repeatable', 'p>t1'],
    ['go as a column set on its own line', 'UPDATE t SET a = 1,\n go = 2 FROM dbo.T1 t', 'p>t1'],
    ['go as the target on its own line', 'UPDATE\n go SET a = 1 FROM dbo.T1 go', 'p>t1'],
    ['go as alias on its own line', 'UPDATE go SET a = 1 FROM dbo.S1 s JOIN dbo.T1\n go ON go.id = s.id', 'p>t1 s1>p'],
    ['send as the alias DELETE names', 'DELETE send FROM dbo.S1 s JOIN dbo.T1 send ON send.id = s.id', 'p>t1:delete s1>p'],
    ['send as alias before a comma', 'SELECT * FROM dbo.S1 a JOIN dbo.T1 send ON a.id = send.id, dbo.S2', 's1>p s2>p t1>p'],
  ])('%s', expectLinks);
});

describe('three parts behind an alias are a method call, other three parts a function', () => {
  const external = (sql: string) => parseSqlBody(PARSE_RULES, sql).crossDbSources;

  it.each([
    ['SELECT Oth.dbo.Write(1) FROM dbo.S1', 'oth.dbo.write'],
    ['SELECT Oth.dbo.InstanceOf(1)', 'oth.dbo.instanceof'],
    ['SELECT Oth.dbo.value(1)', 'oth.dbo.value'],
    ['SELECT a.id, Oth.dbo.Write(1) FROM dbo.S1 a; SELECT Oth.id FROM dbo.S2 Oth', 'oth.dbo.write'],
  ])('a function of another database: %s', (sql, name) => {
    expect(external(sql)).toEqual([name]);
  });

  it.each([
    'SELECT t.col.InstanceOf(@x) FROM dbo.T1 t',
    'SELECT t.col.AreaOfZone(1) FROM dbo.T1 t',
    'SELECT T1.col.InstanceOf(@x) FROM dbo.T1',
    'SELECT dbo.T1.col.InstanceOf(@x) FROM dbo.T1',
    "UPDATE x SET x.col.Write(N'a', 0, 1) FROM dbo.T1 x",
    "UPDATE dbo.T1 SET T1.col.Write(N'a', 0, 1)",
    "MERGE dbo.T1 AS t USING dbo.S1 s ON s.id = t.id WHEN MATCHED THEN UPDATE SET t.col.Write(N'a', 0, 1);",
    "MERGE dbo.T1 t USING dbo.S1 s ON s.id = t.id WHEN MATCHED THEN UPDATE SET t.col.Write(N'a', 0, 1);",
    'SELECT (SELECT t.col.InstanceOf(@x)) FROM dbo.T1 t',
    'SELECT v.col.STCurveN(1) FROM (SELECT a AS col FROM dbo.S1) v',
    'DELETE FROM dbo.T1 OUTPUT deleted.col.InstanceOf(@x) INTO dbo.T2 (a)',
  ])('a method: %s', sql => {
    expect(external(sql)).toEqual([]);
  });
});

describe('UPDATE SET mutators are column writes, not scalar function calls', () => {
  it('omits col.WRITE from calls while keeping calls inside its arguments', () => {
    const parsed = parseSqlBody(PARSE_RULES, 'UPDATE dbo.T1 SET a.WRITE(dbo.fnX(), 0, 1)');
    expect(parsed.sources).toEqual(['[dbo].[fnx]']);
    expect(parsed.targets).toEqual(['[dbo].[t1]']);
  });

  it('omits doc.modify from calls and resolves the written table through a derived join', () => {
    const sql =
      "UPDATE d SET doc.modify('delete /a') FROM (SELECT t.doc, s.b FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id) d";
    const parsed = parseSqlBody(PARSE_RULES, sql);
    expect(parsed.sources).toEqual(['[dbo].[t1]', '[dbo].[s1]']);
    expect(parsed.targets).toEqual(['[dbo].[t1]']);
    expectLinks('', sql, 'p>t1 s1>p t1>p');
  });

  it('handles a later comma mutator without overwriting the first written column', () => {
    const sql =
      'WITH c AS (SELECT t.a, t.notes, s.b FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id) '
      + 'UPDATE c SET a = 1, notes.WRITE(dbo.fnX(), 0, 1)';
    const parsed = parseSqlBody(PARSE_RULES, sql);
    expect(parsed.sources).toEqual(['[dbo].[t1]', '[dbo].[s1]', '[dbo].[fnx]']);
    expect(parsed.targets).toEqual(['[dbo].[t1]']);
  });

  it('keeps variable assignments, RHS calls, later assignments and INSERT SELECT calls intact', () => {
    const varSet = parseSqlBody(
      PARSE_RULES,
      'WITH c AS (SELECT t.a, s.b FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id) UPDATE c SET @v = a = 1, b = 2',
    );
    expect(varSet.targets).toEqual(['[dbo].[t1]']);

    const rhsCall = parseSqlBody(PARSE_RULES, 'UPDATE dbo.T1 SET a = dbo.fnX(1), b = 2');
    expect(rhsCall.sources).toEqual(['[dbo].[fnx]']);
    expect(rhsCall.targets).toEqual(['[dbo].[t1]']);

    const insertSelect = parseSqlBody(PARSE_RULES, 'INSERT INTO dbo.T1 SELECT a, dbo.fnX(1) FROM dbo.S1');
    expect(insertSelect.sources).toEqual(['[dbo].[s1]', '[dbo].[fnx]']);
    expect(insertSelect.targets).toEqual(['[dbo].[t1]']);
  });
});

describe('statement limits and permission lists', () => {
  it('a CASE without END ends at the next statement', () => {
    expectLinks('', 'SELECT CASE WHEN 1 = 1 THEN 2 FROM dbo.S1, dbo.S2 UPDATE dbo.T1 SET a = 1', 'p>t1 s1>p s2>p');
  });

  it.each([
    'SELECT * FROM dbo.S1 a JOIN dbo.S2 b ON a.x = b.y PIVOT (SUM(v) FOR k IN ([x])) p, dbo.D',
    'SELECT * FROM dbo.S1 a JOIN dbo.S2 b ON a.x = b.y UNPIVOT (v FOR k IN (c1, c2)) u, dbo.D',
  ])('a comma list goes on behind the pivot of a join: %s', sql => {
    expectLinks('', sql, 'd>p s1>p s2>p');
  });

  it('a label is no alias of the table before it', () => {
    expectLinks('', 'UPDATE T1 SET a = 1 FROM dbo.T1\nretry:\nSELECT 1', 'p>t1');
  });

  it('a SELECT behind UNION stays in the statement, so its CTE is known there', () => {
    expectLinks('', 'WITH T1 AS (SELECT a FROM dbo.S1) SELECT a FROM dbo.S2 UNION SELECT a FROM T1; UPDATE T1 SET a = 1',
      'p>t1 s1>p s2>p', 'T1');
  });

  it.each([
    ['RETURN', 'CREATE FUNCTION dbo.f() RETURNS TABLE RETURN WITH c AS (SELECT a FROM dbo.S1) SELECT a FROM c'],
    ['BEGIN', 'CREATE FUNCTION dbo.f() RETURNS @r TABLE (a int) BEGIN WITH c AS (SELECT a FROM dbo.S1) INSERT INTO @r SELECT a FROM c; RETURN END'],
  ])('a function header without AS ends at %s', (_word, sql) => {
    const read = readSql(sql, false).names.filter(name => name.use === 'read').map(name => name.parts.join('.'));
    expect(read).toEqual(['dbo.S1']);
  });

  it('EXECUTE in a permission list executes nothing', () => {
    const parsed = parseSqlBody(PARSE_RULES,
      'GRANT EXECUTE ON dbo.P1 TO u1; REVOKE EXECUTE FROM u1; GRANT SELECT, EXECUTE ON dbo.P1 TO u1');
    expect([parsed.execCalls, parsed.unsupported]).toEqual([[], []]);
  });
});

describe('writes and independent reads of a DML target', () => {
  // Repeat with the object dependencies reported by the database.
  const listed = (sql: string) => ['T1', 'T2', 'S1'].filter(name => sql.includes(name)).join(' ');
  const rows: Row[] = [
    ['DELETE FROM with WHERE', 'DELETE FROM dbo.T1 WHERE a = 2', 'p>t1:delete'],
    ['DELETE FROM', 'DELETE FROM dbo.T1', 'p>t1:delete'],
    ['DELETE without FROM', 'DELETE dbo.T1 WHERE a = 1', 'p>t1:delete'],
    ['DELETE TOP', 'DELETE TOP (1) FROM dbo.T1 WHERE a = 1', 'p>t1:delete'],
    ['DELETE WHERE CURRENT OF', 'DELETE FROM dbo.T1 WHERE CURRENT OF GLOBAL cur', 'p>t1:delete'],
    ['DELETE alias', 'DELETE t FROM dbo.T1 AS t WHERE t.a = 1', 'p>t1:delete'],
    ['DELETE FROM alias', 'DELETE FROM t FROM dbo.T1 AS t', 'p>t1:delete'],
    ['DELETE alias with a join', 'DELETE t FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id', 'p>t1:delete s1>p'],
    ['DELETE naming itself in a second FROM', 'DELETE FROM dbo.T1 FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id', 'p>t1:delete s1>p'],
    ['DELETE with OUTPUT deleted', 'DELETE FROM dbo.T1 OUTPUT deleted.a INTO dbo.T2 (a)', 'p>t1:delete p>t2 t1>p'],
    ['UPDATE', 'UPDATE dbo.T1 SET a = a + 1 WHERE b = 1', 'p>t1'],
    ['UPDATE alias', 'UPDATE t SET a = 1 FROM dbo.T1 t', 'p>t1'],
    ['a later SELECT names no target of an UPDATE', 'UPDATE t SET a = 1; SELECT b FROM dbo.T1', 't1>p'],
    ['UPDATE alias behind an old-style hint', 'UPDATE t SET a = 1 FROM dbo.T1 (NOLOCK) t', 'p>t1'],
    ['UPDATE alias with a join', 'UPDATE t SET a = s.a FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id', 'p>t1 s1>p'],
    ['UPDATE naming itself in FROM', 'UPDATE dbo.T1 SET a = 1 FROM dbo.T1', 'p>t1'],
    ['UPDATE by name, alias in FROM', 'UPDATE dbo.T1 SET a = s.a FROM dbo.T1 AS t JOIN dbo.S1 s ON s.id = t.id', 'p>t1 s1>p'],
    ['TRUNCATE', 'TRUNCATE TABLE dbo.T1', 'p>t1:truncate'],
    ['MERGE', 'MERGE dbo.T1 AS t USING dbo.S1 s ON s.id = t.id WHEN MATCHED THEN UPDATE SET t.a = s.a;', 'p>t1 s1>p'],
    ['EXISTS on the target', 'DELETE FROM dbo.T1 WHERE EXISTS (SELECT 1 FROM dbo.T1 x WHERE x.id = 1)', 'p>t1:delete t1>p'],
    ['IN on the target', 'DELETE dbo.T1 WHERE id IN (SELECT id FROM dbo.T1)', 'p>t1:delete t1>p'],
    ['subquery in SET', 'UPDATE dbo.T1 SET a = (SELECT MAX(a) FROM dbo.T1)', 'p>t1 t1>p'],
    ['APPLY on the target', 'UPDATE t SET a = x.a FROM dbo.T1 t CROSS APPLY (SELECT TOP 1 y.a FROM dbo.T1 y) x', 'p>t1 t1>p'],
    ['self join, UPDATE', 'UPDATE a SET a = b.a FROM dbo.T1 a JOIN dbo.T1 b ON b.id = a.id', 'p>t1 t1>p'],
    ['self join, DELETE', 'DELETE a FROM dbo.T1 a JOIN dbo.T1 b ON b.id = a.id', 'p>t1:delete t1>p'],
    ['self join, target by name', 'UPDATE dbo.T1 SET a = x.a FROM dbo.T1 JOIN dbo.T1 x ON x.id = T1.id', 'p>t1 t1>p'],
    ['INSERT with NOT EXISTS', 'INSERT INTO dbo.T1 (a) SELECT a FROM dbo.S1 WHERE NOT EXISTS (SELECT 1 FROM dbo.T1 WHERE id = 1)', 'p>t1 s1>p t1>p'],
    ['INSERT from its target', 'INSERT INTO dbo.T1 (a) SELECT a FROM dbo.T1', 'p>t1 t1>p'],
    ['a separate SELECT', 'UPDATE dbo.T1 SET a = 1; SELECT a FROM dbo.T1', 'p>t1 t1>p'],
    ['USING the MERGE target', 'MERGE dbo.T1 AS t USING dbo.T1 AS s ON s.id = t.id WHEN MATCHED THEN DELETE;', 'p>t1 t1>p'],
    ['CTE body beside the target', 'WITH c AS (SELECT id FROM dbo.T1) DELETE FROM dbo.T1 WHERE id IN (SELECT id FROM c)', 'p>t1:delete t1>p'],
    ['target through a CTE', 'WITH c AS (SELECT a FROM dbo.T1) UPDATE c SET a = 1', 'p>t1 t1>p'],
    ['target through a derived table', 'UPDATE x SET a = 1 FROM (SELECT a FROM dbo.T1) x', 'p>t1 t1>p'],
  ];

  it.each(rows)('%s', (shape, sql, links) => {
    expectLinks(shape, sql, links);
    expectLinks(shape, sql, links, listed(sql));
  });

  it.each<Row>([
    ['DELETE FROM', 'DELETE FROM T1', 'p>t1:delete'],
    ['DELETE with WHERE', 'DELETE T1 WHERE a = 1', 'p>t1:delete'],
    ['UPDATE', 'UPDATE T1 SET a = 1 WHERE b = 1', 'p>t1'],
    ['UPDATE alias', 'UPDATE t SET a = 1 FROM T1 t', 'p>t1'],
    ['UPDATE bare, FROM with schema', 'UPDATE T1 SET a = 1 FROM dbo.T1', 'p>t1'],
    ['UPDATE with schema, FROM bare', 'UPDATE dbo.T1 SET a = 1 FROM T1', 'p>t1'],
    ['UPDATE bare, alias in FROM', 'UPDATE T1 SET a = 1 FROM dbo.T1 AS t', 'p>t1'],
    ['self join', 'UPDATE a SET a = 1 FROM T1 a JOIN T1 b ON b.id = a.id', 'p>t1 t1>p'],
    ['EXISTS on the target', 'DELETE FROM T1 WHERE EXISTS (SELECT 1 FROM T1 x WHERE x.id = 1)', 'p>t1:delete t1>p'],
    ['another table of the same schema', 'UPDATE T1 SET a = 1 FROM dbo.S1 AS x', 'p>t1 s1>p'],
  ])('bare name: %s', (shape, sql, links) => {
    expectLinks(shape, sql, links, listed(sql));
  });
});

describe('writes through a joined CTE or derived table follow the affected columns', () => {
  const join = 'FROM dbo.T1 t JOIN dbo.S1 s ON s.id = t.id';
  const cte = (columns: string) => `WITH c AS (SELECT ${columns} ${join}) `;
  const read = 's1>p t1>p';

  // the written table is the one SQL Server changes
  it.each<Row>([
    ['a renamed column', `${cte('s.z, t.a AS w')}UPDATE c SET w = 1`, `p>t1 s1>p t1>p`],
    ['a renamed column without AS', `${cte('t.a, s.z w')}UPDATE c SET w = 1`, `p>s1 s1>p t1>p`],
    ['a column renamed with =', `${cte('w = s.z, t.a')}UPDATE c SET w = 1`, `p>s1 s1>p t1>p`],
    ['columns behind TOP', `${cte('TOP (10) s.z, t.a')}UPDATE c SET z += 1`, `p>s1 s1>p t1>p`],
    ['MERGE that inserts', `${cte('t.a')}MERGE c USING dbo.S2 u ON u.id = c.a WHEN NOT MATCHED THEN INSERT (a) VALUES (u.a);`, `p>t1 s1>p s2>p t1>p`],
    ['DELETE beside an APPLY of no table', 'WITH c AS (SELECT t.a FROM dbo.T1 t CROSS APPLY (SELECT 1 x) y) DELETE FROM c', 'p>t1:delete t1>p'],
    ['a derived table behind a table hint', `UPDATE x SET a = 1 FROM dbo.D d WITH (NOLOCK) JOIN (SELECT t.a ${join}) x ON 1 = 1`, `d>p p>t1 s1>p t1>p`],
    // SQL Server rejects it (Msg 4405)
    ['DELETE through a join', `${cte('t.a')}DELETE FROM c`, read],
    ['DELETE beside a list in another CTE', `WITH i AS (SELECT value FROM STRING_SPLIT(@s, ',')), c AS (SELECT t.a FROM dbo.T1 t JOIN i ON i.value = t.a) DELETE FROM c`,
      'p>t1:delete t1>p'],
    ['UPDATE beside a list in a subquery', 'WITH c AS (SELECT a FROM dbo.T1 JOIN (SELECT value FROM (VALUES (1)) v(value)) i ON i.value = id) UPDATE c SET a = 1', 'p>t1 t1>p'],
    ['DELETE through a join with OUTPUT', `${cte('t.a')}DELETE FROM c OUTPUT deleted.a INTO dbo.T2`, `p>t2 ${read}`],
    // without a column list the first column is written
    ['INSERT .. OUTPUT INTO', `${cte('t.a')}INSERT INTO c OUTPUT inserted.a INTO dbo.T2 VALUES (1)`, `p>t1 p>t2 s1>p t1>p`],
    ['INSERT .. OUTPUT', `${cte('t.a')}INSERT c OUTPUT inserted.a VALUES (1)`, `p>t1 s1>p t1>p`],
    ['INSERT with a prefix in the column list', `${cte('s.z, t.a')}INSERT INTO c (t.a) VALUES (1)`, `p>t1 s1>p t1>p`],
    ['INSERT with a column list behind a hint', `${cte('s.z, t.a')}INSERT INTO c WITH (TABLOCK) (a) VALUES (1)`, `p>t1 s1>p t1>p`],
    ['INSERT with a hint, its list names another table than the first column', `${cte('t.a, s.z')}INSERT INTO c WITH (TABLOCK) (z) VALUES (1)`, `p>s1 s1>p t1>p`],
    ['INSERT with a hint and no column list', `${cte('t.a')}INSERT INTO c WITH (TABLOCK) VALUES (1)`, `p>t1 s1>p t1>p`],
    ['INSERT with a prefix in a longer column list', `${cte('s.z, t.a, t.b')}INSERT INTO c (dbo.T1.a, t.b) SELECT 1, 2`, `p>t1 s1>p t1>p`],
    ['INSERT .. EXEC', `${cte('t.a')}INSERT INTO c EXEC dbo.P1`, `p>p1:exec p>t1 s1>p t1>p`],
    ['INSERT .. DEFAULT VALUES', `${cte('t.a')}INSERT INTO c DEFAULT VALUES`, `p>t1 s1>p t1>p`],
    ['INSERT behind a table hint', `${cte('t.a')}INSERT c WITH (TABLOCK) SELECT a FROM dbo.S2`, `p>t1 s1>p s2>p t1>p`],
    ['MERGE that inserts without a column list', `${cte('t.a')}MERGE c USING dbo.S2 u ON u.id = c.a WHEN NOT MATCHED THEN INSERT VALUES (u.a);`, `p>t1 s1>p s2>p t1>p`],
    ['INSERT from a FROM-first query (Fabric)', `${cte('t.a')}INSERT INTO c FROM dbo.S2 SELECT a`, `p>t1 s1>p s2>p t1>p`],
    ['UPDATE of a column only t.* can hold', `${cte('t.*, s.z')}UPDATE c SET a = 1`, `p>t1 s1>p t1>p`],
    ['a column list of the CTE renames by position', `WITH c (z, a) AS (SELECT t.a, s.z ${join}) UPDATE c SET a = 1`, `p>s1 s1>p t1>p`],
    ['a column list of the derived table renames by position', `UPDATE x SET a = 1 FROM (SELECT t.a, s.z ${join}) AS x (z, a)`, `p>s1 s1>p t1>p`],
  ])('%s', expectLinks);

  // Without a column prefix proving one table, sources stay reads and Write target is marked.
  it.each<Row>([
    ['a column without table prefix', `${cte('t.a, z')}UPDATE c SET z = 1`, read],
    ['MERGE that only deletes', `${cte('t.a')}MERGE c USING dbo.S2 u ON u.id = c.a WHEN MATCHED THEN DELETE;`, `s1>p s2>p t1>p`],
  ])('no write link: %s', (shape, sql, links) => {
    expectLinks(shape, sql, links);
    expect(readSql(sql, false).unsupported).toContain('Write target');
  });
});

describe('OPENROWSET(BULK ..) and words that name no table', () => {
  it.each<Row>([
    ['one file in parentheses', "SELECT * FROM OPENROWSET(BULK ('https://x/a.parquet'), FORMAT = 'PARQUET') r", 'https://x/a.parquet>p'],
    ['a list of files', "SELECT * FROM OPENROWSET(BULK ('a.csv', 'b.csv'), FORMAT = 'CSV') r", 'a.csv>p b.csv>p'],
    ['the queue of RECEIVE, first in the body', 'RECEIVE TOP (1) message_body FROM S1', ''],
    ['the queue of RECEIVE behind a statement, INTO a variable', 'SELECT a FROM dbo.S2; RECEIVE a FROM S1 INTO @t; INSERT INTO dbo.T1 SELECT * FROM @t JOIN dbo.S3 ON 1 = 1', 'p>t1 s2>p s3>p'],
    ['the queue of RECEIVE in WAITFOR and behind BEGIN', 'BEGIN RECEIVE dbo.fn(a) FROM S1 END; WAITFOR (RECEIVE * FROM S2), TIMEOUT 1', 'fn>p'],
    ['the queue of RECEIVE behind BEGIN TRY and a label', 'BEGIN TRY RECEIVE a FROM S1 END TRY BEGIN CATCH PRINT 1 END CATCH\nagain: RECEIVE a FROM S2', ''],
    ['the queue of GET CONVERSATION GROUP', 'GET CONVERSATION GROUP @g FROM S1; WAITFOR (GET CONVERSATION GROUP @g FROM S2); SELECT a FROM dbo.S3', 's3>p'],
    ['modeled reads exclude local and remote queues and keep the real table',
      'DECLARE @g uniqueidentifier; GET CONVERSATION GROUP @g FROM dbo.Q1; '
      + 'RECEIVE TOP (1) message_body FROM Oth.dbo.q; GET CONVERSATION GROUP @g FROM Oth..q; SELECT a FROM dbo.S1', 's1>p'],
    ['receive as a column before FROM', 'SELECT receive FROM S1; SELECT (SELECT receive FROM S2) FROM dbo.S3', 's1>p s2>p s3>p'],
  ])('%s', expectLinks);

  it.each([
    ['query hints', 'SELECT a FROM dbo.S1 OPTION (LOOP JOIN, FAST 10, FORCE ORDER)'],
    ['the services of a dialog', "BEGIN DIALOG @h FROM SERVICE [a] TO SERVICE 'b' ON CONTRACT [c]"],
  ])('no bare name from %s', (_shape, sql) => {
    expect(parseSqlBody(PARSE_RULES, sql).localReads).toEqual([]);
  });
});
