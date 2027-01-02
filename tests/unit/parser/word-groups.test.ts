import { describe, expect, it } from 'vitest';
import { buildGraph } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';

import { LOADS, expected, lineageOf, load, tables, type Listed } from '../helpers/loadPaths';

// The links are what SQL Server 2025 reported or changed;
// Azure SQL, Fabric and Synapse forms follow their documentation.
describe.each(LOADS)('words that mean nothing on their own (%s)', path => {
  it.each<[string, string, string]>([
    ['a join hint is no alias', 'UPDATE A SET a = b.a FROM stg.A INNER HASH JOIN stg.B b ON b.id = A.id', 'stg.b>p, p>stg.a'],
    ['a join hint of a delete', 'DELETE A FROM stg.A LEFT LOOP JOIN stg.B b ON b.id = A.id', 'stg.b>p, p>stg.a:delete'],
    ['WITHIN GROUP does not group', 'WITH c AS (SELECT b, PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY a) OVER () AS m FROM stg.A) UPDATE c SET b = m',
      'stg.a>p, p>stg.a'],
    ['GROUP BY does', 'WITH c AS (SELECT b FROM stg.A GROUP BY b) UPDATE c SET b = 1', 'stg.a>p'],
    ['SELECT DISTINCT is not updatable', 'WITH c AS (SELECT DISTINCT b FROM stg.A) UPDATE c SET b = 1', 'stg.a>p'],
    ['IS DISTINCT FROM starts no table list', 'WITH c AS (SELECT CASE WHEN t.a IS DISTINCT FROM s.a THEN 1 END AS f, t.b FROM stg.A t JOIN stg.B s '
      + 'ON s.id = t.id) UPDATE c SET b = 42', 'stg.a>p, stg.b>p, p>stg.a'],
    ['WITH TIES starts no statement', 'WITH A AS (SELECT id FROM stg.B) SELECT TOP (1) WITH TIES (id + 1) AS n FROM A ORDER BY id', 'stg.b>p'],
    ['a setting ends before the next statement', 'ALTER QUEUE dbo.q WITH STATUS = ON DELETE FROM stg.A', 'p>stg.a:delete'],
    ['CONSTRAINT ALL ends before SELECT', 'ALTER TABLE stg.B WITH CHECK CHECK CONSTRAINT ALL SELECT a FROM stg.A', 'stg.a>p'],
    ['a cascade is no statement', 'CREATE TABLE #t (id int REFERENCES stg.B (id) ON DELETE SET NULL ON UPDATE CASCADE); SELECT a FROM stg.A', 'stg.a>p'],
    ['a query in FETCH NEXT', 'WITH A AS (SELECT id FROM stg.B) SELECT id FROM stg.B ORDER BY id OFFSET 0 ROWS FETCH NEXT (SELECT 1 FROM A) ROWS ONLY', 'stg.b>p'],
    ['a change tracking context before a CTE', 'WITH CHANGE_TRACKING_CONTEXT (0x01), c AS (SELECT a FROM stg.A) UPDATE c SET a = 1', 'stg.a>p, p>stg.a'],
    ['a CTE in PREDICT', 'WITH A AS (SELECT a FROM stg.B) SELECT p.s FROM PREDICT(MODEL = @m, DATA = A AS d) WITH (s float) AS p', 'stg.b>p'],
    ['a zero width space is a blank', 'UPDATE \u200bstg.A SET a = 1', 'p>stg.a'],
    ['combining marks belong to a name', 'UPDATE stg.\u0e17\u0e35\u0e48 SET a = 1', 'p>stg.\u0e17\u0e35\u0e48'],
    ['a quoted @ is no variable', 'UPDATE [@SALES] SET a = 1', 'p>@sales'],
    ['MERGE RANGE of a partition function', 'ALTER PARTITION FUNCTION pf() MERGE RANGE (1)', ''],
    ['a table named Range', 'MERGE Range t USING stg.B s ON s.a = t.a WHEN MATCHED THEN DELETE;', 'stg.b>p, p>range'],
    ['WITH APPROXIMATE', "WITH A AS (SELECT a FROM stg.B) SELECT TOP (5) WITH APPROXIMATE (1 - s.distance) AS d, A.a FROM VECTOR_SEARCH(TABLE = stg.A AS t, "
      + "COLUMN = v, SIMILAR_TO = @v, METRIC = 'cosine') AS s JOIN A ON A.a = t.id ORDER BY s.distance", 'stg.a>p, stg.b>p'],
    ['CTEs named like word groups', 'WITH Ties AS (SELECT a FROM stg.A), Approximate AS (SELECT a FROM Ties) SELECT a FROM Approximate', 'stg.a>p'],
    ['a cursor behind an alias `row`', 'SELECT MAX(a) row FETCH NEXT FROM A INTO @i', ''],
    ['a word like the name of a group', 'SELECT 1 FROM stg.A group_by, stg.B', 'stg.a>p, stg.b>p'],
    ['a period before the schema', 'INSERT INTO .stg.A (a) SELECT x.a FROM .stg.B x', 'stg.b>p, p>stg.a'],
    ['a period before the schema of a deleted table', 'DELETE FROM .stg.A', 'p>stg.a:delete'],
    ['a period glued to FROM', 'SELECT a FROM.stg.B', 'stg.b>p'],
    ['a period after EXEC @r =', 'EXEC @r = .dbo.q', 'p>q:exec'],
    ['a period after APPLY and USING', 'MERGE stg.A t USING .stg.B s ON 1 = 0 WHEN MATCHED THEN DELETE; SELECT 1 FROM stg.A CROSS APPLY .dbo.f(1) f',
      'f>p, stg.a>p, stg.b>p, p>stg.a'],
    ['schemas named like words that are not reserved', 'SELECT a FROM apply.R; UPDATE apply.R SET a = 1; SELECT a FROM stg.B JOIN using.R r ON 1 = 1',
      'apply.r>p, stg.b>p, using.r>p, p>apply.r'],
    ['a schema named off', 'DECLARE @x int; SET @x = [off].fn(1)', 'off.fn>p'],
    ['a delete behind a period', 'DELETE FROM .A2', 'p>a2:delete'],
    ['a period behind TOP (..)', 'UPDATE TOP (1) .stg.A SET a = 1; DELETE TOP (1) .stg.B', 'p>stg.a, p>stg.b:delete'],
    ['a period behind a parenthesis', 'SELECT 1 FROM (.stg.A a JOIN .stg.B b ON 1 = 1)', 'stg.a>p, stg.b>p'],
    ['a period before a property of a value', 'SELECT geography::Point(1, 1, 4326).Lat, (SELECT geography::Point(1, 1, 4326)).Lat FROM stg.A', 'stg.a>p'],
    ['a method behind a parenthesis', "SELECT n.x.value('.', 'int') FROM stg.A CROSS APPLY (SELECT CAST('<a/>' AS xml) d) c CROSS APPLY c.d.nodes('/a') n(x)", 'stg.a>p'],
    ['a column with the method of a value', "WITH c AS (SELECT CAST('<a/>' AS xml).value('.', 'int') AS v, a.a FROM stg.A a JOIN (SELECT 1 d) b ON 1 = 1) UPDATE c SET a = 1",
      'stg.a>p, p>stg.a'],
    ['a query of a CTE in two pairs of parentheses', 'WITH c AS ((SELECT a FROM stg.A)) UPDATE c SET a = 2', 'stg.a>p, p>stg.a'],
    ['a joined query that is only read', 'WITH c AS (SELECT t.a FROM stg.A t JOIN (SELECT id FROM stg.B INTERSECT SELECT id FROM dbo.A2) g ON g.id = t.id) UPDATE c SET a = 9',
      'stg.b>p, a2>p, stg.a>p, p>stg.a'],
    ['a hint without WITH', 'DELETE x FROM (SELECT t.id FROM stg.A (NOLOCK) t) x', 'stg.a>p, p>stg.a:delete'],
    ['a period before a decimal', 'SELECT a, .5 FROM stg.A WHERE a = .5', 'stg.a>p'],
    ['a query in parentheses behind a definition', 'CREATE TABLE #t (a int) (SELECT a FROM stg.A) UNION (SELECT a FROM stg.B); DROP TABLE #t (SELECT a FROM dbo.A)',
      'a>p, stg.a>p, stg.b>p'],
    ['CTEs of a table from a query', 'CREATE TABLE dbo.A AS WITH B AS (SELECT a FROM stg.A), c AS (SELECT a FROM B) SELECT a FROM c', 'p>a, stg.a>p'],
    ['a column of a CTE with its database', 'WITH c AS (SELECT Own.stg.A.a, stg.B.b FROM stg.A JOIN stg.B ON stg.B.id = stg.A.id) UPDATE c SET a = 5',
      'stg.b>p, stg.a>p, p>stg.a'],
    ['a query as the TOP of an INSERT behind a CTE', 'WITH B AS (SELECT a FROM stg.A) INSERT TOP ((SELECT 1)) INTO dbo.A SELECT a FROM B', 'stg.a>p, p>a'],
    ['sp_executesql of another database', "EXEC Oth.dbo.sp_executesql N'SELECT 1'", ''],
    ['namespaces without a CTE', "WITH XMLNAMESPACES ('urn:x' AS x) SELECT a FROM stg.A", 'stg.a>p'],
    ['a hint before USING', 'MERGE stg.A WITH (HOLDLOCK) USING stg.B s ON s.id = stg.A.id WHEN MATCHED THEN UPDATE SET a = 7;', 'stg.b>p, p>stg.a'],
    ['an empty path', "BULK INSERT stg.A FROM ''", 'p>stg.a'],
    ['a path cut off', 'BULK INSERT stg.A FROM', 'p>stg.a'],
    ['a queue cut off', 'SELECT a FROM stg.A; RECEIVE * FROM', 'stg.a>p'],
    ['a nested change cut off before its alias', 'INSERT INTO stg.A SELECT a FROM (DELETE stg.B OUTPUT deleted.a)', 'stg.b>p, p>stg.a, p>stg.b:delete'],
    ['a period before a method', "SELECT CAST(a AS xml).value('.', 'int') FROM stg.A", 'stg.a>p'],
    ['a blank at the end of a quoted name', 'UPDATE stg.[A ] SET a = 1', 'p>stg.a'],
    ['a line break at the end of a quoted name', 'UPDATE stg.[A\n] SET a = 1', '?stg.a\n'],
    ['a column with the schema that its table lacks', 'WITH c AS (SELECT stg.B.a, A.b FROM B JOIN stg.A ON A.id = B.id) UPDATE c SET a = 5',
      'stg.a>p, stg.b>p, p>stg.b'],
    ['the actions of a foreign key', 'ALTER TABLE #t ADD CONSTRAINT f1 FOREIGN KEY (a) REFERENCES stg.A(a) ON DELETE CASCADE ON UPDATE NO ACTION, CONSTRAINT f2 FOREIGN KEY (b) REFERENCES stg.B(b)', ''],
    ['a query that starts with FROM in a block', 'BEGIN FROM stg.A SELECT a; OPEN c FROM stg.B SELECT b; END', 'stg.a>p, stg.b>p'],
    ['a dialog of a service', "BEGIN DIALOG CONVERSATION @h FROM SERVICE A TO SERVICE 'x' ON CONTRACT c", ''],
    ['a permission on bulk operations', 'GRANT ADMINISTER BULK OPERATIONS TO u', ''],
    ['a name that starts like a word group', 'UPDATE StatisticsLog SET a = 1', 'p>statisticslog'],
    ['a list of windows', 'SELECT a FROM stg.A WINDOW w AS (PARTITION BY a), Range AS (ORDER BY a)', 'stg.a>p'],
    ['the options of FOR XML', "SELECT a FROM stg.A FOR XML PATH, ROOT('r')", 'stg.a>p'],
    ['a CTE behind UNION ALL', 'WITH A AS (SELECT a FROM stg.A) SELECT a FROM stg.B UNION ALL SELECT a FROM A', 'stg.a>p, stg.b>p'],
    ['a login of OPENROWSET', "UPDATE x SET a = r.a FROM OPENROWSET('MSOLEDBSQL', 'srv';'u';'p', 'SELECT 1 AS a') r JOIN stg.A x ON x.id = r.a",
      'p>stg.a'],
    ['a delete beside an XML method', "WITH c AS (SELECT t.id FROM stg.A t CROSS APPLY t.doc.nodes('/a') n(x)) DELETE FROM c", 'stg.a>p, p>stg.a:delete'],
    ['a delete beside a table function', 'DELETE x FROM (SELECT t.id FROM stg.A t CROSS APPLY dbo.f(t.a) f) x', 'f>p, stg.a>p'],
    ['a table from two queries in parentheses', 'CREATE TABLE dbo.A AS (SELECT a FROM stg.A) UNION ALL (SELECT a FROM stg.B)', 'p>a, stg.a>p, stg.b>p'],
    ['a table variable is one', 'DECLARE @SALES TABLE (a int); UPDATE @SALES SET a = 1', ''],
    ['the ALL of a partition ends before SELECT', 'ALTER INDEX ix ON stg.B REBUILD PARTITION = ALL SELECT a FROM stg.A', 'stg.a>p'],
    ['the ALL of statistics ends before SELECT INTO', 'UPDATE STATISTICS stg.B WITH FULLSCAN, ALL SELECT a INTO dbo.A2 FROM stg.A', 'p>a2, stg.a>p'],
    ['the ALL of FOR SYSTEM_TIME ends before SELECT', 'WITH A2 AS (SELECT a FROM stg.B) SELECT a FROM A2, stg.A FOR SYSTEM_TIME ALL SELECT a FROM A2', 'a2>p, stg.a>p, stg.b>p'],
  ])('%s', async (name, sql, links) => {
    const objects = [...tables('stg.A stg.B apply.R using.R dbo.A2 dbo.A dbo.NO dbo.Operations dbo.ROOT dbo.StatisticsLog dbo.Range dbo.[@SALES] stg.\u0e17\u0e35\u0e48'),
      { name: 'dbo.q', type: 'procedure' as const, sql: 'SELECT 1' }, { name: 'dbo.f', type: 'function' as const, columns: ['value'] }, { name: 'off.fn', type: 'function' as const }];
    const model = await load(path, { database: 'Own', objects: [...objects, { name: 'dbo.p', type: 'procedure', sql }] });
    expect(lineageOf(model)).toEqual(expected(links));
    if (name === 'a delete beside a table function') expect(model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported).toContain('Write target');
  });
});

