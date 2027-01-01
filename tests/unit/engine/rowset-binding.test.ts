import { describe, expect, it } from 'vitest';
import { buildModelFromDmv } from '../../../src/engine/dmvExtractor';
import { buildModel } from '../../../src/engine/modelBuilder';
import { dmvColumnNames, makeDmvResult, PARSE_RULES } from '../helpers/testUtils';
import { lineageOf, load } from '../helpers/loadPaths';
import type { SourceObject } from '../helpers/loadPaths';

const rowsets = [
  ['fn_my_permissions', "NULL,'DATABASE'"],
  ['fn_listextendedproperty', 'NULL,NULL,NULL,NULL,NULL,NULL,NULL'],
];

describe.each(['dacpac', 'live'] as const)('%s table source binding', (provider) => {
  it('a built-in rowset and variable assignment add no object edge', async () => {
    const model = await load(provider, { objects: [
      { name: 'dbo.T', columns: ['a', 'value'] }, { name: 'dbo.STRING_SPLIT', type: 'function' },
      { name: 'dbo.Reader', type: 'procedure', sql:
        "DECLARE @v int; UPDATE dbo.T SET @v=(SELECT TOP 1 a FROM STRING_SPLIT('x',',')),a=1" },
      { name: 'dbo.Writer', type: 'procedure', sql:
        "DECLARE @v int; UPDATE dbo.T SET @v=(SELECT TOP 1 value FROM STRING_SPLIT('29',',')),a=1" },
      { name: 'dbo.RealCall', type: 'procedure', sql: "SELECT dbo.STRING_SPLIT('x',',')" },
    ] });
    expect(lineageOf(model)).toEqual(['reader>t', 'string_split>realcall', 'writer>t']);
  });

  for (const [name, args] of rowsets) {
    const callee = `${name}(${args}) r`;
    it.each([
      [`FROM ${callee}`, ['reader>output']],
      [`FROM dbo.Input i JOIN ${callee} ON 1=1`, ['input>reader', 'reader>output']],
      [`FROM dbo.Input i CROSS APPLY ${callee}`, ['input>reader', 'reader>output']],
    ] as const)(`does not read the table shadowing ${name} in %s`, async (from, expected) => {
      const model = await load(provider, { objects: [
        { name: 'dbo.Input' }, { name: 'dbo.Output' }, { name: `shadow.${name}` },
        { name: 'dbo.Reader', type: 'procedure', sql: `INSERT dbo.Output SELECT 1 ${from}` },
      ] });
      expect(lineageOf(model)).toEqual(expected);
    });
  }
  it('a catalog missing the invoked TVF cannot replace it with a table from another schema', async () => {
    const model = await load(provider, { objects: [
      { name: 'other.Sole' }, { name: 'shadow.Reader', type: 'procedure', sql:
        'SELECT * FROM Sole(93); SELECT * FROM dbo.Input' }, { name: 'dbo.Input' },
    ] });
    expect(lineageOf(model)).toEqual(['input>shadow.reader']);
  });
  it('keeps an explicit local TVF and an old-style table hint', async () => {
    const objects: SourceObject[] = [
      { name: 'shadow.fn_my_permissions', type: 'function', columns: ['id'] },
      { name: 'dbo.fn_listextendedproperty', columns: ['id'] },
      { name: 'dbo.Reader', type: 'procedure', sql:
        'SELECT * FROM shadow.fn_my_permissions(1); SELECT * FROM dbo.fn_listextendedproperty (NOLOCK)' },
    ];
    expect(lineageOf(await load(provider, { objects }))).toEqual(['fn_listextendedproperty>reader', 'shadow.fn_my_permissions>reader']);
  });
});

