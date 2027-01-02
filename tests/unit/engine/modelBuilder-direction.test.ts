/** Catalog fallback must compare complete mutation targets, never an identifier prefix. */
import { describe, expect, it, vi } from 'vitest';
import { buildModel, normalizeName } from '../../../src/engine/modelBuilder';
import { PARSE_RULES } from '../helpers/testUtils';
import { quoteIdentifier } from '../../../src/utils/sql';
import { Logger } from '../../../src/utils/log';

type BuildObject = Parameters<typeof buildModel>[1][number];
const procedure = '[dbo].[Build]';
const key = (name: string, cs: boolean) => normalizeName(name, cs);

function edgesFor(body: string, names: readonly string[], cs: boolean) {
  const objects: BuildObject[] = [
    { fullName: procedure, type: 'procedure', bodyScript: body },
    ...names.map(name => ({ fullName: `[dbo].${quoteIdentifier(name)}`, type: 'table' as const })),
  ];
  return buildModel(PARSE_RULES, objects, names.map(name => ({ sourceName: procedure, targetName: `[dbo].${quoteIdentifier(name)}` })), objects, undefined, false, undefined, cs)
    .edges.map(edge => [edge.source, edge.target]);
}

describe.each([false, true])('catalog write direction CS=%s', cs => {
  it.each([
    ['Foo', 'FooBar', '[dbo].[FooBar]'],
    ['Foo', 'FooBar', 'dbo.FooBar'],
    ['Foo', 'Fooé', '[dbo].[Fooé]'],
    ['Foo', 'Foo$Extra', '[dbo].[Foo$Extra]'],
    ['Foo]', 'Foo]Bar', '[dbo].[Foo]]Bar]'],
  ])('does not turn read of %s into a write to %s', (source, target, written) => {
    const edges = edgesFor(`INSERT INTO ${written} SELECT * FROM [dbo].${quoteIdentifier(source)};`, [source, target], cs);
    const focus = key(procedure, cs);
    const read = key(`[dbo].${quoteIdentifier(source)}`, cs);
    const write = key(`[dbo].${quoteIdentifier(target)}`, cs);
    expect(edges).not.toContainEqual([focus, read]);
    expect(edges).toContainEqual([read, focus]);
    expect(edges).toContainEqual([focus, write]);
  });

  it.each([
    'UPDATE Foo SET ID = 1;',
    'INSERT INTO Foo VALUES (1);',
    'DELETE FROM Foo;',
    'DELETE TOP (5) FROM Foo;',
    'DELETE TOP (5) PERCENT FROM Foo WHERE ID = 1;',
    'DELETE TOP(5)Foo;',
    'MERGE INTO Foo USING (SELECT 1 AS ID) AS s ON 1 = 0 WHEN NOT MATCHED THEN INSERT VALUES (s.ID);',
    'TRUNCATE TABLE Foo;',
    'UPDATE [Foo]]Bar] SET ID = 1;',
  ])('retains actual metadata-only write: %s', body => {
    const name = body.includes('Foo]]Bar') ? 'Foo]Bar' : 'Foo';
    const edges = edgesFor(body, [name], cs);
    expect(edges).toContainEqual([key(procedure, cs), key(`[dbo].${quoteIdentifier(name)}`, cs)]);
    expect(edges).not.toContainEqual([key(`[dbo].${quoteIdentifier(name)}`, cs), key(procedure, cs)]);
  });

  it.each([
    ['UPDATE', 'UPDATE Orders SET a=1; SELECT * FROM dbo.Orders', ['dbo', 'stg'], []],
    ['INSERT that reads its own target', 'INSERT INTO Orders(a) SELECT x.a FROM dbo.X x WHERE NOT EXISTS (SELECT 1 FROM dbo.Orders o WHERE o.a=x.a)', ['dbo', 'stg'], []],
    ['TRUNCATE', 'TRUNCATE TABLE Orders; SELECT * FROM dbo.Orders', ['dbo', 'stg'], []],
    ['a same-named table read from another schema', 'UPDATE Orders SET a=1; SELECT * FROM dbo.Orders o JOIN stg.Orders s ON 1=1', ['dbo', 'stg'], []],
    ['a table the catalog lists in another schema only', 'UPDATE Orders SET a=1', ['stg'], ['stg']],
  ])('requires one independently reported destination for an ambiguous bare target: %s', (_name, body, known, written) => {
    const schemas = ['dbo', 'stg'], id = (schema: string) => key(`[${schema}].[Orders]`, cs);
    const objects: BuildObject[] = [
      { fullName: procedure, type: 'procedure', bodyScript: body },
      ...schemas.map(schema => ({ fullName: `[${schema}].[Orders]`, type: 'table' as const })),
    ];
    const { edges } = buildModel(PARSE_RULES, objects, known.map(schema => ({ sourceName: procedure, targetName: `[${schema}].[Orders]` })), objects, undefined, false, undefined, cs);
    const proc = key(procedure, cs);
    const reads = schemas.filter(schema=>body.includes(schema+'.Orders')).map(id);
    expect(edges.filter(edge=>edge.target===proc).map(edge=>edge.source).sort()).toEqual(reads.sort());
    expect(edges.filter(edge=>edge.source===proc).map(edge=>edge.target)).toEqual(written.map(id));
  });

  it.each(['UPDATE Orders SET a=1; SELECT * FROM dbo.Orders', 'INSERT INTO Orders(a) SELECT a FROM dbo.Orders'])('the one reported table of that name is the target, also when the SQL names it with a schema: %s', body => {
    const objects: BuildObject[] = [
      { fullName: '[stg].[Load]', type: 'procedure', bodyScript: body },
      ...['dbo', 'stg'].map(schema => ({ fullName: `[${schema}].[Orders]`, type: 'table' as const })),
    ];
    const { edges } = buildModel(PARSE_RULES, objects, [{ sourceName: '[stg].[Load]', targetName: '[dbo].[Orders]' }], objects, undefined, false, undefined, cs);
    const table = key('[dbo].[Orders]', cs), load = key('[stg].[Load]', cs);
    expect(edges.map(edge => [edge.source, edge.target])).toEqual(expect.arrayContaining([[table, load], [load, table]]));
    expect(edges).toHaveLength(2);
  });

  it.each([
    ['DELETE of duplicates', 'WITH d AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) rn FROM Orders) DELETE FROM d WHERE rn>1', true],
    ['UPDATE', 'WITH d AS (SELECT a FROM [Orders]) UPDATE d SET a=1', true],
    ['MERGE', 'WITH d AS (SELECT a FROM Orders) MERGE d USING dbo.S s ON d.a=s.a WHEN MATCHED THEN DELETE;', true],
    ['INSERT', 'WITH d AS (SELECT a FROM Orders) INSERT INTO d SELECT a FROM dbo.S', true],
    ['two CTEs', 'WITH c AS (SELECT a FROM Orders), d AS (SELECT a FROM c) UPDATE d SET a=1', true],
    ['a later CTE named like the base table', 'WITH d AS (SELECT a FROM Orders), Orders AS (SELECT a FROM dbo.S) DELETE FROM d', true],
    ['alias of the CTE', 'WITH d AS (SELECT a FROM Orders) DELETE x FROM d x JOIN dbo.S s ON x.a=s.a', true],
    ['the CTE only read', 'WITH d AS (SELECT a FROM Orders) INSERT INTO dbo.S SELECT a FROM d', false],
    ['a CTE over a temp table', 'WITH d AS (SELECT a FROM #o) DELETE FROM d; SELECT * FROM Orders', false],
    ['a CTE that joins', 'WITH d AS (SELECT o.a FROM Orders o JOIN dbo.S s ON o.a=s.a) UPDATE d SET a=1', true],
  ])('a CTE keeps the base SELECT read independently of a write: %s', (_name, body, written) => {
    const edges = edgesFor(body, ['Orders', 'S'], cs);
    expect(edges.some(([source, target]) => source === key(procedure, cs) && target === key('[dbo].[Orders]', cs))).toBe(written);
    expect(edges.some(([source, target]) => source === key('[dbo].[Orders]', cs) && target === key(procedure, cs))).toBe(true);
    if (/DELETE FROM d$/.test(body)) expect(edges).not.toContainEqual([key(procedure, cs), key('[dbo].[S]', cs)]);
  });

  it.each([
    ['DELETE, then load from it', 'DELETE FROM Orders WHERE a=1; INSERT INTO dbo.S SELECT a FROM Orders', true],
    ['TRUNCATE and fill, then load from it', 'TRUNCATE TABLE Orders; INSERT INTO Orders SELECT 1; INSERT INTO dbo.S SELECT a FROM [Orders] o', true],
    ['UPDATE, then a join in a comma list', 'UPDATE Orders SET a=1; INSERT INTO dbo.S SELECT o.a FROM dbo.X x, Orders o', true],
    ['UPDATE of its own alias', 'UPDATE o SET a=1 FROM Orders o', false],
    ['UPDATE joined with itself', 'UPDATE o SET a=1 FROM Orders o JOIN Orders p ON p.a=o.b', true],
    ['MERGE that reads its target', 'MERGE Orders t USING (SELECT a FROM Orders) s ON t.a=s.a WHEN MATCHED THEN UPDATE SET a=2;', true],
    ['duplicates removed through a CTE, then load', 'WITH d AS (SELECT a FROM Orders) DELETE FROM d; INSERT INTO dbo.S SELECT a FROM Orders', true],
    ['changed with its schema, read without', 'INSERT INTO dbo.Orders SELECT 1; INSERT INTO dbo.S SELECT a FROM Orders', true],
    ['only deleted', 'DELETE FROM Orders WHERE a=1', false],
    ['only deleted with TOP', 'DELETE TOP (5) FROM Orders', false],
    ['a CTE of the same name read by INSERT', 'WITH Orders AS (SELECT a FROM dbo.S) INSERT INTO dbo.Orders(a) SELECT a FROM Orders', false],
    ['a CTE of the same name read by MERGE', 'WITH Orders AS (SELECT a FROM dbo.S) MERGE dbo.Orders t USING Orders s ON t.a=s.a WHEN MATCHED THEN UPDATE SET a=s.a;', false],
    ['a CTE of the same name in another statement', 'WITH [Orders] AS (SELECT a FROM dbo.S) INSERT INTO dbo.X(a) SELECT a FROM Orders; UPDATE dbo.Orders SET a=1', false],
    ['a cursor of the same name', 'DECLARE Orders CURSOR FOR SELECT a FROM dbo.S; OPEN Orders; FETCH NEXT FROM Orders INTO @a; INSERT INTO dbo.Orders(a) VALUES(@a)', false],
    ['only deleted, with a long comment before FROM', 'DELETE /* a comment that is longer than a few words */ FROM Orders', false],
    ['only filled', 'TRUNCATE TABLE Orders; INSERT INTO Orders SELECT a FROM dbo.S', false],
    ['the name only in a comment and a text', "UPDATE Orders SET a='x FROM Orders' -- FROM Orders", false],
  ])('a table without schema name that is changed and read shows both: %s', (_name, body, read) => {
    const edges = edgesFor(body, ['Orders', 'S', 'X'], cs);
    expect(edges).toContainEqual([key(procedure, cs), key('[dbo].[Orders]', cs)]);
    expect(edges.some(([source, target]) => source === key('[dbo].[Orders]', cs) && target === key(procedure, cs))).toBe(read);
  });

  it('does not infer a write from an incomplete bracketed target', () => {
    const edges = edgesFor('UPDATE [dbo].[Foo SET ID=1;', ['Foo'], cs);
    expect(edges).not.toContainEqual([key(procedure, cs), key('[dbo].[Foo]', cs)]);
  });
  it('compares identifier case independently from keyword case', () => {
    const edges = edgesFor('uPdAtE foo SET ID=1;', ['Foo'], cs);
    if (cs) expect(edges).not.toContainEqual([procedure, '[dbo].[Foo]']);
    else expect(edges).toContainEqual([key(procedure, cs), '[dbo].[foo]']);
  });
});

