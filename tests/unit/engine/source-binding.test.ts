import { describe, expect, it } from 'vitest';
import { buildGraphologyGraph } from '../../../src/engine/graphBuilder';
import { traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { lineageOf, load } from '../helpers/loadPaths';
import type { Listed, SourceObject } from '../helpers/loadPaths';

const providers = ['dacpac', 'live'] as const;

describe.each(providers)('%s expression calls', (provider) => {
  const reader = 'dbo.Reader';
  const fromXml = "INSERT dbo.Output SELECT payload.value('(/x/text())[1]', 'int') FROM dbo.Input";
  const objects: SourceObject[] = [
    { name: reader, type: 'procedure', sql: fromXml },
    { name: 'dbo.Input', columns: ['payload:xml'] }, { name: 'dbo.Output' },
  ];
  const namesakes: [SourceObject, string, string][] = [
    [{ name: 'payload.value', type: 'table' }, 'SELECT * FROM payload.value', 'payload.value>reader'],
    [{ name: 'payload.value', type: 'procedure' }, 'EXEC payload.value', 'reader>payload.value:exec'],
    [{ name: 'payload.value', type: 'function', columns: ['v'] }, "SELECT v FROM payload.value('x', 'int')", 'payload.value>reader'],
  ];
  for (const [namesake, independent, edge] of namesakes) {
    const type = namesake.type === 'function' ? 'table-valued function' : namesake.type;
    it.each([false, true])(`an XML method ignores a ${type} namesake (listed: %s)`, async (reported) => {
      const listed: Listed[] = reported ? [[reader, 'payload.value'], [reader, 'dbo.Input'], [reader, 'dbo.Output']] : [];
      const model = await load(provider, { objects: [...objects, namesake], listed });
      expect(lineageOf(model)).toEqual(['input>reader', 'reader>output']);
      const graph = buildGraphologyGraph(model);
      expect([...traceNodeWithLevels(graph, '[payload].[value]', 0, 3).nodeIds]).toEqual(['[payload].[value]']);
      expect([...traceNodeWithLevels(graph, '[dbo].[output]', 3, 0).nodeIds].sort()).toEqual([
        '[dbo].[input]', '[dbo].[output]', '[dbo].[reader]',
      ]);
    });
    it(`keeps an independent use of the ${type} namesake`, async () => {
      const model = await load(provider, { objects: [
        ...objects.slice(1), { name: reader, type: 'procedure', sql: `${fromXml}; ${independent}` },
        namesake,
      ], listed: [[reader, 'payload.value']] });
      expect(lineageOf(model)).toEqual(['input>reader', 'reader>output', edge].sort());
    });
  }
  it.each([false, true])('uses the subtype in an unloaded schema (table function also read: %s)', async (alsoTvf) => {
    const sql = fromXml + (alsoTvf ? "; SELECT v FROM payload.value('x', 'int')" : '');
    const model = await load(provider, { objects: [
      ...objects.slice(1), { name: reader, type: 'procedure', sql },
    ], unloaded: [{ name: 'payload.value', type: 'function', columns: ['v'] }], listed: [[reader, 'payload.value']] });
    const incoming = model.neighborIndex?.['[dbo].[reader]']?.in ?? [];
    expect(incoming.includes('[payload].[value]')).toBe(alsoTvf);
  });
  it.each([false, true])('a system rowset has a scalar namesake (scalar also called: %s)', async (alsoScalar) => {
    const scalar = 'dbo.fn_my_permissions';
    const sql = "SELECT COUNT(*) FROM fn_my_permissions(NULL, 'DATABASE')"
      + (alsoScalar ? "; SELECT dbo.fn_my_permissions(NULL, 'DATABASE')" : '');
    const model = await load(provider, { objects: [
      { name: reader, type: 'procedure', sql }, { name: scalar, type: 'function' },
    ], listed: alsoScalar ? [[reader, scalar]] : [] });
    expect(lineageOf(model)).toEqual(alsoScalar ? ['fn_my_permissions>reader'] : []);
  });
  it('keeps a genuine method-named scalar function and an independently named table', async () => {
    const model = await load(provider, { objects: [
      { name: reader, type: 'procedure', sql: "SELECT payload.value('x', 'int') FROM dbo.Input" },
      { name: 'payload.value', type: 'function' }, { name: 'dbo.Input', columns: ['id'] },
    ], listed: [[reader, 'payload.value'], [reader, 'dbo.Input']] });
    expect(lineageOf(model)).toEqual(['input>reader', 'payload.value>reader']);
  });
});

it.each(['SELECT dbo.F(1)', 'SELECT v FROM dbo.F(1)'])('keeps a function of unknown subtype in %s', async sql => {
  const model = await load('model', { objects: [
    { name: 'dbo.Reader', type: 'procedure', sql }, { name: 'dbo.F', type: 'function' },
  ] });
  expect(lineageOf(model)).toEqual(['f>reader']);
});