it.each(['IF', 'U'])('does not borrow a live %s namesake for the width of a system TVF', type => {
  const system = "fn_my_permissions(NULL,'DATABASE')";
  const update = `WITH c(a,b,c,d) AS (SELECT f.*,t.* FROM ${system} f CROSS JOIN dbo.T t) UPDATE c SET d=17;`;
  // Only the user function has a known width, so it fixes the position of T between two stars.
  const user = `WITH c(a,b,c,d,e) AS (SELECT f.*,t.*,h.* FROM dm_db_log_stats(14) f
    CROSS JOIN dbo.T t CROSS JOIN ${system} h) UPDATE c SET b=18;`;
  const readers = [
    ['shadow', 'Bare', 'P', update],
    ['shadow', 'Mixed', 'P', update + ' SELECT * FROM shadow.' + (type === 'IF' ? system : 'fn_my_permissions')],
    ['shadow', 'User', 'P', user + ' SELECT * FROM shadow.dm_db_log_stats(14)'],
  ];
  const sources = [['dbo', 'T', 'U'], ['shadow', 'fn_my_permissions', type], ['shadow', 'dm_db_log_stats', 'IF']];
  const model = buildModelFromDmv(PARSE_RULES, {
    nodes: makeDmvResult(dmvColumnNames.nodes, [...readers, ...sources.map(row => [...row, null])]),
    allObjects: makeDmvResult(['schema_name', 'object_name', 'type_code', 'has_system_tvf_namesake'], [
      ...readers.map(row => [...row.slice(0, 3), '0']),
      ...sources.map(row => [...row, row[1] === 'T' ? '0' : '1']),
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, sources.map(([schema, name]) =>
      [schema, name, '1', 'id', 'int', '4', '10', '0', '1', '0', '0'])),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, [
      ...readers.map(row => [...row.slice(0, 2), 'dbo', 'T']),
      ['shadow', 'Mixed', 'shadow', 'fn_my_permissions'], ['shadow', 'User', 'shadow', 'dm_db_log_stats'],
    ]),
  });
  expect(lineageOf(model)).toEqual([
    'shadow.bare>t', 'shadow.dm_db_log_stats>shadow.user', 'shadow.fn_my_permissions>shadow.mixed',
    // `Mixed` calls both functions, the report lists one. The width stays open.
    ...(type === 'U' ? ['shadow.mixed>t'] : []), 'shadow.user>t', 't>shadow.bare', 't>shadow.mixed', 't>shadow.user',
  ]);
});

it.each(['STRING_SPLIT', 'string_split'])('repeated live bindings retain the same write through %s', spelling => {
  // At compatibility 120 the user TVF supplies two columns, so the third belongs to T.
  const sql = `WITH c(a,b,c,d,e,f) AS (SELECT f.*,t.*,h.* FROM STRING_SPLIT('a',',') f
    CROSS JOIN dbo.T t CROSS JOIN fn_my_permissions(NULL,'DATABASE') h) UPDATE c SET c=18;`;
  const model = buildModelFromDmv(PARSE_RULES, {
    nodes: makeDmvResult(dmvColumnNames.nodes, [
      ['dbo', 'U', 'P', sql], ['dbo', 'T', 'U', null], ['dbo', 'string_split', 'IF', null],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, [
      ['T', '1', 'id'], ['string_split', '1', 'user_value'], ['string_split', '2', 'second_value'],
    ].map(column => ['dbo', ...column, 'int', '4', '10', '0', '1', '0', '0'])),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, [
      ['dbo', 'U', 'dbo', 'T'], ['dbo', 'U', 'dbo', 'STRING_SPLIT'], ['dbo', 'U', 'dbo', spelling],
    ]),
  });
  expect(lineageOf(model)).toEqual(['string_split>u', 't>u', 'u>t']);
});

