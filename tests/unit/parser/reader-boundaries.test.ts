import { expect, it } from 'vitest';
import { readSql } from '../../../src/engine/shared/sqlReader';
import { compileParseRules, parseSqlBody } from '../../../src/engine/sqlBodyParser';
import { splitStatements } from '../../../src/engine/shared/sqlStatements';
import { matchParens, tokenizeSql } from '../../../src/engine/shared/sqlTokens';
import { catalogOf } from '../helpers/loadPaths';
import { within } from '../helpers/timeLimit';

// Recovery cases assert only the reader output affected by the damaged syntax.
const catalog = catalogOf(() => undefined);

it('reads the following SELECT after a malformed INSERT target', () => {
  const { names } = readSql('INSERT dbo.A] SELECT v FROM dbo.A', false, catalog);
  expect(names).toEqual([{ use: 'read', parts: ['dbo', 'A'] }]);
});

it.each([
  ['UPDATE dbo.A SET v=7 OUTPUT FROM_OLD + deleted.v INTO dbo.H', ['dbo.A']],
  ['UPDATE dbo.A SET v=7 OUTPUT TOTALFROM + deleted.v INTO dbo.H', ['dbo.A']],
  ['INSERT dbo.H SELECT old TIME FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v AS old, inserted.v AS fresh) d', ['dbo.A']],
  ['INSERT dbo.H SELECT 1 + CASE WHEN d.old=3 THEN 1 ELSE 7 END FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v AS old, inserted.v AS fresh) d', ['dbo.A']],
  ['INSERT dbo.H SELECT d.old FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v old, inserted.v fresh) d', ['dbo.A']],
  ['INSERT dbo.H SELECT fresh old FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v AS old, inserted.v AS fresh) d', ['dbo.A']],
  ['INSERT dbo.H SELECT at old FROM (UPDATE dbo.A SET v=99 OUTPUT deleted.v AS old, inserted.v AS at) d', ['dbo.A']],
  ["UPDATE dbo.A SET v=v AT TIME ZONE 'UTC' OUTPUT inserted.v INTO dbo.H", ['dbo.A']],
  ['UPDATE dbo.A SET v+7 OUTPUT inserted.v INTO dbo.H', ['dbo.A']],
  ['UPDATE dbo.A SET v.WRITE(NULL,0,1) OUTPUT inserted.other INTO dbo.H', ['dbo.A']],
  ['UPDATE dbo.A SET v=99 OUTPUT deleted INTO dbo.H', ['dbo.A']],
  ['MERGE dbo.A t USING dbo.B b ON b.id=t.id WHEN MATCHED THEN UPDATE SET v=99 OUTPUT inserted.w INTO dbo.H;', ['dbo.A', 'dbo.B']],
  ['INSERT dbo.H SELECT d.old FROM (MERGE dbo.A t USING dbo.B data_deleted ON t.id=data_deleted.id WHEN MATCHED THEN UPDATE SET v=99 OUTPUT deleted.v AS old, data_deleted.*) d;', ['dbo.A', 'dbo.B']],
  ['UPDATE dbo.A SET v=dateadd + v OUTPUT inserted.v INTO dbo.H', ['dbo.A']],
  ['UPDATE dbo.A SET v=XCONVERT(v) OUTPUT inserted.v INTO dbo.H', ['dbo.A']],
  ['UPDATE dbo.A SET v=CONVERTX(v) OUTPUT inserted.v INTO dbo.H', ['dbo.A']],
  ['INSERT dbo.H SELECT d.old FROM (UPDATE dbo.A SET v=99 OUTPUT archiveFROM AS fresh, deleted.v AS old) d', ['dbo.A']],
  ['INSERT dbo.H SELECT d.old FROM (UPDATE dbo.A SET v=99 OUTPUT FROM_OLD AS fresh, deleted.v AS old) d', ['dbo.A']],
  ['INSERT dbo.H SELECT * FROM (UPDATE dbo.A SET v=99 OUTPUT inserted.v AS fresh FROM deleted.Archive s) d', ['dbo.A', 'deleted.Archive']],
  ['SELECT * FROM PREDICT(MODEL=(SELECT weights FROM (SELECT weights, DATA=dbo.Bump(id) FROM dbo.Models) M), DATA=dbo.A) p',
    ['dbo.A', 'dbo.Models']],
  ['UPDATE dbo.A SET point.MoveX(7) OUTPUT inserted.other INTO dbo.H', ['dbo.A']],
  ['SELECT EXTRACT(year FROM dbo.A)', ['dbo.A']],
  ['SELECT TRIM(leading FROM name FROM dbo.B)', ['dbo.B']],
  ['SELECT * FROM (((XFROM))) o', ['XFROM']],
  ['SELECT * FROM (((FROMX))) o', ['FROMX']],
  ['SELECT * FROM { dbo.A LEFT JOIN dbo.B b ON 1=1 }', ['dbo.A', 'dbo.B']],
  ['SELECT * FROM (((SELECT id FROM dbo.A) q, dbo.C c))', ['dbo.A', 'dbo.C']],
  ['CREATE VIEW dbo.V AS SELECT v FROM dbo.A WITH CHECK OPTION', ['dbo.A']],
  ['SELECT v FROM dbo.A; SELECT NEXT VALUE FOR', ['dbo.A']],
  ["SELECT v FROM dbo.A, CONTAINSTABLE(*, v, 'y') k", ['dbo.A']],
  ["SELECT v 'label FROM dbo.A", []],
  ['SELECT v AS FROM dbo.A', ['dbo.A']],
] satisfies [string, string[]][])('finds source objects: %s', (sql, expected) => {
  const names = readSql(sql, false, catalog).names.filter(name => name.use === 'read').map(name => name.parts.join('.'));
  expect([...new Set(names)].sort()).toEqual(expected);
});

