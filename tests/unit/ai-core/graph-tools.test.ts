/*
 * `lineage_get_scope_bundle` and `lineage_get_path` on one small graph, levels and routes read off
 * it by hand:
 *
 *   src -> load -> stage -> clean -> report        load writes stage and calls audit
 *   src -> quick ----------------> report
 */
import { describe, expect, it } from 'vitest';
import { getPath, getScopeBundle } from '../../../src/ai/tools/tools';
import { TOOL_DEFS } from '../../../src/ai/tools/toolDefs';
import { WHOLE_CHAIN_DEPTH } from '../../../src/ai/tools/toolSchemas';
import type { SerializedFilterState } from '../../../src/engine/shared/bridgeContract';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { buildModel } from './helpers/engineFixture';

const nodes = Object.entries({ src: 'table', load: 'procedure', stage: 'table', clean: 'view', report: 'view', quick: 'view', audit: 'procedure' } as const)
  .map(([name, type]) => ({ id: `dbo.${name}`, type, columns: type === 'table' ? ['id'] : [] }));
const edges = ['src>load', 'load>stage', 'stage>clean', 'clean>report', 'src>quick', 'quick>report', 'load>audit']
  .map(pair => {
    const [source, target] = pair.split('>').map(name => `dbo.${name}`);
    return { source, target, type: target === 'dbo.audit' ? 'exec' as const : 'body' as const };
  });
const { model, graph } = buildModel({ origin: 'dbo.stage', nodes, edges });

/** The view with every object selected except the view `clean`. */
const withoutClean: SerializedFilterState = {
  schemas: ['dbo'], types: ['table', 'view', 'procedure', 'function', 'external'], hideIsolated: false, focusSchemas: [],
  showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: ['^dbo\\.clean$'],
};

interface Answer {
  nodes: Array<{ id: string; uh?: number; dh?: number; in_user_filter: boolean; ddl?: string; cols?: unknown[] }>;
  edges: string[][];
}

function bundle(origin: string, up: number, down: number, { filter = null as SerializedFilterState | null, dml = true, ddl = false,
  cap = 30, answerOnly = false as 'follow_up' | false, of = model } = {}) {
  const budget = shippedTurnBudget(0, { discoveryNodeCap: cap, discoveryTokenBudget: 1000 });
  const input = { origin: `dbo.${origin}`, upstream_depth: up, downstream_depth: down, include_ddl: ddl, include_dml: dml };
  return getScopeBundle(of, graph, filter, input, budget, answerOnly) as unknown as Answer;
}
const short = (id: string) => id.slice('dbo.'.length);
/** `name uh dh` per object, `-` off that side. */
const levels = (answer: Answer) => answer.nodes.map(n => `${short(n.id)} ${n.uh ?? '-'} ${n.dh ?? '-'}`).sort();
const links = (answer: { edges: string[][] }) => answer.edges.map(([from, to, type]) => `${short(from)}>${short(to)} ${type}`).sort();
const marked = (answer: { nodes: Answer['nodes'] }) => answer.nodes.map(n => `${short(n.id)} ${n.in_user_filter}`);

