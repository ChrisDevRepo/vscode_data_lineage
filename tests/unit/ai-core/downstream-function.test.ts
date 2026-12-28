/** A downstream column trace follows a scalar function into the objects that call it. */
import { describe, expect, it } from 'vitest';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import { hopColumnFlowSchema } from '../../../src/ai/tools/toolSchemas';
import { buildModel } from '../../../src/engine/modelBuilder';
import { buildBareGraph } from '../../../src/ai/support/graphUtils';
import type { ColumnDef } from '../../../src/engine/types';
import { PARSE_RULES } from '../helpers/testUtils';

const columns = (...names: string[]) => names.map(name => ({ name, type: 'int', nullable: 'NULL', extra: '' }) as unknown as ColumnDef);
const orders = '[dbo].[orders]', total = '[dbo].[fntotal]', consumer = '[dbo].[cons]';

function trace(type: 'view' | 'function' | 'procedure', body: string, factColumns = columns('Id', 'Total')) {
  const objects = [
    { fullName: '[dbo].[Orders]', type: 'table' as const, columns: columns('CustId', 'Amount') },
    { fullName: '[dbo].[Cust]', type: 'table' as const, columns: columns('Id') },
    { fullName: '[dbo].[Fact]', type: 'table' as const, columns: factColumns },
    { fullName: '[dbo].[fnTotal]', type: 'function' as const, bodyScript: 'CREATE FUNCTION dbo.fnTotal(@id int) RETURNS int AS BEGIN RETURN (SELECT SUM(o.Amount) FROM dbo.Orders o WHERE o.CustId = @id) END' },
    { fullName: '[dbo].[Cons]', type, bodyScript: body, ...(type === 'procedure' ? {} : { columns: columns('Id', 'Total') }) },
  ];
  const deps = [['fnTotal', 'Orders'], ['Cons', 'Cust'], ['Cons', 'fnTotal'], ...(type === 'procedure' ? [['Cons', 'Fact']] : [])]
    .map(([source, target]) => ({ sourceName: `[dbo].[${source}]`, targetName: `[dbo].[${target}]` }));
  const model = buildModel(PARSE_RULES, objects as never, deps);
  const engine = new NavigationEngine(model, buildBareGraph(model), undefined, {});
  engine.init({ origin: orders, question: 'q', analysisMode: 'ct', targetColumns: ['Amount'], direction: 'downstream',
    depthIntent: { upstream: { levels: 0, exactness: 'exact' }, downstream: { levels: 'all', exactness: 'approximate' } } } as never);
  return engine;
}

type Entry = { out_col: string; upstream_columns: Array<{ node: string; col: string; transforms: string[] }>; writes_to?: { node: string; col: string } };
const submit = (engine: NavigationEngine, column_flow: Entry[], prune_neighbors: Array<{ id: string }> = []) =>
  engine.submitFindings({ verdict: 'analyze', summary: 's', sections: [{ angle: 'technical', text: 's' }], column_flow, prune_neighbors } as never);
const fromOrders = (out_col: string): Entry[] => [{ out_col, upstream_columns: [{ node: orders, col: 'Amount', transforms: ['aggregate'] }] }];

describe('downstream column trace over a scalar function', () => {
  it.each([
    ['view', 'CREATE VIEW dbo.Cons AS SELECT c.Id, dbo.fnTotal(c.Id) AS Total FROM dbo.Cust c', undefined],
    ['function', 'CREATE FUNCTION dbo.Cons() RETURNS TABLE AS RETURN SELECT c.Id, dbo.fnTotal(c.Id) AS Total FROM dbo.Cust c', undefined],
    ['procedure', 'CREATE PROCEDURE dbo.Cons AS INSERT INTO dbo.Fact (Id, Total) SELECT c.Id, dbo.fnTotal(c.Id) FROM dbo.Cust c', '[dbo].[fact]'],
  ] as const)('keeps the %s that calls it, with its column', (type, body, target) => {
    const engine = trace(type, body);
    expect(engine.getHopContext().focus_node?.id).toBe(total);
    expect(submit(engine, fromOrders('fnTotal'))).toMatchObject({ ok: true });
    expect(engine.getHopContext().focus_node?.id).toBe(consumer);
    const flow = [{ out_col: 'Total', upstream_columns: [{ node: total, col: 'fnTotal', transforms: ['pass_through'], note: null }],
      ...(target ? { writes_to: { node: target, col: 'Total', assignment: 'explicit' } } : {}) }];
    expect(hopColumnFlowSchema(engine.hopSubmitColumns).safeParse(flow.map(entry => ({ writes_to: null, returns_to: null, ...entry }))).error).toBeUndefined();
    expect(submit(engine, flow, [{ id: '[dbo].[cust]' }])).toMatchObject({ ok: true });
    expect(engine.getHopContext().focus_node).toBeUndefined();
    const result = engine.getResult();
    expect(result.fullNodes.map(node => node.id)).toContain(consumer);
    expect(result.columnAspect!.edges).toContainEqual(expect.objectContaining({ from_node: total, to_node: target ?? consumer, to_col: 'Total' }));
  });

  it.each(['', ' '])('rejects the output column %j of a function without columns and accepts the corrected reply', name => {
    const engine = trace('view', 'CREATE VIEW dbo.Cons AS SELECT c.Id, dbo.fnTotal(c.Id) AS Total FROM dbo.Cust c');
    engine.getHopContext();
    expect(submit(engine, fromOrders(name))).toMatchObject({ code: expect.any(String), issuePaths: ['column_flow.0.out_col'] });
    expect(submit(engine, fromOrders('fnTotal'))).toMatchObject({ ok: true });
  });

  it('rejects a blank column of a written table whose columns are not known', () => {
    const engine = trace('procedure', 'CREATE PROCEDURE dbo.Cons AS INSERT INTO dbo.Fact SELECT dbo.fnTotal(c.Id) FROM dbo.Cust c', []);
    engine.getHopContext();
    expect(submit(engine, fromOrders('fnTotal'))).toMatchObject({ ok: true });
    engine.getHopContext();
    const flow = (col: string) => [{ out_col: 'Total', upstream_columns: [{ node: total, col: 'fnTotal', transforms: ['pass_through'] }], writes_to: { node: '[dbo].[fact]', col } }];
    expect(submit(engine, flow(' '), [{ id: '[dbo].[cust]' }])).toMatchObject({ code: expect.any(String), issuePaths: ['column_flow.0.writes_to.col'] });
    expect(submit(engine, flow('Total'), [{ id: '[dbo].[cust]' }])).toMatchObject({ ok: true });
  });
});