it.each([
  ['INSERT TOP 3 dbo.A SELECT v FROM dbo.A', []],
  ['UPDATE dbo.A SET = 7', ['dbo.A']],
  ['UPDATE dbo.A SET WRITE(1)', ['dbo.A']],
  ['WITH q (a, b) AS (SELECT * FROM (SELECT 1 AS v, 2 AS k, 3 + 4) x PIVOT (MAX(v) FOR k IN ([1])) p) UPDATE q SET a = 7', []],
  ["UPDATE dbo.A SET @v = value('x'), v = 7", ['dbo.A']],
  ['CREATE TABLE dbo.A AS SELECT_A dbo.B', []],
  ['CREATE TABLE dbo.A AS NOSELECT dbo.B', []],
  ['UPDATE X SET v=7 FROM dbo.X JOIN sales.X ON 1=1', []],
  ['WITH c AS (SELECT a.v,b.k FROM dbo.A a JOIN dbo.B b ON a.id=b.id) UPDATE c SET @x=XFROM+2, k=99', ['dbo.B']],
  ['WITH c AS (SELECT a.v,b.k FROM dbo.A a JOIN dbo.B b ON a.id=b.id) UPDATE c SET @x=FROMOLD+2, k=99', ['dbo.B']],
  ['WITH c AS (SELECT b.v FROM ((((SELECT id FROM dbo.A)) UNION SELECT id FROM dbo.D)) a JOIN dbo.B b ON a.id=b.id) UPDATE c SET v=7',
    ['dbo.B']],
  ['UPDATE window SET v=7 FROM dbo.B b JOIN dbo.A window ON NOT (b.id=window.id)', ['dbo.A']],
  ['UPDATE t SET v=7 FROM dbo.A window foo AS broken, dbo.B t WHERE t.id=window.id', ['dbo.B']],
  ['UPDATE d SET v=7 FROM (SELECT a.v,b.k FROM dbo.A a JOIN dbo.B b ON a.id=b.id) d(q,z)', []],
  ['WITH q AS (SELECT a.v FROM dbo.A a, a.v val, dbo.B b) UPDATE q SET val=7', []],
  ['WITH c AS (SELECT b.v FROM (((SELECT id FROM dbo.A) UNION SELECT id FROM dbo.D)) a JOIN dbo.B b ON a.id=b.id) UPDATE c SET v=7', ['dbo.B']],
  ['WITH C AS (SELECT * FROM dbo.B) UPDATE C SET v=7 FROM (SELECT 1 a) z CROSS JOIN dbo.C real', ['dbo.C']],
  ['WITH C AS (SELECT (a.v + a.k) val FROM dbo.A a JOIN dbo.B b ON a.k=b.k) UPDATE C SET val=7', []],
  ["WITH C AS (SELECT a.value FROM STRING_SPLIT('1',',') a) UPDATE C SET value=7", []],
  ['WITH C AS (SELECT ((a.v)) FROM dbo.A a JOIN dbo.B b ON a.k=b.k) UPDATE C SET v=7', ['dbo.A']],
  ['WITH C AS (SELECT dbo.d.val FROM (SELECT a.v val FROM dbo.A a JOIN dbo.B b ON 1=1) d JOIN dbo.C c ON 1=1) UPDATE C SET val=7', ['dbo.A']],
  ['WITH C AS (SELECT Own.d.val FROM (SELECT a.v AS val FROM dbo.A a JOIN dbo.B b ON 1=1) AS d) UPDATE C SET val=7', ['dbo.A']],
] satisfies [string, string[]][])('resolves write targets: %s', (sql, expected) => {
  const names = readSql(sql, false, catalog).names.filter(name => name.use === 'write').map(name => name.parts.join('.'));
  expect([...new Set(names)].sort()).toEqual(expected);
});

