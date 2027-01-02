/** Own parse rules of a user: what they add or replace, the names they accept, the log lines. */

import { readFileSync } from 'fs';
import * as yaml from 'js-yaml';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildModel } from '../../../src/engine/modelBuilder';
import { filterBySchemas } from '../../../src/engine/shared/modelFilters';
import { compileParseRules, parseSqlBody } from '../../../src/engine/sqlBodyParser';
import { Logger } from '../../../src/utils/log';
import { expected, lineageOf, tables } from '../helpers/loadPaths';
import type { SourceObject } from '../helpers/loadPaths';
import { bracket, rootPath } from '../helpers/testUtils';

/** A rule for the procedure `dbo.p`; a test names the fields it is about. */
const rule = (fields: Record<string, unknown>) => ({ name: 'own', objects: ['dbo\\.p'], ...fields });
/** `-- in: a.b, c.d` is read and `-- out: e.f` is written. */
const TAGS = { source: '-- in:(.*)', target: '-- out:(.*)' };

interface Setup {
  objects?: SourceObject[];
  listed?: string[];
  database?: string;
  caseSensitive?: boolean;
}

function build(rules: unknown[], sql: string, setup: Setup = {}) {
  const compiled = compileParseRules({ rules });
  expect(compiled.errors).toEqual([]);
  const objects = [
    ...(setup.objects ?? tables('dbo.S1 dbo.S2 dbo.T1 dbo.T2')),
    { name: 'dbo.q', type: 'procedure' as const, sql: 'SELECT 1' },
    { name: 'dbo.p', type: 'procedure' as const, sql },
  ].map(object => ({ fullName: bracket(object.name), type: object.type ?? 'table', bodyScript: object.sql }));
  const listed = (setup.listed ?? []).map(name => ({ sourceName: '[dbo].[p]', targetName: bracket(name) }));
  const debug: string[] = [];
  const logger = Logger.create({
    debug: line => debug.push(line), info: () => undefined, warn: () => undefined, error: () => undefined,
  }, 'Parse');
  const model = buildModel(compiled.rules, objects, listed, objects, setup.database, true, logger, setup.caseSensitive);
  return { model, links: lineageOf(model), lines: debug.filter(line => line.includes('Parse rule')) };
}

const BODY = 'SELECT * FROM dbo.S1\n-- in: dbo.S2\n-- out: dbo.T1';

it('gives a rule set that cannot be changed, as every load shares it', () => {
  expect(Object.isFrozen(compileParseRules({ rules: [] }).rules)).toBe(true);
});

describe('replace', () => {
  it('runs only the rule: the links of the parser and of the database are gone', () => {
    const { links } = build([rule({ ...TAGS, replace: true })], BODY, { listed: ['dbo.T2'] });
    expect(links).toEqual(expected('p>t1, s2>p'));
  });

  it('adds by default: the links of both, none twice', () => {
    const { links, model } = build([rule(TAGS)], `${BODY}\n-- in: dbo.S1`, { listed: ['dbo.T2'] });
    expect(links).toEqual(expected('p>t1, s1>p, s2>p, t2>p'));
    expect(model.edges).toHaveLength(4);
  });

  it('leaves no link from the SQL when the rule finds nothing, and logs one line', () => {
    const { links, lines } = build([rule({ source: 'NOTHING (\\S+)', replace: true })], BODY, { listed: ['dbo.T2'] });
    expect(links).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/Parse rule own on dbo\.p: found nothing$/)]);
  });

  it('clears the Write target mark and sets the right write link on an ambiguous joined CTE', () => {
    const sql = 'WITH q AS (SELECT flag, x FROM dbo.T1 t JOIN dbo.S1 s ON s.tid = t.id) UPDATE q SET flag = 1\n-- in: dbo.T1, dbo.S1\n-- out: dbo.T1';
    const withoutRule = build([], sql);
    expect(withoutRule.links).toEqual(expected('s1>p, t1>p'));
    expect(withoutRule.model.nodes.find(node => node.name === 'p')?.unsupported).toEqual(['Write target']);

    const withRule = build([rule({ ...TAGS, replace: true })], sql);
    expect(withRule.links).toEqual(expected('p>t1, s1>p, t1>p'));
    expect(withRule.model.nodes.find(node => node.name === 'p')?.unsupported).toBeUndefined();
  });
});

