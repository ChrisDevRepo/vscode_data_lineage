/**
 * The lineage of a database, complete: every object, link and unresolved reference as sorted JSON
 * and every walk as a checksum per start and kind, against the stored files. graphology over the
 * same links judges the walks, and each body with SQL keeps its links when written another way.
 * By default: the three shipped databases and `tests/fixtures/lineage/`.
 * After an intended change run `npm run test:bfs -- -u` and check every changed line in the SQL.
 *
 * Other inputs come through the environment: `LINEAGE_DATABASES` folder of dacpacs,
 * `LINEAGE_ONLY` one of its names or `none`; `LINEAGE_STORED` the stored JSON compared with;
 * `LINEAGE_EXPECTED` comma separated files `{reason: {section: [difference]}}`: a difference not
 * listed fails, as does a listed one not seen; `LINEAGE_OUT` where results are written (without
 * `EXPECTED` nothing is compared); `LINEAGE_SQL` SQL with its links, `LINEAGE_GRAPHS` graphs;
 * `LINEAGE_WALK_CODE` checksum of the walk code (equal code on an equal graph is not walked),
 * `LINEAGE_CACHE` folder that keeps walks; `LINEAGE_RULES` rules file instead of the shipped one.
 */
import { createHash, type Hash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import Graph from 'graphology';
import { connectedComponents } from 'graphology-components';
import { singleSourceLength } from 'graphology-shortest-path/unweighted';
import * as yaml from 'js-yaml';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildBareGraph, columnTraceGraph } from '../../../src/ai/support/graphUtils';
import { extractDacpac } from '../../../src/engine/dacpacExtractor';
import { bfsReachable } from '../../../src/engine/graphGuards';
import { buildModel } from '../../../src/engine/modelBuilder';
import { computeShortestPath, resolveBfsGraph, traceNodeWithLevels } from '../../../src/engine/shared/lineageTrace';
import { compileParseRules } from '../../../src/engine/sqlBodyParser';
import { extractExternalRefs, parseSqlBody } from '../helpers/bodyNames';
import { within } from '../helpers/timeLimit';
import type { RawParseRulesConfig } from '../../../src/engine/sqlBodyParser';
import { canPruneTraceNode, traceSidePruneChoices, unionConnectingPaths } from '../../../src/engine/traceScope';
import type { DatabaseModel } from '../../../src/engine/types';
import { splitSqlName, stripBrackets } from '../../../src/utils/sql';

