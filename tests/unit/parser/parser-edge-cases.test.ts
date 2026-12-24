/**
 * Comprehensive syntactic edge-case tests for the SQL body parser.
 *
 * @remarks
 * Every case is its own test. These are independent claims about T-SQL — that a string
 * containing `--` is not a comment, that a CTE name is not a table, that a CLR method call
 * is not a cross-database reference — and one failing must not conceal the rest.
 *
 * Uniform cases go through the `CASES` tables below; a case needing a bespoke assertion
 * gets its own `it`.
 */

import { describe, expect, it } from 'vitest';
import { extractExternalRefs, parseSqlBody } from '../../../src/engine/sqlBodyParser';
import { PARSE_RULES, hasName } from '../helpers/testUtils';

/** Exact match including schema, ignoring brackets and case. */
function hasExact(list: string[], name: string): boolean {
  const lower = name.toLowerCase();
  return list.some(entry => entry.replace(/\[|\]/g, '').toLowerCase() === lower);
}

const mentions = (list: string[], needle: string) =>
  list.some(entry => entry.toLowerCase().includes(needle.toLowerCase()));

/**
 * One parser expectation.
 *
 * @remarks
 * `no*` fields are case-insensitive substring checks, which is how the original
 * negatives were written: a false positive shows up as the fragment appearing anywhere
 * in the captured name.
 */
type ParseCase = {
  name: string;
  sql: string;
  /** Matched on the last name part (see `hasName`). */
  sources?: string[];
  /** Matched on the full `schema.object`. */
  exactSources?: string[];
  noSources?: string[];
  targets?: string[];
  noTargets?: string[];
  exec?: string[];
  noExec?: string[];
  /** Compared verbatim against the lower-cased cross-database arrays. */
  crossDbSources?: string[];
  crossDbTargets?: string[];
  sourceCount?: number;
};

function check(testCase: ParseCase): void {
  const result = parseSqlBody(PARSE_RULES, testCase.sql);

  for (const name of testCase.sources ?? []) {
    expect(hasName(result.sources, name), `source ${name}`).toBe(true);
  }
  for (const name of testCase.exactSources ?? []) {
    expect(hasExact(result.sources, name), `exact source ${name}`).toBe(true);
  }
  for (const name of testCase.noSources ?? []) {
    expect(mentions(result.sources, name), `${name} must not be a source`).toBe(false);
  }
  for (const name of testCase.targets ?? []) {
    expect(hasName(result.targets, name), `target ${name}`).toBe(true);
  }
  for (const name of testCase.noTargets ?? []) {
    expect(mentions(result.targets, name), `${name} must not be a target`).toBe(false);
  }
  for (const name of testCase.exec ?? []) {
    expect(hasName(result.execCalls, name), `exec ${name}`).toBe(true);
  }
  for (const name of testCase.noExec ?? []) {
    expect(mentions(result.execCalls, name), `${name} must not be an exec call`).toBe(false);
  }
  for (const name of testCase.crossDbSources ?? []) {
    expect(result.crossDbSources.map(entry => entry.toLowerCase())).toContain(name);
  }
  for (const name of testCase.crossDbTargets ?? []) {
    expect(result.crossDbTargets.map(entry => entry.toLowerCase())).toContain(name);
  }
  if (testCase.sourceCount !== undefined) {
    expect(result.sources, 'source count').toHaveLength(testCase.sourceCount);
  }
}

const table = (cases: ParseCase[]) => it.each(cases)('$name', check);

describe('preprocessing — comments and strings', () => {
  table([
    {
      name: 'a string containing -- is not treated as a comment',
      sql: `SELECT * FROM [dbo].[T1] WHERE x = '-- not a comment' AND y = 1`,
      sources: ['T1'],
    },
    {
      name: 'a string containing /* */ is not treated as a comment',
      sql: `SELECT * FROM [dbo].[T1] WHERE x = '/* not a comment */' AND y = 1`,
      sources: ['T1'],
    },
    {
      name: 'a table named inside a block comment is not extracted',
      sql: `SELECT /* FROM [dbo].[Fake] */ * FROM [dbo].[Real]`,
      sources: ['Real'],
      noSources: ['Fake'],
    },
    {
      name: 'a table named after a trailing line comment is not extracted',
      sql: `SELECT * FROM [dbo].[T1] -- FROM [dbo].[Fake]`,
      sources: ['T1'],
      noSources: ['Fake'],
    },
    {
      name: 'a table named inside an N-prefixed string is not extracted',
      sql: `SELECT * FROM [dbo].[Real] WHERE Name = N'FROM [dbo].[Fake]' AND x = 1`,
      sources: ['Real'],
      noSources: ['Fake'],
    },
    {
      name: 'an empty string literal does not break extraction',
      sql: `SELECT * FROM [dbo].[T1] WHERE x = '' AND y = 1`,
      sources: ['T1'],
    },
    {
      name: 'a doubled quote inside a string does not break extraction',
      sql: `SELECT * FROM [dbo].[T1] WHERE x = 'it''s' AND y = 1`,
      sources: ['T1'],
    },
    {
      name: 'several string literals do not break extraction',
      sql: `SELECT * FROM [dbo].[T1] WHERE x = 'a' AND y = 'b' AND z = 1`,
      sources: ['T1'],
    },
  ]);
});

describe('preprocessing — bracketed identifiers', () => {
  table([
    { name: 'a bracketed name containing a dash', sql: 'SELECT * FROM [dbo].[my-table]', exactSources: ['dbo.my-table'] },
    { name: 'a bracketed name containing a space', sql: 'SELECT * FROM [dbo].[my table]', exactSources: ['dbo.my table'] },
    { name: 'a bracketed name containing --', sql: 'SELECT * FROM [dbo].[my--table]', exactSources: ['dbo.my--table'] },
    { name: 'a bracketed name containing /*', sql: 'SELECT * FROM [dbo].[my/*table]', exactSources: ['dbo.my/*table'] },
  ]);
});

describe('preprocessing — nested block comments', () => {
  table([
    {
      name: 'a non-nested block comment is removed',
      sql: 'SELECT * FROM /* this is a comment */ [dbo].[Orders]',
      sources: ['Orders'],
    },
    {
      name: 'a nested block comment leaves no trailing text behind',
      sql: 'SELECT * FROM [dbo].[Orders] /* outer /* inner */ still here */ WHERE 1=1',
      sources: ['Orders'],
      noSources: ['still'],
    },
    {
      name: 'a block comment nested three deep is removed whole',
      sql: '/* depth /* two /* three */ two */ one */ INSERT INTO [dbo].[T] SELECT * FROM [dbo].[S]',
      targets: ['T'],
      sources: ['S'],
    },
  ]);
});