describe.each([false, true])('delete-only write mark CS=%s', cs => {
  const target = key('[dbo].[Foo]', cs);
  const other = key('[dbo].[Bar]', cs);
  const build = (body: string, names: readonly string[]) => {
    const objects: BuildObject[] = [
      { fullName: procedure, type: 'procedure', bodyScript: body },
      ...names.map(name => ({ fullName: `[dbo].${quoteIdentifier(name)}`, type: 'table' as const })),
    ];
    return buildModel(PARSE_RULES, objects, names.map(name => ({ sourceName: procedure, targetName: `[dbo].${quoteIdentifier(name)}` })), objects, 'MyDb', false, undefined, cs).edges;
  };
  const writeEdge = (body: string, names: readonly string[], to: string) =>
    build(body, names).find(edge => edge.source === key(procedure, cs) && edge.target === to);

  it.each([
    'DELETE FROM [dbo].[Foo] WHERE ID < 5;',
    'DELETE [dbo].[Foo] WHERE ID < 5;',
    'TRUNCATE TABLE [dbo].[Foo];',
    'DELETE FROM [dbo].[Foo]; TRUNCATE TABLE [dbo].[Foo];',
  ])('marks a write that only removes rows: %s', body => {
    expect(writeEdge(body, ['Foo'], target)).toEqual({ source: key(procedure, cs), target, type: 'body', deleteOnly: true, ...(body.startsWith('TRUNCATE') && { truncateOnly: true }) });
  });

  it.each([
    'DELETE FROM [dbo].[Foo]; INSERT INTO [dbo].[Foo] (ID) VALUES (1);',
    'INSERT INTO [dbo].[Foo] (ID) VALUES (1); TRUNCATE TABLE [dbo].[Foo];',
    'DELETE FROM [dbo].[Foo]; UPDATE [dbo].[Foo] SET ID = 1;',
    'MERGE INTO [dbo].[Foo] AS t USING (SELECT 1 AS ID) AS s ON t.ID = s.ID WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (ID) VALUES (s.ID);',
    'MERGE INTO [dbo].[Foo] AS t USING (SELECT 1 AS ID) AS s ON t.ID = s.ID WHEN MATCHED THEN DELETE;',
    'TRUNCATE TABLE [dbo].[Foo]; INSERT INTO [MyDb].[dbo].[Foo] (ID) VALUES (1);',
    'TRUNCATE TABLE dbo.Foo; INSERT INTO MyDb.dbo.Foo (ID) VALUES (1);',
    'INSERT INTO [dbo].[Foo] (ID) VALUES (1);',
  ])('leaves the edge unmarked when the body also inserts, updates or merges: %s', body => {
    const edge = writeEdge(body, ['Foo'], target);
    expect(edge).toEqual({ source: key(procedure, cs), target, type: 'body' });
  });

  it('marks only the deleted table when OUTPUT INTO writes another', () => {
    const body = 'DELETE FROM [dbo].[Foo] OUTPUT deleted.ID INTO [dbo].[Bar] (ID) WHERE ID < 5;';
    expect(writeEdge(body, ['Foo', 'Bar'], target)).toMatchObject({ type: 'body', deleteOnly: true });
    expect(writeEdge(body, ['Foo', 'Bar'], other)).toEqual({ source: key(procedure, cs), target: other, type: 'body' });
  });

  it('keeps every edge of an archive body, the mark being the only addition', () => {
    const edges = build('INSERT INTO [dbo].[Bar] SELECT * FROM [dbo].[Foo]; DELETE FROM [dbo].[Foo];', ['Foo', 'Bar']);
    const proc = key(procedure, cs);
    expect(edges.map(({ source, target: to, type }) => `${source}>${to}:${type}`).sort()).toEqual([
      `${proc}>${other}:body`, `${proc}>${target}:body`, `${target}>${proc}:body`,
    ].sort());
    expect(edges.filter(edge => edge.deleteOnly).map(edge => `${edge.source}>${edge.target}`)).toEqual([`${proc}>${target}`]);
  });
});