const {
  LINEAGE_DATABASES: FOLDER, LINEAGE_ONLY: ONLY, LINEAGE_STORED: STORED, LINEAGE_EXPECTED: EXPECTED,
  LINEAGE_OUT: OUT, LINEAGE_SQL: SQL, LINEAGE_GRAPHS: GRAPHS, LINEAGE_WALK_CODE: WALK_CODE = '',
  LINEAGE_CACHE: CACHE, LINEAGE_RULES: RULES,
} = process.env;
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const THIS_FILE = readFileSync(fileURLToPath(import.meta.url), 'utf8');
const AW = 'tests/fixtures/AdventureWorks2025_AI.dacpac';
const SHIPPED = [AW, 'tests/fixtures/AdventureWorks_sdk-style.dacpac', 'assets/demo.dacpac'];
const ALL: [name: string, path: string][] = FOLDER
  ? readdirSync(FOLDER, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.dacpac')).sort()
    .map(file => [file.slice(0, -'.dacpac'.length), join(FOLDER, file)])
  : SHIPPED.map(path => [basename(path, '.dacpac'), join(ROOT, path)]);
const DATABASES = ALL.filter(([name]) => !ONLY || name === ONLY);
const WRITING = Boolean(OUT && !EXPECTED);
const LONG = 3_600_000;
const rules = compileParseRules(yaml.load(readFileSync(RULES ?? join(ROOT, 'assets/defaultParseRules.yaml'), 'utf8')) as RawParseRulesConfig).rules;

const sorted = (items: Iterable<string>) => [...items].sort();
/** Sorted lines, a repeated one numbered: the sets of two sides differ where their texts do. */
function numbered(lines: string[]): string[] {
  let count = 1;
  return lines.sort().map((line, i) => ((count = line === lines[i - 1] ? count + 1 : 1) > 1 ? `${line} (${count})` : line));
}
const json = (value: unknown) => `${JSON.stringify(value, null, 1)}\n`;
const sha = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 12);
const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const stored = <T>(name: string) => read<T>(join(STORED!, `${name}.json`));
const snapshot = (name: string) => join(ROOT, 'tests/fixtures/lineage', `${name}.json`);
function write(name: string, value: unknown, text = json(value)): void {
  if (!OUT) return;
  const file = join(OUT, `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Differences that are listed as expected, per section. */
const LISTED: Record<string, string[]> = {};
for (const file of EXPECTED?.split(',') ?? []) {
  for (const sections of Object.values(read<Record<string, Record<string, string[]>>>(file))) {
    for (const [section, entries] of Object.entries(sections)) (LISTED[section] ??= []).push(...entries);
  }
}

/** The differences of a section must be the listed ones, byte for byte. */
function listed(section: string, found: string[]): void {
  if (found.length) write(`${section}.difference`, sorted(found));
  const actual = sorted(found), expected = sorted(LISTED[section] ?? []);
  const has = new Set(actual), known = new Set(expected);
  const unlisted = actual.filter(entry => !known.has(entry)), unseen = expected.filter(entry => !has.has(entry));
  const first = (entries: string[]) => entries.slice(0, 5).join('; ');
  // Both counts stand first: the short summary cuts the line.
  expect(actual.join('\n'), `${section}: ${unlisted.length} not listed and ${unseen.length} listed and not seen; not listed: ${first(unlisted)}; not seen: ${first(unseen)}`)
    .toBe(expected.join('\n'));
}

type Lineage = { objects: string[]; flags: string[]; links: string[]; references: string[] };

/** One sorted line per object, object mark, link with its marks, and reference of the model. */
function lineageOf({ nodes, edges, warnings = [], parseStats }: DatabaseModel): Lineage {
  const references = {
    warning: warnings,
    unresolved: parseStats?.droppedRefs,
    unreadable: parseStats?.unreadableDefinitions,
    unrelated: parseStats?.spDetails.flatMap(sp => sp.unrelated.map(ref => [sp.name, ref])),
    excluded: parseStats?.spDetails.flatMap(sp => (sp.excluded ?? []).map(ref => [sp.name, ref])),
  };
  return {
    objects: numbered(nodes.map(({ id, type }) => `${id} ${type}`)),
    flags: numbered(nodes.flatMap(({ id, externalType, externalUrl, externalDatabase, definitionUnreadable, unsupported, notLoaded }) =>
      Object.entries({ externalType, externalUrl, externalDatabase, definitionUnreadable, unsupported, notLoaded })
        // The order of a list of names says nothing.
        .filter(([, value]) => value !== undefined).map(([mark, value]) => `${id} ${mark} ${JSON.stringify(Array.isArray(value) ? sorted(value) : value)}`))),
    links: numbered(edges.map(({ source, target, type, ...flags }) => `${source} -> ${target} ${[type, ...Object.keys(flags)].join(' ')}`)),
    references: numbered(Object.entries(references).flatMap(([kind, list]) => (list ?? []).map(ref => `${kind} ${JSON.stringify(ref)}`))),
  };
}

function difference(before: Lineage, after: Lineage): string[] {
  return (['objects', 'flags', 'links', 'references'] as const).flatMap((kind) => {
    const old = new Set(before[kind]), now = new Set(after[kind]), one = kind.slice(0, -1);
    return [...before[kind].filter(line => !now.has(line)).map(line => `lost ${one} ${line}`),
      ...after[kind].filter(line => !old.has(line)).map(line => `added ${one} ${line}`)];
  });
}

/** The model a walk runs on, from the JSON: its order is that of the lines, not the extraction. */
function modelOf({ objects, links }: Lineage): DatabaseModel {
  const nodes = objects.map((line) => {
    const [, id, type] = /^(.*?\]) ([a-z]+)/.exec(line)!;
    const [schema, name] = splitSqlName(id).map(stripBrackets);
    return { id, type, schema, name };
  });
  const edges = links.map((line) => {
    const [source, rest] = line.split(' -> ');
    const end = rest.lastIndexOf(']') + 1, [type, ...flags] = rest.slice(end + 1).split(' ');
    return { source, target: rest.slice(0, end), type, ...Object.fromEntries(flags.map(flag => [flag, true])) };
  });
  return { nodes, edges } as unknown as DatabaseModel;
}

const LEVELS = [[1, 0], [0, 1], [1, 1], [2, 1], [0, 3], [3, 0], [2, 2], [99, 0], [0, 99], [99, 99]];
/** The kinds of walk a version has: an older one has no shared walk and fewer of them. */
const KINDS = ['trace', 'paths', 'connect', 'prune',
  ...(typeof traceSidePruneChoices === 'function' ? ['levels', 'prune-level', 'choices', 'hidden-start', 'columns'] : [])];
type Sums = Record<string, Record<string, string>>;
/**
 * A walk is asked for every target with a path either way. Those without one all give "no path": up
 * to `FULL` objects each is asked, above it `APART` of them from each start, in turns.
 */
const FULL = 400, APART = 8;

/** A name as one number, 40 bits of its checksum: one object or link more moves no other number. */
const number = (name: string) => createHash('sha1').update(name).digest().readUIntBE(0, 5);

/**
 * Every walk of `graph` from every object. `sums` holds per start and kind the checksum of what the
 * walk gives; `wrong` what graphology over the same links contradicts. Objects and links are
 * numbers taken from their names: one more or less leaves every other walk's checksum.
 */
function walkGraph(graph: Graph, kinds: ReadonlySet<string>, prefix: string, sums: Sums, wrong: string[]): void {
  const nodes = graph.nodes(), code = new Map(nodes.map(id => [id, number(id)]));
  const linkCode = new Map(graph.edges().map(edge => [edge, number(`${graph.source(edge)}\n${graph.target(edge)}`)]));
  if ([code, linkCode].some(numbers => new Set(numbers.values()).size !== numbers.size)) throw new Error('two names have one number');
  // A set as its numbers in rising order: the same set gives the same bytes without its names.
  const objectsOf = (ids: Iterable<string>) => Float64Array.from(ids, id => code.get(id)!).sort();
  const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.prototype.every.call(a, (value, i) => value === b[i]);
  // The second object some walks ask for is the next one in the order of the numbers.
  const ring = [...nodes].sort((a, b) => code.get(a)! - code.get(b)!), place = new Map(ring.map((id, i) => [id, i]));
  const up = new Graph({ type: 'directed' });
  for (const id of nodes) up.addNode(id);
  graph.forEachEdge((_edge, _data, source, target) => up.mergeEdge(target, source));
  const component = new Map(connectedComponents(graph).flatMap((members) => {
    const all = objectsOf(members);
    return members.map(id => [id, all] as const);
  }));
  const sides = ['upstream', 'downstream'] as ('upstream' | 'downstream')[];
  /** One reported level as one number; `side` 0 is upstream. */
  const step = (id: string, side: number, level: number) => (code.get(id)! * 2 + side) * 1000 + level;
  nodes.forEach((node) => {
    const out: Record<string, Hash> = {};
    const put = (kind: string, ...parts: (string | NodeJS.TypedArray)[]) => {
      if (!kinds.has(kind)) return;
      const hash = (out[kind] ??= createHash('sha1'));
      for (const part of parts) hash.update(`${part.length}:`).update(part);
    };
    const cut = (ids: Iterable<string> | undefined, other: string) => (ids ? objectsOf(ids) : other);
    const bad = (walk: string) => wrong.push(`wrong walk ${prefix}${walk} from ${node}`);
    const lengths = { upstream: singleSourceLength(up, node), downstream: singleSourceLength(graph, node) };
    const found = sides.map(side => Object.entries(lengths[side]));
    if (!prefix && !same(objectsOf(bfsReachable(graph, node, new Set())), component.get(node)!)) bad('reach');
    for (const [upDepth, downDepth] of LEVELS) {
      const reached: number[] = [];
      const walk = traceNodeWithLevels(graph, node, upDepth, downDepth, (id, side, level) => reached.push(step(id, sides.indexOf(side), level)));
      const within = [upDepth, downDepth].flatMap((depth, side) => (depth ? found[side] : [])
        .filter(([, level]) => level <= depth).map(([id, level]) => ({ id, step: step(id, side, level) })));
      const objects = new Set([node, ...within.map(({ id }) => id)]);
      const walked = objectsOf(walk.nodeIds), links = Float64Array.from(walk.edgeIds, edge => linkCode.get(edge)!).sort();
      // A walk holds every link between its objects: its links end there, and as many exist.
      let between = 0;
      for (const id of objects) graph.forEachOutNeighbor(id, (next) => { if (objects.has(next)) between++; });
      const levels = Float64Array.from(reached).sort();
      if (!same(walked, objectsOf(objects)) || links.length !== between
        || [...walk.edgeIds].some(edge => !objects.has(graph.source(edge)) || !objects.has(graph.target(edge)))
        // An older walk reports no level, so there is none to judge.
        || (KINDS.includes('levels') && !same(levels, Float64Array.from(within, ({ step }) => step).sort()))) bad(`${upDepth}/${downDepth}`);
      const depths = Uint32Array.of(upDepth, downDepth);
      put('trace', depths, walked, links);
      put('levels', depths, levels);
    }
    // One pass per side tells which objects have a path either way.
    const joined = (to: string) => to in lengths.downstream || to in lengths.upstream;
    const apart = nodes.filter(to => !joined(to)), every = nodes.length <= FULL ? 1 : Math.ceil(apart.length / APART);
    const asked = new Set(apart.filter(to => (code.get(node)! + code.get(to)!) % every === 0));
    for (const to of nodes) {
      if (!joined(to) && !asked.has(to)) continue;
      const route = computeShortestPath(graph, node, to), path = route ? [...route.nodeIds] : [];
      const distance = lengths.downstream[to] ?? lengths.upstream[to];
      const [first, last] = to in lengths.downstream ? [node, to] : [to, node];
      const right = distance === undefined ? route === null : path.length === distance + 1 && route?.edgeIds.size === distance
        && path[0] === first && path.at(-1) === last
        && path.slice(1).every((id, k) => graph.hasEdge(path[k], id) && route.edgeIds.has(graph.edge(path[k], id)!));
      if (!right) bad(`path to ${to}`);
      if (route) put('paths', Float64Array.from([to, ...path], id => code.get(id)!));
      if (!kinds.has('connect')) continue;
      const union = unionConnectingPaths(graph, node, [to]);
      // Without a path there is nothing to store, so the objects asked in turns move no checksum.
      if (distance !== undefined) put('connect', to, cut(union?.nodeIds, 'none'));
      else if (union) bad(`connect to ${to}`);
    }
    const [other, third] = [1, 2].map(ahead => ring[(place.get(node)! + ahead) % ring.length]);
    if (kinds.has('connect')) put('connect', other, third, cut(unionConnectingPaths(graph, node, [other, third])?.nodeIds, 'none'));
    if (kinds.has('prune')) {
      const reach = (from: string, upDepth: number, downDepth: number) => traceNodeWithLevels(graph, from, upDepth, downDepth).nodeIds;
      const scope = reach(node, 3, 3);
      // An upstream trace with the neighbours a user added by hand on the closed side.
      const added = new Set([...reach(node, 2, 0)].flatMap(id => [id, ...graph.outNeighbors(id)]));
      for (const id of sorted(scope)) put('prune', id, cut(canPruneTraceNode(graph, node, scope, id, sides).cutNodeIds, 'refused'));
      for (const id of sorted(added)) put('prune', 'added', id, cut(canPruneTraceNode(graph, node, added, id, ['upstream']).cutNodeIds, 'refused'));
      const near = graph.neighbors(node);
      if (kinds.has('prune-level')) put('prune-level', cut(canPruneTraceNode(graph, node, scope, near[0], sides, new Set(near)).cutNodeIds, 'refused'));
      if (kinds.has('choices')) {
        const choices = traceSidePruneChoices(graph, node, new Set([...scope, other]), other, graph.neighbors(other), sides);
        put('choices', `${choices.size}`);
        for (const [id, check] of [...choices].sort(([a], [b]) => (a < b ? -1 : 1))) put('choices', id, cut(check.cutNodeIds, check.reason ?? ''));
      }
    }
    // Copying the graph is dear: every sixteenth object is hidden as a start, picked by its number.
    if (kinds.has('hidden-start') && code.get(node)! % 16 === 0) {
      put('hidden-start', ...[true, false].map((full) => {
        const rest = graph.copy();
        rest.dropNode(node);
        const { bfsGraph, autoPromoted } = resolveBfsGraph(node, full, rest, graph);
        return `${full} ${bfsGraph === graph} ${autoPromoted}`;
      }));
    }
    for (const [kind, hash] of Object.entries(out)) (sums[node] ??= {})[`${prefix}${kind}`] = hash.digest('hex').slice(0, 12);
  });
}

/** The walks of a database, kept in `CACHE` for the walk code, this file and the graph. */
function walks(lineage: Lineage, kinds: readonly string[]): { sums: Sums; wrong: string[] } {
  const key = CACHE && WALK_CODE
    && join(CACHE, `${sha([WALK_CODE, THIS_FILE, kinds, ...lineage.objects, ...lineage.links].join('\n'))}.json`);
  if (key && existsSync(key)) return read(key);
  const sums: Sums = {}, wrong: string[] = [], model = modelOf(lineage), graph = buildBareGraph(model);
  walkGraph(graph, new Set(kinds), '', sums, wrong);
  if (kinds.includes('columns')) walkGraph(columnTraceGraph(graph, model), new Set(kinds), 'columns ', sums, wrong);
  if (key) {
    mkdirSync(CACHE!, { recursive: true });
    writeFileSync(`${key}.${process.pid}`, json({ sums, wrong }));
    renameSync(`${key}.${process.pid}`, key);
  }
  return { sums, wrong };
}

/** The walks of `after` that differ from the stored ones, per start and kind. */
const walkDifference = (before: Sums, after: Sums, at = ''): string[] => Object.entries(before)
  .flatMap(([node, kinds]) => Object.entries(kinds).filter(([kind, sum]) => after[node]?.[kind] !== sum)
    .map(([kind, sum]) => `${at}walk ${kind} from ${node}: ${sum} -> ${after[node]?.[kind] ?? 'none'}`));

type StoredWalks = { walkCode: string; kinds: readonly string[]; sums: Sums };
/** The walks as JSON, one line per start object. */
const walkText = ({ walkCode, kinds, sums }: StoredWalks) =>
  `{"walkCode":${JSON.stringify(walkCode)},"kinds":${JSON.stringify(kinds)},"sums":{\n${Object.entries(sums)
    .map(([node, sum]) => `${JSON.stringify(node)}:${JSON.stringify(sum)}`).join(',\n')}\n}}\n`;

describe.each(DATABASES)('lineage of %s', (name, path) => {
  let model: DatabaseModel, lineage: Lineage;
  beforeAll(async () => {
    model = await extractDacpac(rules, readFileSync(path));
    lineage = lineageOf(model);
  }, LONG);

  it('has the stored objects, links and references', async () => {
    write(name, lineage);
    if (EXPECTED) {
      const text = json(lineage), before = readFileSync(join(STORED!, `${name}.json`), 'utf8');
      listed(name, text === before ? [] : difference(JSON.parse(before) as Lineage, lineage));
    } else if (!WRITING) {
      await expect(json(lineage)).toMatchFileSnapshot(snapshot(name));
    }
    const neighbors = Object.entries(model.neighborIndex ?? {}).flatMap(([id, index]) =>
      [...index.in.map(from => `in ${from} -> ${id}`), ...index.out.map(to => `out ${id} -> ${to}`)]);
    const links = model.edges.flatMap(({ source, target }) => [`in ${source} -> ${target}`, `out ${source} -> ${target}`]);
    expect(sorted(neighbors), 'the neighbour index holds each link once from each end').toEqual(sorted(new Set(links)));
  }, LONG);

  it('gives each body the same links however it is written', () => {
    if (WRITING) return;
    listed(`${name} styles`, model.nodes.flatMap(({ id, type, bodyScript }) => {
      if (type === 'table' || !bodyScript) return [];
      const [original, other] = rewritten(bodyScript);
      return lostAndAdded(textLinks(other, true), textLinks(original, true)).map(change => `${id} | ${change}`);
    }));
  }, LONG);

  it('walks from every object what graphology reaches, as stored', async () => {
    if (!EXPECTED) {
      const { sums, wrong } = walks(lineage, KINDS), walked = { walkCode: WALK_CODE, kinds: KINDS, sums };
      if (WRITING) write(`${name}.walks`, walked, walkText(walked));
      else await expect(walkText(walked)).toMatchFileSnapshot(snapshot(`${name}.walks`));
      expect(wrong).toEqual([]);
      return;
    }
    const before = stored<StoredWalks>(`${name}.walks`), graph = stored<Lineage>(name);
    const sameCode = WALK_CODE !== '' && before.walkCode === WALK_CODE;
    if (sameCode && json(graph) === json(lineage)) return;
    // Another walk code walks the stored graph, so only the code can change a walk.
    const { sums, wrong } = walks(sameCode ? lineage : graph, sameCode ? [] : before.kinds);
    const walked = { walkCode: WALK_CODE, kinds: before.kinds, sums };
    if (!sameCode) write(`${name}.walks`, walked, walkText(walked));
    listed(`${name} walks`, [...wrong, ...(sameCode ? [] : walkDifference(before.sums, sums))]);
  }, LONG);
});

/** Commented-out SQL a style writes into a body: nothing in it is a link. */
const OLD_CODE = ['/* INSERT INTO dbo.Fake1 SELECT * FROM dbo.Fake2, dbo.Fake3 */', "-- old: UPDATE f SET a = 1 FROM dbo.Fake4 f -- don't use\r\n",
  "/* it's /* nested DELETE FROM dbo.Fake5 */ EXEC dbo.uspFake; */", '--EXEC dbo.uspFake2 /*\n'];
/** One token of a body: comment, string, quoted name, word, blank or mark. */
const TOKEN = /--[^\n]*|\/\*|'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|[\p{L}\p{Nd}_@$#]+|\s+|[<>!=+\-*/%&|^]=|<>|::|[\s\S]/gu;

/** The tokens of a body; a block comment may hold another one. */
function tokens(sql: string): string[] {
  const found: string[] = [];
  for (let at = 0; at < sql.length; at += found.at(-1)!.length) {
    TOKEN.lastIndex = at;
    let [token] = TOKEN.exec(sql)!;
    if (token === '/*') {
      let end = at + 2;
      for (let depth = 1; end < sql.length && depth;) {
        const pair = sql.slice(end, end + 2), step = pair === '/*' ? 1 : pair === '*/' ? -1 : 0;
        depth += step;
        end += step ? 2 : 1;
      }
      token = sql.slice(at, end);
    }
    found.push(token);
  }
  return found;
}

/** What stands, in turn, where a body had a blank or a comment; commented-out SQL also glued. */
const BLANKS = ['\r\n', '\n\n\t \n', ' ', ` ${OLD_CODE[1]} `, '\n', OLD_CODE[0], ' ', OLD_CODE[2], '\t', ` ${OLD_CODE[3]} `];
/**
 * Whole-body styles, one per body: what stands for the n-th blank or comment. Mixed, one line,
 * only CRLF line breaks, and a comment glued between the words at every blank.
 */
const STYLES: ((n: number) => string)[] = [n => BLANKS[n % BLANKS.length], () => ' ', () => '\r\n', () => '/*x*/'];
const CASES: ((word: string, i: number) => string)[] = [word => word.toLowerCase(), word => word.toUpperCase(),
  (word, i) => [...word].map((letter, k) => ((i + k) % 2 ? letter.toUpperCase() : letter.toLowerCase())).join('')];

/**
 * A body as people also write it, as `[original, rewritten]`: one of `STYLES`, line breaks before
 * marks, another letter case, a procedure's statements in TRY with a transaction. None of this
 * changes a link. The checksum of the body picks, so each run writes the same.
 */
function rewritten(sql: string): [string, string] {
  const seed = Number.parseInt(sha(sql).slice(0, 8), 16);
  const body = seed % 2 ? /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*CREATE\s+PROC[\s\S]*?\bAS\s+(BEGIN\b[\s\S]*END\s*;?\s*)$/i.exec(sql)?.[1] : undefined;
  const style = (seed >>> 4) % STYLES.length;
  let blank = seed, mark = seed, word = seed;
  let text = tokens(body ?? sql).map((token) => {
    if (/^(\s|--|\/\*)/.test(token)) return STYLES[style](blank++);
    // Only the mixed style breaks lines at marks: the others keep their one shape.
    if (/^[,()=]$/.test(token)) return style === 0 && mark++ % 2 ? `\n${token}\n` : token;
    return /^[\p{L}_@#]/u.test(token) ? CASES[seed % CASES.length](token, word++) : token;
  }).join('');
  if (body) {
    text = `BEGIN TRY\nBEGIN TRAN t1; SAVE TRAN s1;\n${text}\nCOMMIT TRAN t1\nEND TRY\nBEGIN CATCH\nIF @@TRANCOUNT > 0 ROLLBACK TRAN s1\n`
      + `IF XACT_STATE() = -1 ROLLBACK TRANSACTION\nRAISERROR('failed: insert into dbo.Fake', 16, 1) WITH NOWAIT;\nTHROW\nEND CATCH`;
  }
  // Every eighth body also stands below 200 lines of commented-out SQL.
  return [body ?? sql, (seed >>> 8) % 8 ? text : `${`${OLD_CODE.join('\n')}\n`.repeat(34)}${text}`];
}

/** A name as compared: lower case, without brackets and without the schema `dbo`. */
function canonical(name: string): string {
  let parts = splitSqlName(name).map(stripBrackets);
  if (parts.length === 2 && parts[0].toLowerCase() === 'dbo') parts = parts.slice(1);
  return parts.join('.').toLowerCase();
}

/**
 * SQL with the links it must give: `r` read, `w` write, `x` call, `d` delete or truncate, `f` file;
 * `?` marks one that may stay away. Without `links` the stored ones of the SQL hold. `broken` SQL
 * must not give a name its text does not hold; `repeat` SQL must be read in linear time.
 */
type Sample = {
  id: string; sql?: string; objects?: unknown[]; deps?: unknown[];
  links?: string[]; broken?: boolean; repeat?: boolean;
};

/** The links of a text; `marks` adds what only its changes say, which an older version lacks. */
function textLinks(sql: string, marks: boolean): string[] {
  const parsed = parseSqlBody(rules, sql), found = new Set<string>();
  const add = (kind: string, names: readonly string[] = []) => { for (const name of names) found.add(`${kind} ${canonical(name)}`); };
  add('r', parsed.sources.filter(source => !parsed.methodCalls?.includes(source)));
  add('r', parsed.crossDbSources);
  add('w', parsed.targets);
  add('w', parsed.crossDbTargets);
  add('x', parsed.execCalls);
  add('x', parsed.crossDbExecCalls);
  for (const { parts, kind } of (marks && parsed.mutations) || []) {
    const name = canonical(parts.join('.'));
    if (parts.length > 1) found.add(`w ${name}`);
    if (kind !== 'write') found.add(`d ${name}`);
  }
  if (extractExternalRefs(rules, sql).length) found.add('f');
  // The model build drops system objects.
  return sorted(found).filter(link => !/^\S+ (sys|information_schema)\./.test(link));
}

/** The links of the procedure `[dbo].[P]` in the model of a catalog, `marks` as above. */
function modelLinks(objects: unknown[], deps: unknown[], marks: boolean): string[] {
  const { edges } = buildModel(rules, objects as never, deps as never, objects as never);
  return sorted(new Set(edges.flatMap(({ source, target, type, deleteOnly }) => {
    if (source.toLowerCase() === '[dbo].[p]') {
      return [`${type === 'exec' ? 'x' : 'w'} ${canonical(target)}`, ...(marks && deleteOnly ? [`d ${canonical(target)}`] : [])];
    }
    return target.toLowerCase() === '[dbo].[p]' ? [`r ${canonical(source)}`] : [];
  })));
}

/** A link of a known answer, its name written as a result writes it (a result is not rewritten). */
const written = (entry: string) => {
  const [kind, ...name] = entry.split(' ');
  return name.length ? `${kind} ${canonical(name.join(' '))}` : kind;
};

function lostAndAdded(found: string[], required: string[], allowed: ReadonlySet<string> = new Set(required)): string[] {
  return [...required.filter(entry => !found.includes(entry)).map(entry => `lost ${entry}`),
    ...found.filter(entry => !allowed.has(entry)).map(entry => `added ${entry}`)];
}

function judge(found: string[], wanted: string[]): string[] {
  const required = wanted.filter(entry => !entry.startsWith('?'));
  const allowed = new Set(wanted.map(entry => entry.replace(/^\?/, '')));
  for (const entry of required) if (entry.startsWith('d ')) allowed.add(`w ${entry.slice(2)}`);
  return lostAndAdded(found, required, allowed);
}

/** Characters every regular expression looks at while `work` runs: the same on any machine. */
function scanned(work: () => void): number {
  const exec = RegExp.prototype.exec;
  let count = 0;
  RegExp.prototype.exec = function (this: RegExp, text: string) {
    const from = this.global || this.sticky ? this.lastIndex : 0, match = exec.call(this, text);
    count += match ? match.index + match[0].length - from : this.sticky ? 1 : String(text).length - from;
    return match;
  };
  try { work(); } finally { RegExp.prototype.exec = exec; }
  return count;
}

if (SQL) describe('SQL samples', () => {
  it('give the links they must, without a name of their own', () => {
    const known = STORED && existsSync(join(STORED, 'sql.json')) ? stored<Record<string, string[]>>('sql') : {};
    const results: Record<string, string[]> = {}, found: string[] = [], faults: string[] = [];
    for (const { id, sql = '', objects, deps, links, broken, repeat } of read<Sample[]>(SQL!)) {
      let entries: string[] = [];
      if (repeat) {
        const count = (size: number) => {
          const text = `${sql}\n`.repeat(Math.ceil(size / (sql.length + 1)));
          return scanned(() => parseSqlBody(rules, text));
        };
        if (count(40_000) > 6 * count(10_000)) entries = ['grows faster than its length'];
      } else {
        let result: string[];
        try {
          result = within(10_000, () => (objects ? modelLinks(objects, deps!, Boolean(links)) : textLinks(sql, Boolean(links || broken))));
        } catch (error) {
          throw new Error(`${id}: ${String(error)}`, { cause: error });
        }
        // Writing keeps only the SQL without known links: nothing else is compared with a version.
        if (!WRITING || !(links || broken)) results[id] = result;
        if (broken) {
          const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{Nd}_]/gu, ''), held = letters(sql);
          entries = result.filter(link => link.includes(' ') && !held.includes(letters(link.split('.').at(-1)!.replace(/^\S+ /, ''))))
            .map(link => `invented ${link}`);
        } else {
          entries = judge(result, links?.map(written) ?? known[id] ?? []);
        }
      }
      const lines = entries.map(entry => `${id} | ${entry}`);
      found.push(...lines);
      // With a known answer a line is a fault of this version, else a change against the other.
      if (links || broken || repeat) faults.push(...lines);
    }
    write('sql', results);
    write('sql.faults', sorted(faults));
    if (EXPECTED) {
      listed('sql', found);
      // A fault the other version does not have is a regression and is listed apart.
      const before = new Set(stored<string[]>('sql.faults'));
      listed('sql regressions', faults.filter(line => !before.has(line)));
    }
  }, LONG);

  it('lists only sections this run has', () => {
    const names = new Set(ALL.map(([name]) => name)), sources = new Set(ALL.map(([name]) => name.split('/')[0]));
    // With the shipped databases alone (`--no-samples`) there is one source; the others stay away.
    expect(Object.keys(LISTED).filter(section => !['sql', 'sql regressions', 'graphs walks'].includes(section)
      && (sources.size > 1 || sources.has(section.split('/')[0])) && !names.has(section.replace(/ (walks|styles)$/, '')))).toEqual([]);
  });
});

if (GRAPHS) describe('graphs', () => {
  it('walks from every object what graphology reaches, as stored', () => {
    const before = EXPECTED ? stored<StoredWalks>('graphs.walks') : undefined;
    const sameCode = WALK_CODE !== '' && before?.walkCode === WALK_CODE;
    if (sameCode) return;
    const sums: Sums = {}, wrong: string[] = [];
    for (const { name, ...lineage } of read<({ name: string } & Lineage)[]>(GRAPHS!)) {
      const one = walks(lineage, before?.kinds ?? (WRITING ? KINDS : []));
      for (const [node, kinds] of Object.entries(one.sums)) sums[`${name} ${node}`] = kinds;
      wrong.push(...one.wrong.map(entry => `${name} ${entry}`));
    }
    const walked = { walkCode: WALK_CODE, kinds: before?.kinds ?? KINDS, sums };
    write('graphs.walks', walked, walkText(walked));
    if (before) listed('graphs walks', [...wrong, ...walkDifference(before.sums, sums)]);
    else expect(wrong).toEqual([]);
  }, LONG);
});