describe('source extraction', () => {
  table([
    { name: 'FROM with a bracketed two-part name', sql: 'SELECT * FROM [dbo].[Orders]', exactSources: ['dbo.Orders'] },
    { name: 'FROM with a non-dbo schema', sql: 'SELECT * FROM [Sales].[Orders]', exactSources: ['Sales.Orders'] },
    { name: 'FROM with a bare, unbracketed name', sql: 'SELECT * FROM dbo.Orders', exactSources: ['dbo.Orders'] },
    {
      name: 'INNER JOIN captures both sides',
      sql: 'SELECT * FROM [dbo].[A] INNER JOIN [dbo].[B] ON A.id = B.id',
      sources: ['A', 'B'],
    },
    {
      name: 'LEFT OUTER JOIN captures both sides',
      sql: 'SELECT * FROM [dbo].[A] LEFT OUTER JOIN [dbo].[B] ON 1=1',
      sources: ['A', 'B'],
    },
    {
      name: 'FULL OUTER JOIN captures both sides',
      sql: 'SELECT * FROM [dbo].[A] FULL OUTER JOIN [dbo].[B] ON 1=1',
      sources: ['A', 'B'],
    },
    {
      name: 'RIGHT JOIN captures the joined table',
      sql: 'SELECT * FROM [dbo].[A] RIGHT JOIN [dbo].[B] ON 1=1',
      sources: ['B'],
    },
    { name: 'CROSS JOIN captures both sides', sql: 'SELECT * FROM [dbo].[A] CROSS JOIN [dbo].[B]', sources: ['A', 'B'] },
    {
      name: 'a chain of JOINs captures every table',
      sql: 'SELECT * FROM [dbo].[A] JOIN [dbo].[B] ON 1=1 JOIN [dbo].[C] ON 1=1',
      sources: ['A', 'B', 'C'],
    },
    {
      name: 'CROSS APPLY captures the table and the applied function',
      sql: 'SELECT * FROM [dbo].[A] CROSS APPLY [dbo].[Func](A.id)',
      sources: ['A', 'Func'],
    },
    {
      name: 'OUTER APPLY captures the table and the applied function',
      sql: 'SELECT * FROM [dbo].[A] OUTER APPLY [dbo].[TVF](A.id)',
      sources: ['A', 'TVF'],
    },
    {
      name: 'MERGE USING captures the source side',
      sql: 'MERGE [dbo].[Target] USING [dbo].[Source] ON 1=1 WHEN MATCHED THEN DELETE;',
      sources: ['Source'],
    },
    {
      name: 'FROM separated by newlines',
      sql: 'SELECT *\n  FROM\n    [dbo].[Orders]',
      sources: ['Orders'],
    },
    {
      name: 'a mixed bracketed and bare name',
      sql: 'SELECT * FROM [dbo].Orders',
      sources: ['Orders'],
    },
    {
      name: 'a bracketed name that is a SQL keyword is still a table',
      sql: 'SELECT * FROM [dbo].[select]',
      exactSources: ['dbo.select'],
    },
    {
      name: 'a double-quoted identifier normalizes to bracket form',
      sql: 'SELECT * FROM "dbo"."Orders"',
      exactSources: ['dbo.Orders'],
    },
  ]);
});

describe('target extraction', () => {
  table([
    {
      name: 'INSERT INTO captures the target and the SELECT source',
      sql: 'INSERT INTO [dbo].[Target](col1) SELECT * FROM [dbo].[Source]',
      targets: ['Target'], sources: ['Source'],
    },
    {
      name: 'INSERT without INTO captures the target',
      sql: 'INSERT [dbo].[Target] SELECT * FROM [dbo].[Source]',
      targets: ['Target'], sources: ['Source'],
    },
    { name: 'UPDATE captures the target', sql: 'UPDATE [dbo].[Target] SET col = 1', targets: ['Target'] },
    {
      name: 'UPDATE ... FROM captures the target and the source',
      sql: 'UPDATE [dbo].[Target] SET col = s.val FROM [dbo].[Source] s',
      targets: ['Target'], sources: ['Source'],
    },
    {
      name: 'MERGE INTO captures the target and the USING source',
      sql: 'MERGE INTO [dbo].[Target] USING [dbo].[Source] ON 1=1 WHEN NOT MATCHED THEN INSERT(col) VALUES(1);',
      targets: ['Target'], sources: ['Source'],
    },
    {
      name: 'CTAS captures the new table as a target',
      sql: 'CREATE TABLE [dbo].[NewTable] AS SELECT * FROM [dbo].[Source]',
      targets: ['NewTable'], sources: ['Source'],
    },
    {
      name: 'SELECT INTO captures the new table as a target',
      sql: 'SELECT * INTO [dbo].[NewTable] FROM [dbo].[Source]',
      targets: ['NewTable'], sources: ['Source'],
    },
    {
      name: 'INSERT INTO with a column list keeps the UDF a source, not a target',
      sql: 'INSERT INTO [dbo].[T1](col1, col2) VALUES(1, dbo.udfCalc(x))',
      targets: ['T1'], exactSources: ['dbo.udfCalc'],
    },
    {
      name: 'COPY INTO captures the target',
      sql: `COPY INTO [staging].[RawData] FROM 'https://storage.blob.core.windows.net/container/file.parquet'`,
      targets: ['RawData'],
    },
    {
      name: 'COPY INTO with a WITH clause captures the target',
      sql: `COPY INTO [dbo].[FactSales]
        FROM 'abfss://container@account.dfs.core.windows.net/data/*.csv'
        WITH (FILE_TYPE = 'CSV', FIRSTROW = 2)`,
      targets: ['FactSales'],
    },
    {
      name: 'BULK INSERT captures the target',
      sql: `BULK INSERT [dbo].[ImportData] FROM '\\\\server\\share\\data.csv'`,
      targets: ['ImportData'],
    },
    {
      name: 'BULK INSERT with options captures the target',
      sql: `BULK INSERT [staging].[RawImport]
        FROM 'C:\\data\\export.csv'
        WITH (FIELDTERMINATOR = ',', ROWTERMINATOR = '\\n', FIRSTROW = 2)`,
      targets: ['RawImport'],
    },
    {
      name: 'INSERT separated by tabs captures both sides',
      sql: 'INSERT\tINTO\t[dbo].[Target]\tSELECT * FROM\t[dbo].[Source]',
      targets: ['Target'], sources: ['Source'],
    },
    {
      name: 'a table written and read in one UPDATE is both target and source',
      sql: 'UPDATE [dbo].[T1] SET col = s.val FROM [dbo].[T1] s WHERE s.id > 0',
      targets: ['T1'], sources: ['T1'],
    },
    {
      name: 'UPDATE through an alias resolves to the aliased table, which is also a source',
      sql: 'UPDATE t SET t.col = s.val FROM [dbo].[Target] t INNER JOIN [dbo].[Source] s ON t.id = s.id',
      targets: ['Target'], sources: ['Target', 'Source'],
    },
    {
      name: 'several statements in one body each contribute their own dependency',
      sql: `
        INSERT INTO [dbo].[A] SELECT * FROM [dbo].[B]
        UPDATE [dbo].[C] SET x = 1
        EXEC [dbo].[D]
      `,
      targets: ['A', 'C'], sources: ['B'], exec: ['D'],
    },
  ]);

  it('does not treat a column list as a UDF call that reads the target', () => {
    const result = parseSqlBody(PARSE_RULES, `INSERT INTO [dbo].[Audit](msg, ts) VALUES('test', GETDATE())`);
    expect(hasName(result.targets, 'Audit')).toBe(true);
    expect(hasExact(result.sources, 'dbo.Audit')).toBe(false);
  });

  it('does not report the target of a column-list INSERT as a source', () => {
    const result = parseSqlBody(PARSE_RULES, 'INSERT [staging].[Orders](id, amount) SELECT id, amt FROM [dbo].[Raw]');
    expect(hasName(result.targets, 'Orders')).toBe(true);
    expect(hasExact(result.sources, 'staging.Orders')).toBe(false);
    expect(hasName(result.sources, 'Raw')).toBe(true);
  });

  it('does not make DELETE FROM a target — it removes rows, writing no column data', () => {
    const result = parseSqlBody(PARSE_RULES, 'DELETE FROM [dbo].[Target] WHERE Id = 1');
    expect(hasName(result.targets, 'Target')).toBe(false);
    expect(hasName(result.sources, 'Target')).toBe(true);
  });
});

