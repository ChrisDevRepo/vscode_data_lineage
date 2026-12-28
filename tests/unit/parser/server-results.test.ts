/**
 * Links that SQL Server confirms, or that earlier releases gave and nothing disproves, each through
 * the ways of loading that show it.
 */

import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/engine/modelBuilder';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';
import type { Listed, Load, Source, SourceObject } from '../helpers/loadPaths';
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

// Which of several a session means depends on its user: only a name the database holds once counts.
describe.each(LOADS)('a name without schema that nothing lists (%s)', path => {
  const model = (sql: string, source: Partial<Source>) => load(path, {
    database: 'Own', ...source, objects: [...source.objects ?? [], { name: 'stg.p', type: 'procedure', sql }],
  });
  const WARNED = ['Name without schema'];
  const both = { objects: tables('dbo.Orders stg.Orders') };

  it.each<[string, string, Partial<Source>, string, string[]?]>([
    ['a read of the only one', 'SELECT a FROM Orders', { objects: tables('dbo.Orders') }, 'orders>stg.p'],
    ['a write to the only one, in any schema', 'UPDATE Orders SET a = 1', { objects: tables('hr.Orders') }, 'stg.p>hr.orders'],
    ['a call of the only one', 'EXEC q', { objects: [{ name: 'dbo.q', type: 'procedure', sql: 'SELECT 1' }] }, 'stg.p>q:exec'],
    ['the only one, in a schema that is not loaded', 'SELECT a FROM Orders', { unloaded: tables('hr.Orders') }, 'hr.orders>stg.p~'],
    ['two loaded ones', 'SELECT a FROM Orders', both, '', WARNED],
    ['two behind a period', 'SELECT a FROM .Orders', both, '', WARNED],
    ['two behind the own database', 'UPDATE Own..Orders SET a = 1', both, '', WARNED],
    ['two behind another database', 'SELECT a FROM Other..Orders', both, ''],
    ['a compatibility view, which SQL Server reads as its own also beside a table in dbo', 'SELECT a FROM sysobjects',
      { objects: tables('dbo.sysobjects') }, ''],
    ['a compatibility view behind a period, beside a table of another schema', 'SELECT a FROM .SysColumns',
      { unloaded: tables('hr.syscolumns') }, ''],
    ['a compatibility view beside two tables of its name', 'SELECT a FROM sysusers', { objects: tables('dbo.sysusers hr.sysusers') }, ''],
    ['a table that a case-sensitive database tells from a compatibility view', 'SELECT a FROM SysUsers',
      { objects: tables('hr.SysUsers'), caseSensitive: true }, 'hr.SysUsers>stg.p'],
    ['a procedure of the user with the prefix sp_', 'EXEC sp_load',
      { objects: [{ name: 'dbo.sp_load', type: 'procedure', sql: 'SELECT 1' }] }, 'stg.p>sp_load:exec'],
    ['two, one in a schema that is not loaded', 'SELECT a FROM Orders',
      { objects: tables('dbo.Orders'), unloaded: tables('hr.Orders') }, '', WARNED],
    ['two, beside a name with schema', 'UPDATE Orders SET a = 1; SELECT a FROM dbo.Orders', both, 'orders>stg.p', WARNED],
    ['none', 'SELECT value FROM STRING_SPLIT(@s, 1); EXEC sp_getapplock', { objects: tables('dbo.Orders') }, ''],
    ['a function that is called', 'DECLARE @r int; EXEC @r = f 1', { objects: [{ name: 'dbo.f', type: 'function' }] }, 'stg.p>f:exec'],
    ['a table function', 'SELECT a FROM f(1)', { objects: [{ name: 'dbo.f', type: 'function' }] }, 'f>stg.p'],
    ['a built-in function an own one is named like', "SELECT value FROM STRING_SPLIT('a', ',')",
      { objects: [{ name: 'dbo.String_Split', type: 'function' }] }, ''],
    ['an own function named like a built-in one, with schema', "SELECT value FROM dbo.STRING_SPLIT('a', ',')",
      { objects: [{ name: 'dbo.String_Split', type: 'function' }] }, 'string_split>stg.p'],
    ['a table that is called', 'EXEC Orders', { objects: tables('dbo.Orders') }, ''],
    ['an alias and a CTE of that name', 'WITH Orders AS (SELECT 1 AS a) SELECT a FROM Orders', { objects: tables('dbo.Orders') }, ''],
    ['a temp table', 'SELECT a FROM #Orders', { objects: tables('dbo.Orders') }, ''],
    ['another case, case-insensitive', 'SELECT a FROM ORDERS', { objects: tables('dbo.Orders') }, 'orders>stg.p'],
    ['two that differ in case only, case-insensitive', 'SELECT a FROM Orders', { objects: tables('dbo.Orders stg.orders') }, '', WARNED],
    ['two that differ in case only, case-sensitive', 'SELECT a FROM Orders; UPDATE orders SET a = 1',
      { objects: tables('dbo.Orders dbo.orders'), caseSensitive: true }, 'Orders>stg.p, stg.p>orders'],
    ['another case, case-sensitive', 'SELECT a FROM ORDERS',
      { objects: tables('dbo.Orders dbo.orders'), caseSensitive: true }, ''],
    ['two of the same case, case-sensitive', 'SELECT a FROM Orders',
      { objects: tables('dbo.Orders stg.Orders dbo.orders'), caseSensitive: true }, '', WARNED],
  ])('%s', async (_case, sql, source, links, marks) => {
    const built = await model(sql, source);
    expect(lineageOf(built)).toEqual(expected(links));
    expect(built.nodes.find(({ name }) => name === 'p')?.unsupported).toEqual(marks);
  });
});

