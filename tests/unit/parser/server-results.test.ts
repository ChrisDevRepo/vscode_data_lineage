/**
 * Links that SQL Server confirms, or that earlier releases gave and nothing disproves, each through
 * the ways of loading that show it.
 */

import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/engine/modelBuilder';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';
import type { Listed, Load, SourceObject } from '../helpers/loadPaths';
import { PARSE_RULES } from '../helpers/testUtils';

/** The procedure `schema.p` among the objects, with what the database lists for it. */
function build(path: Load, sql: string | undefined, objects: SourceObject[], listed: string[] = [], procedure = 'dbo.p') {
  const deps = listed.map((name): Listed => {
    const [object, schema, database] = name.split('.').reverse();
    return [procedure, `${schema}.${object}`, database];
  });
  return load(path, { objects: [...objects, { name: procedure, type: 'procedure', sql }], database: 'Own', listed: deps });
}

describe.each(LOADS)('a name without schema takes the table the database reports (%s)', path => {
  const links = async (sql: string) =>
    lineageOf(await build(path, sql, tables('dbo.Orders stg.Orders dbo.S'), ['dbo.Orders'], 'stg.p'));

  it.each([
    ['TRUNCATE', 'TRUNCATE TABLE Orders', 'stg.p>orders:truncate'],
    ['UPDATE', 'UPDATE Orders SET a = 1', 'stg.p>orders'],
    ['INSERT', 'INSERT INTO Orders (a) VALUES (1)', 'stg.p>orders'],
    ['DELETE', 'DELETE FROM Orders WHERE a = 1', 'stg.p>orders:delete'],
    ['MERGE', 'MERGE Orders AS t USING dbo.S s ON s.a = t.a WHEN MATCHED THEN UPDATE SET t.a = 1;', 's>stg.p, stg.p>orders'],
    ['SELECT INTO', 'SELECT a INTO Orders FROM dbo.S', 's>stg.p, stg.p>orders'],
  ])('%s in a procedure of another schema that has such a table too', async (_verb, sql, found) => {
    expect(await links(sql)).toEqual(expected(found));
  });
});

// The AI reads the lists in the order of the links, which is the one of earlier releases
describe.each(LOADS)('the order of the links of a procedure (%s)', path => {
  it('draws what only the database lists and what is only deleted first, then reads, changes and calls as the text has them', async () => {
    const objects: SourceObject[] = [...tables('dbo.B dbo.D dbo.E dbo.R dbo.S dbo.T'), { name: 'dbo.q', type: 'procedure', sql: 'SELECT 1' }];
    const sql = 'EXEC dbo.q; DELETE dbo.D; INSERT INTO dbo.T SELECT a FROM dbo.S, dbo.E; UPDATE dbo.B SET a = 1';
    const model = await build(path, sql, objects, ['dbo.q', 'dbo.B', 'dbo.R', 'dbo.D']);
    expect(model.edges.map(edge => `${edge.source}>${edge.target}`.replace(/[[\]]/g, '').replaceAll('dbo.', '')))
      .toEqual(['r>p', 'p>d', 's>p', 'e>p', 'p>t', 'p>b', 'p>q']);
  });
});