it('reads both SELECT inputs and writes the base table through a grouped join', () => {
  // The CTE joins one base table to a GROUP BY derived table, which cannot be written through, so
  // the write lands on the base table; the CTE name itself is never a target.
  const body = `WITH InventoryWithSales AS (
    SELECT inv.[ProductID], inv.[QtyOnHand], ISNULL(sold.[QtySold30d], 0) AS QtySold30d
    FROM [dbo].[Inventory] AS inv
    LEFT JOIN (
        SELECT [ProductID], SUM([Quantity]) AS QtySold30d
        FROM   [dbo].[SalesOrderLine]
        GROUP BY [ProductID]
    ) AS sold ON sold.[ProductID] = inv.[ProductID]
)
UPDATE InventoryWithSales
SET    [QtyOnHand] = [QtyOnHand] - [QtySold30d]
WHERE  [QtySold30d] > 0;`;
  const edges = edgesFor(body, ['Inventory', 'SalesOrderLine'], false);
  expect(edges.sort()).toEqual([['[dbo].[build]', '[dbo].[inventory]'], ['[dbo].[inventory]', '[dbo].[build]'], ['[dbo].[salesorderline]', '[dbo].[build]']]);
});

describe('write direction of a statement', () => {
  const links = (body: string, listed: string[] = []) => {
    const objects = ['[dbo].[T]', '[dbo].[S]'].map(fullName => ({ fullName, type: 'table' as const })), built = [...objects, { fullName: procedure, type: 'procedure' as const, bodyScript: body }];
    return buildModel(PARSE_RULES, built, listed.map(targetName => ({ sourceName: procedure, targetName })), built).edges.map(edge => `${edge.source}>${edge.target}`).sort();
  };
  const read = '[dbo].[s]>[dbo].[build]', write = '[dbo].[build]>[dbo].[t]';

  it.each([
    'UPDATE dbo.T SET a = 1 FROM dbo.S',
    'UPDATE x SET a = 1 FROM dbo.T x JOIN dbo.S s ON s.id = x.id',
    'UPDATE x WITH (TABLOCK) SET a = 1 FROM dbo.T x JOIN dbo.S s ON s.id = x.id',
  ])('an UPDATE writes its target and reads the other table: %s', body => {
    expect(links(body)).toEqual(expect.arrayContaining([write, read]));
  });

  it.each(['INSERT dbo.T (a) VALUES (1)', 'UPDATE dbo.T SET a = 1', 'UPDATE T SET a = 1', 'MERGE dbo.T AS t USING (SELECT 1 a) s ON t.a = s.a WHEN MATCHED THEN UPDATE SET a = 2;'])(
    'a listed table keeps its write direction: %s', body => {
      expect(links(body, ['[dbo].[T]'])).toContain(write);
    });

  it('a table with a blank, a bracket or quotes in its name keeps its write link', () => {
    const names = ['[etl].[ETL Cutoff]', '[etl].[Half ]] Name]'];
    const built = [...names.map(fullName => ({ fullName, type: 'table' as const })), { fullName: procedure, type: 'procedure' as const,
      bodyScript: 'UPDATE [etl].[ETL Cutoff] SET a = 1; UPDATE x SET a = 1 FROM "etl"."ETL Cutoff" x; INSERT [etl].[Half ]] Name] (a) VALUES (1)' }];
    expect(buildModel(PARSE_RULES, built, [], built).edges.filter(edge => edge.source === '[dbo].[build]')).toHaveLength(2);
  });
});

