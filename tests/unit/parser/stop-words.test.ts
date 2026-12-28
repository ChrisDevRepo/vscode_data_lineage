import { describe, expect, it } from 'vitest';

import { expected, lineageOf, load, tables } from '../helpers/loadPaths';

// T-SQL needs no semicolon: the next start word alone ends the table list before it.
const BEFORE: [string, string][] = [
  ['SELECT a FROM stg.S', 'stg.s>p'],
  ['SELECT 1 FROM stg.S a JOIN stg.R b ON a.a = b.a', 'stg.r>p, stg.s>p'],
  ['SELECT 1 FROM stg.S, stg.R', 'stg.r>p, stg.s>p'],
  ['SELECT a FROM stg.S WHERE a = 1', 'stg.s>p'],
  ['INSERT INTO stg.T SELECT a FROM stg.S', 'p>stg.t, stg.s>p'],
  ['UPDATE stg.T SET a = 1', 'p>stg.t'],
  ['DELETE stg.T', 'p>stg.t:delete'],
  ['TRUNCATE TABLE stg.T', 'p>stg.t:truncate'],
  ['EXEC stg.q', 'p>stg.q:exec'],
];
const NO_DATA = [
  'DROP TABLE stg.X', 'DROP TABLE IF EXISTS stg.X, stg.Y', 'DROP INDEX ix ON stg.X', 'CREATE INDEX ix ON stg.X (a)',
  'CREATE TABLE stg.X (a int DEFAULT stg.f())', 'CREATE STATISTICS st ON stg.X (a)', 'UPDATE STATISTICS stg.X',
  'ALTER TABLE stg.X ADD b int', 'ALTER TABLE stg.X SWITCH TO stg.Y', 'ALTER INDEX ALL ON stg.X REBUILD',
  'ADD SENSITIVITY CLASSIFICATION TO stg.X.a, stg.Y.a WITH (LABEL = \'x\')', 'ADD SIGNATURE TO stg.X BY CERTIFICATE c',
  'GRANT SELECT, UPDATE ON stg.X TO u', 'DENY SELECT ON stg.X TO u', 'REVOKE SELECT ON stg.X FROM u', 'SET NOCOUNT ON',
  'SET IDENTITY_INSERT stg.X ON', 'DECLARE @i int', 'PRINT \'x\'', 'RETURN', 'IF 1 = 1 PRINT \'x\'', 'WHILE 1 = 0 BREAK',
  'BEGIN TRANSACTION', 'COMMIT', 'ROLLBACK', 'SAVE TRANSACTION t', 'CHECKPOINT', 'WAITFOR DELAY \'0\'', 'RAISERROR(\'x\', 1, 1)',
  'DBCC CHECKTABLE(\'stg.X\')', 'OPEN cur', 'CLOSE cur', 'DEALLOCATE cur', 'FETCH NEXT FROM cur INTO @i', 'GOTO l', 'KILL 55',
  'USE Own', 'RECONFIGURE', 'REVERT', 'BACKUP DATABASE d TO DISK = \'x\'', 'RESTORE DATABASE d FROM DISK = \'x\'',
];
const BEHIND: [string, string][] = [
  ...NO_DATA.map((sql): [string, string] => [sql, '']),
  ['SELECT a FROM stg.X', 'stg.x>p'],
  ['WITH c AS (SELECT a FROM stg.X) SELECT a FROM c', 'stg.x>p'],
  ['INSERT stg.X DEFAULT VALUES', 'p>stg.x'],
  ['UPDATE stg.X SET a = 1', 'p>stg.x'],
  ['DELETE stg.X', 'p>stg.x:delete'],
  ['TRUNCATE TABLE stg.X', 'p>stg.x:truncate'],
  ['EXEC stg.q2', 'p>stg.q2:exec'],
  ['MERGE stg.X t USING stg.Y s ON 1 = 1 WHEN MATCHED THEN DELETE;', 'p>stg.x, stg.y>p'],
];
const OBJECTS = [
  ...tables('stg.S stg.R stg.T stg.X stg.Y'), { name: 'stg.f', type: 'function' as const },
  ...['stg.q', 'stg.q2'].map(name => ({ name, type: 'procedure' as const, sql: 'SELECT 1' })),
];

describe('every kind of statement ends the one before it', () => {
  it.each(BEFORE)('%s', async (before, links) => {
    for (const [behind, more] of BEHIND) {
      const sql = `${before} ${behind}`;
      const model = await load('model', { database: 'Own', objects: [...OBJECTS, { name: 'dbo.p', type: 'procedure', sql }] });
      expect({ sql, links: lineageOf(model) }).toEqual({ sql, links: expected([links, more].filter(Boolean).join(', ')) });
    }
  });
});

it.each(['TABLE', 'VIEW', 'FUNCTION'])('DROP %s IF EXISTS does not read the reported DDL target', async kind => {
  const name = 'stg.DdlTarget';
  const sql = `DROP ${kind} IF EXISTS ${name} IF EXISTS (SELECT 1 FROM stg.S) SELECT a FROM stg.R`;
  const type = kind === 'VIEW' ? 'view' : kind === 'FUNCTION' ? 'function' : 'table';
  const model = await load('model', { objects: [...OBJECTS, { name, type }, { name: 'dbo.p', type: 'procedure', sql }],
    listed: [['dbo.p', name], ['dbo.p', 'stg.S'], ['dbo.p', 'stg.R']] });
  expect(lineageOf(model)).toEqual(expected('stg.r>p, stg.s>p'));
});
