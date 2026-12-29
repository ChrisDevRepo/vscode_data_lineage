/** The served text states no data direction for a purge, a call or a link to an unloaded object. */
import { describe, expect, it } from 'vitest';
import { buildSmCompletionEnvelope } from '../../../src/ai/prompting/smPrompts';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import type { SmResult } from '../../../src/ai/sm/smTypes';
import { getObjectDetail } from '../../../src/ai/tools/tools';
import { buildModel } from '../../../src/engine/modelBuilder';
import { PARSE_RULES } from '../helpers/testUtils';
import { buildModel as buildGraphModel } from './helpers/engineFixture';

/** The reminder after a run over `edges`: `analyzed` have a detail slot, the others are kept. */
function reminder(originNodeId: string, direction: SmResult['direction'], edges: Array<[string, string, string]>, analyzed: string[]): string {
  const ids = [...new Set([originNodeId, ...edges.flatMap(([from, to]) => [from, to])])];
  return buildSmCompletionEnvelope({
    status: 'complete', originNodeId, direction, edges, columnAspect: null, suggested_sections: [], node_states: [],
    fullNodes: ids.map(id => ({ id, s: 'dbo', n: id.slice(4), t: 'table' as const })),
    detail_slots: analyzed.map(nodeId => ({ nodeId, schema: 'dbo', name: nodeId.slice(4), type: 'procedure', sections: [], summary: 's' })),
  }, 'q').synthesis_reminder;
}

const line = (text: string, start: string): string | undefined => text.split('\n').find(row => row.startsWith(start));

describe('a delete edge carries no data', () => {
  it('names no writer for a table that a procedure only deletes from or truncates', () => {
    const text = reminder('dbo.fact', 'upstream', [
      ['dbo.purge', 'dbo.staging', 'delete'], ['dbo.staging', 'dbo.load', 'read'], ['dbo.load', 'dbo.fact', 'write'],
    ], ['dbo.load', 'dbo.purge']);
    expect(line(text, '- dbo.staging')).toBe('- dbo.staging — table: written by (none); read by dbo.load');
    expect(line(text, '- delete-only writers')).toContain(': dbo.purge');
  });

  it('keeps the filter table of a purge out of the sources and side branches and names the purge delete-only', () => {
    const text = reminder('dbo.t', 'upstream', [
      ['dbo.stg', 'dbo.load', 'read'], ['dbo.load', 'dbo.t', 'write'], ['dbo.stg', 'dbo.purge', 'read'],
      ['dbo.keys', 'dbo.purge', 'read'], ['dbo.purge', 'dbo.t', 'delete'],
    ], ['dbo.load', 'dbo.purge']);
    expect(line(text, '- side branches')).toMatch(/: \(none\)$/);
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.stg$/);
    expect(line(text, '- delete-only writers')).toContain(': dbo.purge');
  });

  it('lists a purge that reads the start table once, as downstream, and its filter table not at all', () => {
    const text = reminder('dbo.t', 'downstream', [
      ['dbo.t', 'dbo.purge', 'read'], ['dbo.keys', 'dbo.purge', 'read'], ['dbo.purge', 'dbo.t', 'delete'],
    ], ['dbo.purge']);
    expect(line(text, '- downstream')).toMatch(/: dbo\.purge$/);
    expect(line(text, '- delete-only writers')).toBeUndefined();
    expect(line(text, '- side branches')).toMatch(/: \(none\)$/);
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.t$/);
  });

  it('keeps a loader that empties its target before it calls the load on the upstream line, with its input', () => {
    const text = reminder('dbo.t', 'upstream', [
      ['dbo.cfg', 'dbo.main', 'read'], ['dbo.main', 'dbo.t', 'delete'], ['dbo.main', 'dbo.load', 'exec'], ['dbo.load', 'dbo.t', 'write'],
    ], ['dbo.main', 'dbo.load']);
    expect(line(text, '- upstream')).toMatch(/: dbo\.cfg, dbo\.load, dbo\.main$/);
    expect(line(text, '- delete-only writers')).toBeUndefined();
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.cfg$/);
  });

  it.each([
    ['only called', [], ': dbo.purge'],
    ['that reads what the load wrote', [['dbo.t', 'dbo.purge', 'read']], undefined],
  ] as Array<[string, Array<[string, string, string]>, string | undefined]>)('names a purge below an orchestrator delete-only unless it reads: %s', (_name, reads, expected) => {
    const text = reminder('dbo.main', 'downstream', [
      ['dbo.main', 'dbo.purge', 'exec'], ['dbo.purge', 'dbo.t', 'delete'], ['dbo.main', 'dbo.load', 'exec'], ['dbo.load', 'dbo.t', 'write'], ...reads,
    ], ['dbo.main', 'dbo.purge', 'dbo.load']);
    expect(line(text, '- delete-only writers')?.slice(-11)).toBe(expected);
    expect(line(text, '- downstream')).toMatch(/: dbo\.load, dbo\.purge, dbo\.t$/);
  });

  it('does not call a purge delete-only that also fills a traced table', () => {
    const text = reminder('dbo.t', 'upstream', [
      ['dbo.old', 'dbo.move', 'read'], ['dbo.move', 'dbo.old', 'delete'], ['dbo.move', 'dbo.t', 'write'],
    ], ['dbo.move']);
    expect(line(text, '- upstream')).toMatch(/: dbo\.move, dbo\.old$/);
    expect(line(text, '- delete-only writers')).toBeUndefined();
  });
});

