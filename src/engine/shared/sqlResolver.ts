/**
 * Resolves what the reader kept of a T-SQL body: which table an alias, a query or a column stands
 * for. It sees tables, SELECT entries and names with their scope, but no token.
 *
 * @packageDocumentation
 */

import { schemaKey } from '../../utils/sql';
import type { ColumnDef } from '../types';
import { isTypeMethod } from './sqlMetadata';

/** What the resolver needs of a column. */
type CatalogColumn = Pick<ColumnDef, 'name' | 'type' | 'hidden'>;

export interface SqlCatalog {
  resolveFile(source: string, path: string): string;
  localFunction(parts: readonly string[]): boolean;
  /** The query a loaded view or inline function stands for. */
  query(parts: readonly string[]): Query | undefined;
  /** The id of the object a name stands for on the server. */
  object(parts: readonly string[]): string;
  /** The columns of a loaded table or view in their order. */
  columns(parts: readonly string[]): readonly CatalogColumn[] | undefined;
}

export type NameUse = 'read' | 'call' | 'write' | 'delete' | 'truncate' | 'exec';

/** A name of the body with what its statement does with it; aliases and CTEs are resolved. */
export interface SqlName {
  use: NameUse;
  parts: readonly string[];
}

/** A name as it is read, with its table-list entry or, for a call of three parts, what it sees. */
export interface ReadName extends SqlName {
  member?: Member;
  sources?: Sources;
}

/** The columns looked for in a source: `undefined` if unknown, `null` while it is looked up. */
interface Asked {
  has?: Map<string, boolean | null | undefined>;
}

/** One entry of a table list: a named object or a query; a rowset function is neither. */
export interface Member extends Asked {
  alias: string;
  /** Where its name or its query stands. */
  at: number;
  /** The alias is the last part of a qualified name, so a written alias wins over it. */
  implied?: boolean;
  /** How many tables stand in front of the pivot that reads this entry and hides it behind. */
  pivotedAt?: number;
  /** The first entry a pivot reads; it stands in place of all from there on. */
  first?: number;
  parts?: readonly string[];
  /** The object takes arguments, so it is a function (or a table with an old-style hint). */
  call?: boolean;
  /** The columns the SQL gives it: `f(..) n (a, b)`, `OPENJSON(..) WITH (a int)`. */
  names?: readonly string[];
  /** The arguments of a function whose columns depend on them. */
  args?: readonly Output[];
  /** The names in the arguments of a function. */
  taken?: readonly Taken[];
  /** The built-in function, and whether the database has one of its own with that name. */
  builtIn?: string;
  local?: boolean;
  query?: Query;
  /** The query that gives a named object its columns but takes no change: `SELECT .. INTO #t`. */
  like?: Query;
}

/** The tables a name can mean: those of its query, then those around it. */
export interface Sources {
  members: Member[];
  /** Behind APPLY a query sees the entries of the left operand alone, from `start` to `end`. */
  start?: number;
  end?: number;
  outer?: Sources;
  /** What the statement changes; `inserted` and `deleted` are its rows. */
  change?: Change;
  /** The source an alias means from here on, `null` for none, filled when a call asks. */
  inSight?: Map<string, Member | null>;
}

/**
 * A common table expression, subquery or pivot; `readOnly` when no change reaches its own tables,
 * only a column of a table around it that it passes on, and `union` when not even that. Of several
 * queries with a set operator, the first one names the columns, so its tables stand here.
 */
export interface Query extends Sources, Asked {
  readOnly: boolean;
  union?: boolean;
  /** The queries behind `UNION` and the later rows of `VALUES`, which give values too. */
  added?: Query[];
  /** A `*` in it also gives hidden columns: in UPDATE, DELETE and MERGE, no other statement. */
  givesHidden?: boolean;
  /** How many table lists name it, a common table expression. */
  named?: number;
  /** How many columns it gives, where a column list around it tells. */
  width?: number;
  from: number;
  /** The entries of its SELECT list. */
  outputs: Output[];
  /** The names a column list gives them: `c (p, q) AS (..)`, `(..) AS d (p, q)`. */
  names?: readonly string[];
  /** All its columns; `null` when one is unknown. */
  columns?: Columns | null;
}

/** The columns of a source in their order, as far as they have a name. */
export interface Columns {
  names: (string | undefined)[];
  /** A table has an `xml` column, which can be a column set: its `*` leaves out others. */
  xml: boolean;
}