it('a materialized view with its query in parentheses', async () => {
  const sql = 'WITH (DISTRIBUTION = HASH(a)) AS (SELECT a FROM stg.A)';
  const model = await load('model', { objects: [...tables('stg.A'),
    { name: 'dbo.v', type: 'view', sql: `CREATE MATERIALIZED VIEW dbo.v ${sql}` }] });
  expect(lineageOf(model)).toEqual(expected('stg.a>v'));
});

it.each<[string, string, string[] | undefined]>([
  ['a column named sp_executesql', 'SELECT a AS sp_executesql FROM stg.A', undefined],
  ['a call of it', "EXEC sp_executesql N'SELECT 1'", ['Dynamic SQL']],
  ['a call of it in another database', "EXEC Oth.dbo.sp_executesql N'SELECT 1'", ['Dynamic SQL']],
  ['a call of it with its schema', "DECLARE @r int; EXEC @r = sys.sp_executesql N'SELECT 1'", ['Dynamic SQL']],
])('the warning for dynamic SQL: %s', async (_case, sql, marks) => {
  const model = await load('model', { objects: [...tables('stg.A'), { name: 'dbo.p', type: 'procedure', sql }] });
  expect(model.nodes.find(({ name }) => name === 'p')?.unsupported).toEqual(marks);
});

