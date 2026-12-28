/**
 * A module without a readable definition is loaded without edges and marked; the catalog cannot
 * give the direction. A module records what its links may miss: constructs that are not analysed
 * and names that are not in the loaded model.
 */
import { describe, expect, it } from 'vitest';
import { buildGraphNoLayout } from '../../../src/engine/graphBuilder';
import { buildModel } from '../../../src/engine/modelBuilder';
import { PARSE_RULES } from '../helpers/testUtils';

type BuildObject = Parameters<typeof buildModel>[1][number];

describe('module whose links may be incomplete', () => {
  const load = (bodyScript: string) => {
    const objects: BuildObject[] = [{ fullName: '[dbo].[Load]', type: 'procedure', bodyScript }, { fullName: '[dbo].[Orders]', type: 'table' }];
    return buildModel(PARSE_RULES, objects, [], objects);
  };

  it('carries its unanalysed constructs and unknown names to the graph node', () => {
    const objects: BuildObject[] = [
      { fullName: '[dbo].[Load]', type: 'procedure', bodyScript: 'DECLARE @p sysname; EXEC @p; INSERT INTO [dbo].[Orders] SELECT * FROM [dbo].[SynStage];' },
      { fullName: '[dbo].[Report]', type: 'view', bodyScript: 'SELECT * FROM [dbo].[SynStage]' },
      { fullName: '[dbo].[Orders]', type: 'table' },
    ];
    const { flowNodes } = buildGraphNoLayout(buildModel(PARSE_RULES, objects, [], objects));
    expect(flowNodes.map(({ data }) => [data.label, data.unsupported, data.notLoaded])).toEqual([
      ['Load', ['Dynamic SQL'], ['[dbo].[synstage]']],
      ['Report', undefined, ['[dbo].[synstage]']],
      ['Orders', undefined, undefined],
    ]);
  });

  it.each([
    ['JSON', "UPDATE [dbo].[Orders] SET Payload.modify('$.loaded', 1) WHERE OrderId > 0;"],
    ['XML', "UPDATE [dbo].[Orders] SET Doc.modify('delete /a'); SELECT Doc.value('(/a)[1]', 'int') FROM [dbo].[Orders];"],
    ['spatial and large-value', "UPDATE [dbo].[Orders] SET Note.WRITE(N'x', 0, 1); SELECT Shape.STArea() FROM [dbo].[Orders] CROSS APPLY Doc.nodes('/a') t(n);"],
  ])('lists no %s column method as a name that is not loaded', (_kind, bodyScript) => {
    expect(load(bodyScript).parseStats?.droppedRefs).toEqual([]);
  });

  it.each([
    ['FROM', 'SELECT * FROM [dbo].[Query];', '[dbo].[query]'],
    ['function call in a loaded schema', 'SELECT dbo.Value(1) FROM [dbo].[Orders];', '[dbo].[value]'],
    ['INSERT', 'INSERT INTO [dbo].[Write] (a) VALUES (1);', '[dbo].[write]'],
  ])('lists a name like a type method that is not loaded: %s', (_kind, bodyScript, name) => {
    expect(load(bodyScript).parseStats?.droppedRefs).toEqual([`dbo.Load → ${name}`]);
  });

  it.each([
    ['SELECT ext.Value(1);', '[ext].[value]'],
    ['SELECT * FROM ext.Nodes (NOLOCK);', '[ext].[nodes]'],
  ])('keeps an object of a schema that is not loaded as a neighbor: %s', (bodyScript, id) => {
    const caller: BuildObject = { fullName: '[dbo].[Load]', type: 'procedure', bodyScript };
    const all: BuildObject[] = [caller, { fullName: '[ext].[Value]', type: 'function' }, { fullName: '[ext].[Nodes]', type: 'table' }];
    expect(buildModel(PARSE_RULES, [caller], [], all).neighborIndex['[dbo].[load]']?.in).toEqual([id]);
  });

  it('links an object of another database that is named like a type method', () => {
    const { edges } = load('EXEC [Other].[dbo].[Write]; SELECT * FROM [Other].[dbo].[Value];');
    expect(edges.map(e => [e.source, e.target, e.type])).toEqual([
      ['[other].[dbo].[value]', '[dbo].[load]', 'body'],
      ['[dbo].[load]', '[other].[dbo].[write]', 'exec'],
    ]);
  });
});