describe('verify', () => {
  const sql = '-- in: dbo.S1, dbo.Gone, Other.dbo.Far, hr.Away';

  it('lists an unknown name by default and links a known one and one of another database', () => {
    const { links, model } = build([rule(TAGS)], sql);
    expect(links).toEqual(expected('?gone, ?hr.away, other.dbo.far>p, s1>p'));
    expect(model.nodes.find(node => node.name === 'p')?.notLoaded).toEqual(['[dbo].[gone]', '[hr].[away]']);
  });

  it('draws an unknown name as not verified without it, the other names as before', () => {
    const { links, model } = build([rule({ ...TAGS, verify: false })], sql);
    expect(links).toEqual(expected('gone>p, hr.away>p, other.dbo.far>p, s1>p'));
    expect(model.nodes.filter(node => node.externalType).map(node => [node.schema, node.name, node.externalType]))
      .toEqual([['dbo', 'Gone', 'unverified'], ['dbo', 'far', 'db'], ['hr', 'Away', 'unverified']]);
    expect(model.catalog['[hr].[away]']).toEqual({ schema: 'hr', name: 'Away', type: 'external', externalType: 'unverified' });
    expect(model.schemas.map(schema => schema.name)).toEqual(['dbo']);
  });

  it('keeps such an object in a schema selection, also with external references hidden', () => {
    const { model } = build([rule({ ...TAGS, verify: false })], '-- in: hr.Away');
    const selected = filterBySchemas(model, new Set(['dbo']));
    expect(selected.nodes.map(node => node.name)).toContain('Away');
  });

  it('logs an unknown name it accepts as not in the model', () => {
    const { lines } = build([rule({ ...TAGS, verify: false })], '-- in: dbo.Gone');
    expect(lines).toEqual([expect.stringMatching(/added; source: dbo\.Gone; not in the model: dbo\.Gone$/)]);
  });

  it('takes a name one of two rules accepts unchecked as accepted', () => {
    const rules = [rule({ name: 'a', ...TAGS, verify: false }), rule({ name: 'b', ...TAGS })];
    for (const order of [rules, [...rules].reverse()]) {
      expect(build(order, '-- out: hr.Away').links).toEqual(['p>hr.away']);
    }
  });
});

describe('objects', () => {
  const links = (objects: string[], caseSensitive = false) =>
    build([rule({ ...TAGS, objects })], '-- in: dbo.S1', { caseSensitive }).links;

  it.each([
    ['the whole name', ['dbo\\.p'], ['S1>p']],
    ['one of several entries', ['dbo\\.other', 'dbo\\..'], ['S1>p']],
    ['only a part of the name', ['p', 'dbo\\.', 'bo\\.p', 'dbo\\.|x'], []],
  ])('takes %s', (_case, objects, found) => {
    expect(links(objects)).toEqual(found.map(link => link.toLowerCase()));
  });

  it('follows the case of the database', () => {
    expect(links(['DBO\\.P'])).toEqual(['s1>p']);
    expect(links(['DBO\\.P'], true)).toEqual([]);
    expect(links(['dbo\\.p'], true)).toEqual(['S1>p']);
  });

  it('leaves an object that does not match with its links', () => {
    expect(build([rule({ ...TAGS, objects: ['dbo\\.q'], replace: true })], BODY).links).toEqual(['s1>p']);
  });
});

describe('Unicode properties', () => {
  const objects = tables('dbo.Größe dbo.Ünit');

  it('name letters of any language in `source` and `target`', () => {
    const rules = [rule({ source: 'in: ([\\p{L}_.]+)', target: 'out: (\\P{Zs}+)' })];
    expect(build(rules, '-- in: dbo.Größe\n-- out: dbo.Ünit', { objects }).links).toEqual(expected('größe>p, p>ünit'));
  });

  it.each([
    ['any case in a case-insensitive database', 'DBO\\.\\p{L}', false, ['s1>p']],
    ['the exact case in a case-sensitive one', 'dbo\\.\\p{Ll}', true, ['S1>p']],
    ['no other case in a case-sensitive one', 'dbo\\.\\p{Lu}', true, []],
    ['both cases of a letter when case does not count', 'dbo\\.\\p{Lu}', false, ['s1>p']],
  ])('name an object in `objects`: %s', (_case, object, caseSensitive, links) => {
    expect(build([rule({ ...TAGS, objects: [object] })], '-- in: dbo.S1', { caseSensitive }).links).toEqual(links);
  });

  it.each([
    ['none, beside an escape of the plain mode', '\\-\\- in:(.*)', '-- in: dbo.S1'],
    ['an escaped backslash before p{', '\\-\\- \\\\p{L} (\\S+)', '-- \\p{L} dbo.S1'],
    ['a backslash before a property', '\\\\\\p{L}+ (\\S+)', '-- \\Ü dbo.S1'],
  ])('take a property only behind an odd number of backslashes: %s', (_case, source, sql) => {
    expect(build([rule({ source })], sql).links).toEqual(['s1>p']);
  });

  it('change nothing in the other expression of the rule', () => {
    const rules = [rule({ source: 'in: ([\\p{L}\\d.]+)', target: '\\-\\- out:(.*)' })];
    expect(build(rules, '-- in: dbo.S1\n-- out: dbo.T1').links).toEqual(expected('p>t1, s1>p'));
  });
});