describe('lineage_get_scope_bundle', () => {
  it('walks each side to its own depth and gives every object its level and typed links', () => {
    const answer = bundle('stage', 1, 2);
    expect(levels(answer)).toEqual(['clean - 1', 'load 1 -', 'report - 2', 'stage 0 0']);
    expect(links(answer)).toEqual(['clean>report read', 'load>stage write', 'stage>clean read']);
  });

  it('follows a side of depth -1 to its end', () => {
    expect(levels(bundle('report', WHOLE_CHAIN_DEPTH, 0))).toEqual(['clean 1 -', 'load 3 -', 'quick 1 -', 'report 0 0', 'src 2 -', 'stage 2 -']);
  });

  it('keeps reads only without DML: neither the write nor the call of a procedure', () => {
    const answer = bundle('load', 1, 1, { dml: false });
    expect(links(answer)).toEqual(['src>load read']);
    expect(levels(answer)).toEqual(['load 0 0', 'src 1 -']);
  });

  it('stops where the user filter hides an object', () => {
    expect(levels(bundle('stage', 0, WHOLE_CHAIN_DEPTH, { filter: withoutClean }))).toEqual(['stage 0 0']);
  });

  it('serves the origin levels promised by the tool description when one side is disabled', () => {
    const tool = TOOL_DEFS.find(def => def.name === 'lineage_get_scope_bundle');
    expect(tool?.modelDescription).toContain('the origin is 0 on both');
    for (const [up, down] of [[1, 0], [0, 1]]) {
      const { nodes } = bundle('stage', up, down);
      expect(nodes.find(n => n.id === 'dbo.stage')).toMatchObject({ uh: 0, dh: 0 });
    }
  });

  it('walks the whole model from an origin the filter hides and marks it as outside', () => {
    expect(marked(bundle('clean', 1, 1, { filter: withoutClean })).sort()).toEqual(['clean false', 'report true', 'stage true']);
  });

  it('refuses a scope over the object cap; only a turn that can start an exploration is offered it', () => {
    // Six objects feed `report`, itself included.
    expect(bundle('report', WHOLE_CHAIN_DEPTH, 0, { cap: 6 }).nodes).toHaveLength(6);
    const first = bundle('report', WHOLE_CHAIN_DEPTH, 0, { cap: 5 });
    expect(first).toMatchObject({ code: 'over_discovery_budget', detail: { counts: { nodes: 6 },
      scope_proposal: { origin: 'dbo.report', upstream_depth: WHOLE_CHAIN_DEPTH, downstream_depth: 0 } } });
    const later = bundle('report', WHOLE_CHAIN_DEPTH, 0, { cap: 5, answerOnly: 'follow_up' });
    expect(later).toMatchObject({ code: 'over_discovery_budget' });
    expect(later).not.toHaveProperty('detail.scope_proposal');
  });

  it('serves SQL and columns only on request, and only then counts them against the token budget', () => {
    const answer = bundle('load', 1, 0, { ddl: true });
    const byName = new Map(answer.nodes.map(n => [short(n.id), n]));
    expect(byName.get('load')!.ddl).toBe('-- dbo.load');
    expect(byName.get('src')!.cols).toEqual([expect.objectContaining({ n: 'id' })]);
    const long = { ...model, nodes: model.nodes.map(n => (n.id === 'dbo.load' ? { ...n, bodyScript: 'SELECT column_name FROM t; '.repeat(1000) } : n)) };
    expect(bundle('load', 1, 0, { of: long }).nodes).toHaveLength(2);
    expect(bundle('load', 1, 0, { of: long, ddl: true })).toMatchObject({ code: 'over_discovery_budget' });
  });

  it('refuses a call that asks for no level on either side', () => {
    expect(bundle('stage', 0, 0)).toMatchObject({ code: 'asymmetric_depth_both_zero' });
  });
});

describe('lineage_get_path', () => {
  const path = (start: string, end: string, { filter = null as SerializedFilterState | null, dml = true } = {}) =>
    getPath(model, filter, { start: `dbo.${start}`, end: `dbo.${end}`, include_dml: dml }) as { found: boolean; nodes: Answer['nodes']; edges: string[][] };

  it('lists the shorter of two routes in the order the data flows', () => {
    const answer = path('src', 'report');
    expect(answer.found).toBe(true);
    expect(answer.nodes.map(n => short(n.id))).toEqual(['src', 'quick', 'report']);
    expect(links(answer)).toEqual(['quick>report read', 'src>quick read']);
  });

  it('answers not found when two objects only feed the same one', () => {
    expect(path('quick', 'clean')).toMatchObject({ found: false, nodes: [], edges: [] });
  });

  it('finds no route over a write once DML is left out', () => {
    expect(path('src', 'stage').found).toBe(true);
    expect(path('src', 'stage', { dml: false }).found).toBe(false);
  });

  it('searches the whole model and marks what the user filter hides', () => {
    expect(marked(path('stage', 'report', { filter: withoutClean }))).toEqual(['stage true', 'clean false', 'report true']);
  });

  it('names each end the model does not hold', () => {
    expect(path('nowhere', 'missing')).toMatchObject({ code: 'not_found', issuePaths: ['start', 'end'] });
  });
});