/** One entry of a SELECT list or an argument: its name and the column it passes on, or `*`. */
export interface Output {
  label?: string;
  ref?: readonly string[];
  star?: boolean;
  /** The columns a pivot uses up, which its `*` leaves out. */
  uses?: ReadonlySet<string>;
  /** The number or `NULL` it consists of. */
  constant?: string;
  /** The names its value is made of. */
  taken?: readonly Taken[];
}

/** The common table expressions of a statement, with those of the statement around it. */
export interface Scope {
  ctes: Map<string, Query>;
  outer?: Scope;
}

/** A change whose target is resolved when every table list has been read. */
export interface Change {
  /** `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE` or, for a new table, `INTO`. */
  verb: string;
  parts: readonly string[];
  /** The tables of the statement: its `FROM` or, in a MERGE, `USING`. */
  sources: Sources;
  /** The first column written; through a query that joins, it names the table. */
  column?: string;
  /** Without one it takes the first table: it sets only variables or, in a MERGE, deletes. */
  firstTable?: boolean;
  /** `OUTPUT` or a variable hands its rows on, so it is read too. */
  handsOn?: boolean;
  /** What its name stands for alone. */
  member: Member;
  /** What it changes: that or an entry of its table list, none if two have the name. */
  target?: Member;
  /** The names in the values that `SET @v = ..` gives to variables. */
  taken: Taken[];
}

/** A name in a value; alone in the arguments of a function, not `direct`, it can be an option. */
export interface Taken {
  ref: readonly string[];
  direct: boolean;
  sources: Sources;
}

/** The columns of built-in functions without a list; `ordinal` needs the third argument 1. */
const ROWSET_COLUMNS: Record<string, string[]> = {
  STRING_SPLIT: ['value'], 'STRING_SPLIT 1': ['value', 'ordinal'], OPENJSON: ['key', 'value', 'type'], GENERATE_SERIES: ['value'],
  REGEXP_SPLIT_TO_TABLE: ['value', 'ordinal'],
  REGEXP_MATCHES: ['match_id', 'start_position', 'end_position', 'match_value', 'substring_matches'],
  AI_GENERATE_CHUNKS: ['chunk', 'chunk_order', 'chunk_offset', 'chunk_length', 'chunk_set_id'],
  OPENXML: ['id', 'parentid', 'nodetype', 'localname', 'prefix', 'namespaceuri', 'datatype', 'prev', 'text'],
  SINGLE: ['BulkColumn'], VECTOR_SEARCH: ['distance'], CONTAINSTABLE: ['KEY', 'RANK'], FREETEXTTABLE: ['KEY', 'RANK'],
  SEMANTICKEYPHRASETABLE: ['column_id', 'document_key', 'keyphrase', 'score'],
  SEMANTICSIMILARITYTABLE: ['source_column_id', 'matched_column_id', 'matched_document_key', 'score'],
  SEMANTICSIMILARITYDETAILSTABLE: ['keyphrase', 'score'],
};

/** A SELECT list or a table holds at most this many columns. */
const MAX_COLUMNS = 4096;

/** The entries of a table list seen from a place, from the last; a pivot hides those it reads. */
function* fromLast({ members, start = 0, end = members.length }: Sources): Generator<Member> {
  for (let at = end; at-- > start; at = members[at].first ?? at) yield members[at];
}

const entries = (sources: Sources): Member[] => [...fromLast(sources)].reverse();

/** The query that tells the columns of a member. */
const queryOf = ({ query, like }: Member): Query | undefined => query ?? like;

/** What keeps the answers for the columns of a member. */
const keeper = (member: Member): Asked => queryOf(member) ?? member;

/** The columns of a built-in table function; the third argument of STRING_SPLIT can add one. */
function builtInColumns({ builtIn = '', args }: Member): string[] | undefined {
  if (!args?.[2]) return ROWSET_COLUMNS[builtIn];
  const { constant = '' } = args[2];
  if (/^(0+|NULL)$/i.test(constant)) return ROWSET_COLUMNS[builtIn];
  return /^0*1$/.test(constant) ? ROWSET_COLUMNS[`${builtIn} 1`] : undefined;
}