it('names a table that the traced procedure reads and updates as its source', () => {
  const text = reminder('dbo.p', 'upstream', [['dbo.q', 'dbo.p', 'read'], ['dbo.p', 'dbo.q', 'write']], ['dbo.p']);
  expect(line(text, '- highlight_groups.source')?.split(': ')[1]).toBe('dbo.q');
});

describe('an EXEC is a call, not a data flow', () => {
  it('makes a caller neither upstream, a source nor a writer of the procedure it calls', () => {
    const text = reminder('dbo.fact', 'upstream', [
      ['dbo.main', 'dbo.load', 'exec'], ['dbo.stg', 'dbo.load', 'read'], ['dbo.load', 'dbo.fact', 'write'],
    ], []);
    expect(line(text, '- upstream')).toMatch(/: dbo\.load, dbo\.stg$/);
    expect(line(text, '- side branches')).toMatch(/: \(none\)$/);
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.stg$/);
    expect(line(text, '- dbo.load')).toBe('- dbo.load — table: written by dbo.stg; read by dbo.fact');
    expect(line(text, '- dbo.main')).toBe('- dbo.main — table');
  });

  it('names no called loader without input as source of an orchestrator', () => {
    const text = reminder('dbo.main', 'downstream', [['dbo.main', 'dbo.load', 'exec'], ['dbo.load', 'dbo.fact', 'write']], ['dbo.main', 'dbo.load']);
    expect(line(text, '- highlight_groups.source')?.split(': ')[1]).toBe('dbo.main');
  });

  it('keeps `(none)` for a table without a link and the writers outside the scope for a called procedure', () => {
    const nodes = ['dbo.main', 'dbo.load', 'dbo.alone'].map(id => ({ id, s: 'dbo', n: id.slice(4), t: 'table' as const }));
    const text = buildSmCompletionEnvelope({
      status: 'complete', originNodeId: 'dbo.main', direction: 'downstream', edges: [['dbo.main', 'dbo.load', 'exec']], columnAspect: null,
      suggested_sections: [], node_states: [], fullNodes: nodes, detail_slots: [], outsideWriters: { 'dbo.load': ['dbo.stg'] },
    }, 'q').synthesis_reminder;
    expect(line(text, '- dbo.alone')).toBe('- dbo.alone — table: written by (none); read by (none)');
    expect(line(text, '- dbo.load')).toBe('- dbo.load — table: written by (outside scope: dbo.stg); read by (none)');
  });

  it('keeps the input of a caller that has data to pass', () => {
    const text = reminder('dbo.fact', 'upstream', [
      ['dbo.cfg', 'dbo.main', 'read'], ['dbo.main', 'dbo.load', 'exec'], ['dbo.load', 'dbo.fact', 'write'],
    ], ['dbo.main', 'dbo.load']);
    expect(line(text, '- upstream')).toMatch(/: dbo\.cfg, dbo\.load, dbo\.main$/);
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.cfg$/);
  });

  it.each(['downstream', 'bidirectional'] as const)('follows the calls of an orchestrator to the tables it fills: %s', direction => {
    for (const own of [[], [['dbo.main', 'dbo.runs', 'write']]] as Array<Array<[string, string, string]>>) {
      const text = reminder('dbo.main', direction, [
        ...own, ['dbo.main', 'dbo.load', 'exec'], ['dbo.stg', 'dbo.load', 'read'], ['dbo.load', 'dbo.fact', 'write'],
      ], ['dbo.main', 'dbo.load']);
      const ends = own.length > 0 ? 'dbo.fact, dbo.runs' : 'dbo.fact';
      expect(line(text, '- downstream')?.split(': ')[1]).toBe(own.length > 0 ? 'dbo.fact, dbo.load, dbo.runs' : 'dbo.fact, dbo.load');
      expect(line(text, '- highlight_groups.target candidates')?.split(': ')[1]).toBe(ends);
      expect(line(text, '- highlight_groups.source')).toMatch(/: (dbo\.main, )?dbo\.stg$/);
    }
  });

  it.each([
    ['a called procedure is no end', [], 'dbo.p'],
    ['the table it writes is one', [['dbo.logrun', 'dbo.runlog', 'write']], 'dbo.runlog'],
    ['a called procedure that only reads is one', [['dbo.t', 'dbo.logrun', 'read']], 'dbo.logrun'],
    ['a table behind two calls is one', [['dbo.logrun', 'dbo.sub', 'exec'], ['dbo.sub', 'dbo.runlog', 'write']], 'dbo.runlog'],
  ] as Array<[string, Array<[string, string, string]>, string]>)('ends a path at data: %s', (_name, writes, end) => {
    const text = reminder('dbo.t', 'downstream', [
      ['dbo.t', 'dbo.p', 'read'], ['dbo.p', 'dbo.logrun', 'exec'], ...writes,
    ], ['dbo.p', 'dbo.logrun']);
    expect(line(text, '- side branches')).toMatch(/: \(none\)$/);
    expect(line(text, '- highlight_groups.target')?.split(': ')[1]).toBe(end);
    expect(line(text, '- highlight_groups.source')).toMatch(/: dbo\.t$/);
  });

  it('lists no call or purge among the writers and readers outside the approved scope', () => {
    const { model, graph } = buildGraphModel({
      origin: 'dbo.p',
      nodes: [{ id: 'dbo.t', type: 'table', columns: ['id'] }, ...['p', 'q', 'load', 'purge'].map(n => ({ id: `dbo.${n}`, type: 'procedure' as const, columns: [] }))],
      edges: [['t', 'p', 'body'], ['p', 'q', 'exec'], ['load', 't', 'body'], ['purge', 't', 'body']]
        .map(([source, target, type]) => ({ source: `dbo.${source}`, target: `dbo.${target}`, type: type as 'body' | 'exec' })),
    });
    model.edges.find(edge => edge.source === 'dbo.purge')!.deleteOnly = true;
    const engine = new NavigationEngine(model, graph, undefined, {});
    engine.init({ origin: 'dbo.p', question: 'q', analysisMode: 'bb', direction: 'upstream',
      depthIntent: { upstream: { levels: 1, exactness: 'exact' }, downstream: { levels: 0, exactness: 'exact' } } });
    for (let focus = engine.getHopContext().focus_node; focus; focus = engine.getHopContext().focus_node) {
      expect(engine.submitFindings({ verdict: 'analyze', summary: 's', sections: [{ angle: 'technical', text: 's' }] })).toMatchObject({ ok: true });
    }
    const result = engine.getResult();
    expect(result.outsideWriters).toEqual({ 'dbo.t': ['dbo.load'] });
    expect(result.outsideReaders).toBeUndefined();
  });
});