describe('procedure calls', () => {
  table([
    { name: 'EXEC with a bracketed name', sql: 'EXEC [dbo].[MyProc]', exec: ['MyProc'] },
    { name: 'EXECUTE spelled in full', sql: 'EXECUTE [dbo].[MyProc]', exec: ['MyProc'] },
    { name: 'EXEC with parameters', sql: `EXEC [dbo].[MyProc] @p1 = 1, @p2 = 'abc'`, exec: ['MyProc'] },
    { name: 'EXEC assigning a return value', sql: 'EXEC @result = [dbo].[MyProc] @p1 = 1', exec: ['MyProc'] },
    { name: 'EXEC assigning a return value without spaces', sql: 'EXEC @result=[dbo].[CalcTotal] @input=5', exec: ['CalcTotal'] },
    { name: 'EXEC with a bare name', sql: 'EXEC dbo.MyProc', exec: ['MyProc'] },
    { name: 'two EXEC statements', sql: 'EXEC [dbo].[P1]\nEXEC [dbo].[P2]', exec: ['P1', 'P2'] },
    {
      name: 'an EXEC after a string containing -- is still found',
      sql: `
        SET @msg = ' <--- Start ETL --->'
        EXEC [dbo].[LogStart]
        INSERT INTO [dbo].[Target] SELECT * FROM [dbo].[Source]
        EXEC [dbo].[LogEnd]
      `,
      exec: ['LogStart', 'LogEnd'], targets: ['Target'], sources: ['Source'],
    },
  ]);

  it('preserves a dot inside a bracketed procedure name as part of the identifier', () => {
    expect(parseSqlBody(PARSE_RULES, 'EXEC [dbo].[spLoad_Case4.5]').execCalls
      .map(entry => entry.toLowerCase())).toContain('[dbo].[spload_case4.5]');
  });

  it('preserves a dot inside a bracketed table name as part of the identifier', () => {
    expect(parseSqlBody(PARSE_RULES, 'SELECT * FROM [staging].[view.name]').sources
      .map(entry => entry.toLowerCase())).toContain('[staging].[view.name]');
  });
});

describe('UDF extraction', () => {
  table([
    {
      name: 'an inline scalar UDF is captured as a source',
      sql: 'SELECT dbo.udfDivide(x, y) FROM [dbo].[T1]',
      sources: ['T1'], exactSources: ['dbo.udfDivide'],
    },
    {
      name: 'two UDFs in one SELECT are both captured',
      sql: 'SELECT dbo.udfA(1), dbo.udfB(2) FROM [dbo].[T1]',
      sources: ['T1'], exactSources: ['dbo.udfA', 'dbo.udfB'],
    },
    {
      name: 'a bracketed UDF name is captured',
      sql: 'SELECT [dbo].[udfCalc](x) FROM [dbo].[T1]',
      sources: ['T1'], exactSources: ['dbo.udfCalc'],
    },
    {
      name: 'a UDF in an INSERT ... SELECT is a source, never the target',
      sql: 'INSERT INTO [dbo].[Target](col) SELECT dbo.udfCalc(x) FROM [dbo].[Source]',
      targets: ['Target'], sources: ['Source'], exactSources: ['dbo.udfCalc'], noTargets: ['udfcalc'],
    },
    {
      name: 'a single-part built-in such as GETDATE() is not a dependency',
      sql: 'SELECT GETDATE()',
      sourceCount: 0,
    },
    {
      name: 'a single-part built-in alongside a real table leaves only the table',
      sql: 'SELECT ISNULL(x, 0) FROM [dbo].[T1]',
      sources: ['T1'], sourceCount: 1,
    },
  ]);
});

describe('CTE exclusion', () => {
  table([
    {
      name: 'a CTE name is not a source, but the tables inside and outside it are',
      sql: 'WITH MyCTE AS (SELECT * FROM [dbo].[T1]) SELECT * FROM MyCTE JOIN [dbo].[T2] ON 1=1',
      sources: ['T1', 'T2'], noSources: ['mycte'],
    },
    {
      name: 'an UPDATE through a CTE resolves to the base table, not the CTE name',
      sql: 'WITH Alias AS (SELECT * FROM [dbo].[Orders]) UPDATE Alias SET Amount = 0',
      targets: ['Orders'], sources: ['Orders'], noTargets: ['alias'],
    },
    {
      name: 'an UPDATE through a CTE with a WHERE clause resolves to the base table',
      sql: 'WITH Upd AS (SELECT Id, Val FROM [sales].[Prices]) UPDATE Upd SET Val = Val * 2 WHERE Id > 0',
      targets: ['Prices'], noTargets: ['upd'],
    },
    {
      name: 'an UPDATE aliasing a CTE in its FROM clause resolves to the base table',
      sql: `
        WITH cte_Result AS (SELECT * FROM [staging].[OrderWorker])
        UPDATE w SET w.Col = 1 FROM cte_Result w
      `,
      targets: ['OrderWorker'], sources: ['OrderWorker'], noTargets: ['cte_result'],
    },
    {
      name: 'an UPDATE through a chain of CTEs resolves to the original table',
      sql: `
        WITH BaseOrders AS (SELECT * FROM [dbo].[SalesOrder] WHERE Status = 'PENDING'),
        OrdersWithLimit AS (SELECT * FROM BaseOrders WHERE TotalAmount > 100)
        UPDATE OrdersWithLimit SET Status = 'APPROVED'
      `,
      targets: ['SalesOrder'], sources: ['SalesOrder'],
    },
    {
      name: 'an UPDATE aliasing a chained CTE resolves to the original table',
      sql: `
        WITH cte_Base AS (SELECT * FROM [warehouse].[Inventory]),
        cte_Filtered AS (SELECT * FROM cte_Base WHERE Qty > 0)
        UPDATE inv SET inv.Qty = 0 FROM cte_Filtered inv
      `,
      targets: ['Inventory'], sources: ['Inventory'],
    },
  ]);

  const JOINED = 'SELECT o.Amount, o.Qty AS Units, c.Name FROM dbo.Orders o JOIN dbo.Customer AS c ON c.Id = o.CustId';
  it.each([
    ['a joining CTE, alias-qualified column', `WITH x AS (${JOINED}) UPDATE x SET x.Amount = 0`, 'orders'],
    ['a joining CTE through a FROM alias', `WITH x AS (${JOINED}) UPDATE t SET t.Name = '' FROM x AS t`, 'customer'],
    ['a CTE that uses APPLY', 'WITH x AS (SELECT o.Id, l.Qty FROM dbo.Orders o CROSS APPLY (SELECT TOP 1 * FROM dbo.Line WHERE OrderId = o.Id) l) UPDATE x SET Qty = 0', 'line'],
    ['an alias of a joining APPLY', 'UPDATE a SET a.Qty = 0 FROM dbo.Orders o CROSS APPLY (SELECT l.Qty, p.Name FROM dbo.Line l JOIN dbo.Product p ON p.Id = l.ProductId WHERE l.OrderId = o.Id) a', 'line'],
    ['an APPLY alias repeated inside a subquery', 'UPDATE a SET a.q=0 FROM dbo.O o CROSS APPLY (SELECT l.q,p.n FROM dbo.L l JOIN dbo.P p ON p.id=l.id WHERE EXISTS(SELECT 1 FROM dbo.O o2 CROSS APPLY (SELECT z.q FROM dbo.Z z JOIN dbo.Y y ON 1=1) a)) a', 'l'],
  ])('writes the table of the SET column: %s', (_name, sql, table) => {
    const result = parseSqlBody(PARSE_RULES, sql);
    expect(result.targets).toEqual([`[dbo].[${table}]`]);
    expect(result.mutations.map(m => m.parts.join('.').toLowerCase())).toEqual([`dbo.${table}`]);
  });

  it.each([
    ['an unqualified column of a join', 'WITH x AS (SELECT Amount, c.Name FROM dbo.Orders o JOIN dbo.Customer c ON c.Id = o.CustId) UPDATE x SET Amount = 0'],
    ['SELECT * over a join', 'WITH x AS (SELECT * FROM dbo.Orders o JOIN dbo.Customer c ON c.Id = o.CustId) UPDATE x SET Amount = 0'],
    ['DELETE through a joining CTE (Msg 4405)', `WITH x AS (${JOINED}) DELETE FROM x`],
    ['limit: a column renamed in the CTE', `WITH x AS (${JOINED}) UPDATE x SET Units = 0`],
    ['limit: a CTE column list', 'WITH x (Name, Amount) AS (SELECT o.Amount, c.Name FROM dbo.Orders o JOIN dbo.Customer c ON c.Id = o.CustId) UPDATE x SET Amount = 0'],
    ['limit: a CTE over a joining CTE', `WITH a AS (${JOINED}), b AS (SELECT * FROM a) UPDATE b SET Name = ''`],
    ['limit: MERGE into a joining CTE', `WITH x AS (${JOINED}) MERGE INTO x AS t USING dbo.Src s ON s.Id = t.Amount WHEN MATCHED THEN UPDATE SET t.Amount = s.Id;`],
    ['limit: an APPLY column list', 'UPDATE a SET a.q=0 FROM dbo.O o CROSS APPLY (SELECT l.n,p.q FROM dbo.L l JOIN dbo.P p ON p.id=l.id) AS a(q,n)'],
  ])('writes nothing: %s', (_name, sql) => {
    const result = parseSqlBody(PARSE_RULES, sql);
    expect(result.targets).toEqual([]);
    expect(result.mutations).toEqual([]);
  });

  it('excludes every CTE name when several are declared', () => {
    const result = parseSqlBody(PARSE_RULES, 
      'WITH A AS (SELECT 1), B AS (SELECT 2) SELECT * FROM A JOIN B ON 1=1 JOIN [dbo].[T1] ON 1=1',
    );
    expect(hasName(result.sources, 'T1')).toBe(true);
    expect(result.sources.filter(entry => ['a', 'b'].includes(entry.replace(/\[|\]/g, '').toLowerCase())))
      .toEqual([]);
  });
});