describe.each([false, true])('a name without schema and what the database reports CS=%s', cs => {
  const run = (body: string, tables: string, listed = tables) => {
    const full = (name: string) => name.split('.').map(part => quoteIdentifier(part)).join('.');
    const objects: BuildObject[] = [
      { fullName: '[sales].[p]', type: 'procedure', bodyScript: body },
      ...tables.split(' ').map(name => ({ fullName: full(name), type: 'table' as const })),
    ];
    const deps = listed.split(' ').map(name => ({ sourceName: '[sales].[p]', targetName: full(name) }));
    return buildModel(PARSE_RULES, objects, deps, objects, 'Own', false, undefined, cs);
  };
  const written = (model: ReturnType<typeof run>) => model.edges
    .filter(edge => edge.source === key('[sales].[p]', cs)).map(edge => edge.target);

  it.each([
    ['dbo.T reported', 'UPDATE T SET a = 1', 'dbo.T', 'dbo.T', ['dbo.T']],
    ['the only table of a third schema reported', 'UPDATE T SET a = 1', 'hr.T', 'hr.T', ['hr.T']],
    ['dbo and a third schema reported', 'UPDATE T SET a = 1', 'dbo.T hr.T', 'dbo.T hr.T', []],
    ['two third schemas reported', 'UPDATE T SET a = 1', 'hr.T fin.T', 'hr.T fin.T', []],
    ['the own schema holds it, dbo is reported', 'UPDATE T SET a = 1', 'sales.T dbo.T', 'dbo.T', ['dbo.T']],
    ['the SQL names the dbo table itself too', 'UPDATE T SET a = 1; SELECT * FROM dbo.T', 'sales.T dbo.T', 'dbo.T', ['dbo.T']],
    ['only dbo holds it, and the SQL names it too', 'UPDATE T SET a = 1; SELECT * FROM dbo.T', 'dbo.T', 'dbo.T', ['dbo.T']],
    ['the own database with an omitted schema', 'UPDATE Own..T SET a = 1', 'dbo.T', 'dbo.T', ['dbo.T']],
  ])('gives the direction: %s', (_name, body, tables, listed, expected) => {
    expect(written(run(body, tables, listed))).toEqual(expected.map(name => key(name, cs)));
  });

  it.each([
    'SELECT * FROM Other..T', 'INSERT INTO Other..T (a) VALUES (1)', 'EXEC Other..uspGone', 'SELECT Other..fn(1)',
  ])('gives db..T no link, object or mark: %s', body => {
    const model = run(body, 'dbo.S');
    expect(model.edges.map(edge => edge.source)).toEqual([key('dbo.S', cs)]);
    expect(model.nodes).toHaveLength(2);
    expect(model.nodes[0].notLoaded).toBeUndefined();
  });

  it('takes a method behind an alias named like a loaded schema for no object', () => {
    const model = run('SELECT sales.x.value(1) FROM dbo.S sales', 'dbo.S');
    expect(model.nodes.map(node => node.type)).toEqual(['procedure', 'table']);
  });
});

