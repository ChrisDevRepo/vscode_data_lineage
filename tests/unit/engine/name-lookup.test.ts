/**
 * Rules for normalizing a name and looking it up among the objects of a database, each in a
 * case-insensitive and a case-sensitive database. The same objects are handed to the model builder,
 * packed into a `.dacpac` and answered as a live database import.
 */

import { describe, expect, it } from 'vitest';
import { applyExclusionPatterns } from '../../../src/engine/modelFilters';
import type { DatabaseModel } from '../../../src/engine/types';
import { LOADS, expected, lineageOf, load, tables } from '../helpers/loadPaths';
import type { Listed, Load, Source, SourceObject } from '../helpers/loadPaths';

const UNLOADED: SourceObject[] = [{ name: 'hr.Hidden' }, { name: 'hr.Q', type: 'procedure', sql: 'SELECT 1' }];
/** The loaded objects and the procedure `sales.P`; a case-sensitive database also has `sales.t`. */
function source(sql: string, caseSensitive: boolean, listed: Listed[] = []): Source {
  return {
    objects: [
      ...tables(`sales.T dbo.S Sys.U model.T master.T msdb.T tempdb.T${caseSensitive ? ' sales.t' : ''}`),
      { name: 'sales.Q', type: 'procedure', sql: 'SELECT 1' },
      { name: 'sales.P', type: 'procedure', sql },
    ],
    unloaded: UNLOADED,
    database: 'Own',
    caseSensitive,
    listed,
  };
}

/**
 * `[rule, body of sales.P, case-insensitive, case-sensitive]`; `undefined` where the text is no
 * statement of such a database. The notation is that of `lineageOf`.
 */
type Row = [string, string, string | undefined, string | undefined];
interface Group { rule: string; loads?: readonly Load[]; listed?: Listed[]; rows: Row[] }