describe('extraction boundaries', () => {
  table([
    { name: 'a temp table is not a dependency', sql: 'SELECT * FROM #TempTable', noSources: ['#'] },
    { name: 'a table variable is not a dependency', sql: 'SELECT * FROM @TableVar', noSources: ['@'], sourceCount: 0 },
    {
      name: 'an unqualified system procedure is not an exec call',
      sql: 'EXEC sp_executesql @sql',
      noExec: ['sp_executesql'],
    },
    {
      name: 'an unqualified system function is not a source',
      sql: 'SELECT * FROM fn_helpcollations',
      noSources: ['fn_helpcollations'],
    },
    {
      name: 'an unqualified table name is rejected — a dependency needs a schema',
      sql: 'SELECT * FROM UnqualifiedTable',
      sourceCount: 0,
    },
    {
      name: 'a temp-table INSERT target is dropped but the real source is kept',
      sql: 'INSERT INTO #TempTable SELECT * FROM [dbo].[Src]',
      noTargets: ['#'], sources: ['Src'],
    },
    {
      name: 'a keyword used as a column name after WHERE is not a source',
      sql: 'SELECT * FROM [dbo].[T1] WHERE set = 1',
      sources: ['T1'], noSources: ['set'],
    },
    {
      name: 'SQL inside an OPENQUERY string literal is not extracted',
      sql: `SELECT * FROM OPENQUERY(LinkedServer, 'SELECT * FROM dbo.Remote')`,
      noSources: ['remote'],
    },
    {
      name: 'SQL inside a dynamic EXEC string is not extracted',
      sql: `EXEC('INSERT INTO dbo.Secret SELECT * FROM dbo.Source')`,
      noTargets: ['Secret'], noSources: ['Source'],
    },
  ]);

  it('does not capture a single-character table alias as a source', () => {
    const result = parseSqlBody(PARSE_RULES, 'SELECT * FROM [dbo].[Orders] o');
    expect(hasExact(result.sources, 'dbo.Orders')).toBe(true);
    expect(result.sources.map(entry => entry.replace(/\[|\]/g, ''))).not.toContain('o');
  });

  it.each([
    ['an empty body', ''],
    ['a whitespace-only body', '   \n\t  '],
  ])('returns no dependencies for %s', (_label, sql) => {
    const result = parseSqlBody(PARSE_RULES, sql);
    expect(result.sources).toEqual([]);
    expect(result.targets).toEqual([]);
    expect(result.execCalls).toEqual([]);
  });
});

describe('a complete procedure body', () => {
  const sql = `
-- This is a comment
INSERT INTO [dbo].[Audit](Msg)
SELECT N'Processing: ' + dbo.udfFormat(x)
FROM [dbo].[Source] s
INNER JOIN [dbo].[Lookup] l ON s.id = l.id
WHERE s.status = 'active -- not inactive'
EXEC [dbo].[LogComplete]
`;

  table([
    {
      name: 'captures both joined sources, the UDF, the insert target and the exec call',
      sql,
      sources: ['Source', 'Lookup'],
      exactSources: ['dbo.udfFormat'],
      targets: ['Audit'],
      exec: ['LogComplete'],
      noSources: ['Audit', 'inactive'],
    },
  ]);
});

describe('cross-database references', () => {
  table([
    {
      name: 'a three-part name is a cross-database source, not a local one',
      sql: 'SELECT * FROM OtherDB.dbo.RemoteTable',
      crossDbSources: ['otherdb.dbo.remotetable'], noSources: ['remotetable'],
    },
    {
      name: 'a three-part bare name routes to the cross-database sources',
      sql: 'SELECT * FROM MyDB.dbo.Orders',
      crossDbSources: ['mydb.dbo.orders'], noSources: ['orders'],
    },
    {
      name: 'a three-part bracketed INSERT target routes to the cross-database targets',
      sql: 'INSERT INTO [MyDB].[staging].[Orders] SELECT 1',
      crossDbTargets: ['mydb.staging.orders'], noTargets: ['orders'],
    },
    {
      name: 'a four-part linked-server name keeps the server',
      sql: 'SELECT * FROM [Server].[DB].[dbo].[Orders]',
      crossDbSources: ['server.db.dbo.orders'], noSources: ['orders'],
    },
    {
      name: 'two cross-database joins are both captured',
      sql: `
        CREATE PROCEDURE [dbo].[spConsolidate] AS
        INSERT INTO dbo.ConsolidatedSales
        SELECT s.*, p.ProductName
        FROM SalesDB.dbo.FactSales s
        INNER JOIN ProductDB.catalog.DimProduct p ON s.ProductKey = p.ProductKey
      `,
      crossDbSources: ['salesdb.dbo.factsales', 'productdb.catalog.dimproduct'],
    },
    {
      name: 'a four-part linked-server reference in a procedure keeps the server name',
      sql: `
        CREATE PROCEDURE [dbo].[spRemoteLoad] AS
        SELECT * FROM LinkedSrv.RemoteDB.dbo.Customers
      `,
      crossDbSources: ['linkedsrv.remotedb.dbo.customers'],
    },
  ]);

  it('does not invent a separate three-part source for a linked server', () => {
    const result = parseSqlBody(PARSE_RULES, `
      CREATE PROCEDURE [dbo].[spRemoteLoad] AS
      SELECT * FROM LinkedSrv.RemoteDB.dbo.Customers
    `);
    expect(result.crossDbSources).toEqual(['linkedsrv.remotedb.dbo.customers']);
  });
});