describe('module with an unreadable definition', () => {
  const table: BuildObject = { fullName: '[dbo].[Orders]', type: 'table' };
  const deps = (name: string) => [{ sourceName: name, targetName: '[dbo].[Orders]' }];

  it.each(['view', 'function'] as const)('%s without body keeps its catalog edge, whose direction is always read', type => {
    const name = '[dbo].[Hidden]';
    const objects: BuildObject[] = [{ fullName: name, type }, table];
    const model = buildModel(PARSE_RULES, objects, deps(name), objects);
    expect(model.edges.map(e => [e.source, e.target])).toEqual([['[dbo].[orders]', '[dbo].[hidden]']]);
    expect(model.nodes.some(n => n.definitionUnreadable)).toBe(false);
  });

  it('procedure without body has no edges and is flagged', () => {
    const name = '[dbo].[Hidden]';
    const objects: BuildObject[] = [{ fullName: name, type: 'procedure' }, table];
    const model = buildModel(PARSE_RULES, objects, deps(name), objects);
    expect(model.edges).toEqual([]);
    expect(model.nodes.find(n => n.id === '[dbo].[hidden]')?.definitionUnreadable).toBe(true);
    expect(model.nodes.find(n => n.id === '[dbo].[orders]')?.definitionUnreadable).toBeUndefined();
    expect(model.parseStats?.unreadableDefinitions).toEqual([name]);
  });

  it('keeps the dependencies of a hidden procedure that name a database', () => {
    const hidden = '[dbo].[Hidden]';
    const caller = '[dbo].[Caller]';
    const view = '[dbo].[Report]';
    const objects: BuildObject[] = [
      { fullName: hidden, type: 'procedure' }, table,
      { fullName: caller, type: 'procedure', bodyScript: 'EXEC dbo.Hidden;' },
      { fullName: view, type: 'view' },
    ];
    const model = buildModel(PARSE_RULES, objects, [
      { sourceName: hidden, targetName: '[Local].[dbo].[Orders]' },
      { sourceName: hidden, targetName: '[Remote].[dbo].[Private]' },
      { sourceName: view, targetName: '[Remote].[dbo].[Public]' },
    ], objects, 'Local');
    expect(model.edges.map(e => [e.source, e.target]).sort()).toEqual([
      ['[dbo].[caller]', '[dbo].[hidden]'],
      ['[dbo].[orders]', '[dbo].[hidden]'],
      ['[remote].[dbo].[private]', '[dbo].[hidden]'],
      ['[remote].[dbo].[public]', '[dbo].[report]'],
    ]);
  });

  it('links what the database lists with a database, its own one included', () => {
    const objects: BuildObject[] = [{ fullName: '[dbo].[Hidden]', type: 'procedure' }, { fullName: '[dbo].[Called]', type: 'procedure', bodyScript: 'SELECT 1' }, table];
    const listed = ['[Own].[dbo].[Orders]', '[Own].[dbo].[Called]', '[Own].[dbo].[Gone]'].map(targetName => ({ sourceName: '[dbo].[Hidden]', targetName }));
    const model = buildModel(PARSE_RULES, objects, listed, objects, 'Own');
    expect(model.edges.map(e => [e.source, e.target])).toEqual([['[dbo].[orders]', '[dbo].[hidden]'], ['[dbo].[hidden]', '[dbo].[called]']]);
  });

  it('keeps the edges of a procedure with a readable body and flags nothing', () => {
    const name = '[dbo].[Visible]';
    const objects: BuildObject[] = [{ fullName: name, type: 'procedure', bodyScript: 'INSERT INTO [dbo].[Orders] SELECT 1;' }, table];
    const model = buildModel(PARSE_RULES, objects, deps(name), objects);
    expect(model.edges.map(e => [e.source, e.target])).toEqual([['[dbo].[visible]', '[dbo].[orders]']]);
    expect(model.nodes.some(n => n.definitionUnreadable)).toBe(false);
    expect(model.parseStats?.unreadableDefinitions).toBeUndefined();
  });
});

describe('SQL outside the scope of the app never stops the import', () => {
  it.each([
    ['dynamic SQL', "DECLARE @s nvarchar(max)=N'SELECT * FROM dbo.X'; EXEC(@s); EXEC sp_executesql @s", [], ['Dynamic SQL']],
    ['cursor', 'DECLARE c CURSOR FOR SELECT a FROM dbo.X; OPEN c; FETCH NEXT FROM c INTO @a', ['[dbo].[x]'], ['Cursor']],
    ['OPENQUERY', "SELECT * FROM OPENQUERY(srv,'SELECT * FROM dbo.X')", [], undefined],
    ['global temp table', 'SELECT * INTO ##g FROM dbo.X; SELECT * FROM ##g', ['[dbo].[x]'], undefined],
    ['system objects', 'SELECT * FROM master.dbo.C; SELECT * FROM msdb.dbo.sysjobs; SELECT * FROM tempdb.dbo.S; SELECT * FROM sys.tables', [], undefined],
    ['other DDL', "ALTER TABLE dbo.X SWITCH TO dbo.Y; EXEC sp_rename 'dbo.X','Z'", [], undefined],
    ['no SQL at all', ']]][[ (((( "" \'\'\' /* /* -- \u0000\uFFFF\uD800 SELECT', [], undefined],
  ])('%s', (_name, bodyScript, reads, unsupported) => {
    const objects = [{ fullName: '[dbo].[P]', type: 'procedure' as const, bodyScript }, { fullName: '[dbo].[X]', type: 'table' as const }];
    const model = buildModel(PARSE_RULES, objects, []);
    expect(model.edges.map(edge => edge.source)).toEqual(reads);
    expect(model.nodes.map(node => node.id)).toEqual(['[dbo].[p]', '[dbo].[x]']);
    expect(model.nodes[0].unsupported).toEqual(unsupported);
  });
});