export class SqlResolver {
  /** The positions of each alias in a table list, filled when a name asks for one. */
  private readonly byAlias = new Map<readonly Member[], Map<string, number[]>>();
  /** For an entry of a query, the entry that opened the query on the way from a target. */
  private readonly openedBy = new Map<Member, Member>();
  /** Table-list entries visited. */
  steps = 0;

  constructor(private readonly caseSensitive: boolean, private readonly catalog?: SqlCatalog) {}

  /**
   * The names a body reads and calls, then the tables behind its changes. The place a change writes
   * is its target and no source, as in ScriptDom, sqlglot and SQLLens; its table is read too where
   * the SQL names it a second time or hands its rows on.
   */
  resolve(read: readonly ReadName[], changes: readonly Change[]): SqlName[] {
    const changed: SqlName[] = [], written = new Set<Member>();
    for (const change of changes) {
      const { verb, handsOn, taken } = change, target = change.target = this.target(change);
      const place = target && this.baseTable(target, change);
      if (!target || !place?.parts) continue;
      const { parts } = place;
      if (!this.isNamedAgain(place, change)) written.add(place);
      if (handsOn || this.comesFrom(taken, change, target, place)) changed.push({ use: 'read', parts });
      const use = verb === 'DELETE' ? 'delete' : verb === 'TRUNCATE' ? 'truncate' : 'write';
      changed.push({ use, parts });
    }
    return [...read.filter(name => !written.has(name.member!) && !this.isMethod(name)).map(({ use, parts }) => ({ use, parts })), ...changed];
  }

  private fold(name: string): string {
    return schemaKey(name, this.caseSensitive);
  }

  /**
   * Whether the value `ref` comes from the changed table. As in SQL Server, a prefix names a table
   * of the own subquery first, then of those around it; a column does so too.
   */
  private isFrom(target: Member, { ref, direct, sources }: Taken, { sources: own }: Change): boolean {
    const inner: Sources[] = [];
    for (let next: Sources | undefined = sources; next && next !== own; next = next.outer) inner.push(next);
    const prefixes = ref.slice(1).map((_, i) => ref.slice(0, i + 1));
    const isPrefix = (next: Sources) => prefixes.some(prefix => this.named(next, prefix).length > 0);
    if (inner.some(isPrefix)) return false;
    if (prefixes.some(prefix => this.answersTo(target, prefix))) return true;
    if (isPrefix(own)) return false;
    if (inner.some(next => entries(next).some(member => this.hasColumn(member, ref[0]) !== false))) return false;
    const known = this.hasColumn(target, ref[0]) ?? (direct && ref.length === 1 ? undefined : false);
    return known ?? entries(own).every(member => member === target || this.hasColumn(member, ref[0]) === false);
  }

  /** What the target of a change names: an entry of its table list, a CTE or the object itself. */
  private target({ verb, parts, member, sources }: Change): Member | undefined {
    // UPDATE and DELETE can name their target by an alias of their table list.
    if (verb !== 'UPDATE' && verb !== 'DELETE') return member;
    const members = entries(sources);
    this.steps += members.length;
    const found = parts.length === 1 ? members.filter(({ alias }) => alias === member.alias) : [];
    const written = found.filter(({ implied }) => !implied);
    // Two entries of the same name: the SQL names no single one.
    if (found.length > 0) return written.length === 1 ? written[0] : found.length === 1 ? found[0] : undefined;
    // `UPDATE dbo.T .. FROM dbo.T x`: the entry of the same object is the target, before a CTE of
    // that name.
    return members.find(entry => entry.parts && this.isSame(entry.parts, parts)) ?? member;
  }

  /** Whether two names stand for one object. */
  private isSame(one: readonly string[], other: readonly string[]): boolean {
    const id = (parts: readonly string[]): string => this.catalog?.object(parts) ?? this.fold(parts.join('.'));
    return id(one) === id(other);
  }