describe('CLR method calls are not cross-database references', () => {
  table([
    {
      name: 'HierarchyID GetAncestor inside a recursive CTE',
      sql: `
        WITH EMP_cte (EmployeeID, OrganizationNode) AS (
          SELECT e.BusinessEntityID, e.OrganizationNode FROM HumanResources.Employee e
          UNION ALL
          SELECT e.BusinessEntityID, e.OrganizationNode
          FROM HumanResources.Employee e
          INNER JOIN EMP_cte ON EMP_cte.OrganizationNode.GetAncestor(1) = e.OrganizationNode
        )
        SELECT * FROM EMP_cte WHERE EmployeeID = @BusinessEntityID
      `,
      sources: ['Employee'],
    },
    {
      name: 'HierarchyID GetLevel in a SELECT list',
      sql: `
        SELECT e.BusinessEntityID, e.OrganizationNode.GetLevel() AS [Level]
        FROM HumanResources.Employee e
      `,
      sources: ['Employee'],
    },
    {
      name: 'geography STDistance in a SELECT and a WHERE',
      sql: `
        SELECT s.StoreID, s.Location.STDistance(@pt) AS Dist
        FROM Sales.Store s
        WHERE s.Location.STDistance(@pt) < 50000
      `,
      sources: ['Store'],
    },
    {
      name: 'geometry STArea in a SELECT list',
      sql: 'SELECT g.Name, g.SpatialLocation.STArea() AS Area FROM dbo.GeoObjects g',
      sources: ['GeoObjects'],
    },
  ]);

  it.each([
    ['HierarchyID GetAncestor', `
      WITH EMP_cte (EmployeeID, OrganizationNode) AS (
        SELECT e.BusinessEntityID, e.OrganizationNode FROM HumanResources.Employee e
        UNION ALL
        SELECT e.BusinessEntityID, e.OrganizationNode FROM HumanResources.Employee e
        INNER JOIN EMP_cte ON EMP_cte.OrganizationNode.GetAncestor(1) = e.OrganizationNode
      )
      SELECT * FROM EMP_cte`, ['getancestor', 'organizationnode']],
    ['HierarchyID GetLevel',
      'SELECT e.OrganizationNode.GetLevel() AS [Level] FROM HumanResources.Employee e', ['getlevel']],
    ['mixed-bracket GetAncestor',
      'INNER JOIN [EMP_cte] ON [EMP_cte].[OrganizationNode].GetAncestor(1) = e.OrganizationNode', ['getancestor']],
    ['geography STDistance',
      'SELECT s.Location.STDistance(@pt) AS Dist FROM Sales.Store s', ['stdistance', 'location']],
    ['geometry STArea',
      'SELECT g.SpatialLocation.STArea() AS Area FROM dbo.GeoObjects g', ['starea']],
    ['XML nodes() and value()', `
      SELECT x.n.value('text()[1]', 'nvarchar(100)') AS Val
      FROM dbo.XmlTable CROSS APPLY xmlcol.nodes('/root/item') x(n)`, ['value', 'nodes']],
  ])('%s produces no cross-database source', (_label, sql, fragments) => {
    const { crossDbSources } = parseSqlBody(PARSE_RULES, sql);
    for (const fragment of fragments as string[]) {
      expect(mentions(crossDbSources, fragment), `${fragment} must not be a cross-DB source`).toBe(false);
    }
  });

  it('still captures a genuine three-part FROM and JOIN', () => {
    const result = parseSqlBody(PARSE_RULES, `
      SELECT * FROM OtherDB.dbo.RemoteTable t
      INNER JOIN OtherDB.dbo.Lookup l ON t.id = l.id
    `);
    expect(result.crossDbSources.map(entry => entry.toLowerCase()))
      .toEqual(expect.arrayContaining(['otherdb.dbo.remotetable', 'otherdb.dbo.lookup']));
  });

  it('still captures a cross-database table-valued function reached through CROSS APPLY', () => {
    const result = parseSqlBody(PARSE_RULES, `
      SELECT * FROM dbo.FactSales s
      CROSS APPLY OtherDB.dbo.fn_tvf(s.key) t
    `);
    expect(mentions(result.crossDbSources, 'otherdb')).toBe(true);
    expect(mentions(result.crossDbSources, 'fn_tvf')).toBe(true);
  });
});

describe('CETAS', () => {
  table([
    {
      name: 'CREATE EXTERNAL TABLE AS SELECT captures the external target and the source',
      sql: `
        CREATE EXTERNAL TABLE [ext].[SalesExport]
        WITH (LOCATION = '/export/sales/', DATA_SOURCE = ExtDS, FILE_FORMAT = ParquetFF)
        AS SELECT * FROM [dbo].[Sales]
      `,
      exactSources: ['dbo.Sales'], targets: ['SalesExport'],
    },
    {
      name: 'a plain CREATE EXTERNAL TABLE with no AS SELECT is not a target',
      sql: `
        CREATE EXTERNAL TABLE [ext].[RawData] (id INT, name VARCHAR(100))
        WITH (LOCATION = '/raw/', DATA_SOURCE = ExtDS)
      `,
      noTargets: ['rawdata'],
    },
    {
      name: 'a CETAS with a multi-option WITH clause captures both sides',
      sql: `
        CREATE PROCEDURE [dbo].[spExportPartitioned] AS
        CREATE EXTERNAL TABLE [ext].[PartitionedExport]
        WITH (
          LOCATION = '/export/partitioned/',
          DATA_SOURCE = MyLake,
          FILE_FORMAT = ParquetFormat,
          REJECT_TYPE = VALUE,
          REJECT_VALUE = 0
        )
        AS SELECT col1, col2 FROM [dbo].[BigTable]
      `,
      targets: ['PartitionedExport'], sources: ['BigTable'],
    },
    {
      name: 'a CETAS with an aggregate SELECT captures both sides',
      sql: `
        CREATE EXTERNAL TABLE [export].[DailyReport]
        WITH (
          LOCATION = '/reports/daily/',
          DATA_SOURCE = ExternalDataSource,
          FILE_FORMAT = ParquetFileFormat
        )
        AS SELECT
          OrderDate, SUM(Amount) AS TotalAmount
        FROM dbo.FactSales
        GROUP BY OrderDate
      `,
      targets: ['DailyReport'], sources: ['FactSales'],
    },
  ]);
});

