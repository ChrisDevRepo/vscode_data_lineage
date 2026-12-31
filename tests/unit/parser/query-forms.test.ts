import { describe, expect, it } from 'vitest';

import { readSql } from '../../../src/engine/shared/sqlReader';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';

/*
 * Every form of a query in every place where a query can stand, with a statement behind it:
 * the links depend on the tables, never on the form. A new form or place is one more line.
 * A query can start with FROM in Fabric:
 * https://learn.microsoft.com/sql/t-sql/queries/from-select-transact-sql?view=fabric
 */
const A = 'a>p', B = 'b>p';
const FORMS: Readonly<Record<string, string>> = {
  'SELECT a FROM dbo.A': A,
  'FROM dbo.A SELECT a': A,
  'FROM dbo.A': A,
  'FROM dbo.A WHERE a = 1': A,
  'FROM dbo.A SELECT a, COUNT(*) c GROUP BY a': A,
  'FROM dbo.A x JOIN dbo.B y ON x.a IS NOT DISTINCT FROM y.a SELECT x.a': `${A}, ${B}`,
  'FROM dbo.A SELECT a WHERE a IN (FROM dbo.B SELECT b)': `${A}, ${B}`,
  'SELECT a FROM dbo.A UNION ALL SELECT a FROM dbo.B': `${A}, ${B}`,
  'SELECT a FROM dbo.A EXCEPT FROM dbo.B SELECT a': `${A}, ${B}`,
  'FROM dbo.A SELECT a INTERSECT SELECT a FROM dbo.B': `${A}, ${B}`,
  'FROM dbo.A SELECT a UNION ALL FROM dbo.B SELECT a': `${A}, ${B}`,
  'FROM dbo.A UNION FROM dbo.B': `${A}, ${B}`,
  '(SELECT a FROM dbo.A)': A,
  '((FROM dbo.A SELECT a))': A,
  '(FROM dbo.A) UNION ALL (SELECT a FROM dbo.B)': `${A}, ${B}`,
  'SELECT a FROM (FROM dbo.A SELECT a) d': A,
  "SELECT a FROM dbo.A FOR SYSTEM_TIME FROM '2020' TO '2021'": A,
};
const WITH_FORMS: Readonly<Record<string, string>> = {
  'WITH c AS (SELECT a FROM dbo.A) SELECT a FROM c': A,
  'WITH c AS (SELECT a FROM dbo.A) FROM c SELECT a': A,
  'WITH c AS (SELECT a FROM dbo.A) FROM c': A,
  'WITH c AS (FROM dbo.A SELECT a), d AS (FROM c) FROM d JOIN dbo.B y ON 1 = 1 SELECT a': `${A}, ${B}`,
  'WITH c AS (SELECT a FROM dbo.A) FROM c UNION ALL FROM dbo.B': `${A}, ${B}`,
  'WITH c AS (SELECT a FROM dbo.A) (SELECT a FROM c) UNION ALL (FROM dbo.B)': `${A}, ${B}`,
};
const ALL_FORMS = { ...FORMS, ...WITH_FORMS };
const T = 'p>t';
/** `?` is the query. */
const STATEMENTS: [place: string, links: string, forms: Readonly<Record<string, string>>][] = [
  ['?', '', ALL_FORMS],
  ['IF @a = 1 ?', '', ALL_FORMS],
  ['BEGIN ? END', '', ALL_FORMS],
  ['DECLARE c CURSOR LOCAL FOR ?', '', ALL_FORMS],
  ['INSERT INTO dbo.T ?', T, FORMS],
  ['INSERT INTO dbo.T WITH (TABLOCK) (a) ?', T, FORMS],
  ['INSERT INTO dbo.T (a) OUTPUT inserted.a INTO #log (a) ?', T, FORMS],
  ['CREATE TABLE #t AS ?', '', ALL_FORMS],
  ['CREATE TABLE dbo.T AS ?', T, ALL_FORMS],
  ['CREATE TABLE dbo.T (a) WITH (HEAP, DISTRIBUTION = HASH(a)) AS ?', T, ALL_FORMS],
  ["CREATE EXTERNAL TABLE dbo.T WITH (LOCATION = '/x', DATA_SOURCE = d, FILE_FORMAT = f) AS ?", T, ALL_FORMS],
];
const PARENTHESES: typeof STATEMENTS = [
  ['IF EXISTS (?) PRINT 1', '', FORMS],
  ['SET @a = (?)', '', FORMS],
  ['SELECT TOP ((?)) 1 AS a', '', FORMS],
  ['SELECT CASE WHEN EXISTS (?) THEN 1 ELSE 0 END', '', FORMS],
  ['UPDATE dbo.T SET a = 1 WHERE NOT EXISTS (?)', T, FORMS],
  ['SELECT 1 FROM (?) d', '', ALL_FORMS],
  ['SELECT 1 FROM dbo.B b CROSS APPLY (?) d', B, ALL_FORMS],
  ['WITH k AS (?) INSERT INTO dbo.T SELECT a FROM k', T, ALL_FORMS],
  ['MERGE dbo.T t USING (?) s ON t.a = s.a WHEN NOT MATCHED THEN INSERT (a) VALUES (s.a);', T, ALL_FORMS],
];
const BEHIND: [sql: string, links: string][] = [
  ['', ''], [' INSERT INTO dbo.L SELECT 1', 'p>l'], [' UPDATE dbo.L SET a = 1', 'p>l'], [' SELECT c FROM dbo.C', 'c>p'],
  [' FROM dbo.C SELECT c', 'c>p'], ['; FROM dbo.C', 'c>p'], [' DROP TABLE #x', ''], [' CREATE TABLE dbo.L AS FROM dbo.C', 'c>p, p>l'],
];
const list = (...links: string[]) => expected([...new Set(links.flatMap(l => l.split(', ')).filter(Boolean))].join(', '));

describe.each(LOADS)('a query keeps its links (%s)', path => {
  it.each([...STATEMENTS, ...PARENTHESES])('%s', async (place, links, forms) => {
    const cases = Object.entries(forms).flatMap(([form, reads]) => (place.startsWith('BEGIN') || place.includes('(?)') ? BEHIND.slice(0, 2) : BEHIND)
      .map(([behind, more]) => ({ sql: place.replace('?', () => form) + behind, result: list(reads, links, more) })));
    for (const { sql, result } of cases) {
      const model = await load(path, { database: 'Own', objects: [
        ...tables('dbo.A dbo.B dbo.C dbo.T dbo.L'), { name: 'dbo.p', type: 'procedure', sql }] });
      expect(lineageOf(model), sql).toEqual(result);
    }
  });
});

it('starts the next statement at a parenthesis behind an alias, so the CTE before it ends', () =>
  expect(readSql('WITH T AS (SELECT 1 AS a) SELECT (SELECT MAX(a) FROM T) AS x (SELECT a FROM T)', false).names).toEqual([{ use: 'read', parts: ['T'] }]));