// The read of a listed name stays as earlier releases gave it, unless the SQL only adds or empties.
describe('a table the database lists with its database name, in a live database import', () => {
  const links = async (sql: string) => lineageOf(await build('live', sql, tables('dbo.S dbo.T1'),
    ['Oth.dbo.X', 'Own.dbo.T1'].filter(name => sql.includes(name))));

  it('draws the read before the delete of the same table', async () => {
    const { edges } = await build('live', 'DELETE Own.dbo.T WHERE a = 1', tables('dbo.T'), ['Own.dbo.T']);
    expect(edges.map(({ source, target }) => [source, target])).toEqual([['[dbo].[t]', '[dbo].[p]'], ['[dbo].[p]', '[dbo].[t]']]);
  });

  it.each([
    ['UPDATE with a condition', 'UPDATE Oth.dbo.X SET a = a + 1 WHERE b = 1', 'oth.dbo.x>p, p>oth.dbo.x'],
    ['MERGE that updates', 'MERGE INTO Oth.dbo.X AS t USING dbo.S AS s ON s.id = t.id WHEN MATCHED THEN UPDATE SET t.a = s.a;',
      'oth.dbo.x>p, p>oth.dbo.x, s>p'],
    ['MERGE that inserts', 'MERGE Oth.dbo.X AS t USING dbo.S AS s ON 1 = 0 WHEN NOT MATCHED THEN INSERT (a) VALUES (s.a);',
      'oth.dbo.x>p, p>oth.dbo.x, s>p'],
    ['DELETE with a condition', 'DELETE Oth.dbo.X WHERE a = 5', 'oth.dbo.x>p, p>oth.dbo.x:delete'],
    ['DELETE of every row', 'DELETE FROM Oth.dbo.X', 'oth.dbo.x>p, p>oth.dbo.x:delete'],
    ['DELETE with OUTPUT', 'DELETE Oth.dbo.X OUTPUT deleted.a INTO dbo.S', 'oth.dbo.x>p, p>oth.dbo.x:delete, p>s'],
    ['UPDATE of every row', 'UPDATE Oth.dbo.X SET a = 1', 'oth.dbo.x>p, p>oth.dbo.x'],
    ['UPDATE with a compound operator', 'UPDATE Oth.dbo.X SET a += 1', 'oth.dbo.x>p, p>oth.dbo.x'],
    ['UPDATE with OUTPUT', 'UPDATE Oth.dbo.X SET a = a + 1 OUTPUT deleted.a INTO dbo.S', 'oth.dbo.x>p, p>oth.dbo.x, p>s'],
    ['UPDATE of its own database', 'UPDATE Own.dbo.T1 SET a = 1 WHERE b = 1', 'p>t1, t1>p'],
    ['MERGE of its own database', 'MERGE Own.dbo.T1 AS t USING dbo.S AS s ON s.id = t.id WHEN MATCHED THEN DELETE;',
      'p>t1, s>p, t1>p'],
  ])('stays read beside the change: %s', async (_case, sql, found) => {
    expect(await links(sql)).toEqual(expected(found));
  });

  it.each([
    ['INSERT', 'INSERT INTO Oth.dbo.X (a) SELECT a FROM dbo.S WHERE a = 1', 'p>oth.dbo.x, s>p'],
    ['INSERT into its own database', 'INSERT INTO Own.dbo.T1 (a) VALUES (1)', 'p>t1'],
    ['TRUNCATE', 'TRUNCATE TABLE Oth.dbo.X', 'p>oth.dbo.x:truncate'],
    ['SELECT INTO', 'SELECT a INTO Oth.dbo.X FROM dbo.S', 'p>oth.dbo.x, s>p'],
    ['BULK INSERT', "BULK INSERT Oth.dbo.X FROM '/data/a.csv'", '/data/a.csv>p, p>oth.dbo.x'],
    ['COPY INTO', "COPY INTO Oth.dbo.X FROM '/data/a.csv'", '/data/a.csv>p, p>oth.dbo.x'],
  ])('is not read by an %s', async (_case, sql, found) => {
    expect(await links(sql)).toEqual(expected(found));
  });
});