describe.each(LOADS)('qualification of the dynamic SQL executor (%s)', path => {
  it.each<[string, boolean, boolean, boolean?]>([
    ['EXEC app.sp_executesql', true, false],
    ['EXEC app.sp_executesql /* also listed in metadata */', true, false, true],
    ['DECLARE @rc int; EXECUTE @rc = [app].[sp_executesql]', true, false],
    ['EXEC Own.app.sp_executesql', true, false],
    ['INSERT dbo.Sink EXEC app.sp_executesql', true, true],
    ["EXEC sys.sp_executesql N'EXEC app.sp_executesql'", false, false],
    ["EXEC dbo.sp_executesql N'EXEC app.sp_executesql'", false, false],
    ["EXEC Own..sp_executesql N'EXEC app.sp_executesql'", false, false],
    ["EXEC sp_executesql N'EXEC app.sp_executesql'", false, false],
    ["EXEC(N'EXEC app.sp_executesql')", false, false],
  ])('%s', async (sql, calls, inserts, reported) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.Sink' }, { name: 'dbo.Output' },
      { name: 'app.sp_executesql', type: 'procedure', sql: 'INSERT dbo.[Output] DEFAULT VALUES; SELECT 1 AS a;' },
      { name: 'dbo.P', type: 'procedure', sql },
    ], listed: reported ? [['dbo.P', 'app.sp_executesql']] : [] });
    const caller = '[dbo].[p]', callee = '[app].[sp_executesql]';
    const { graph } = buildGraph(model);
    const trace = (up: number, down: number) => [...traceNodeWithLevels(graph, caller, up, down).nodeIds].sort();
    expect(lineageOf(model)).toEqual(['app.sp_executesql>output', ...(calls ? ['p>app.sp_executesql:exec'] : []), ...(inserts ? ['p>sink'] : [])].sort());
    expect(model.nodes.find(({ id }) => id === caller)?.unsupported).toEqual(calls ? undefined : ['Dynamic SQL']);
    expect(trace(2, 0)).toEqual([caller]);
    expect(trace(0, 2)).toEqual([caller, ...(calls ? [callee, '[dbo].[output]'] : []), ...(inserts ? ['[dbo].[sink]'] : [])].sort());
  });
});