it.each([
  ['SELECT * FROM PREDICT(DATA=dbo.B, DATA=dbo.A) p', ['dbo.B']],
  ['SELECT * FROM PREDICT(MODEL=@m, DATA dbo.B, DATA=dbo.A) p', ['dbo.B']],
  ['SELECT * FROM CHANGETABLE(CHANGES dbo.B) t', ['dbo.B']],
  ['SELECT * FROM CHANGETABLE(CHANGE_TRACKING_CURRENT_VERSION(), CHANGES dbo.B,2) t', ['dbo.B']],
] satisfies [string, string[]][])('rejects a malformed built-in table argument: %s', (sql, expected) => {
  const names = readSql(sql, false, catalog).names.filter(name => name.use === 'read').map(name => name.parts.join('.'));
  for (const name of expected) expect(names).not.toContain(name);
});

it.each([
  ["SELECT * FROM OPENQUERY(BULK 'a.csv') x", []],
  ["SELECT OPENROWSET 7 BULK 'a.csv'", []],
  ['SELECT * FROM OPENROWSET(BULK db."a.csv") a', []],
  ['SELECT * FROM OPENROWSET(BULK "a.csv".t) a', []],
  ["BULK INSERT dbo.A FROM 'a.csv' FOO (DATA_SOURCE='S')", [['a.csv', undefined]]],
  ["COPY INTO dbo.A FROM 'a.csv' WITH (DATA_SOURCE='S')", [['a.csv', undefined]]],
  ["SELECT * FROM OPENROWSET(BULK 'a.csv', DATA_SOURCE FORMAT 'S')", [['a.csv', undefined]]],
  ["SELECT * FROM OPENROWSET(BULK ('a.csv','b.csv') DATA_SOURCE='S') a", [['a.csv', undefined], ['b.csv', undefined]]],
  ["SELECT * FROM OPENROWSET(BULK ('a.csv', dbo.F('x')), DATA_SOURCE='S') a", [['a.csv', 's']]],
  ["SELECT * FROM OPENROWSET(BULK ('a.csv', @file), DATA_SOURCE='S') a", [['a.csv', 's']]],
] satisfies [string, [string, string | undefined][]][])('binds only literal paths and the source of their own option list: %s', (sql, expected) => {
  expect(readSql(sql, false).files.map(({ url, dataSource }) => [url, dataSource])).toEqual(expected);
});