const WRITTEN: Row[] = [
  ['a two-part name', 'SELECT * FROM sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['a name in brackets', 'SELECT * FROM [sales].[T]', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['a name in double quotes', 'SELECT * FROM "sales"."T"', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['brackets on one part only', 'SELECT * FROM sales.[T] JOIN [dbo].S ON 1=1', 's>sales.p, sales.t>sales.p', 'S>sales.P, sales.T>sales.P'],
  ['blanks and a comment around the dot', 'SELECT * FROM sales . /* c */ T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['line breaks around the dot', 'SELECT * FROM sales\n.\nT', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['keywords in mixed case', 'sElEcT * fRoM sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['schema and name in another case', 'SELECT * FROM SALES.t', 'sales.t>sales.p', '?SALES.t'],
  ['schema in another case', 'SELECT * FROM SALES.T', 'sales.t>sales.p', '?SALES.T'],
  ['name in another case', 'SELECT * FROM dbo.s', 's>sales.p', '?s'],
  ['brackets in another case', 'SELECT * FROM [DBO].[S]', 's>sales.p', '?S'],
  ['quotes in another case', 'SELECT * FROM "Sales"."T"', 'sales.t>sales.p', '?Sales.T'],
  ['the second of two names that differ in case', 'SELECT * FROM sales.t', 'sales.t>sales.p', 'sales.t>sales.P'],
  ['both names that differ in case', 'INSERT INTO sales.T SELECT * FROM sales.t',
    'sales.p>sales.t, sales.t>sales.p', 'sales.P>sales.T, sales.t>sales.P'],
  ['a call', 'EXEC sales.Q', 'sales.p>sales.q:exec', 'sales.P>sales.Q:exec'],
  ['a call in brackets', 'EXEC [sales].[Q]', 'sales.p>sales.q:exec', 'sales.P>sales.Q:exec'],
  ['a call in another case', 'EXEC Sales.q', 'sales.p>sales.q:exec', '?Sales.q:exec'],
  ['a procedure that calls itself', 'EXEC sales.P', '', ''],
  ['itself in another case', 'EXEC SALES.p', '', '?SALES.p:exec'],
];

const NOT_LOADED: Row[] = [
  ['a read of an object outside the load', 'SELECT * FROM hr.Hidden', 'hr.hidden>sales.p~', 'hr.Hidden>sales.P~'],
  ['a write of an object outside the load', 'INSERT INTO hr.Hidden VALUES (1)', 'sales.p>hr.hidden~', 'sales.P>hr.Hidden~'],
  ['a call of a procedure outside the load', 'EXEC hr.Q', 'sales.p>hr.q~', 'sales.P>hr.Q~'],
  ['outside the load, in another case', 'SELECT * FROM [HR].[HIDDEN]', 'hr.hidden>sales.p~', '?HR.HIDDEN'],
  ['an unknown name read', 'SELECT * FROM sales.Nope', '?sales.nope', '?sales.Nope'],
  ['an unknown name written', 'INSERT INTO sales.Nope VALUES (1)', '?sales.nope', '?sales.Nope'],
  ['an unknown procedure called', 'EXEC sales.Gone', '?sales.gone:exec', '?sales.Gone:exec'],
  ['an unknown name beside a known one', 'SELECT * FROM sales.Nope JOIN sales.T ON 1=1',
    '?sales.nope, sales.t>sales.p', '?sales.Nope, sales.T>sales.P'],
];

const SYSTEM: Row[] = [
  ['the schema sys', 'SELECT * FROM sys.objects', '', ''],
  ['the schema sys in capitals', 'SELECT * FROM SYS.OBJECTS', '', ''],
  ['INFORMATION_SCHEMA', 'SELECT * FROM INFORMATION_SCHEMA.TABLES', '', ''],
  ['a system procedure', 'EXEC [sys].[sp_who]', '', ''],
  ['a user schema Sys, only a case-sensitive database has one', 'SELECT * FROM Sys.U', '', 'Sys.U>sales.P'],
  // No case-insensitive rows here: SQL Server links these there too, which was not always read so.
  ['a user schema model', 'SELECT * FROM model.T', undefined, 'model.T>sales.P'],
  ['a user schema master', 'SELECT * FROM master.T', undefined, 'master.T>sales.P'],
  ['a user schema msdb', 'SELECT * FROM msdb.T', undefined, 'msdb.T>sales.P'],
  ['a user schema tempdb', 'SELECT * FROM tempdb.T', undefined, 'tempdb.T>sales.P'],
  ['a linked server named like the database', 'SELECT * FROM Own...S', undefined, 'Own...S>sales.P'],
  ['a variable and a temporary table', 'INSERT INTO @rows SELECT * FROM #staging', '', ''],
  ['a temporary table behind tempdb', 'SELECT * FROM tempdb..#staging', '', ''],
  ['a fetch from a cursor', 'FETCH NEXT FROM S INTO @a', '', ''],
];

const NO_SCHEMA: Row[] = [
  'SELECT * FROM T', 'INSERT INTO T VALUES (1)',
  'UPDATE T SET a = 1', 'EXEC Q', 'SELECT Q(1)',
  'SELECT * FROM .T', 'SELECT * FROM Own..T', 'UPDATE .T SET a = 1', 'EXEC .Q',
  'SELECT * FROM []..dbo.S', 'SELECT * FROM []...S',
  'SELECT * FROM ...dbo.S', 'SELECT * FROM ....S',
  'SELECT * FROM Other..S', 'INSERT INTO Other..S (a) VALUES (1)', 'SELECT * FROM sales.', 'SELECT * FROM sales..',
  'EXEC Own..Q', 'SELECT Own..fn(1)', 'SELECT * FROM .#staging', 'SELECT * FROM .STRING_SPLIT(@s, 1)',
].map(sql => [sql.replace(/\s+/g, ' '), sql, '', '']);

// The database holds one S, in dbo.
const NO_SCHEMA_ONCE: Row[] = [
  ...[
    'SELECT * FROM S', 'SELECT * FROM [S]', 'SELECT * FROM "S"', 'SELECT S.a FROM S',
    // SQL Server reads an omitted schema like none.
    'SELECT * FROM .S', 'SELECT * FROM ..S', 'SELECT * FROM ...S', 'SELECT * FROM ..dbo.S',
    'SELECT * FROM . [S]', 'SELECT * FROM @rows r, .S', 'SELECT * FROM Own..S',
    'SELECT * FROM Own . . S', 'SELECT * FROM [Own]..[S]',
    // Only a bare name can mean a CTE.
    'WITH S AS (SELECT 1 a) SELECT * FROM .S', 'WITH S AS (SELECT 1 a) SELECT * FROM Own..S',
  ].map((sql): Row => [sql, sql, 's>sales.p', 'S>sales.P']),
  ...[
    'INSERT INTO .S (a) VALUES (1)', 'INSERT INTO ..S VALUES (1)', 'INSERT INTO Own..S (a) VALUES (1)',
    'UPDATE .S SET a=1', 'UPDATE Own..S SET a=1',
    'SELECT * INTO Own..S FROM @rows', 'MERGE .S t USING @rows s ON 1=1 WHEN MATCHED THEN UPDATE SET a=1;',
  ].map((sql): Row => [sql, sql, 'sales.p>s', 'sales.P>S']),
  ['a TRUNCATE', 'TRUNCATE TABLE .S', 'sales.p>s:truncate', 'sales.P>S:truncate'],
  ['a TRUNCATE with two leading dots', 'TRUNCATE TABLE ..S', 'sales.p>s:truncate', 'sales.P>S:truncate'],
];

const BETWEEN_NAMES: Row[] = [
  ['names without schema among names with one', 'SELECT * FROM sales.T a, Own..T b, hr.Hidden c',
    'hr.hidden>sales.p~, sales.t>sales.p', 'hr.Hidden>sales.P~, sales.T>sales.P'],
  ['a join with an omitted schema between two names', 'SELECT * FROM sales.T JOIN Own..T ON 1=1 JOIN hr.Hidden ON 1=1',
    'hr.hidden>sales.p~, sales.t>sales.p', 'hr.Hidden>sales.P~, sales.T>sales.P'],
];

const ALIASES: Row[] = [
  ['an alias written like the table name', 'UPDATE x SET a=1 FROM sales.T x WHERE x.a=1',
    'sales.p>sales.t', 'sales.P>sales.T'],
  // Twice the same alias is no statement of a case-insensitive database.
  ['two aliases that differ in case', 'UPDATE X SET a=1 FROM sales.T x JOIN dbo.S X ON 1=1 WHERE X.a=1',
    undefined, 'sales.P>S, sales.T>sales.P'],
  ['a CTE', 'WITH c AS (SELECT a FROM sales.T) UPDATE c SET a=1', 'sales.p>sales.t, sales.t>sales.p', 'sales.P>sales.T, sales.T>sales.P'],
  ['a CTE updated in another case', 'WITH c AS (SELECT a FROM sales.T) UPDATE C SET a=1', 'sales.p>sales.t, sales.t>sales.p', 'sales.T>sales.P'],
];

const OWN_DATABASE: Row[] = [
  ['a read', 'SELECT * FROM Own.sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['with a leading dot', 'SELECT * FROM .Own.sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['the database name in another case', 'SELECT * FROM OWN.sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['in brackets', 'SELECT * FROM [Own].[sales].[T]', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['the second of two names that differ in case', 'SELECT * FROM Own.sales.t', 'sales.t>sales.p', 'sales.t>sales.P'],
  ['a write', 'INSERT INTO Own.sales.T VALUES (1)', 'sales.p>sales.t', 'sales.P>sales.T'],
];

// No table of these names is loaded in the own database, so the three loads agree.
const OTHER_DATABASE: Row[] = [
  ['a read', 'SELECT * FROM Other.sales.Far', 'other.sales.far>sales.p', 'Other.sales.Far>sales.P'],
  ['a write', 'INSERT INTO Other.sales.Far VALUES (1)', 'sales.p>other.sales.far', 'sales.P>Other.sales.Far'],
  ['in double quotes', 'SELECT * FROM "Other"."sales"."Far"', 'other.sales.far>sales.p', 'Other.sales.Far>sales.P'],
  ['brackets around a blank and a dot', 'SELECT * FROM [Other DB].[sales].[Odd.Name]',
    'other db.sales.odd.name>sales.p', 'Other DB.sales.Odd.Name>sales.P'],
  ['two spellings', 'SELECT * FROM Other.Sales.Far JOIN other.sales.far ON 1=1',
    'other.sales.far>sales.p', 'Other.Sales.Far>sales.P, other.sales.far>sales.P'],
];

const GROUPS: Group[] = [
  { rule: 'how a name is written', rows: WRITTEN },
  { rule: 'objects that are not loaded or not known', rows: NOT_LOADED },
  { rule: 'system objects', rows: SYSTEM },
  { rule: 'a name without its schema', rows: NO_SCHEMA },
  { rule: 'a name without its schema that the database holds once', rows: NO_SCHEMA_ONCE },
  { rule: 'names beside one without schema', rows: BETWEEN_NAMES },
  { rule: 'aliases and CTE names', rows: ALIASES },
  { rule: 'the own database', rows: OWN_DATABASE },
  { rule: 'another database', rows: OTHER_DATABASE },
  // A package was not always read with its database name: two loads carry the next rules.
  { rule: 'another database with a table of the own name', loads: ['model', 'live'], rows: [
    ['a read', 'SELECT * FROM Other.sales.T', 'other.sales.t>sales.p', 'Other.sales.T>sales.P'],
    ['a write', 'INSERT INTO Other.dbo.S VALUES (1)', 'sales.p>other.dbo.s', 'sales.P>Other.dbo.S'],
  ] },
  { rule: 'the own database, what gives no link', loads: ['model', 'live'], rows: [
    ['a name that is no object', 'SELECT * FROM Own.sales.Nope', '', ''],
    ['an object outside the load is its neighbor only', 'SELECT * FROM Own.hr.Hidden', 'hr.hidden>sales.p~', 'hr.Hidden>sales.P~'],
    ['a system schema', 'SELECT * FROM Own.sys.objects JOIN Own.INFORMATION_SCHEMA.TABLES ON 1=1', '', ''],
  ] },
  // In a package, a name of its own database that is no object stays an external object.
  { rule: 'a package, a name of its database that is no object', loads: ['dacpac'], rows: [
    ['by its database name', 'SELECT * FROM Own.sales.Nope', 'own.sales.nope>sales.p', 'Own.sales.Nope>sales.P'],
    ['by $(DatabaseName)', 'SELECT * FROM [$(DatabaseName)].sales.Nope',
      '$(databasename).sales.nope>sales.p', '$(DatabaseName).sales.Nope>sales.P'],
  ] },
  { rule: 'a package, $(DatabaseName)', loads: ['dacpac'], rows: [
    ['the local table', 'SELECT * FROM [$(DatabaseName)].sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ] },
  { rule: 'a listed dependency gives a name without schema its object', listed: [['sales.P', 'sales.T']], rows: [
    ['a read', 'SELECT * FROM T', 'sales.t>sales.p', 'sales.T>sales.P'],
    ['a write', 'UPDATE T SET a=1', 'sales.p>sales.t', 'sales.P>sales.T'],
    ['a DELETE', 'DELETE FROM T', 'sales.p>sales.t:delete', 'sales.P>sales.T:delete'],
  ] },
  { rule: 'a listed call', listed: [['sales.P', 'sales.Q']], rows: [
    ['a call without schema', 'EXEC Q', 'sales.p>sales.q:exec', 'sales.P>sales.Q:exec'],
  ] },
];

const MODES = [['case-insensitive', false], ['case-sensitive', true]] as const;

describe.each(LOADS)('name lookup, loaded through %s', path => {
  describe.each(MODES)('%s', (_mode, caseSensitive) => {
    it('omits a local synonym and keeps the remote namesake and independent table', async () => {
      const sql = 'SELECT * FROM dbo.Proxy; SELECT * FROM Own.dbo.Proxy; SELECT * FROM [$(DatabaseName)].dbo.Proxy; '
        + 'SELECT * FROM OtherDb.dbo.Proxy; SELECT * FROM Own.sales.T';
      const model = await load(path, { ...source(sql, caseSensitive, [['sales.P', 'dbo.Proxy', 'Own']]),
        synonyms: [caseSensitive ? 'dbo.Proxy' : 'dbo.PROXY'] });
      expect(lineageOf(model)).toEqual(expected(caseSensitive
        ? '?Proxy, OtherDb.dbo.Proxy>sales.P, sales.T>sales.P' : '?proxy, otherdb.dbo.proxy>sales.p, sales.t>sales.p'));
    });
    for (const { rule, loads = LOADS, listed, rows } of GROUPS) {
      if (!loads.includes(path)) continue;
      const cases = rows.flatMap(([what, sql, insensitive, sensitive]) => {
        const links = caseSensitive ? sensitive : insensitive;
        return links === undefined ? [] : [[what, sql, links]];
      });
      it.each(cases)(`${rule}: %s`, async (_what, sql, links) => {
        expect(lineageOf(await load(path, source(sql, caseSensitive, listed)))).toEqual(expected(links));
      });
    }
  });
});

it.each(LOADS)('a blank at the end of a listed name does not count, loaded through %s', async path => {
  const objects: SourceObject[] = [{ name: 'dbo.[B ]' }, { name: 'dbo.p', type: 'procedure', sql: 'INSERT INTO dbo.B SELECT a FROM dbo.[B ]' }];
  expect(lineageOf(await load(path, { objects }))).toEqual(expected('b>p, p>b'));
});

it.each(LOADS)('a name of blanks only counts as one blank, loaded through %s', async path => {
  const sql = 'INSERT INTO dbo." " SELECT a FROM [   ].T';
  const objects: SourceObject[] = [{ name: 'dbo.[ ]' }, { name: '[ ].T' }, { name: 'dbo.p', type: 'procedure', sql }];
  expect(lineageOf(await load(path, { objects }))).toEqual(expected(' .t>p, p> '));
});

// A load that knows no database name, as with a package without readable metadata.
const NAMELESS: Row[] = [
  ['an equal local name is the local object', 'SELECT * FROM Mydb.sales.T', 'sales.t>sales.p', 'sales.T>sales.P'],
  ['a write to it', 'INSERT INTO Mydb.sales.T VALUES (1)', 'sales.p>sales.t', 'sales.P>sales.T'],
  ['no local object, another database', 'SELECT * FROM Mydb.sales.Far', 'mydb.sales.far>sales.p', 'Mydb.sales.Far>sales.P'],
  ['the local name in another case', 'SELECT * FROM Mydb.SALES.T', 'sales.t>sales.p', 'Mydb.SALES.T>sales.P'],
];

describe.each(LOADS)('name lookup without a database name, loaded through %s', path => {
  describe.each(MODES)('%s', (_mode, caseSensitive) => {
    it.each(NAMELESS)('%s', async (_what, sql, insensitive, sensitive) => {
      const model = await load(path, { ...source(sql, caseSensitive), database: undefined });
      expect(lineageOf(model)).toEqual(expected((caseSensitive ? sensitive : insensitive)!));
    });
  });
});

// ─── The model behind the names ──────────────────────────────────────────────

const procedure = (name: string, sql: string): SourceObject => ({ name, type: 'procedure', sql });

describe.each(LOADS)('objects and names of the model, loaded through %s', path => {
  it.each([
    [false, 'far', 'other'],
    [true, 'Far', 'Other'],
  ])('keeps the schema of an object of another database, case-sensitive %s', async (caseSensitive, name, database) => {
    const model = await load(path, { objects: [procedure('dbo.P', 'SELECT * FROM Other.dbo.Far')], database: 'Own', caseSensitive });
    const node = model.nodes.find(n => n.externalType === 'db')!;
    expect([node.schema, node.name, node.externalDatabase]).toEqual(['dbo', name, database]);
  });

  it.each([false, true])('spells a listed object of another database as the SQL does, case-sensitive %s', async caseSensitive => {
    const objects = [procedure('dbo.P', 'SELECT * FROM [ArchiveDB].[dbo].[Sales], East.Sales.dbo.Orders')];
    const listed: Listed[] = [['dbo.P', 'dbo.Sales', 'ArchiveDB'], ['dbo.P', 'dbo.Orders', 'Sales', 'East']];
    const model = await load(path, { objects, database: 'Own', listed, caseSensitive });
    const spelled = model.nodes.filter(n => n.externalType === 'db').map(n => `${n.externalDatabase}|${n.name}`).sort();
    expect(spelled).toEqual(caseSensitive ? ['ArchiveDB|Sales', 'East.Sales|Orders'] : ['archivedb|sales', 'east.sales|orders']);
  });

  it.each([false, true])('does not hide an object of another database by ^dbo\\., case-sensitive %s', async caseSensitive => {
    const objects = [...tables('dbo.S sales.T'), procedure('sales.P', 'SELECT * FROM Other.dbo.Far, dbo.S, sales.T')];
    const model = await load(path, { objects, database: 'Own', caseSensitive });
    const filtered = applyExclusionPatterns(model, ['^dbo\\.']);
    const names = filtered.nodes.map(n => n.id.replace(/[[\]]/g, '').toLowerCase()).sort();
    expect(names).toEqual(['other.dbo.far', 'sales.p', 'sales.t']);
  });

  it('keeps the schema of an external table that is not loaded in the catalog', async () => {
    const model = await load(path, {
      objects: [procedure('dbo.P', 'SELECT * FROM hr.Files')],
      unloaded: [{ name: 'hr.Files', type: 'external' }],
      database: 'Own',
    });
    expect(model.catalog['[hr].[files]']).toMatchObject({ schema: 'hr', name: 'Files' });
    // Only the builder input carries the external kind of an object that is not loaded.
    if (path === 'model') expect(model.catalog['[hr].[files]']?.externalType).toBe('et');
    expect(lineageOf(model)).toEqual(['hr.files>p~']);
  });

  it('takes the first spelling of a schema for every node and the catalog', async () => {
    const model = await load(path, { objects: tables('Sales.A sales.B SALES.C') });
    expect(model.schemas.map(s => s.name)).toEqual(['Sales']);
    expect(model.nodes.map(n => n.schema)).toEqual(['Sales', 'Sales', 'Sales']);
    expect(Object.values(model.catalog).map(entry => entry.schema)).toEqual(['Sales', 'Sales', 'Sales']);
  });

  it('keeps schemas that differ in case apart in a case-sensitive database', async () => {
    const model = await load(path, { objects: tables('Sales.A sales.B'), caseSensitive: true });
    expect(model.schemas.map(s => s.name).sort()).toEqual(['Sales', 'sales']);
    expect(model.nodes.map(n => n.schema).sort()).toEqual(['Sales', 'sales']);
  });
});

// The live import did not always read the server of a listed dependency, so the builder has this.
it('names a linked server listed without a database, with no trailing dot', async () => {
  const model = await load('model', {
    objects: [procedure('dbo.P', 'SELECT 1')], database: 'Own', listed: [['dbo.P', 'dbo.Far', undefined, 'Srv']],
  });
  expect(model.nodes.flatMap(node => node.externalDatabase ?? [])).toEqual(['Srv']);
});

/** Every name, link and catalog entry of a model, in no particular order. */
function shapeOf(model: DatabaseModel) {
  const byId = <T extends object>(entries: [string, T][]) => Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  return {
    nodes: byId(model.nodes.map(({ id, schema, name, fullName, type, externalType, externalDatabase, externalUrl }) =>
      [id, { schema, name, fullName, type, externalType, externalDatabase, externalUrl }])),
    links: lineageOf(model),
    catalog: byId(Object.entries(model.catalog)),
    schemas: model.schemas.map(s => s.name).sort(),
    caseSensitive: model.identifierCaseSensitive ?? false,
  };
}

describe.each([false, true])('one database, three loads, case-sensitive %s', caseSensitive => {
  const database: Source = {
    objects: [
      ...tables('Sales.Orders dbo.Customer [dbo].[Odd.Name]'),
      { name: 'Sales.OpenOrders', type: 'view', sql: 'SELECT * FROM Sales.Orders JOIN dbo.Customer ON 1=1 JOIN Own.dbo.[Odd.Name] o ON 1=1' },
      procedure('Sales.Load', "INSERT INTO Sales.Orders SELECT * FROM Stage.dbo.Feed; EXEC Sales.Send; SELECT * FROM hr.Hidden; SELECT * FROM Sales.Nope; BULK INSERT dbo.Customer FROM 'D:\\in\\c.csv'"),
      procedure('Sales.Send', 'SELECT * FROM Sales.OpenOrders'),
    ],
    unloaded: UNLOADED,
    database: 'Own',
    caseSensitive,
  };

  it.each(['dacpac', 'live'] as const)('gives the same model through %s as handed to the builder', async path => {
    expect(shapeOf(await load(path, database))).toEqual(shapeOf(await load('model', database)));
  });
});

describe.each(LOADS)('reported bare write target through %s', path => {
  it.each(['view', 'table'] as const)('uses the single reported %s among two schemas', async type => {
    const model = await load(path, { objects: [
      { name: 'finance.T', type }, { name: 'ops.T', type },
      { name: 'sales.P', type: 'procedure', sql: 'UPDATE T SET quantity=7' },
    ], listed: [['sales.P', 'ops.T']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>ops.t'));
  });

  it('is the alias target of an UPDATE that names the table with its schema', async () => {
    const model = await load(path, { objects: [
      ...tables('sales.T dbo.T'), procedure('sales.P', 'UPDATE T SET quantity=7 FROM sales.T x'),
    ], listed: [['sales.P', 'sales.T']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>sales.t'));
  });

  // A package writes a three-part name for a column only.
  if (path === 'live') it('is the target when the report names it with the own database', async () => {
    const model = await load(path, { database: 'Own', objects: [
      ...tables('sales.T dbo.T'), procedure('sales.P', 'UPDATE T SET quantity=7'),
    ], listed: [['sales.P', 'dbo.T', 'Own']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>t'));
  });

  it('is the table, not the function of the same name that the SQL calls', async () => {
    const model = await load(path, { objects: [
      ...tables('sales.T'), { name: 'dbo.T', type: 'function', sql: 'BEGIN RETURN 1 END' }, procedure('sales.P', 'UPDATE T SET quantity=dbo.T()'),
    ], listed: [['sales.P', 'sales.T'], ['sales.P', 'dbo.T']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>sales.t, t>sales.p'));
  });

  it.each(['SELECT * FROM K', 'EXEC K'])('stays open when a table and a procedure share the name: %s', async sql => {
    const model = await load(path, { objects: [
      ...tables('dbo.K'), procedure('sales.K', 'SELECT 1'), procedure('sales.P', sql),
    ] });
    expect(lineageOf(model)).toEqual([]);
    expect(model.nodes.find(node => node.name === 'P')?.unsupported).toEqual(['Name without schema']);
  });

  it.each([[true], [false]])('stays open and marked for a function two schemas hold (reported: %s)', async reported => {
    const model = await load(path, { objects: [
      ...['dbo.f', 'hr.f'].map(name => ({ name, type: 'function' as const, columns: ['a'], sql: 'RETURN SELECT 1 a' })),
      procedure('sales.P', 'SELECT * FROM f(1)'),
    ], listed: reported ? [['sales.P', 'dbo.f'], ['sales.P', 'hr.f']] : [] });
    expect(model.nodes.find(node => node.name === 'P')?.unsupported).toEqual(['Name without schema']);
  });

  it('is not a user table named like a system view', async () => {
    const model = await load(path, { objects: [
      ...tables('sales.sysobjects'), procedure('sales.P', 'UPDATE sales.sysobjects SET quantity=1; SELECT * FROM sysobjects'),
    ], listed: [['sales.P', 'sales.sysobjects']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>sales.sysobjects'));
  });

  it.each([
    ['INSERT INTO T SELECT quantity FROM sales.T'], ['TRUNCATE TABLE T; INSERT INTO T SELECT quantity FROM sales.T'],
  ])('stays open and marked when two tables are reported: %s', async sql => {
    const model = await load(path, { objects: [...tables('sales.T dbo.T'), procedure('dbo.P', sql)],
      listed: [['dbo.P', 'sales.T'], ['dbo.P', 'dbo.T']] });
    expect(lineageOf(model)).toEqual(expected('sales.t>p'));
    expect(model.nodes.find(node => node.type === 'procedure')?.unsupported).toEqual(['Name without schema']);
  });
});

it.each(LOADS)('resolves a reported table and procedure of the same name through %s', async path => {
  const model = await load(path, { objects: [
    { name: 'finance.T', type: 'procedure' }, { name: 'ops.T', type: 'table' },
    { name: 'sales.P', type: 'procedure', sql: 'EXEC finance.T; UPDATE T SET quantity=7' },
  ], listed: [['sales.P', 'finance.T'], ['sales.P', 'ops.T']] });
  expect(lineageOf(model)).toEqual(expected('sales.p>finance.t:exec, sales.p>ops.t'));
});

it.each(LOADS)('omits a DDL-only missing dependency from the missing-object report through %s', async path => {
  const model = await load(path, { objects: [
    { name: 'dbo.P', type: 'procedure', sql: 'DROP TABLE dbo.Gone' },
  ], listed: [['dbo.P', 'dbo.Gone']] });
  expect(model.nodes.find(node => node.type === 'procedure')?.notLoaded ?? []).toEqual([]);
  expect(model.edges).toEqual([]);
});

describe.each(LOADS)('UPDATE target matching a CTE and a physical table through %s', path => {
  it.each([
    ['sales.C', 'sales.C', 'a>sales.p, sales.p>sales.c'],
    ['dbo.C', 'dbo.C', 'a>sales.p, sales.p>c'],
    ['other.C', 'other.C', 'a>sales.p, other.c>sales.p, sales.p>a'],
  ])('binds the correct schema when the FROM clause contains %s', async (table, from, links) => {
    const sql = `WITH C AS (SELECT v FROM dbo.A) UPDATE C SET v=7 FROM dbo.B b CROSS JOIN ${from} real`;
    const model = await load(path, { objects: [
      ...tables(`dbo.A dbo.B ${table}`), { name: 'sales.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(expected(`b>sales.p, ${links}`));
  });
});

describe.each(LOADS)('catalog lookup by object kind through %s', path => {
  it('resolves a reported external table as the target of an INSERT', async () => {
    const model = await load(path, { objects: [
      { name: 'ext.T', type: 'external' }, ...tables('ops.T'), procedure('sales.P', 'INSERT T SELECT 7'),
    ], listed: [['sales.P', 'ext.T']] });
    expect(lineageOf(model)).toEqual(expected('sales.p>ext.t'));
  });

  it('keeps damaged built-in rowset arguments out of the model when no such object exists', async () => {
    const model = await load(path, { objects: [procedure('sales.P', 'SELECT * FROM REGEXP_MATCHES(3)')] });
    expect(lineageOf(model)).toEqual([]);
  });

  it('does not infer a table read from a same-named procedure', async () => {
    const model = await load(path, { objects: [
      procedure('sales.P', 'SELECT * FROM Q'), procedure('sales.Q', 'SELECT 1'),
    ] });
    expect(lineageOf(model)).toEqual([]);
  });

  it('preserves reported spelling when a table is read by its qualified and bare name', async () => {
    const model = await load(path, { objects: [
      ...tables('dbo.MiXeD'), procedure('sales.P', 'SELECT id FROM dbo.MiXeD; SELECT id FROM MiXeD'),
    ] });
    expect(model.parseStats?.spDetails.find(entry => entry.name === 'sales.P')?.inRefs).toEqual(['dbo.MiXeD']);
  });

  it('keeps a built-in rowset distinct from a same-named table', async () => {
    const model = await load(path, { objects: [
      ...tables('dbo.REGEXP_MATCHES'), procedure('sales.P', "SELECT * FROM REGEXP_MATCHES('abc')"),
    ] });
    expect(lineageOf(model)).toEqual([]);
  });

  it('keeps a method receiver distinct from a database-qualified object', async () => {
    const model = await load(path, { database: 'Own', objects: [
      ...tables('dbo.T g.STAsText'), procedure('sales.P', 'SELECT Own.g.STAsText() FROM dbo.T Own'),
    ] });
    expect(lineageOf(model)).toEqual(expected('t>sales.p'));
  });

  it.each([
    'SELECT * FROM T (NOLOCK)',
    'SELECT * FROM T (NOLOCK) WHERE a = 1',
    'SELECT * FROM Own..T (NOLOCK)',
  ])('resolves an unqualified table with a legacy hint: %s', async sql => {
    const model = await load(path, { database: 'Own', objects: [...tables('dbo.T'), procedure('sales.P', sql)] });
    expect(lineageOf(model)).toEqual(expected('t>sales.p'));
  });

  it.each([false, true])('reads a bare table with a legacy hint beside a qualified write (reported: %s)', async reported => {
    const model = await load(path, {
      objects: [...tables('dbo.T'), procedure('sales.P', 'UPDATE dbo.T SET a = 1; SELECT * FROM T (NOLOCK)')],
      listed: reported ? [['sales.P', 'dbo.T']] : [],
    });
    expect(lineageOf(model)).toEqual(expected('sales.p>t, t>sales.p'));
  });

  it.each([false, true])('resolves a hidden-schema procedure reading a bare table with a legacy hint (reported: %s)', async reported => {
    if (path === 'live' && !reported) return;
    const model = await load(path, {
      objects: tables('dbo.T'),
      unloaded: [procedure('stg.P2', 'SELECT * FROM T (NOLOCK)')],
      listed: reported ? [['stg.P2', 'dbo.T']] : [],
    });
    expect(lineageOf(model)).toEqual(expected('t>stg.p2~'));
  });

  it('resolves a single-word TVF call and rejects a procedure or scalar function in FROM', async () => {
    const model = await load(path, { objects: [
      { name: 'dbo.MyTvf', type: 'function', columns: ['id'] },
      { name: 'dbo.MyScalar', type: 'function' },
      procedure('dbo.MyProc', 'SELECT 1'),
      procedure('sales.P', 'SELECT * FROM MyTvf(col); SELECT * FROM dbo.MyProc (NOLOCK); SELECT * FROM MyProc (NOLOCK)'
        + (path === 'model' ? '' : '; SELECT * FROM dbo.MyScalar(col); SELECT * FROM MyScalar(col)')),
    ] });
    expect(lineageOf(model)).toEqual(expected('mytvf>sales.p'));
  });
});