it('logs each skipped cross-database name without a schema once per module', () => {
  const debug = vi.fn(), warn = vi.fn();
  const logger = Logger.create({ debug, warn, info: vi.fn(), error: vi.fn() }, 'Dacpac');
  const objects: BuildObject[] = [
    { fullName: procedure, type: 'procedure', bodyScript: `SELECT * FROM OtherDb..T; SELECT * FROM otherdb..t;
      SELECT * FROM Own..T; SELECT * FROM OtherDb.sales.T; SELECT * FROM Server..sales.T;
      CREATE TABLE OtherDb..Staging(id int); SELECT * FROM [Other.Db]..[a]]b]` },
    { fullName: '[dbo].[P\n2]', type: 'procedure', bodyScript: 'SELECT * FROM OtherDb..T' },
    { fullName: '[dbo].[T]', type: 'table' },
  ];
  const deps = [{ sourceName: procedure, targetName: 'OtherDb..MetadataOnly' }];
  const model = buildModel(PARSE_RULES, objects, deps, objects, 'Own', true, logger);
  expect(model).toEqual(buildModel(PARSE_RULES, objects, deps, objects, 'Own'));
  buildModel(PARSE_RULES, objects, deps, objects, undefined, true, logger);
  buildModel(PARSE_RULES, objects, deps, objects, 'Own', false, logger);
  expect(debug.mock.calls.map(([line]) => line).filter(line => line.includes('Cannot resolve schema'))).toEqual([
    '[Dacpac] Cannot resolve schema for [OtherDb]..[T] in [dbo].[Build]',
    '[Dacpac] Cannot resolve schema for [Other.Db]..[a]]b] in [dbo].[Build]',
    '[Dacpac] Cannot resolve schema for [OtherDb]..[T] in [dbo].[P 2]',
  ]);
  expect(warn).not.toHaveBeenCalled();
  debug.mockClear();
  buildModel(PARSE_RULES, objects, deps, objects, 'Own', true, logger, true);
  expect(debug.mock.calls.map(([line]) => line).filter(line => line.includes('Cannot resolve schema'))).toHaveLength(4);
});