it.each([
  ['x EXPLAIN INSERT dbo.H SELECT * FROM dbo.A', [['x', '', false], ['INSERT', 'INSERT', false]]],
  ['BEGIN EXPLAIN UPDATE dbo.A SET v=1', [['BEGIN', 'BEGIN', false], ['UPDATE', 'UPDATE', true]]],
  ['SELECT id FROM dbo.A WITH TIES (a) AS (SELECT * FROM dbo.A) SELECT * FROM TIES',
    [['SELECT', 'SELECT', false], ['WITH', 'SELECT', false]]],
  ['WITH C AS (SELECT * FROM dbo.A) (SELECT * FROM C) SELECT * FROM dbo.B',
    [['WITH', 'SELECT', false], ['SELECT', 'SELECT', false]]],
  ['SELECT 1 copy FROM dbo.A', [['SELECT', 'SELECT', false]]],
  ['CREATE FUNCTION f() RETURNS TABLE AS RETURN (SELECT 1 AS x)', [['RETURN', 'RETURN', false]]],
] satisfies [string, [string, string, boolean][]][])('recognizes the extent, verb and plan status of %s', (sql, expected) => {
  const tokens = tokenizeSql(sql);
  const statements = splitStatements(tokens, matchParens(tokens)).filter(s => s.to > s.from);
  expect(statements.map(s => [tokens[s.from].text, s.verb, Boolean(s.plan)])).toEqual(expected);
});

it('keeps the query inside RETURN and the function header outside the body', () => {
  const sql = 'CREATE FUNCTION dbo.f() RETURNS TABLE AS RETURN (SELECT x FROM dbo.S)';
  const tokens = tokenizeSql(sql);
  const body = tokens.findIndex(token => token.key === 'RETURN');
  expect(splitStatements(tokens, matchParens(tokens))).toEqual([
    { from: body, at: body, to: tokens.length, verb: 'RETURN', plan: false, into: false },
  ]);
  expect(readSql(sql, false).names).toEqual([{ use: 'read', parts: ['dbo', 'S'] }]);
});

it('retains the preceding query when a trailing EXPLAIN has no statement', () => {
  const sql = 'SELECT * FROM dbo.S; EXPLAIN WITH_RECOMMENDATIONS';
  const tokens = tokenizeSql(sql);
  expect(splitStatements(tokens, matchParens(tokens)).map(s => s.verb)).toEqual(['SELECT']);
  expect(readSql(sql, false).names).toEqual([{ use: 'read', parts: ['dbo', 'S'] }]);
});

it.each(['DISABLE', 'REBUILD'])('retains the materialized view name for maintenance only in %s', operation => {
  const sql = `CREATE PROCEDURE Proc1 AS BEGIN ALTER MATERIALIZED VIEW View1 ${operation}; END`;
  const tokens = tokenizeSql(sql);
  const spans = splitStatements(tokens, matchParens(tokens));
  expect(spans.find(s => s.verb === 'ALTER')?.to).toBe(tokens.findIndex(t => t.key === ';'));
  const result = readSql(sql, false);
  expect(result.defined).toEqual([['View1']]);
  expect(result.names).toEqual([]);
});

it.each([
  'CREATE VIEW dbo.V', 'ALTER VIEW dbo.V', 'CREATE OR ALTER VIEW dbo.V',
  'CREATE MATERIALIZED VIEW dbo.V WITH (DISTRIBUTION = ROUND_ROBIN)',
])('keeps the query body of %s', header => {
  const sql = header + ' AS SELECT a FROM dbo.S GROUP BY a';
  const tokens = tokenizeSql(sql);
  expect(splitStatements(tokens, matchParens(tokens)).map(s => s.verb)).toEqual(['SELECT']);
  expect(readSql(sql, false).names).toEqual([{ use: 'read', parts: ['dbo', 'S'] }]);
});