  /**
   * Whether a value made of `names` comes from the table `place` behind the target. A column is
   * followed through queries and functions; where the SQL and the catalog do not tell, it does.
   */
  private comesFrom(names: readonly Taken[], change: Change, target: Member, place: Member): boolean {
    // Names inside a subquery of the value are in `names` themselves.
    const open: [Member, string | number][] = [], beside = new Set(change.sources.members), seen = new Map<Query | Member, Set<string | number>>();
    for (const name of names) {
      const column = name.ref.at(-1)!;
      if (this.isFrom(target, name, change)) open.push([target, column]);
      else for (const owner of this.owners(name.sources, name.ref)) if (owner !== target && beside.has(owner)) open.push([owner, column]);
    }
    for (let next = open.pop(); next; next = open.pop()) {
      const [member, wanted] = next, { query } = member, asked = seen.get(query ?? member) ?? new Set();
      if (member === place) return true;
      if (asked.has(wanted)) continue;
      seen.set(query ?? member, asked.add(wanted));
      const output = query && this.outputOf(query, wanted), taken = output && !output.ref ? output.taken : member.taken;
      for (const { ref, sources } of taken ?? []) for (const owner of this.owners(sources, ref)) open.push([owner, ref.at(-1)!]);
      if (!query) continue;
      if (query.added) {
        const at = this.positionOf(query, wanted);
        if (at < 0) return true;
        for (const each of query.added) open.push([{ alias: '', at: 0, query: each }, at]);
      }
      if (taken) continue;
      const [members, column] = this.supplier(query, wanted) ?? [];
      if (!members?.length) return true;
      for (const each of members) open.push([each, column!]);
    }
    return false;
  }

  /** The position of a column of the query, `-1` when a `*` in front of it can move it. */
  private positionOf({ names, outputs }: Query, column: string | number): number {
    if (typeof column === 'number') return column;
    const at = names ? names.indexOf(column) : outputs.findIndex(({ star, label }) => star || label === column);
    return names || !outputs[at]?.star ? at : -1;
  }

  /** The entry of the SELECT list that gives the column, unless a `*` can. */
  private outputOf({ names, outputs }: Query, column: string | number): Output | undefined {
    if (typeof column === 'string' && !names) return outputs.find(({ label }) => label === column);
    if (outputs.some(({ star }) => star)) return;
    return outputs[typeof column === 'string' ? names!.indexOf(column) : column];
  }

  /** Whether another table list names a CTE on the way from the target to `place`. */
  private isNamedAgain(place: Member, { member: own }: Change): boolean {
    for (let next = this.openedBy.get(place); next; next = this.openedBy.get(next)) {
      // The name behind the verb is no entry of a table list.
      if ((next.query!.named ?? 0) > (next === own ? 0 : 1)) return true;
    }
    return false;
  }

  /** The entries of the query a member stands for, from the last. */
  private open(member: Member): Member[] {
    const inside = [...fromLast(member.query!)];
    for (const each of inside) if (!this.openedBy.has(each)) this.openedBy.set(each, member);
    return inside;
  }

  /** The columns of a named object, as far as the SQL, its function or the catalog tells them. */
  private columnsOf(member: Member): readonly string[] | undefined {
    const { names, parts, builtIn, local, like } = member;
    if (names || like) return names;
    return (local ? undefined : builtInColumns(member) ?? (parts && builtIn === undefined ? this.inCatalog(parts) : undefined))
      ?.map(column => this.fold(column));
  }

  private inCatalog(parts: readonly string[]): readonly string[] | undefined {
    return this.catalog?.columns(parts)?.map(({ name }) => name);
  }

  /** Whether neither the built-in function nor the one of the database has this column. */
  private hasNone(member: Member, column: string): boolean {
    return member.local === true && [builtInColumns(member), this.inCatalog(member.parts!)].every(columns => columns?.every(name => this.fold(name) !== column));
  }

  /**
   * Whether a call is `source.column.method(..)`, which names no object: a source of that name is
   * in sight and can have the column. As `dbo` mostly is a schema, `source.dbo.name(..)` also
   * needs the name of a method; other columns take such a name without a source in sight.
   */
  private isMethod(name: ReadName): boolean {
    const { sources, member: table } = name;
    // `x.nodes(..) AS n (c)` shreds an XML value; no function takes such a list.
    if (!sources) return Boolean(table?.call && table.names);
    const [source, column] = name.parts.slice(-3).map(part => this.fold(part));
    const typed = isTypeMethod(name.parts.at(-1)!), isSchema = column.toLowerCase() === 'dbo';
    if (isSchema && !typed) return false;
    const member = this.inSight(sources, source);
    return member ? this.hasColumn(member, column) !== false : typed && !isSchema;
  }