describe.each(LOADS)('what a body does and does not do (%s)', path => {
  const model = (sql: string | undefined, listed: string[] = []) => build(path, sql, tables('dbo.T dbo.S'), listed);
  const links = async (sql: string | undefined, listed?: string[]) => lineageOf(await model(sql, listed));

  // SQL Server reports these also for an encrypted procedure; a package lists no such name.
  if (path !== 'dacpac') {
    it('keeps the listed names with a database when the definition cannot be read', async () => {
      const objects: SourceObject[] = [...tables('dbo.T dbo.S'), { name: 'dbo.q', type: 'procedure', sql: 'SELECT 1' }];
      const built = await build(path, undefined, objects, ['Oth.dbo.X', 'Own.dbo.S', 'Own.dbo.q', 'dbo.T']);
      expect(lineageOf(built)).toEqual(expected('oth.dbo.x>p, p>q:exec, s>p'));
    });
  }

  it('keeps a table of the database that is named like a compatibility view', async () => {
    expect(lineageOf(await build(path, 'SELECT a FROM dbo.sysusers', tables('dbo.sysusers')))).toEqual(['sysusers>p']);
  });

  it('hides a compatibility view of SQL Server that the database does not list as a table', async () => {
    const built = await model('SELECT a FROM dbo.S WHERE EXISTS (SELECT 1 FROM dbo.sysobjects)', []);
    expect(lineageOf(built)).toEqual(['s>p']);
    expect(built.parseStats?.droppedRefs).toEqual([]);
  });

  it.each([
    ['sp_executesql', "EXEC sys.sp_executesql N'INSERT INTO dbo.T (a) VALUES (1)'"],
    ['a variable', "DECLARE @s nvarchar(99) = 'UPDATE dbo.T SET a = ''x'' WHERE a = ' + @a; EXEC (@s)"],
  ])('claims no delete-only write for a table that a string writes, run by %s', async (_case, dynamic) => {
    expect(await links(`DELETE FROM dbo.T; ${dynamic}`, ['dbo.T'])).toEqual(expected('p>t, t>p'));
  });

  it('claims no truncate-only write for a table that a string writes without its schema', async () => {
    expect(await links("TRUNCATE TABLE dbo.T; EXEC ('INSERT INTO T (a) VALUES (1)')", ['dbo.T']))
      .toEqual(expected('p>t'));
  });

  // SQL Server changes the table when the string runs
  it.each([
    ['INSERT', 'INSERT INTO dbo.T (a) VALUES (1)', 'p>t'],
    ['UPDATE', 'UPDATE T SET a = 1', 'p>t'],
    ['DELETE', 'DELETE FROM dbo.T', 'p>t:delete'],
    ['MERGE', 'MERGE dbo.T AS t USING dbo.S s ON 1 = 1 WHEN MATCHED THEN UPDATE SET t.a = 1;', 'p>t'],
    ['TRUNCATE', 'TRUNCATE TABLE dbo.T', 'p>t:truncate'],
    ['SELECT INTO', 'SELECT a INTO dbo.T FROM dbo.S', 'p>t'],
    ['UPDATE through an alias', 'UPDATE x SET a = 1 FROM dbo.T x', 'p>t'],
  ])('draws the %s of a string for a listed table, read beside it or not', async (_verb, run, link) => {
    const dynamic = `EXEC ('${run}')`;
    expect(await links(`SELECT a FROM dbo.T; ${dynamic}`, ['dbo.T'])).toEqual(expected(`${link}, t>p`));
    expect(await links(dynamic, ['dbo.T'])).toEqual(expected(link));
  });

  // SQL Server resolves it by the default schema of the caller, not by the one of the procedure
  it.each([
    ['both tables listed', 'SELECT a FROM dbo.T, stg.T', ['dbo.T', 'stg.T'], 'stg.p>t, stg.t>stg.p, t>stg.p'],
    ['only dbo.T listed', 'SELECT a FROM dbo.T', ['dbo.T'], 'stg.p>t, t>stg.p'],
  ])('writes dbo.T by a bare name in a string of another schema, %s', async (_case, sql, listed, found) => {
    const built = await build(path, `${sql}; EXEC ('UPDATE T SET a = 1')`, tables('dbo.T stg.T'), listed, 'stg.p');
    expect(lineageOf(built)).toEqual(expected(found));
  });

  it.each([
    ['a table that only the string names', "EXEC ('UPDATE dbo.T SET a = 1')", [], ''],
    ['a table of that name in another database', "SELECT a FROM dbo.T; EXEC ('UPDATE Oth.dbo.T SET a = 1')", ['dbo.T'], 't>p'],
    ['a listed table of another database', "SELECT a FROM Oth.dbo.X; EXEC ('UPDATE Oth.dbo.X SET a = 1')", ['Oth.dbo.X'], 'oth.dbo.x>p'],
  ])('draws no write for %s', async (_case, sql, listed, found) => {
    expect(await links(sql, listed)).toEqual(expected(found));
  });

  it('claims no delete-only write for a table nothing lists that a string writes', async () => {
    expect(await links("DELETE dbo.T; EXEC ('INSERT INTO dbo.T SELECT 1')")).toEqual(expected('p>t'));
  });

  it('executes nothing for a listed function that only a string executes', async () => {
    const objects: SourceObject[] = [{ name: 'dbo.fn', type: 'function' }];
    expect(lineageOf(await build(path, "EXEC ('EXEC dbo.fn')", objects, ['dbo.fn']))).toEqual(['fn>p']);
  });

  it.each([
    ['a comment', '--UPDATE dbo.T SET a = 1'],
    ['a string that is not run', "SELECT 'INSERT INTO dbo.T (a)' AS txt"],
    ['dynamic SQL of another table', "EXEC ('INSERT INTO dbo.S (a) VALUES (1)')"],
    ['dynamic SQL of a table of that name in another schema', "EXEC ('INSERT INTO sales.T (a) VALUES (1)')"],
    ['dynamic SQL that only deletes from it', "EXEC ('DELETE FROM dbo.T')"],
    ['a plain string that names it, in a body with dynamic SQL',
      "EXEC ('DROP TRIGGER ' + @n); SELECT 1 WHERE OBJECT_NAME(@id) = 'T'"],
  ])('marks a delete beside %s as delete only', async (_case, rest) => {
    expect(await links(`DELETE FROM dbo.T WHERE a = 5; ${rest}`, ['dbo.T'])).toEqual(expected('p>t:delete, t>p'));
  });

  it.each([
    '/* UPDATE dbo.T SET a = 1 */ SELECT a FROM dbo.T',
    "SELECT a, 'UPDATE dbo.T SET a = 1' AS txt FROM dbo.T",
    '--- delete T\nSELECT a FROM dbo.T',
  ])('writes nothing that only a comment or a string says: %s', async sql => {
    expect(await links(sql, ['dbo.T'])).toEqual(expected('t>p'));
  });

  it.each([
    'WITH c AS (SELECT DISTINCT a FROM dbo.T) UPDATE c SET a = 1',
    'WITH c AS (SELECT a FROM dbo.T GROUP BY a) DELETE FROM c',
  ])('writes nothing through a query SQL Server cannot write through: %s', async sql => {
    expect(await links(sql, ['dbo.T'])).toEqual(expected('t>p'));
  });

  it.each([
    "/* BULK INSERT dbo.T FROM 'old.csv' */ SELECT a FROM dbo.S",
    "SELECT a FROM dbo.S -- COPY INTO dbo.T FROM 'https://x/old.csv'",
  ])('reads no file a comment names: %s', async sql => {
    expect(await links(sql)).toEqual(expected('s>p'));
  });

  it.each([
    ['a called procedure', 'EXEC hr.NoProc', ['hr.NoProc'], '?hr.noproc:exec'],
    ['a table DELETE names without FROM', 'DELETE hr.NoTable', [], '?hr.notable'],
    ['a name used twice', 'INSERT INTO hr.Missing (a) SELECT 1; SELECT a FROM hr.Missing', ['hr.Missing'], '?hr.missing'],
  ])('lists %s that is not in the database once', async (_case, sql, listed, found) => {
    const built = await model(sql, listed);
    expect(lineageOf(built).map(link => link.toLowerCase())).toEqual([found.toLowerCase()]);
    expect(built.parseStats?.droppedRefs).toHaveLength(1);
  });
});