it.each([
  'ALTER MATERIALIZED VIEW dbo.V REBUILD',
  'ALTER TABLE dbo.T ADD FOREIGN KEY (a) REFERENCES dbo.P (id) ON DELETE SET NULL ON UPDATE SET DEFAULT',
  'ALTER SECURITY POLICY dbo.p DROP BLOCK PREDICATE ON dbo.T AFTER UPDATE, ALTER FILTER PREDICATE dbo.f(a) ON dbo.S',
  'ALTER SECURITY POLICY dbo.p DROP NOT FOR REPLICATION',
])('keeps the definition separate from the next data source in %s', definition => {
  const sql = definition + '\nSELECT * FROM dbo.Guard';
  const tokens = tokenizeSql(sql);
  const spans = splitStatements(tokens, matchParens(tokens));
  expect(spans.map(s => s.verb)).toEqual(['ALTER', 'SELECT']);
  expect(spans[0].to).toBe(tokenizeSql(definition).length);
  expect(readSql(sql, false).names).toEqual([{ use: 'read', parts: ['dbo', 'Guard'] }]);
});

it('keeps each multiword command and the CTE with its own statement', () => {
  const commands = [
    ['UPDATE STATISTICS dbo.T (ix)', 'DDL', 'UPDATE'],
    ['SET IDENTITY_INSERT dbo.T ON', 'SET', 'SET'],
    ["BULK INSERT dbo.T FROM 'a.csv'", 'BULK', 'BULK'],
    ["COPY INTO dbo.T FROM 'https://store/x.csv'", 'COPY', 'COPY'],
    ['WITH q AS (SELECT x FROM dbo.S) INSERT dbo.T SELECT x FROM q UNION ALL SELECT x FROM dbo.R', 'INSERT', 'INSERT'],
  ];
  const tokens = tokenizeSql(commands.map(([sql]) => sql).join('\n'));
  const statements = splitStatements(tokens, matchParens(tokens));
  expect(statements.map(({ from, to, verb, at }) => [tokens.slice(from, to), verb, tokens[at].key]))
    .toEqual(commands.map(([sql, verb, head]) => [tokenizeSql(sql), verb, head]));
});

it('a hint is the entire parenthesized option, not the first argument of a function', () => {
  const sql = 'DECLARE @v int; UPDATE s SET @v=x.v, NoLock=1 FROM dbo.S s CROSS APPLY dbo.F(NoLock, 5) x;';
  const roles = (input: string) => readSql(input, false).names.map(n => [n.use, n.parts.join('.')].join(' ')).sort();
  expect(roles(sql)).toEqual(['read dbo.F', 'write dbo.S']);
  expect(roles('SELECT NoLock FROM dbo.S (NOLOCK)')).toEqual(['read dbo.S']);
});

it('counts the extra catalog member visits when resolving the writable side of a join', () => {
  const cost = (size: number) => {
    const tables = Array.from({ length: size }, (_, i) => `dbo.T${i} t${i}`).join(' CROSS JOIN ');
    const cte = `WITH c AS (SELECT t0.v FROM ${tables}) `;
    return readSql(cte + 'UPDATE c SET v=3', false).steps - readSql(cte + 'SELECT 1', false).steps;
  };
  expect(cost(16)).toBeGreaterThan(cost(4));
});

it('charges a replaced body for the empty SQL reader input', () => {
  const { rules } = compileParseRules({ rules: [{
    name: 'replace', objects: ['dbo.P'], source: 'read (dbo.T)', replace: true,
  }] });
  const result = parseSqlBody(rules, 'read dbo.T', 'dbo.P');
  expect(result.replaced).toBe(true);
  expect(result.steps).toBe(readSql('', false).steps);
});

it.each(['oldAS', 'ASday', 'at', 'time'])('keeps the explicit old field if an operator after %s is missing', before => {
  const sql = `UPDATE dbo.A SET v=${before} v OUTPUT inserted.v INTO dbo.H`;
  expect(readSql(sql, false).names).toContainEqual({ use: 'read', parts: ['dbo', 'A'] });
});