it.each(['Sys.sp_executesql', 'dbo.SP_EXECUTESQL'])('resolves %s in a case-sensitive catalog', async name => {
  const model = await load('model', { caseSensitive: true, objects: [
    { name, type: 'procedure', sql: 'SELECT 1' },
    { name: 'dbo.p', type: 'procedure', sql: `EXEC ${name};` },
  ] });
  expect(lineageOf(model)).toEqual([`p>${name.replace(/^dbo\./, '')}:exec`]);
  expect(model.nodes.find(({ name }) => name === 'p')?.unsupported).toBeUndefined();
});

it('a case-sensitive caller cannot resolve a case-only system namesake in another database', async () => {
  const model = await load('model', { caseSensitive: true, database: 'Own', objects: [
    { name: 'dbo.SP_EXECUTESQL', type: 'procedure', sql: 'SELECT 317' },
    { name: 'dbo.Caller', type: 'procedure', sql: "EXEC Other.dbo.SP_EXECUTESQL N'SELECT 419'\nEXEC Other.app.sp_executesql" },
  ] });
  expect(lineageOf(model)).toEqual(['Caller>Other.app.sp_executesql:exec']);
});

describe.each(LOADS)('a reported executor has no data direction (%s)', path => {
  it.each([false, true])('independent source expression: %s', async reads => {
    const remote = 'Other.dbo.SP_EXECUTESQL';
    const call = `EXEC ${remote} N'SELECT 419'`;
    const sql = reads ? `DECLARE @execute bit=0; IF @execute=1 ${call}; ELSE SELECT a FROM ${remote}` : call;
    const model = await load(path, { caseSensitive: true, database: 'Own', objects: [
      { name: 'dbo.Caller', type: 'procedure', sql },
    ], listed: [['dbo.Caller', 'dbo.SP_EXECUTESQL', 'Other']] });
    expect(lineageOf(model)).toEqual(reads ? [`${remote}>Caller`] : []);
  });
});