it('never re-reads a function body when an indirect write target is ambiguous', () => {
  const change = 'UPDATE q SET @v = v FROM (SELECT f.v FROM dbo.Reads(1) f CROSS JOIN dbo.Bar) q;';
  const scansOfFunction = (changes: number) => {
    let scans = 0;
    const objects: BuildObject[] = [
      { fullName: procedure, type: 'procedure', bodyScript: change.repeat(changes) },
      { fullName: '[dbo].[Reads]', type: 'function', bodyScript: '() RETURNS TABLE AS RETURN SELECT v FROM dbo.Foo' },
      { fullName: '[dbo].[Foo]', type: 'table' }, { fullName: '[dbo].[Bar]', type: 'table' },
    ];
    const { exec } = RegExp.prototype;
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, text: string) {
      if (text.includes('RETURNS TABLE') && this.lastIndex === 0) scans++;
      return exec.call(this, text);
    });
    const model = buildModel(PARSE_RULES, objects, [], objects);
    spy.mockRestore();
    expect(model.edges.filter(({ source }) => source === key(procedure, false))).toEqual([]);
    expect(model.edges.filter(({ target }) => target === key(procedure, false)).map(({ source }) => source).sort())
      .toEqual(['[dbo].[bar]', '[dbo].[reads]']);
    expect(model.nodes.find(({ id }) => id === key(procedure, false))?.unsupported).toContain('Write target');
    return scans;
  };
  expect(scansOfFunction(50)).toBe(scansOfFunction(1));
});