  /** The nearest source that `alias` names; `inserted` and `deleted` are the changed rows. */
  private inSight(sources: Sources, alias: string): Member | null {
    const passed: Sources[] = [];
    let found: Member | null | undefined;
    for (let next: Sources | undefined = sources; next && found === undefined; next = next.outer) {
      this.steps++;
      passed.push(next);
      const target = next.change?.target;
      found = next.inSight?.has(alias) ? next.inSight.get(alias) : this.named(next, [alias])[0]
        ?? (target?.alias === alias || /^(inserted|deleted)$/i.test(alias) ? target : undefined);
    }
    found ??= null;
    for (const next of passed) (next.inSight ??= new Map()).set(alias, found);
    return found;
  }

  /** The tables of one scope that `prefix` names; `dbo.q` is a query q only if no scope is left. */
  private named({ members, start = 0, end = members.length, outer }: Sources, prefix: readonly string[]): Member[] {
    let index = this.byAlias.get(members);
    if (!index) {
      index = new Map();
      this.byAlias.set(members, index);
      this.steps += members.length;
      for (const [i, { alias }] of members.entries()) if (!index.get(alias)?.push(i)) index.set(alias, [i]);
    }
    const found = (index.get(prefix.at(-1)!) ?? []).filter(i => i >= start && i < end && (members[i].pivotedAt ?? end) >= end).map(i => members[i]);
    return found.filter(member => this.answersTo(member, prefix) || !(outer || member.parts));
  }

  /**
   * The tables a change of the column `ref` can mean, from the nearest scope with one. As in
   * sqlglot, the table that has the column wins, else those of unknown columns stay; in `closed`,
   * whose own tables take no change, none of them.
   */
  private owners(sources: Sources, ref: readonly string[], closed?: Query): Member[] {
    const prefix = ref.slice(0, -1);
    for (let next: Sources | undefined = sources; next; next = next.outer) {
      const found = prefix.length ? this.named(next, prefix) : [];
      // From the end, as a chain of APPLY mostly names the entry before it.
      for (const member of prefix.length ? [] : fromLast(next)) {
        const known = this.passes(member, ref[0]) && this.hasColumn(member, ref[0]);
        if (known) return [member];
        if (known === undefined && !this.isOwn(member.at, closed)) found.push(member);
      }
      if (found.length) return found;
    }
    return [];
  }

  /**
   * Whether a source of `query` that stands at `at` is its own; others stand in front of it. A
   * pivot stands behind the tables it reads.
   */
  private isOwn(at: number, query?: Query): boolean {
    return query !== undefined && at > (query.start === undefined ? query.from : query.members[query.start].at - 1);
  }

  /** Whether a change of `column` can pass through the member, to its own table or around it. */
  private passes(member: Member, column: string): boolean {
    const { parts, query } = member;
    return Boolean(parts || (query && !query.readOnly) || this.hasColumn(member, column));
  }

  /** The members behind each `*` of a query, or behind those that can give `column`. */
  private stars(query: Query, column = ''): Member[] {
    return query.outputs.flatMap(output => (output.star && !output.uses?.has(column)
      ? this.starred(query, output).filter(member => !this.isHidden(query, member, column)) : []));
  }

  /** Whether a `*` of the query leaves out this column of the member. */
  private isHidden({ givesHidden }: Query, { parts, query }: Member, column: string): boolean {
    return !givesHidden && !query && parts !== undefined
      && Boolean(this.catalog?.columns(parts)?.some(({ name, hidden }) => hidden && this.fold(name) === column));
  }

  /** The members a `*` stands for; a name that no table has is one of unknown columns. */
  private starred(query: Query, { ref }: Output): Member[] {
    const named = ref ? this.owners(query, ref) : entries(query);
    return named.length ? named : [{ alias: '', at: query.from }];
  }

  /** Whether the member has this column; `undefined` when a part of it is unknown. */
  private hasColumn(member: Member, column: string): boolean | undefined {
    const open = [member], asked = (each: Member) => keeper(each).has?.get(column);
    for (let next = open.at(-1); next; next = open.at(-1)) {
      this.steps++;
      const query = queryOf(next), has = keeper(next).has ??= new Map(), columns = next.query ? next.query.names : this.columnsOf(next);
      // Each source keeps its answer, so a chain of queries is walked once.
      if (has.get(column) === null) has.set(column, this.stars(query!, column).some(each => asked(each) === undefined) ? undefined : false);
      else if (!has.has(column)) {
        has.set(column, columns ? columns.includes(column) : query ? query.outputs.some(({ label }) => label === column) || null
          : this.hasNone(next, column) ? false : undefined);
        if (asked(next) === null) for (const each of this.stars(query!, column)) open.push(each);
      }
      if (asked(next)) {
        // So has every query whose `*` led here.
        for (const each of open) if (asked(each) === null) keeper(each).has!.set(column, true);
        return true;
      }
      if (asked(next) !== null) open.pop();
    }
    return asked(member) ?? undefined;
  }