describe.each(LOADS)('system executor resolution with loaded namesakes (%s)', path => {
  it.each([
    ["EXEC dbo.sp_executesql N'SELECT 1'", 'dbo.sp_executesql'],
    ["EXEC OwnDb.dbo.sp_executesql N'SELECT 1'", 'dbo.sp_executesql'],
    ["EXEC sp_executesql N'SELECT 1'", 'dbo.sp_executesql'],
    ["EXEC sp_executesql N'SELECT 1'", 'app.sp_executesql'],
    ["EXEC OwnDb..sp_executesql N'SELECT 1'", 'app.sp_executesql'],
  ])('suppresses %s when %s is loaded and reported', async (sql, reportedTarget) => {
    for (const reported of [false, true]) {
      const model = await load(path, { database: 'OwnDb', objects: [
        { name: 'dbo.sp_executesql', type: 'procedure', sql: 'SELECT 1' },
        { name: 'app.sp_executesql', type: 'procedure', sql: 'SELECT 2' },
        { name: 'dbo.P', type: 'procedure', sql },
      ], listed: reported ? [['dbo.P', reportedTarget]] : [] });
      expect(lineageOf(model), `reported=${reported}`).toEqual([]);
      expect(model.nodes.find(({ name }) => name === 'P')?.unsupported).toEqual(['Dynamic SQL']);
    }
  });

  it.each([false, true])('keeps qualified app.sp_executesql alongside dbo.sp_executesql (reported: %s)', async reported => {
    const model = await load(path, { database: 'OwnDb', objects: [
      { name: 'dbo.sp_executesql', type: 'procedure', sql: 'SELECT 1' },
      { name: 'app.sp_executesql', type: 'procedure', sql: 'SELECT 2' },
      { name: 'dbo.P', type: 'procedure', sql: 'EXEC app.sp_executesql' },
    ], listed: reported ? [['dbo.P', 'app.sp_executesql']] : [] });
    expect(lineageOf(model)).toEqual(['p>app.sp_executesql:exec']);
    expect(model.nodes.find(({ name }) => name === 'P')?.unsupported).toBeUndefined();
  });

  it.each([false, true])('keeps namesake table and TVF reads while suppressing procedure execs (reported: %s)', async reported => {
    for (const [kind, call, bare] of [
      ['table', "EXEC sp_executesql N'SELECT 1'", true],
      ['table', "EXEC dbo.sp_executesql N'SELECT 1'", false],
      ['function', "EXEC sp_executesql N'SELECT 1'", true],
      ['function', "EXEC dbo.sp_executesql N'SELECT 1'", false],
    ] as const) {
      const read = kind === 'table' ? 'SELECT * FROM dbo.sp_executesql' : 'SELECT * FROM dbo.sp_executesql()';
      const sql = reported ? call : `${call}; ${read}`;
      const listed: Listed[] = reported
        ? [['dbo.P', 'dbo.sp_executesql'], ...(bare ? [['dbo.P', 'app.sp_executesql'] as Listed] : [])]
        : [];
      const model = await load(path, { database: 'OwnDb', objects: [
        { name: 'dbo.sp_executesql', type: kind, ...(kind === 'function' && { columns: ['x'] }) },
        { name: 'app.sp_executesql', type: 'procedure', sql: 'SELECT 2' },
        { name: 'dbo.P', type: 'procedure', sql },
      ], listed });
      expect(lineageOf(model), `${kind} / ${call} / reported=${reported}`).toEqual(['sp_executesql>p']);
      expect(model.nodes.find(({ name }) => name === 'P')?.unsupported).toEqual(['Dynamic SQL']);
    }
  });

  it.each([
    'EXEC SP_EXECUTESQL',
    'EXEC OwnDb..SP_EXECUTESQL',
  ])('resolves %s to dbo.SP_EXECUTESQL in a case-sensitive catalog', async sql => {
    for (const reported of [false, true]) {
      const model = await load(path, { caseSensitive: true, database: 'OwnDb', objects: [
        { name: 'dbo.SP_EXECUTESQL', type: 'procedure', sql: 'SELECT 315' },
        { name: 'dbo.P', type: 'procedure', sql },
      ], listed: reported ? [['dbo.P', 'dbo.SP_EXECUTESQL']] : [] });
      expect(lineageOf(model), `reported=${reported}`).toEqual(['P>SP_EXECUTESQL:exec']);
      expect(model.nodes.find(({ name }) => name === 'P')?.unsupported).toBeUndefined();
    }
  });
});