it('logs an ambiguous indirect write with possible tables and marks Write target without SQL text', () => {
  const debug = vi.fn();
  const logger = Logger.create({debug, warn: vi.fn(), info: vi.fn(), error: vi.fn()}, 'Dacpac');
  const objects: BuildObject[] = [
    {fullName: procedure, type:'procedure', bodyScript:
      "WITH q AS (SELECT a.*,b.* FROM dbo.A a JOIN dbo.B b ON a.id=b.id) UPDATE q SET flag='secret';"
      + " WITH empty AS (SELECT 1 AS flag) UPDATE empty SET flag='secret'"},
    {fullName:'[dbo].[A]',type:'table'}, {fullName:'[dbo].[B]',type:'table'},
  ];
  const model = buildModel(PARSE_RULES, objects, [], objects, 'Own', true, logger);
  expect(model.edges.map(e=>e.source).sort()).toEqual(['[dbo].[a]', '[dbo].[b]']);
  expect(model.nodes.find(({ id }) => id === key(procedure, false))?.unsupported).toEqual(['Write target']);
  const lines = debug.mock.calls.flat().filter(line=>line.includes('Cannot resolve write target'));
  expect(lines).toEqual([
    '[Dacpac] Cannot resolve write target in [dbo].[Build] to a single object, possible: dbo.A, dbo.B',
    '[Dacpac] Cannot resolve write target in [dbo].[Build] to a single object',
  ]);
  expect(lines.join('\n')).not.toContain('secret');
});

it('keeps an explicit source and logs a local target that matches two schemas', () => {
  const debug = vi.fn();
  const logger = Logger.create({debug, warn: vi.fn(), info: vi.fn(), error: vi.fn()}, 'Dacpac');
  const objects: BuildObject[] = [
    {fullName:procedure,type:'procedure',bodyScript:'UPDATE T SET a=1 FROM dbo.T x; SELECT * FROM T'},
    {fullName:'[dbo].[T]',type:'table'}, {fullName:'[sales].[T]',type:'table'},
  ];
  const model = buildModel(PARSE_RULES, objects, [], objects, 'Own', true, logger);
  expect(model.edges.map(e=>e.source)).toEqual(['[dbo].[t]']);
  expect(debug.mock.calls.flat().filter(line=>line.includes('Cannot resolve schema'))).toEqual([
    '[Dacpac] Cannot resolve schema for an ambiguous local name in [dbo].[Build]',
  ]);
});