describe('extractExternalRefs', () => {
  const REFS: Array<{ name: string; sql: string; count: number; kind?: string }> = [
    {
      name: 'OPENROWSET BULK',
      sql: `
        SELECT * FROM OPENROWSET(BULK 'https://storage.blob.core.windows.net/data/sales.parquet',
        FORMAT = 'PARQUET') AS r
      `,
      count: 1, kind: 'openrowset',
    },
    {
      name: 'COPY INTO ... FROM',
      sql: `
        COPY INTO dbo.TargetTable FROM 'https://storage.blob.core.windows.net/data/input.csv'
        WITH (FILE_TYPE = 'CSV')
      `,
      count: 1, kind: 'copy_from',
    },
    {
      name: 'BULK INSERT ... FROM',
      sql: `
        BULK INSERT dbo.TargetTable FROM 'C:\\Data\\import.csv'
        WITH (FIELDTERMINATOR = ',')
      `,
      count: 1, kind: 'bulk_from',
    },
    {
      name: 'BULK INSERT into a bracketed name with a space',
      sql: `BULK INSERT [dbo].[My Table] FROM 'C:\\Data\\import.csv'`,
      count: 1, kind: 'bulk_from',
    },
    {
      name: 'an OPENROWSET with a wildcard path',
      sql: `
        SELECT r.filepath(1) AS [Year], r.filepath(2) AS [Month], *
        FROM OPENROWSET(
          BULK 'https://myaccount.dfs.core.windows.net/curated/fact_sales/year=*/month=*/*.parquet',
          FORMAT = 'DELTA'
        ) WITH (
          SalesKey INT, OrderDate DATE, Amount DECIMAL(18,2)
        ) AS r
      `,
      count: 1, kind: 'openrowset',
    },
    {
      name: 'COPY INTO carrying a SAS credential',
      sql: `
        COPY INTO dbo.FactSales
        FROM 'https://mydatalake.blob.core.windows.net/staging/sales/*.parquet'
        WITH (
          FILE_TYPE = 'PARQUET',
          CREDENTIAL = (IDENTITY = 'Shared Access Signature', SECRET = 'sv=2020-08-04&ss=b')
        )
      `,
      count: 1, kind: 'copy_from',
    },
    {
      name: 'OPENROWSET inside a view body',
      sql: `
        CREATE VIEW [lake].[vwRawSales] AS
        SELECT * FROM OPENROWSET(
          BULK 'https://adls.dfs.core.windows.net/bronze/sales/*.csv',
          FORMAT = 'CSV', PARSER_VERSION = '2.0',
          HEADER_ROW = TRUE
        ) AS csv_data
      `,
      count: 1, kind: 'openrowset',
    },
    {
      name: 'BULK INSERT from a UNC path',
      sql: `
        BULK INSERT dbo.ImportedData
        FROM '\\\\fileserver\\data\\export_20240101.csv'
        WITH (FIELDTERMINATOR = '|', ROWTERMINATOR = '\\n', FIRSTROW = 2)
      `,
      count: 1, kind: 'bulk_from',
    },
    {
      name: 'the same URL read twice, deduplicated',
      sql: `
        SELECT * FROM OPENROWSET(BULK 'https://lake/data.parquet', FORMAT = 'PARQUET') AS a
        UNION ALL
        SELECT * FROM OPENROWSET(BULK 'https://lake/data.parquet', FORMAT = 'PARQUET') AS b
      `,
      count: 1,
    },
    {
      name: 'two distinct URLs',
      sql: `
        SELECT * FROM OPENROWSET(BULK 'https://lake/a.parquet', FORMAT = 'PARQUET') AS a
        UNION ALL
        SELECT * FROM OPENROWSET(BULK 'https://lake/b.parquet', FORMAT = 'PARQUET') AS b
      `,
      count: 2,
    },
    {
      name: 'ordinary SQL with no external reference',
      sql: 'SELECT * FROM dbo.Orders',
      count: 0,
    },
    {
      name: 'a non-BULK OPENROWSET connection string, which names no file',
      sql: `
        SELECT * FROM OPENROWSET('SQLNCLI', 'Server=remote;Database=Sales;Trusted_Connection=yes;',
          'SELECT * FROM dbo.Orders')
      `,
      count: 0,
    },
  ];

  it.each(REFS)('$name', ({ sql, count, kind }) => {
    const refs = extractExternalRefs(PARSE_RULES, sql);
    expect(refs).toHaveLength(count);
    if (kind) expect(refs[0].kind).toBe(kind);
  });

  it('decodes SQL quotes without splitting a comma inside a file path', () => {
    expect(extractExternalRefs(PARSE_RULES, `COPY INTO dbo.T FROM N'O''Brien'',''s.csv', n'"quoted".csv';
      BULK INSERT dbo.T FROM 'O''Brien.dat';
      SELECT * FROM OPENROWSET(BULK "a""b.parquet", SINGLE_BLOB) AS f`)).toEqual([
      { url: 'a"b.parquet', kind: 'openrowset' },
      { url: "O'Brien','s.csv", kind: 'copy_from' },
      { url: '"quoted".csv', kind: 'copy_from' },
      { url: "O'Brien.dat", kind: 'bulk_from' },
    ]);
  });

  it('captures the URL itself, not merely the fact of a reference', () => {
    const [ref] = extractExternalRefs(PARSE_RULES, `
      SELECT * FROM OPENROWSET(BULK 'https://storage.blob.core.windows.net/data/sales.parquet',
      FORMAT = 'PARQUET') AS r
    `);
    expect(ref.url).toContain('sales.parquet');
  });

  const FABRIC_URLS: Array<{ name: string; sql: string; refs: Array<{ url: string; kind: string }> }> = [
    {
      name: 'external SQL text inside an identifier or a string is data',
      sql: `SELECT [BULK INSERT dbo.Fake FROM 'fake.csv'], 'COPY INTO dbo.Fake FROM "fake.csv"';
            BULK INSERT dbo.Real FROM 'real.csv'`,
      refs: [{ url: 'real.csv', kind: 'bulk_from' }],
    },
    {
      name: 'COPY INTO with the documented column list',
      sql: `COPY INTO dbo.Target (OrderId 1, Amount 3) FROM 'https://lake/a.csv' WITH (FILE_TYPE = 'CSV')`,
      refs: [{ url: 'https://lake/a.csv', kind: 'copy_from' }],
    },
    {
      name: 'COPY INTO with column defaults and a bracketed target holding a space',
      sql: `COPY INTO [Ext Lab].[Target Orders] (OrderId 1, Region DEFAULT 'EU' 2) FROM 'https://lake/a.csv'`,
      refs: [{ url: 'https://lake/a.csv', kind: 'copy_from' }],
    },
    {
      name: 'COPY INTO naming a bracketed target holding a space, without a column list',
      sql: `COPY INTO [Ext Lab].[Target Orders] FROM 'https://lake/a.csv'`,
      refs: [{ url: 'https://lake/a.csv', kind: 'copy_from' }],
    },
    {
      name: 'COPY INTO naming a table through an empty part',
      sql: `COPY INTO wh..Target FROM 'https://lake/a.csv'`,
      refs: [{ url: 'https://lake/a.csv', kind: 'copy_from' }],
    },
    {
      name: 'COPY INTO with several source URLs',
      sql: `COPY INTO dbo.Target FROM 'https://lake/a.csv', 'https://lake/b.csv',\n 'https://lake/c.csv' WITH (FILE_TYPE = 'CSV', FIELDTERMINATOR = ',')`,
      refs: [
        { url: 'https://lake/a.csv', kind: 'copy_from' },
        { url: 'https://lake/b.csv', kind: 'copy_from' },
        { url: 'https://lake/c.csv', kind: 'copy_from' },
      ],
    },
    {
      name: 'COPY INTO whose WITH options hold further string literals',
      sql: `COPY INTO dbo.Target FROM 'https://lake/a.csv' WITH (FILE_TYPE = 'CSV', ERRORFILE = 'https://lake/errors')`,
      refs: [{ url: 'https://lake/a.csv', kind: 'copy_from' }],
    },
    {
      name: 'OPENROWSET with an N-prefixed BULK literal',
      sql: `SELECT * FROM OPENROWSET(BULK N'https://lake/a.parquet', FORMAT = 'PARQUET') AS r`,
      refs: [{ url: 'https://lake/a.parquet', kind: 'openrowset' }],
    },
    {
      name: 'OPENROWSET with a DATA_SOURCE option still names its BULK path',
      sql: `SELECT * FROM OPENROWSET(BULK 'relative/file.csv', DATA_SOURCE = 'MyDS', FORMAT = 'CSV') AS r`,
      refs: [{ url: 'relative/file.csv', kind: 'openrowset' }],
    },
    {
      name: 'COPY INTO with N-prefixed source URLs',
      sql: `COPY INTO dbo.Target FROM N'https://lake/a.csv', N'https://lake/b.csv'`,
      refs: [
        { url: 'https://lake/a.csv', kind: 'copy_from' },
        { url: 'https://lake/b.csv', kind: 'copy_from' },
      ],
    },
    {
      name: 'BULK INSERT from an N-prefixed path',
      sql: `BULK INSERT dbo.Target FROM N'C:\\Data\\import.csv'`,
      refs: [{ url: 'C:\\Data\\import.csv', kind: 'bulk_from' }],
    },
  ];

  it.each(FABRIC_URLS)('$name', ({ sql, refs }) => {
    expect(extractExternalRefs(PARSE_RULES, sql)).toEqual(refs);
  });

  it('finds both an external file and a cross-database reference in one body', () => {
    const body = `
      CREATE PROCEDURE [etl].[spLoadMixed] AS
      INSERT INTO dbo.Staging
      SELECT * FROM OPENROWSET(BULK 'https://lake.dfs.core.windows.net/raw/data.parquet', FORMAT='PARQUET') AS src
      UNION ALL
      SELECT * FROM ArchiveDB.dbo.HistoricalData
    `;
    expect(extractExternalRefs(PARSE_RULES, body)).toHaveLength(1);
    expect(mentions(parseSqlBody(PARSE_RULES, body).crossDbSources, 'archivedb')).toBe(true);
  });
});

