import { expect, it } from 'vitest';
import { buildModelFromDmv } from '../../../src/engine/dmvExtractor';
import { dmvColumnNames, makeDmvResult, PARSE_RULES } from '../helpers/testUtils';
import { lineageOf, load } from '../helpers/loadPaths';
import type { Listed, SourceObject } from '../helpers/loadPaths';

const caller: SourceObject = { name: 'etl.Caller', type: 'procedure', sql: 'EXEC dbo.Callee' };
const callee: SourceObject = { name: 'dbo.Callee', type: 'procedure', sql: 'SELECT 1' };
const listed: Listed[] = [['etl.Caller', 'dbo.Callee']];

it.each(['dacpac', 'live'] as const)('%s keeps a hidden caller on the incoming side of the loaded callee', async (provider) => {
  const full = await load(provider, { objects: [caller, callee], listed });
  expect(lineageOf(full)).toEqual(['etl.caller>callee:exec']);
  const selected = await load(provider, { objects: [callee], unloaded: [caller], listed });
  expect(selected.edges).toEqual([]);
  expect(selected.neighborIndex['[dbo].[callee]']).toEqual({ in: ['[etl].[caller]'], out: [] });
  const qualified = await load(provider, { objects: [callee], database: 'Own', unloaded: [
    { ...caller, sql: 'EXEC Own.dbo.Callee' }, { ...caller, name: 'etl.Other', sql: 'EXEC OtherDb.dbo.Callee' },
  ], listed: provider === 'dacpac' ? [] : [['etl.Caller', 'dbo.Callee', 'Own'], ['etl.Other', 'dbo.Callee', 'OtherDb']] });
  expect(qualified.neighborIndex['[dbo].[callee]']).toEqual({ in: ['[etl].[caller]'], out: [] });
  const unrelated = await load(provider, { objects: [callee], unloaded: [
    { ...caller, sql: 'GRANT EXECUTE ON OBJECT::dbo.Callee TO PUBLIC' },
  ], listed: provider === 'dacpac' ? listed : [] });
  expect(unrelated.edges).toEqual([]);
  expect(unrelated.neighborIndex['[dbo].[callee]']?.in ?? []).toEqual([]);
});

it.each(['GRANT EXECUTE ON OBJECT::dbo.Callee TO PUBLIC', 'DENY EXECUTE ON dbo.Callee TO PUBLIC',
  'REVOKE EXECUTE ON OBJECT::dbo.Callee FROM PUBLIC'])('distinguishes permission metadata from an invocation in %s', async sql => {
  const full = (body: string) => load('dacpac', { objects: [{ ...caller, sql: body }, callee], listed });
  expect(lineageOf(await full(sql))).toEqual([]);
  expect(lineageOf(await full(sql + '; EXEC dbo.Callee'))).toEqual(['etl.caller>callee:exec']);
});

it.each([
  ['DROP SIGNATURE FROM dbo.Callee BY CERTIFICATE c', 'dbo.Callee', 'procedure', 'EXEC dbo.Callee', 'etl.caller>callee:exec'],
  ['CREATE SECURITY POLICY dbo.pol ADD FILTER PREDICATE dbo.pred(a) ON dbo.T', 'dbo.pred', 'function', 'SELECT dbo.pred(1)', 'pred>etl.caller'],
  ['ALTER SECURITY POLICY dbo.pol ADD BLOCK PREDICATE dbo.pred(a) ON dbo.T AFTER INSERT', 'dbo.pred', 'function', 'SELECT dbo.pred(1)', 'pred>etl.caller'],
] as const)('does not execute a name listed by a package for %s', async (sql, name, type, invocation, edge) => {
  const references: Listed[] = [[caller.name, name]];
  if (type === 'function') references.push([caller.name, 'dbo.T']);
  const full = (body: string) => load('dacpac', {
    objects: [{ ...caller, sql: body }, { name, type, sql: 'SELECT 1' }, { name: 'dbo.T' }],
    listed: references,
  });
  expect(lineageOf(await full(sql))).toEqual([]);
  expect(lineageOf(await full(sql + '; ' + invocation))).toEqual([edge]);
});