// Damaged text can put any word anywhere: each start is read with every two words behind it.
const starts = [
  'SELECT', 'SELECT a', 'SELECT (a', 'SELECT * FROM', 'SELECT * FROM t', 'SELECT * FROM (SELECT', 'SELECT * FROM f(', 'SELECT * FROM OPENXML(',
  'UPDATE', 'UPDATE t SET', 'UPDATE t SET a =', 'DELETE', 'INSERT t', 'INSERT t (', 'MERGE t', 'MERGE t USING s ON', 'WITH', 'WITH q AS (SELECT',
  'EXEC', 'COPY', 'BULK', 'CREATE TABLE', 'CREATE VIEW v AS', 'DECLARE @t', 'RECEIVE', 'UPDATETEXT',
];
const words = [
  '""', '[]', 'a', '.a', 'a.', '@v', "'x'", '1', '(', ')', ',', '=', '*', '::', ';', '{', ']', '"', '[', 'AS', 'FROM', 'JOIN', 'APPLY', 'SELECT', 'SET',
  'VALUES', 'OUTPUT', 'INTO', 'WITH', 'PIVOT', 'FOR', 'TOP', 'CASE', 'OVER', 'WITHIN', 'COLLATE', 'AT', 'NEXT', 'UNION', 'USING', 'THEN', 'INSERT', 'EXEC',
];

it.each(starts)('comes to an end behind %s', start => {
  let sql = '';
  expect(() => within(2_000, () => {
    for (const first of words) for (const second of words) readSql(sql = `${start} ${first} ${second}`, false, catalog);
  }), sql).not.toThrow();
  expect(sql).toBe(`${start} EXEC EXEC`);
});

it.each([
  ['SET IDENTITY_INSERT', []],
  ['WRITETEXT BULK dbo.Documents.Body @ptr 0x41', ['write dbo.Documents']],
  ['WITH q AS (SELECT CONVERT(varchar(20), id) AS label, a FROM dbo.T) UPDATE q SET a=1', ['read dbo.T', 'write dbo.T']],
  ['EXPLAIN EXEC dbo.P', []],
  ['EXPLAIN SELECT id INTO dbo.CopyOfT FROM dbo.T', ['read dbo.T']],
  ['EXECUTE OPENDATASOURCE', []],
  ['SELECT * FROM dbo.T PIVOT (dbo.Total(v) FOR k IN ([x])) p', ['call dbo.Total','read dbo.T']],
  ['SELECT * FROM (SELECT a, id FROM dbo.T) t PIVOT (MAX(a) FOR id)', ['read dbo.T']],
  ['SELECT * FROM (SELECT a FROM dbo.T) d(x', ['read dbo.T']],
  ["SELECT * FROM OPENJSON(@x) WITH (id int", []],
  ["SELECT * FROM STRING_SPLIT(@s)", []],
  ['UPDATE dbo.T SET id=2 FROM dbo.T a JOIN dbo.T b ON a.id=b.id', ['read dbo.T','read dbo.T']],
  ['WITH q AS (SELECT 2, a FROM dbo.T) UPDATE q SET a=1', ['read dbo.T', 'write dbo.T']],
  ['WITH q AS (SELECT unknown_alias.* FROM dbo.S) UPDATE q SET id=1', ['read dbo.S']],
] satisfies [string,string[]][])('keeps only established roles in %s', (sql, expected) => {
  const reading = readSql(sql,false,catalog);
  expect(reading.names.map(n=>n.use+' '+n.parts.join('.')).sort()).toEqual(expected);
});

it('retains the file in a partial rowset copied from a larger SQL statement', () => {
  expect(readSql("OPENROWSET(BULK 'lake/data.csv', FORMAT='CSV') AS r",false).files.map(f=>f.url)).toEqual(['lake/data.csv']);
});