describe('PIVOT and UNPIVOT', () => {
  table([
    {
      name: 'PIVOT captures the base table, not the pivot column list',
      sql: `SELECT * FROM dbo.SalesData
        PIVOT (SUM(Amount) FOR Year IN ([2020],[2021],[2022])) AS PivotTable`,
      exactSources: ['dbo.SalesData'],
      noSources: ['2020', '2021', '2022', 'pivottable'],
      sourceCount: 1,
    },
    {
      name: 'UNPIVOT captures the base table, not the pivot column list',
      sql: `SELECT * FROM dbo.SalesWide
        UNPIVOT (Amount FOR Year IN ([Y2020],[Y2021])) AS UnpivotTable`,
      exactSources: ['dbo.SalesWide'],
      noSources: ['y2020', 'y2021', 'unpivottable'],
      sourceCount: 1,
    },
  ]);
});

describe('OPENJSON and OPENXML', () => {
  table([
    {
      name: 'OPENJSON is not captured as a source',
      sql: `SELECT * FROM OPENJSON(@json) WITH (id INT '$.id', name NVARCHAR(50) '$.name')`,
      sourceCount: 0,
    },
    {
      name: 'OPENJSON does not suppress the real INSERT target',
      sql: `INSERT INTO dbo.Target SELECT * FROM OPENJSON(@json) WITH (id INT '$.id')`,
      targets: ['Target'],
      sourceCount: 0,
    },
  ]);

  it('OPENXML and its preparedocument handle produce no source, target, or exec call', () => {
    const result = parseSqlBody(PARSE_RULES, `
      EXEC sp_xml_preparedocument @hdoc OUTPUT, @xml
      SELECT * FROM OPENXML(@hdoc, '/root/row', 2) WITH (id INT, name NVARCHAR(50))
    `);
    expect(result.sources).toEqual([]);
    expect(result.targets).toEqual([]);
    expect(result.execCalls).toEqual([]);
  });
});

describe('OPENQUERY and OPENDATASOURCE', () => {
  table([
    {
      name: 'OPENQUERY captures no source — the linked-server name and the quoted remote query both stay out',
      sql: `SELECT * FROM OPENQUERY(LinkedServer, 'SELECT * FROM dbo.Remote')`,
      sourceCount: 0,
    },
    {
      name: 'OPENDATASOURCE captures no source — the provider string and connection string do not leak',
      sql: `SELECT * FROM OPENDATASOURCE('SQLNCLI', 'Server=Remote;Trusted_Connection=yes').dbo.RemoteTable`,
      sourceCount: 0,
    },
  ]);

  it('neither OPENQUERY nor OPENDATASOURCE is picked up as an external file/URL reference', () => {
    expect(extractExternalRefs(PARSE_RULES, `SELECT * FROM OPENQUERY(LinkedServer, 'SELECT * FROM dbo.Remote')`)).toEqual([]);
    expect(extractExternalRefs(PARSE_RULES, 
      `SELECT * FROM OPENDATASOURCE('SQLNCLI', 'Server=Remote;Trusted_Connection=yes').dbo.RemoteTable`,
    )).toEqual([]);
  });
});

describe('FOR SYSTEM_TIME AS OF', () => {
  table([
    {
      name: 'the temporal table itself is still captured as a source',
      sql: `SELECT * FROM dbo.Employee FOR SYSTEM_TIME AS OF '2020-01-01'`,
      exactSources: ['dbo.Employee'],
      sourceCount: 1,
    },
  ]);
});

describe('table hints', () => {
  table([
    {
      name: 'WITH (NOLOCK) leaves the table captured and the hint uncaptured',
      sql: 'SELECT * FROM dbo.T WITH (NOLOCK)',
      exactSources: ['dbo.T'],
      noSources: ['nolock'],
      sourceCount: 1,
    },
  ]);
});

describe('OPTION (RECOMPILE)', () => {
  table([
    {
      name: 'a trailing OPTION clause leaves the table captured and RECOMPILE uncaptured',
      sql: 'SELECT * FROM dbo.T WHERE 1 = 1 OPTION (RECOMPILE)',
      exactSources: ['dbo.T'],
      noSources: ['recompile'],
      sourceCount: 1,
    },
  ]);
});

describe('COLLATE clause', () => {
  table([
    {
      name: 'a COLLATE clause leaves the table captured and the collation name uncaptured',
      sql: `SELECT * FROM dbo.T WHERE Name = 'x' COLLATE SQL_Latin1_General_CP1_CI_AS`,
      exactSources: ['dbo.T'],
      noSources: ['collate', 'latin1'],
      sourceCount: 1,
    },
  ]);
});

describe('UNION / EXCEPT / INTERSECT', () => {
  table([
    {
      name: 'UNION captures the FROM of every branch',
      sql: 'SELECT * FROM dbo.A UNION SELECT * FROM dbo.B',
      exactSources: ['dbo.A', 'dbo.B'],
      sourceCount: 2,
    },
    {
      name: 'UNION ALL captures the FROM of every branch',
      sql: 'SELECT * FROM dbo.A UNION ALL SELECT * FROM dbo.B',
      exactSources: ['dbo.A', 'dbo.B'],
      sourceCount: 2,
    },
    {
      name: 'EXCEPT captures the FROM of both branches',
      sql: 'SELECT * FROM dbo.A EXCEPT SELECT * FROM dbo.B',
      exactSources: ['dbo.A', 'dbo.B'],
      sourceCount: 2,
    },
    {
      name: 'INTERSECT captures the FROM of both branches',
      sql: 'SELECT * FROM dbo.A INTERSECT SELECT * FROM dbo.B',
      exactSources: ['dbo.A', 'dbo.B'],
      sourceCount: 2,
    },
  ]);
});

describe('GO batch separators', () => {
  table([
    {
      name: 'a GO between two SELECT statements does not stop either FROM from being captured',
      sql: 'SELECT * FROM dbo.A\nGO\nSELECT * FROM dbo.B',
      exactSources: ['dbo.A', 'dbo.B'],
      sourceCount: 2,
    },
    {
      name: 'a GO between an INSERT and a SELECT still captures the target on one side and the source on the other',
      sql: 'INSERT INTO dbo.Log(Msg) VALUES (1)\nGO\nSELECT * FROM dbo.T',
      targets: ['Log'],
      exactSources: ['dbo.T'],
      sourceCount: 1,
    },
  ]);
});