it.each([false, true])('separates colliding TVFs using the live bound user dependency (filtered: %s)', filtered => {
  const readers = [
    ['etl', 'BareSystem', 'P', "SELECT * FROM fn_my_permissions(NULL, 'DATABASE')"],
    ['etl', 'BareUser', 'P', 'SELECT * FROM dm_db_log_stats(1)'],
    ['etl', 'MixedCalls', 'P', 'SELECT a.user_value+b.other_value FROM dm_db_log_stats(14) a CROSS JOIN other.dm_db_log_stats(14) b'],
    ['etl', 'QualifiedUser', 'P', "SELECT * FROM dbo.fn_my_permissions(NULL, 'DATABASE')"],
    ['etl', 'NoBinding', 'P', 'SELECT * FROM dm_db_log_stats(1)'],
  ];
  const model = buildModelFromDmv(PARSE_RULES, {
    nodes: makeDmvResult([...dmvColumnNames.nodes, 'neighbor_only'], [
      ...readers.map(row => [...row, filtered ? '1' : '0']),
      ['dbo', 'fn_my_permissions', 'IF', null, '0'], ['dbo', 'dm_db_log_stats', 'IF', null, '0'],
      ['other', 'dm_db_log_stats', 'IF', null, '0'],
    ]),
    allObjects: makeDmvResult(['schema_name', 'object_name', 'type_code', 'has_system_tvf_namesake'], [
      ...readers.map(row => [...row.slice(0, 3), '0']),
      ['dbo', 'fn_my_permissions', 'IF', '1'], ['dbo', 'dm_db_log_stats', 'IF', '1'],
      ['other', 'dm_db_log_stats', 'IF', '1'],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, [
      ['etl', 'BareUser', 'dbo', 'dm_db_log_stats'], ['etl', 'QualifiedUser', 'dbo', 'fn_my_permissions'],
      ['etl', 'MixedCalls', 'dbo', 'dm_db_log_stats'], ['etl', 'MixedCalls', 'other', 'dm_db_log_stats'],
    ]),
  });
  expect(model.nodes).toHaveLength(filtered ? 3 : 8);
  expect(model.neighborIndex['[dbo].[dm_db_log_stats]']).toEqual({
    // Two reported functions of one name leave a call without schema open.
    in: [], out: filtered ? ['[etl].[bareuser]'] : ['[etl].[bareuser]', '[etl].[mixedcalls]'],
  });
  expect(model.neighborIndex['[other].[dm_db_log_stats]']).toEqual({ in: [], out: ['[etl].[mixedcalls]'] });
  expect(model.neighborIndex['[dbo].[fn_my_permissions]']).toEqual({ in: [], out: ['[etl].[qualifieduser]'] });
  expect(model.edges).toHaveLength(filtered ? 0 : 4);
});

it('keeps a differently cased user TVF in a case-sensitive live catalog', () => {
  const model = buildModelFromDmv(PARSE_RULES, {
    platformInfo: makeDmvResult(['identifier_collation', 'identifier_comparison_style'], [['Latin1_General_100_CS_AS', '196608']]),
    nodes: makeDmvResult(dmvColumnNames.nodes, [
      ['shadow', 'Reader', 'P', 'SELECT * FROM FN_HELPCOLLATIONS(); SELECT * FROM fn_helpcollations()'],
      ['shadow', 'FN_HELPCOLLATIONS', 'IF', null], ['shadow', 'fn_helpcollations', 'IF', null],
    ]),
    allObjects: makeDmvResult(['schema_name', 'object_name', 'type_code', 'has_system_tvf_namesake'], [
      ['shadow', 'Reader', 'P', '0'], ['shadow', 'FN_HELPCOLLATIONS', 'IF', '0'], ['shadow', 'fn_helpcollations', 'IF', '1'],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, []), dependencies: makeDmvResult(dmvColumnNames.dependencies, []),
  });
  expect(lineageOf(model)).toEqual(['shadow.FN_HELPCOLLATIONS>shadow.Reader']);
});

it.each([
  ['fn_my_permissions', 2, false, false],
  ['FN_MY_PERMISSIONS', 2, false, false],
  ['FN_MY_PERMISSIONS', 2, true, true],
  ['fn_PhysLocCracker', 1, true, false],
  ['dm_db_log_stats', 1, false, true],
  ['fn_xcs_get_file_rowcount', 7, false, true],
  ['fn_get_audit_file_v2', 5, false, false],
] as const)('checks a Sql170 bare %s with %i arguments (case sensitive %s)', async (name, arity, caseSensitive, user) => {
  const tvf = 'dbo.' + name;
  const args = '(' + Array(arity).fill('NULL').join(',') + ')';
  const bare = 'SELECT * FROM [' + name + ']' + args;
  const model = await load('dacpac', { caseSensitive, objects: [
    { name: tvf, type: 'function', columns: ['marker'] },
    { name: 'dbo.bare', type: 'procedure', sql: bare },
    { name: 'dbo.mixed', type: 'procedure', sql: bare + '; SELECT * FROM ' + tvf + args },
  ], listed: [['dbo.bare', tvf], ['dbo.mixed', tvf]] });
  const id = caseSensitive ? name : name.toLowerCase();
  expect(lineageOf(model)).toEqual(user ? [id + '>bare', id + '>mixed'] : [id + '>mixed']);
});

it.each(['table', 'function'] as const)('a second %s cannot promote an unresolved package call', async type => {
  const name = 'fn_my_permissions', args = "(NULL,'DATABASE')";
  const model = await load('dacpac', { objects: [
    { name: 'dbo.' + name, type: 'function', columns: ['marker'] },
    { name: 'other.' + name, type, columns: ['marker'] },
    { name: 'dbo.p', type: 'procedure', sql: 'SELECT * FROM ' + name + args },
  ], listed: [['dbo.p', 'dbo.' + name]] });
  expect(lineageOf(model)).toEqual([]);
});

it('reads a table that shares its name with a system function', () => {
  const objects: Parameters<typeof buildModel>[1] = [
    { fullName: '[sales].[P]', type: 'procedure', bodyScript: 'SELECT * FROM string_split; SELECT * FROM dm_x' },
    { fullName: '[hr].[string_split]', type: 'table' }, { fullName: '[dbo].[dm_x]', type: 'table', hasSystemTvfNamesake: true },
    { fullName: '[dbo].[string_split]', type: 'function', tableValued: true, hasSystemTvfNamesake: true },
  ];
  const listed = [{ sourceName: '[sales].[P]', targetName: '[hr].[string_split]' }];
  for (const synonyms of [undefined, new Set<string>()]) {
    const model = buildModel(PARSE_RULES, objects, listed, objects, undefined, true, undefined, false, synonyms);
    expect(lineageOf(model)).toEqual(['dm_x>sales.p', 'hr.string_split>sales.p']);
  }
});