  /** The columns that a `*` of `by` gives of the member in their order, if all are known. */
  private columnsIn(member: Member, by: Query): Columns | undefined {
    const open = [member];
    for (let next = open.at(-1); next; next = open.at(-1)) {
      this.steps++;
      const query = queryOf(next);
      if (query && query.columns === undefined) {
        // Unknown until those behind it are known, so a query that names itself stays unknown.
        query.columns = null;
        for (const each of this.stars(query)) open.push(each);
        continue;
      }
      open.pop();
      if (query?.columns === null) query.columns = this.gathered(query);
    }
    return this.keptColumns(member, by);
  }

  /** The columns of a query from those its members keep. */
  private gathered(query: Query): Columns | null {
    const all: Columns = { names: [], xml: false };
    for (const output of query.outputs) {
      for (const each of output.star ? this.starred(query, output) : [undefined]) {
        const columns = each ? this.keptColumns(each, query) : { names: [output.label], xml: false };
        if (!columns || all.names.length > MAX_COLUMNS) return null;
        for (const name of columns.names) if (!output.uses?.has(name ?? '')) all.names.push(name);
        all.xml ||= columns.xml;
      }
    }
    return all;
  }

  /** The columns of the member as its column list, its query or the catalog tells them. */
  private keptColumns(member: Member, by: Query): Columns | undefined {
    const { parts, query } = member, names = query ? query.names : this.columnsOf(member);
    if (!names) return queryOf(member)?.columns ?? undefined;
    const xml = Boolean(parts && this.catalog?.columns(parts)?.some(({ type }) => /^xml\b/i.test(type)));
    return { names: names.filter(name => !this.isHidden(by, member, name)), xml };
  }

  /**
   * The members of `query`, or of a scope around it, that can supply its column `wanted`, a name or
   * a position, and that column in the member.
   */
  private supplier(query: Query, wanted: string | number, closed?: Query): [readonly Member[], string | number] | undefined {
    const names = query.names, all = names?.length ?? query.width;
    let at = typeof wanted === 'number' ? wanted : names ? names.indexOf(wanted) : -1;
    let ref: readonly string[] | undefined;
    let sources: Sources = query;
    if (at >= 0) {
      const parts = query.outputs.flatMap((output): { member?: Member; ref?: readonly string[]; width?: number; xml?: boolean }[] => {
        if (!output.star) return [{ ref: output.ref, width: 1 }];
        return this.starred(query, output).map(member => {
          const columns = this.columnsIn(member, query);
          return { member, width: columns?.names.length, xml: columns?.xml };
        });
      });
      const sum = () => parts.reduce((total, { width }) => total + (width ?? NaN), 0);
      // As a `*` never gives more than the catalog has, widths that add up to the list are right.
      if (sum() !== all) for (const part of parts) if (part.xml) part.width = undefined;
      if (all !== undefined) {
        // The number of all columns gives the width from the first unknown star to the last.
        const unknown = parts.flatMap(({ width }, i) => (width === undefined ? [i] : []));
        const stars = unknown.length ? parts.splice(unknown[0], unknown.at(-1)! - unknown[0] + 1) : [];
        const width = all - sum();
        // Another length than the list has means that a `*` gives other columns than the catalog.
        if (stars.length ? width < stars.length : width) return;
        if (stars.length) parts.splice(unknown[0], 0, { member: stars.length === 1 ? stars[0].member : undefined, width });
      }
      for (const { member, width, ref: source } of parts) {
        // Behind the first column every width is known; a `*` of unknown width gives that one.
        if (at >= (width ?? 1)) {
          at -= width!;
          continue;
        }
        if (member?.query) member.query.width = width;
        if (member) return [[member], at];
        ref = source;
        break;
      }
    } else if (typeof wanted === 'string' && !names) {
      const direct = query.outputs.find(({ label }) => label === wanted);
      ref = direct ? direct.ref : [wanted];
      if (!direct) {
        const stars = [...new Set(this.stars(query, wanted))].filter(member => this.passes(member, wanted));
        if (stars.length === 1) return [stars, wanted];
        sources = { members: stars };
      }
    }
    if (!ref) return;
    const column = ref.at(-1)!, found = this.owners(sources, ref, closed);
    // With nothing around it, a column that the catalog does not know still is one of its own.
    return [found.length || query.outer ? found : entries(query), column];
  }