describe('TABLESAMPLE', () => {
  table([
    {
      name: 'TABLESAMPLE leaves the table captured and the sample clause uncaptured',
      sql: 'SELECT * FROM dbo.T TABLESAMPLE (10 PERCENT)',
      exactSources: ['dbo.T'],
      noSources: ['percent', 'tablesample'],
      sourceCount: 1,
    },
  ]);
});

describe('UPDATE alias target does not cross a statement boundary', () => {
  table([
    {
      name: 'an unqualified UPDATE does not claim a table read by a later statement',
      sql: 'UPDATE t SET col = 1;\nSELECT x FROM dbo.UnrelatedNextStatement;',
      exactSources: ['dbo.UnrelatedNextStatement'],
      noTargets: ['unrelatednextstatement'],
    },
    {
      name: 'the alias form still resolves its target from the FROM inside one statement',
      sql: 'UPDATE u SET u.Total = s.Amt FROM dbo.OrderTotal u JOIN dbo.Staging s ON s.id = u.id;',
      targets: ['OrderTotal'],
    },
  ]);
});

describe('UPDATE alias target does not skip past its own FROM', () => {
  table([
    {
      name: 'a temp-table target does not hand the target role to a subquery read',
      sql: [
        'UPDATE rb',
        "SET rb.ValidationMessage = COALESCE(rb.ValidationMessage + '; ', '') + 'Unknown region'",
        'FROM #RawBatch rb',
        'WHERE NOT EXISTS (',
        '    SELECT 1 FROM [ai].[ActiveRegions] ar',
        '    WHERE ar.RegionCode = rb.RegionCode AND ar.IsActive = 1',
        ');',
      ].join('\n'),
      exactSources: ['ai.ActiveRegions'],
      noTargets: ['activeregions'],
    },
    {
      name: 'a temp-table target yields no target at all rather than a wrong one',
      sql: 'UPDATE stg SET stg.Flag = 1 FROM #Staging stg WHERE stg.id IN (SELECT id FROM [dbo].[Reference])',
      exactSources: ['dbo.Reference'],
      noTargets: ['reference'],
    },
  ]);
});

describe('CREATE TABLE is not a function call', () => {
  table([
    {
      name: 'a permanent table created in the body is not captured as a source',
      sql: 'CREATE TABLE dbo.StageBatch (id INT NOT NULL); SELECT id FROM dbo.Source;',
      exactSources: ['dbo.Source'],
      noSources: ['stagebatch'],
      sourceCount: 1,
    },
    {
      name: 'a genuine schema-qualified UDF call is still captured',
      sql: 'SELECT dbo.fn_Rate(o.Amount) FROM dbo.Orders o;',
      sources: ['fn_Rate'],
    },
  ]);
});

describe('a wildcard path in a string literal is not a comment', () => {
  table([
    {
      name: 'statements after a wildcard storage path are still parsed',
      sql:
        "COPY INTO dbo.Fact FROM 'https://acct.blob.core.windows.net/sales/2024/01/*.parquet' WITH (FILE_TYPE = 'PARQUET');"
        + ' INSERT INTO dbo.Dim SELECT c.id FROM stg.Customer c;'
        + ' EXEC dbo.usp_Audit;',
      targets: ['Fact', 'Dim'],
      exactSources: ['stg.Customer'],
      exec: ['usp_Audit'],
    },
    {
      name: 'a real block comment is still removed, including a nested one',
      sql: 'SELECT * FROM dbo.Keep /* outer /* inner */ still comment */ WHERE 1 = 1',
      exactSources: ['dbo.Keep'],
      noSources: ['inner', 'outer'],
      sourceCount: 1,
    },
    {
      name: "an apostrophe inside a block comment does not swallow the statement after it",
      sql: "/* don't trust this */ SELECT * FROM dbo.Kept",
      exactSources: ['dbo.Kept'],
      sourceCount: 1,
    },
  ]);
});

describe('a double-quoted identifier is not a comment', () => {
  table([
    {
      name: 'statements after a double-quoted identifier containing /* are still parsed',
      sql:
        'SELECT c.id AS "My/*Alias" FROM stg.Customer c;'
        + ' INSERT INTO dbo.Dim SELECT 1;'
        + ' EXEC dbo.usp_Audit;',
      targets: ['Dim'],
      exactSources: ['stg.Customer'],
      exec: ['usp_Audit'],
    },
  ]);
});

describe('a bracketed identifier is not a string literal', () => {
  table([
    {
      name: 'a block comment after a bracketed name containing an apostrophe is still removed',
      sql: "SELECT * FROM [dbo].[Bob's Table] /* FROM dbo.GhostTable */",
      exactSources: ["dbo.Bob's Table"],
      noSources: ['GhostTable'],
    },
    {
      name: 'a doubled bracket inside a bracketed name does not swallow the statement after it',
      sql: 'SELECT * FROM [dbo].[a]]b] /* FROM dbo.GhostTable */; INSERT INTO dbo.Dim SELECT 1;',
      targets: ['Dim'],
      noSources: ['GhostTable'],
    },
    {
      name: 'a plain bracketed name is captured unchanged',
      sql: 'SELECT * FROM [dbo].[Table]',
      exactSources: ['dbo.Table'],
    },
  ]);

  it('an escaped bracket in a source name is captured, not the fragment before it', () => {
    const result = parseSqlBody(PARSE_RULES, 'SELECT * FROM [dbo].[a]]b]');
    expect(result.sources).toContain('[dbo].[a]]b]');
  });

  it('an escaped bracket in a target name is captured, not the fragment before it', () => {
    const result = parseSqlBody(PARSE_RULES, 'INSERT INTO [dbo].[x]]y] SELECT 1');
    expect(result.targets).toContain('[dbo].[x]]y]');
  });
});

describe('CTAS carries its distribution clause', () => {
  table([
    {
      name: 'a Synapse CTAS with a mandatory DISTRIBUTION clause still names its target',
      sql: 'CREATE TABLE dbo.FactCopy WITH ( DISTRIBUTION = HASH([OrderID]), CLUSTERED COLUMNSTORE INDEX ) AS SELECT * FROM dbo.Fact;',
      targets: ['FactCopy'],
      exactSources: ['dbo.Fact'],
    },
    {
      name: 'a round-robin CTAS over multiple lines still names its target',
      sql: 'CREATE TABLE [dbo].[DimCopy]\nWITH\n(\n  DISTRIBUTION = ROUND_ROBIN\n)\nAS\nSELECT * FROM [dbo].[DimCustomer];',
      targets: ['DimCopy'],
      exactSources: ['dbo.DimCustomer'],
    },
    {
      name: 'the bare CTAS form keeps working',
      sql: 'CREATE TABLE [dbo].[NewTable] AS SELECT * FROM [dbo].[Source]',
      targets: ['NewTable'],
      exactSources: ['dbo.Source'],
    },
    {
      name: 'a plain CREATE TABLE followed by an unrelated CTAS does not claim the first table',
      sql: 'CREATE TABLE dbo.Plain (id INT); CREATE TABLE dbo.Derived WITH (DISTRIBUTION = ROUND_ROBIN) AS SELECT id FROM dbo.Src;',
      targets: ['Derived'],
      noTargets: ['plain'],
    },
  ]);
});

describe('complete dependency extraction', () => {
  it('collects every reference in a body with more than ten thousand matches', () => {
    const selects = Array.from({ length: 10_001 }, (_, i) => `SELECT * FROM [dbo].[T${i}]`).join('\n');
    const parsed = parseSqlBody(PARSE_RULES, selects);
    expect(parsed.sources).toHaveLength(10_001);
    expect(parsed.sources.at(-1)).toBe('[dbo].[t10000]');
    expect(parsed.targets).toEqual([]);
  });
});