it('compiles an `objects` expression when the rules load, not again per object', () => {
  const { rules } = compileParseRules({ rules: [rule({ ...TAGS, objects: ['dbo\\.marker'] })] });
  const compiled: string[] = [];
  vi.stubGlobal('RegExp', new Proxy(RegExp, {
    construct: (target, args) => {
      compiled.push(String(args[0]));
      return Reflect.construct(target, args);
    },
  }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const applied = ['dbo.other', 'dbo.marker'].flatMap(object =>
    [false, true].map(caseSensitive => parseSqlBody(rules, 'SELECT 1', object, caseSensitive).rules.length));
  expect(applied).toEqual([0, 0, 1, 1]);
  expect(compiled.filter(pattern => pattern.includes('marker'))).toEqual([]);
});

describe('the expressions', () => {
  it.each([
    ['a line comment', '-- in: dbo.S1', 'in:(.*)'],
    ['a block comment', '/* in: dbo.S1 */', 'in:(.*)'],
    ['dynamic SQL in a string', "EXEC ('SELECT * FROM dbo.S1')", 'FROM ([\\w.]+)'],
    ['an own tag', '--<reads>dbo.S1</reads>', '<reads>(.*?)</reads>'],
    ['a text over several lines', '/* uses\n dbo.S1\n done */', 'uses([\\s\\S]*?)done'],
    ['a lookbehind without a group', '-- dbo.S1', '(?<=-- )\\S+'],
    ['a call argument', "SELECT Load('dbo.S1')", "Load\\('([^']+)'\\)"],
    ['any case', '-- IN: dbo.S1', 'in:(.*)'],
  ])('read the raw SQL: %s', (_case, sql, source) => {
    expect(build([rule({ source })], sql).links).toEqual(['s1>p']);
  });

  it('end at the line with a period', () => {
    expect(build([rule({ source: 'in:(.*)' })], '-- in: dbo.S1\n-- dbo.S2').links).toEqual(['s1>p']);
  });

  it('give no name where the group took no part in the match', () => {
    expect(build([rule({ source: 'from-nowhere|in:(dbo\\.\\w+)', replace: true })], '-- from-nowhere').links).toEqual([]);
  });
});

describe('the names found', () => {
  it('takes brackets, a database in front and the own database, and calls a procedure that is written', () => {
    const { links } = build([rule(TAGS)], '-- in: [dbo].[S1], Own.dbo.S2, [Other].dbo.[Far one]\n-- out: dbo.q, "dbo"."T1"',
      { database: 'Own' });
    expect(links).toEqual(expected('other.dbo.far one>p, p>q:exec, p>t1, s1>p, s2>p'));
  });

  it('draws what a rule states a view changes, which SQL alone cannot say', () => {
    const objects = [...tables('dbo.T1'), { name: 'dbo.v', type: 'view' as const, sql: 'SELECT 1 -- out: dbo.T1' }];
    expect(build([rule({ ...TAGS, objects: ['dbo\\.v'] })], 'SELECT 1', { objects }).links).toEqual(['v>t1']);
  });

  it('takes no name across a period that ends a sentence', () => {
    expect(build([rule({ source: '-- reads:(.*)' })], '-- reads: dbo.S1. Nightly.').links).toEqual(['s1>p']);
  });

  it('gives a name without schema no link, also when the database lists one object of that name', () => {
    const { links, lines } = build([rule({ source: 'in:(.*)', replace: false })], '-- in: T2, Own..S1, @rows, #temp',
      { listed: ['dbo.T2'], database: 'Own' });
    expect(links).toEqual(['t2>p']);
    expect(lines).toEqual([expect.stringMatching(/added; source: T2, Own\.\.S1; without schema: T2, Own\.\.S1$/)]);
  });
});

describe('several rules on one object', () => {
  it('joins their links, and one that replaces switches the parser off', () => {
    const rules = [rule({ name: 'in', source: TAGS.source }), rule({ name: 'out', target: TAGS.target, replace: true })];
    expect(build(rules, BODY).links).toEqual(expected('p>t1, s2>p'));
    expect(build([rules[0]], BODY).links).toEqual(expected('s1>p, s2>p'));
  });
});

describe('debug lines of a rule', () => {
  it('names the object, the rule, what it found and what gives no link', () => {
    const { lines } = build([rule({ ...TAGS, replace: true })], '-- in: dbo.S1, dbo.Gone, S2\n-- out: dbo.T1');
    expect(lines).toEqual([expect.stringMatching(
      /Parse rule own on dbo\.p: replaced; source: dbo\.S1, dbo\.Gone, S2; target: dbo\.T1; not in the model: dbo\.Gone; without schema: S2$/)]);
  });

  it('names a name found twice once', () => {
    const { lines } = build([rule({ source: TAGS.source })], '-- in: dbo.S1, dbo.Gone\n-- in: dbo.S1, dbo.Gone');
    expect(lines).toEqual([expect.stringMatching(/added; source: dbo\.S1, dbo\.Gone; not in the model: dbo\.Gone$/)]);
  });

  it('is one line whatever a found name holds', () => {
    const { lines } = build([rule(TAGS)], 'SELECT 1 /* in: [dbo].[a\nb] */');
    expect(lines).toEqual([expect.not.stringContaining('\n')]);
  });
});

describe('the examples that ship', () => {
  const examples = (text: string): unknown[] => (yaml.load(text) as { rules: unknown[] }).rules;

  it('load from the comments of the rule file', () => {
    const file = readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8');
    const commented = file.slice(file.indexOf('# rules:'), file.indexOf('\nrules: []')).replace(/^# ?/gm, '');
    const compiled = compileParseRules({ rules: examples(commented) });
    expect(compiled.errors).toEqual([]);
    expect(compiled.rules.length).toBeGreaterThan(0);
  });

  const doc = readFileSync(rootPath('docs/PARSE_RULES.md'), 'utf-8');
  const blocks = (language: string) =>
    doc.split('```' + language + '\n').slice(1).map(rest => rest.split('```')[0]);

  it.each([
    [0, 'etl.LoadOrders', 'stage.Orders stage.OrderLines dbo.Orders etl.RunTemplate',
      'etl.loadorders>etl.runtemplate:exec, etl.loadorders>orders, stage.orderlines>etl.loadorders, stage.orders>etl.loadorders'],
    [1, 'stage.LoadCustomers', 'stage.Customers stage.CustomerFile',
      'erp.customers>stage.loadcustomers, stage.customerfile>stage.loadcustomers, stage.loadcustomers>stage.customers'],
  ])('give the links the documentation states, example %i', (at, name, objects, links) => {
    const compiled = compileParseRules({ rules: examples(blocks('yaml')[at]) });
    expect(compiled.errors).toEqual([]);
    const catalog = [
      ...objects.split(' ').map(object => ({ fullName: bracket(object), type: object.endsWith('Template') ? 'procedure' as const : 'table' as const })),
      { fullName: bracket(name), type: 'procedure' as const, bodyScript: blocks('sql')[at] },
    ];
    expect(lineageOf(buildModel(compiled.rules, catalog, [], catalog))).toEqual(expected(links));
  });
});

it('reports malformed rule records and identifies the field with an invalid expression', () => {
  const { rules, errors } = compileParseRules({ rules: [
    null, { name: 'invalid target', objects: ['.+'], target: '[' },
  ] });
  expect(rules).toHaveLength(0);
  expect(errors[0]).toMatch(/^rule 1:/);
  expect(errors[1]).toMatch(/invalid target:.*invalid regular expression.*unterminated/i);
  expect(errors.every(error => !/\s{2,}/.test(error))).toBe(true);
});

it('applies named rules only to a supplied object and uses the default case-insensitive policy', () => {
  const { rules } = compileParseRules({ rules: [rule({ objects: ['.+'], source: 'source (\\S+)' })] });
  expect(parseSqlBody(rules, '-- source dbo.T').rules).toHaveLength(0);
  const named = compileParseRules({ rules: [rule({ objects: ['DBO\\.P'], source: 'source (\\S+)' })] });
  expect(parseSqlBody(named.rules, '-- source dbo.T', 'dbo.p').names.map(n => n.parts)).toEqual([['dbo','T']]);
});

it('ignores a matched alternative when capture group one did not participate', () => {
  const { rules } = compileParseRules({ rules: [rule({ objects: ['dbo\\.p'], source: 'tag(?: (dbo\\.A)| none)' })] });
  expect(parseSqlBody(rules, '-- tag none; tag dbo.A', 'dbo.p').names.map(n => n.parts)).toEqual([['dbo', 'A']]);
});

it('logs the result of each rule separately from other rules and the built-in reader', () => {
  const { lines } = build([
    rule({ name: 'first', source: 'first (\\S+)' }), rule({ name: 'second', source: 'second (\\S+)' }),
  ], 'SELECT * FROM dbo.T1; -- first dbo.S1 second dbo.S2');
  expect(lines).toEqual([
    expect.stringMatching(/Parse rule first on dbo\.p: added; source: dbo\.S1$/),
    expect.stringMatching(/Parse rule second on dbo\.p: added; source: dbo\.S2$/),
  ]);
});