// SQL Server reads the file when the string runs
describe.each(LOADS)('a file that dynamic SQL names (%s)', path => {
  const links = async (sql: string) => lineageOf(await build(path, sql, tables('dbo.T')));

  it.each([
    ['BULK INSERT', `EXEC ('BULK INSERT dbo.T FROM "/data/a.csv" WITH (FIELDTERMINATOR = '','')')`],
    ['COPY INTO', `EXEC sp_executesql N'COPY INTO dbo.T FROM "/data/a.csv"'`],
    ['OPENROWSET', `EXEC ('SELECT * FROM OPENROWSET(BULK "/data/a.csv", SINGLE_CLOB) AS r')`],
  ])('is read by %s', async (_statement, sql) => {
    expect(await links(sql)).toEqual(expected('/data/a.csv>p'));
  });

  it('is not read from a string that nothing runs', async () => {
    expect(await links(`SELECT 'BULK INSERT dbo.T FROM "/data/a.csv"' AS txt`)).toEqual([]);
  });
});

// SQL Server refuses a write in a function, and a view holds one query
describe.each(['view', 'function'] as const)('the SQL of a %s', type => {
  const table = (name: string) => ({ fullName: `[dbo].[${name}]`, type: 'table' as const });

  // SQL Server refuses dynamic SQL there
  it('draws only the read of a listed table that one of its strings writes', () => {
    const bodyScript = "SELECT a FROM dbo.T; EXEC ('UPDATE dbo.T SET a = 1')";
    const objects = [{ fullName: '[dbo].[f]', type, bodyScript }, table('T')];
    const deps = [{ sourceName: '[dbo].[f]', targetName: '[dbo].[T]' }];
    expect(lineageOf(buildModel(PARSE_RULES, objects, deps, objects))).toEqual(['t>f']);
  });

  it('changes and executes nothing', () => {
    const bodyScript = 'INSERT dbo.T SELECT a FROM dbo.S; DELETE dbo.T; EXEC dbo.q';
    const objects = [{ fullName: '[dbo].[f]', type, bodyScript }, table('T'), table('S'),
      { fullName: '[dbo].[q]', type: 'procedure' as const, bodyScript: 'SELECT 1' }];
    expect(lineageOf(buildModel(PARSE_RULES, objects, [], objects))).toEqual(['s>f']);
  });
});