describe('section suggestions supplied to synthesis', () => {
  it('places a calculation before publication and the report, including when a refresh reads its own target', () => {
    const { model, graph } = buildGraphModel({
      origin: 'dbo.report',
      nodes: [
        { id: 'dbo.report', type: 'view', columns: ['value'] },
        { id: 'dbo.publish', type: 'view', columns: ['price'] },
        { id: 'dbo.prices', type: 'table', columns: ['price'] },
        { id: 'dbo.refresh', type: 'procedure', columns: [] },
        { id: 'dbo.costs', type: 'table', columns: ['cost'] },
      ],
      edges: [
        ['costs', 'refresh'], ['refresh', 'prices'], ['prices', 'refresh'],
        ['prices', 'publish'], ['publish', 'report'], ['costs', 'report'],
      ].map(([from, to]) => ({ source: `dbo.${from}`, target: `dbo.${to}`, type: 'body' })),
    });
    const engine = new NavigationEngine(model, graph, undefined, {});
    expect(engine.init({ origin: 'dbo.report', question: 'Where does the value come from?', analysisMode: 'bb', direction: 'upstream',
      depthIntent: { upstream: { levels: 'all', exactness: 'exact' }, downstream: { levels: 0, exactness: 'exact' } } })).toMatchObject({ ok: true });
    while (engine.getHopContext().focus_node) {
      expect(engine.submitFindings({ verdict: 'analyze', summary: 's', sections: [{ angle: 'technical', text: 's' }] })).toMatchObject({ ok: true });
    }
    const suggestions = buildSmCompletionEnvelope(engine.getResult(), 'q').result.suggested_sections;
    expect(suggestions?.map(section => [...section.node_ids].sort())).toEqual([
      ['dbo.costs'], ['dbo.prices', 'dbo.refresh'], ['dbo.publish'], ['dbo.report'],
    ]);
  });
});

describe('an object that is not loaded', () => {
  it('is listed by get_object_detail without a link type', () => {
    const catalog = [
      { fullName: '[dbo].[Load]', type: 'procedure' as const, bodyScript: 'INSERT INTO etl.Target (id) SELECT id FROM dbo.Source; TRUNCATE TABLE etl.Stage; EXEC etl.Log' },
      { fullName: '[dbo].[Source]', type: 'table' as const },
      { fullName: '[etl].[Target]', type: 'table' as const },
      { fullName: '[etl].[Stage]', type: 'table' as const },
      { fullName: '[etl].[Log]', type: 'procedure' as const },
    ];
    const deps = catalog.slice(1).map(({ fullName }) => ({ sourceName: '[dbo].[Load]', targetName: fullName }));
    const model = buildModel(PARSE_RULES, catalog.slice(0, 2), deps, catalog);
    const detail = getObjectDetail(model, '[dbo].[load]') as { up: unknown; dn: Array<Record<string, unknown>> };
    expect(detail.up).toEqual([expect.objectContaining({ id: '[dbo].[source]', e: 'read' })]);
    expect(detail.dn).toEqual(['[etl].[stage]', '[etl].[target]', '[etl].[log]'].map(id => ({ id, n: id })));
  });
});