it('gives a name without schema no link and no mark when the list of all objects is missing', () => {
  const objects = [{ fullName: '[dbo].[p]', type: 'procedure' as const, bodyScript: 'SELECT a FROM T' }, { fullName: '[dbo].[T]', type: 'table' as const }];
  const model = buildModel(PARSE_RULES, objects, []);
  expect([model.edges, model.nodes[0].unsupported]).toEqual([[], undefined]);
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

  // Dynamic SQL is out of scope: only the fixed SQL beside it counts
  it.each([
    ['INSERT', 'INSERT INTO dbo.T (a) VALUES (1)'],
    ['UPDATE', 'UPDATE T SET a = 1'],
    ['DELETE', 'DELETE FROM dbo.T'],
    ['MERGE', 'MERGE dbo.T AS t USING dbo.S s ON 1 = 1 WHEN MATCHED THEN UPDATE SET t.a = 1;'],
    ['TRUNCATE', 'TRUNCATE TABLE dbo.T'],
    ['SELECT INTO', 'SELECT a INTO dbo.T FROM dbo.S'],
    ['UPDATE through an alias', 'UPDATE x SET a = 1 FROM dbo.T x'],
  ])('reads no %s inside a string that is run', async (_verb, run) => {
    for (const dynamic of [`EXEC ('${run}')`, `EXEC sys.sp_executesql N'${run}'`, `DECLARE @s nvarchar(99) = '${run}'; EXEC (@s)`]) {
      expect(await links(dynamic)).toEqual([]);
      expect(await links(`SELECT a FROM dbo.T; ${dynamic}`, ['dbo.T'])).toEqual(['t>p']);
      expect(await links(`DELETE FROM dbo.T; ${dynamic}`, ['dbo.T'])).toEqual(expected('p>t:delete, t>p'));
      expect(await links(`TRUNCATE TABLE dbo.T; ${dynamic}`, ['dbo.T'])).toEqual(expected('p>t:truncate'));
    }
  });

  it.each([
    ['a table that only the string names', "EXEC ('UPDATE dbo.T SET a = 1')", [], ''],
    ['a table of that name in another database', "SELECT a FROM dbo.T; EXEC ('UPDATE Oth.dbo.T SET a = 1')", ['dbo.T'], 't>p'],
    ['a listed table of another database', "SELECT a FROM Oth.dbo.X; EXEC ('UPDATE Oth.dbo.X SET a = 1')", ['Oth.dbo.X'], 'oth.dbo.x>p'],
  ])('draws no write for %s', async (_case, sql, listed, found) => {
    expect(await links(sql, listed)).toEqual(expected(found));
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


// Dynamic SQL is out of scope, the files it names included
describe.each(LOADS)('a file that only a string names (%s)', path => {
  const links = async (sql: string) => lineageOf(await build(path, sql, tables('dbo.T')));

  it.each([
    ['BULK INSERT', `EXEC ('BULK INSERT dbo.T FROM "/data/a.csv" WITH (FIELDTERMINATOR = '','')')`],
    ['COPY INTO', `EXEC sp_executesql N'COPY INTO dbo.T FROM "/data/a.csv"'`],
    ['OPENROWSET', `EXEC ('SELECT * FROM OPENROWSET(BULK "/data/a.csv", SINGLE_CLOB) AS r')`],
  ])('is not read from dynamic %s', async (_statement, sql) => {
    expect(await links(sql)).toEqual([]);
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

it.each([
  'EXEC @r = f 41', 'EXEC f 41', 'EXECUTE @r = [f] 41', 'EXEC @r = .f 41', 'EXEC @r = Own..f 41', 'EXEC @r = dbo.f 41',
])('reads the function that a function runs with %s', exec => {
  const objects = [
    { fullName: '[dbo].[g]', type: 'function' as const, bodyScript: `DECLARE @r int; ${exec}; RETURN @r` },
    { fullName: '[dbo].[f]', type: 'function' as const },
  ];
  expect(lineageOf(buildModel(PARSE_RULES, objects, [], objects, 'Own'))).toEqual(['f>g']);
});

// In the own database SQL Server reads such a name like one without schema; of another one no
// schema is known, so it gives no link.
describe.each(LOADS)('a name with an omitted schema (%s)', path => {
  const uses = (db: string): Array<[string, string, string, string]> => [
    ['FROM', `SELECT a FROM ${db}..T1`, '', 't1>p'],
    ['JOIN', `SELECT a FROM dbo.S1 s JOIN ${db}..T1 t ON 1 = 1`, 's1>p', 's1>p, t1>p'],
    ['INSERT', `INSERT INTO ${db}..T1 (a) SELECT a FROM dbo.S1`, 's1>p', 's1>p, p>t1'],
    ['UPDATE', `UPDATE ${db}..T1 SET a = 1`, '', 'p>t1'],
    ['UPDATE through an alias', `UPDATE t SET a = 1 FROM ${db}..T1 t`, '', 't1>p, p>t1'],
    ['DELETE', `DELETE FROM ${db}..T1 WHERE a = 1`, '', 'p>t1:delete'],
    ['MERGE', `MERGE ${db}..T1 AS t USING dbo.S1 s ON 1 = 1 WHEN MATCHED THEN UPDATE SET t.a = 1;`, 's1>p', 's1>p, p>t1'],
    ['TRUNCATE', `TRUNCATE TABLE ${db}..T1`, '', 'p>t1:truncate'],
    ['SELECT INTO', `SELECT a INTO ${db}..T1 FROM dbo.S1`, 's1>p', 's1>p, p>t1'],
    ['EXEC', `EXEC ${db}..q`, '', 'p>q:exec'],
    ['a table function', `SELECT a FROM ${db}..f(1)`, '', 'f>p'],
  ];
  const objects = [...tables('dbo.T1 dbo.S1'), { name: 'dbo.q', type: 'procedure' as const, sql: 'SELECT 1' }, { name: 'dbo.f', type: 'function' as const }];
  const lineage = async (sql: string) => lineageOf(await load(path, { database: 'Own', objects: [...objects, { name: 'dbo.p', type: 'procedure', sql }] }));

  it.each(uses('Db1'))('of another database: %s', async (_use, sql, links) => {
    expect(await lineage(sql)).toEqual(expected(links));
  });

  it.each(uses('Own'))('of the own database: %s', async (_use, sql, _other, links) => {
    expect(await lineage(sql)).toEqual(expected(links));
  });
});