// The schema would be a guess, so the name gives no link; a listed table stays a read, never more.
describe.each(LOADS)('a name with an omitted schema (%s)', path => {
  const uses = (db: string): Array<[string, string, string]> => [
    ['FROM', `SELECT a FROM ${db}..T1`, ''],
    ['JOIN', `SELECT a FROM dbo.S1 s JOIN ${db}..T1 t ON 1 = 1`, 's1>p'],
    ['INSERT', `INSERT INTO ${db}..T1 (a) SELECT a FROM dbo.S1`, 's1>p'],
    ['UPDATE', `UPDATE ${db}..T1 SET a = 1`, ''],
    ['UPDATE through an alias', `UPDATE t SET a = 1 FROM ${db}..T1 t`, ''],
    ['DELETE', `DELETE FROM ${db}..T1 WHERE a = 1`, ''],
    ['MERGE', `MERGE ${db}..T1 AS t USING dbo.S1 s ON 1 = 1 WHEN MATCHED THEN UPDATE SET t.a = 1;`, 's1>p'],
    ['TRUNCATE', `TRUNCATE TABLE ${db}..T1`, ''],
    ['SELECT INTO', `SELECT a INTO ${db}..T1 FROM dbo.S1`, 's1>p'],
    ['EXEC', `EXEC ${db}..T1`, ''],
    ['a function call', `SELECT ${db}..T1(1)`, ''],
  ];
  const lineage = async (sql: string, listed: string[]) =>
    lineageOf(await build(path, sql, tables('dbo.T1 dbo.S1'), listed));

  it.each(uses('Db1'))('of another database: %s', async (_use, sql, links) => {
    expect(await lineage(sql, [])).toEqual(expected(links));
  });

  it.each(uses('Own'))('of the own database, beside what the database lists: %s', async (_use, sql, links) => {
    expect(await lineage(sql, ['dbo.T1'])).toEqual(expected([links, 't1>p'].filter(Boolean).join(', ')));
  });
});