  /** Whether `qualifier` names the member: its alias, or its name with what is written of it. */
  private answersTo({ alias, parts }: Member, qualifier: readonly string[]): boolean {
    // One of the two can say more: `SELECT Own.dbo.T.a FROM dbo.T`. A query named T is no `dbo.T`.
    return alias === qualifier.at(-1) && (qualifier.length === 1
      || (parts !== undefined && qualifier.every((part, i) => part === this.fold(parts.at(i - qualifier.length) || part))));
  }

  /** The one table a change of `target` reaches through queries, if there is a single one. */
  private baseTable(target: Member, { verb, column: written, firstTable }: Change): Member | undefined {
    // `UPDATE v .. CROSS APPLY (VALUES (t.a)) v(a)`: a query without a table cannot be the target.
    if (target.query?.members.length === 0) return;
    // The server takes the first table, or a view or function that stands on one.
    if (target.query && firstTable && written === undefined) return this.tablesBehind([target]).find(table => this.standsOnTable(table));
    // Without a column list, an INSERT or MERGE writes the first column.
    let wanted: string | number | undefined = written || (verb === 'INSERT' || verb === 'MERGE' ? 0 : undefined);
    let member: Member | undefined = target;
    const seen = new Set<Query>();
    // The query whose own tables take no change.
    let closed: Query | undefined;
    while (member?.query) {
      const query: Query = member.query;
      if (query.union || seen.has(query)) return;
      seen.add(query);
      this.open(member);
      // A CTE stands elsewhere, but its tables belong to the query that names it.
      if (closed ? !this.isOwn(query.from, closed) : query.readOnly) closed = query;
      // A pivot leaves out columns of the tables it reads, so a position in it is none in them.
      if (typeof wanted === 'number' && query.start !== undefined) wanted = this.columnsIn(member, query)?.names[wanted];
      const [members, column]: readonly [readonly Member[], (string | number)?] = (wanted !== undefined && this.supplier(query, wanted, closed))
        // A column that is not found can come from around the query, a changed row cannot.
        || [wanted !== undefined && query.outer ? [] : entries(query)];
      if (column === undefined || members.length !== 1) return this.onlyTable(closed ? [] : members, typeof wanted === 'string');
      [[member], wanted] = [members, column];
      if (!this.isOwn(member.at, closed)) closed = undefined;
    }
    return closed ? undefined : member;
  }

  /** The one table behind `members`, if any; for a column that is `named`, every source counts. */
  private onlyTable(members: readonly Member[], named: boolean): Member | undefined {
    const tables = this.tablesBehind(members);
    // SQL Server refuses a second table, so a function that is not loaded has none beside one.
    const sure = named || tables.length === 1 ? tables : tables.filter(table => this.standsOnTable(table, false));
    return sure.length === 1 ? sure[0] : undefined;
  }

  /** Whether a table is behind the member; `unknown` for a function that is not loaded. */
  private standsOnTable(member: Member, unknown = true): boolean {
    const open = [member], seen = new Set<Query>();
    for (let next = open.pop(); next; next = open.pop()) {
      const query = this.catalog?.query(next.parts!);
      // `x.nodes(..) AS n (c)` makes its rows from a value.
      if (!query && !(next.call && (next.names || !unknown))) return true;
      if (query && !seen.has(query)) open.push(...this.tablesBehind([{ alias: '', at: 0, query }]));
      if (query) seen.add(query);
    }
    return false;
  }

  /** The tables and functions behind `members`, in the order of the text. */
  private tablesBehind(members: readonly Member[]): readonly Member[] {
    const open = [...members].reverse(), seen = new Set<Query>(), tables: Member[] = [];
    for (let member = open.pop(); member; member = open.pop()) {
      this.steps++;
      const { query, parts } = member;
      if (parts && !query) tables.push(member);
      if (!query || query.readOnly || seen.has(query)) continue;
      seen.add(query);
      for (const each of this.open(member)) open.push(each);
    }
    return tables;
  }
}