it('keeps a catalog-proven call when the body is hidden and does not infer a table role or trigger caller', () => {
  const model = buildModelFromDmv(PARSE_RULES, {
    nodes: makeDmvResult(dmvColumnNames.nodes, [['payload', 'value', 'P', 'SELECT 1'], ['dbo', 'Target', 'U', null], ['dbo', 'DoubleId', 'FN', null]]),
    allObjects: makeDmvResult(['schema_name', 'object_name', 'type_code'], [
      ['payload', 'value', 'P'], ['dbo', 'Target', 'U'], ['etl', 'XmlReader', 'P'], ['etl', 'SealedCaller', 'P'],
      ['etl', 'SealedWriter', 'P'], ['etl', 'Source', 'U'], ['dbo', 'DoubleId', 'FN'],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult([...dmvColumnNames.dependencies, 'referenced_type', 'is_ambiguous', 'referencing_is_computed'], [
      ['etl', 'XmlReader', 'payload', 'value', 'P', '1', null], ['etl', 'SealedCaller', 'payload', 'value', 'P', '0', null],
      ['etl', 'SealedWriter', 'dbo', 'Target', 'U', '0', null], ['etl', 'UnsupportedTrigger', 'payload', 'value', 'P', '0', null],
      ['etl', 'Source', 'dbo', 'DoubleId', 'FN', '0', '1'],
    ]),
  });
  expect(model.edges).toEqual([]);
  expect(model.neighborIndex['[payload].[value]']).toEqual({ in: ['[etl].[sealedcaller]'], out: [] });
  expect(model.neighborIndex['[dbo].[target]']).toBeUndefined();
  expect(model.neighborIndex['[dbo].[doubleid]']).toEqual({ in: [], out: ['[etl].[source]'] });
});

it.each([
  ['dbo', 'SP_EXECUTESQL', 'EXEC dbo.SP_EXECUTESQL'],
  ['dbo', 'SP_EXECUTESQL', 'EXEC SP_EXECUTESQL'],
  ['dbo', 'SP_EXECUTESQL', 'EXEC Own..SP_EXECUTESQL'],
  ['Sys', 'sp_executesql', 'EXEC [Sys].sp_executesql'],
  ['dbo', 'Callee', 'EXEC Own..Callee'],
])('preserves a full package caller on a schema selection: %s.%s (%s)', async (schema, proc, sql) => {
  const callee: SourceObject = { name: schema + '.' + proc, type: 'procedure', sql: 'SELECT 315' };
  const caller: SourceObject = { name: 'etl.Caller', type: 'procedure', sql };
  const listed: Listed[] = [[caller.name, callee.name]];
  const common = { database: 'Own', caseSensitive: true, listed };
  for (const provider of ['dacpac', 'live'] as const) {
    const full = await load(provider, { ...common, objects: [callee, caller] });
    const filtered = await load(provider, { ...common, objects: [callee], unloaded: [caller] });
    const id = `[${schema}].[${proc}]`;
    expect(full.neighborIndex[id]?.in, `${provider} full import`).toEqual(['[etl].[Caller]']);
    expect(filtered.neighborIndex[id]?.in, `${provider} filtered import`).toEqual(['[etl].[Caller]']);
    expect(full.nodes.find(n => n.id === '[etl].[Caller]')?.unsupported, `${provider} warnings`).toBeUndefined();
  }
});

it.each(['dacpac', 'live'] as const)('%s keeps a hidden reader and writer on their respective sides', async provider => {
  const sources: SourceObject[] = [
    { name: 'etl.ReadLocal', type: 'procedure', sql: 'SELECT id FROM dbo.Target' },
    { name: 'etl.ReadQualified', type: 'procedure', sql: 'SELECT id FROM Own.dbo.Target' },
    { name: 'etl.WriteLocal', type: 'procedure', sql: 'INSERT dbo.Target(id) VALUES(20)' },
    { name: 'etl.WriteQualified', type: 'procedure', sql: 'INSERT Own.dbo.Target(id) VALUES(21)' },
  ];
  const listed: Listed[] = sources.map(s => [s.name, 'dbo.Target', s.name.endsWith('Qualified') ? 'Own' : undefined]);
  const model = await load(provider, { objects: [{ name: 'dbo.Target' }], unloaded: sources, database: 'Own', listed });
  const neighbor = model.neighborIndex['[dbo].[target]'];
  expect([...neighbor.in].sort()).toEqual(['[etl].[writelocal]', '[etl].[writequalified]']);
  expect([...neighbor.out].sort()).toEqual(['[etl].[readlocal]', '[etl].[readqualified]']);
  expect(model.nodes.map(n => n.id)).toEqual(['[dbo].[target]']);
  expect(model.edges).toEqual([]);
});

it('keeps a hidden reported table function read without adding excluded or changed objects as reads', async () => {
  const dboRows: SourceObject = { name: 'dbo.MyRows', type: 'function', columns: ['x'] };
  const otherRows: SourceObject = { name: 'other.MyRows', type: 'function', columns: ['x'] };
  const sysAlias: SourceObject = { name: 'dbo.fn_my_permissions', type: 'function', columns: ['x'] };
  const target: SourceObject = { name: 'dbo.Target', columns: ['x'] };
  const hidden: SourceObject[] = [
    { name: 'etl.BareRows', type: 'procedure', sql: 'SELECT x FROM MyRows()' },
    { name: 'etl.MixedRows', type: 'procedure', sql: 'SELECT a.x + b.x FROM MyRows() a CROSS JOIN other.MyRows() b' },
    { name: 'etl.PolicyRef', type: 'procedure', sql: 'CREATE SECURITY POLICY dbo.pol ADD FILTER PREDICATE dbo.MyRows(x) ON dbo.Target' },
    { name: 'etl.SystemAlias', type: 'procedure', sql: "SELECT x FROM fn_my_permissions(NULL, 'DATABASE')" },
    { name: 'etl.ExecRows', type: 'procedure', sql: 'EXEC dbo.MyRows' },
    { name: 'etl.Writer', type: 'procedure', sql: 'INSERT dbo.Target(x) VALUES (1)' },
  ];
  const listed: Listed[] = [
    ['etl.BareRows', 'dbo.MyRows'],
    ['etl.MixedRows', 'dbo.MyRows'],
    ['etl.MixedRows', 'other.MyRows'],
    ['etl.PolicyRef', 'dbo.MyRows'],
    ['etl.PolicyRef', 'dbo.Target'],
    ['etl.SystemAlias', 'dbo.fn_my_permissions'],
    ['etl.ExecRows', 'dbo.MyRows'],
    ['etl.Writer', 'dbo.Target'],
  ];
  for (const provider of ['dacpac', 'model'] as const) {
    const model = await load(provider, {
      objects: [dboRows, sysAlias, target],
      unloaded: [otherRows, ...hidden],
      listed,
    });
    expect(model.edges).toEqual([]);
    expect(model.neighborIndex['[dbo].[myrows]']).toEqual({
      in: ['[etl].[execrows]'],
      out: ['[etl].[barerows]', '[etl].[mixedrows]'],
    });
    expect(model.neighborIndex['[dbo].[target]']).toEqual({ in: ['[etl].[writer]'], out: [] });
    if (provider === 'dacpac') {
      expect(model.neighborIndex['[dbo].[fn_my_permissions]']?.out ?? []).toEqual([]);
    }
  }
});
