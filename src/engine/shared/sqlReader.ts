/**
 * Reads the names a T-SQL body reads, calls, changes and executes. Each statement and each
 * parenthesis is read once, token by token; no text is rewritten. Only what names an object is
 * understood, everything else is passed over, so incomplete SQL ends one table list and never the
 * reading.
 *
 * @packageDocumentation
 */

import { schemaKey } from '../../utils/sql';
import type { ExternalRef } from '../types';
import { KEYWORDS_RE } from './sqlRegex';
import { PERMISSION, splitStatements, words, type SqlStatement } from './sqlStatements';
import { matchParens, tokenizeSql, type SqlToken } from './sqlTokens';

export type NameUse = 'read' | 'call' | 'write' | 'delete' | 'truncate' | 'exec';

/** A name of the body with what its statement does with it; aliases and CTEs are resolved. */
export interface SqlName {
  use: NameUse;
  parts: readonly string[];
  /** The change is to rows that are there: `UPDATE`, `DELETE` or `MERGE`. */
  changesRows?: boolean;
}

export interface SqlReading {
  names: SqlName[];
  /** The decoded strings of a body with dynamic SQL, any of which may be a statement it runs. */
  strings: string[];
  files: ExternalRef[];
  unsupported: ReadonlySet<'Cursor' | 'Dynamic SQL'>;
  /** Tokens looked at and table-list entries visited: the work done, for the linear-time test. */
  steps: number;
}

/** One entry of a table list: a named object or a query; a rowset function is neither. */
interface Member {
  alias: string;
  /** The alias is the last part of a qualified name, so a written alias wins over it. */
  implied?: boolean;
  parts?: readonly string[];
  /** The object takes arguments, so it is a function (or a table with an old-style hint). */
  call?: boolean;
  query?: Query;
}

/** A common table expression or subquery; `readOnly` when no change passes through it. */
interface Query {
  members: Member[];
  readOnly: boolean;
  from: number;
}

/** The common table expressions of a statement, with those of the statement around it. */
interface Scope {
  ctes: Map<string, Query>;
  outer?: Scope;
}

/** A statement, or the inside of a parenthesis. */
interface Range extends SqlStatement {
  scope?: Scope;
  /** Table aliases of the whole statement. */
  aliases: Set<string>;
  /** The query this range is, so that its table list and its restrictions are kept. */
  query?: Query;
  /** The first `FROM` belongs to `TRIM`. */
  trim?: boolean;
}

/** A change whose target is resolved when every table list has been read. */
interface Change {
  use: 'write' | 'delete' | 'truncate';
  parts: readonly string[];
  at: number;
  scope?: Scope;
  /** UPDATE and DELETE can name their target by an alias of their table list. */
  byAlias?: boolean;
  members?: Member[];
  /** The first column written; through a query that joins, it names the table. */
  column?: string;
  changesRows?: boolean;
}

const CHANGE_VERBS = words('INSERT UPDATE DELETE MERGE TRUNCATE BULK');
const DDL_VERBS = words('CREATE ALTER DROP');
/** Statements whose `FROM` names no table that is read. */
const NO_TABLE_LIST = words('DROP FETCH REVOKE CREATE ALTER RESTORE BACKUP');
/** Words directly before the name of a defined object, which is then no call. */
const DEFINED = words('TABLE VIEW FUNCTION PROC PROCEDURE REFERENCES STATISTICS AGGREGATE EVENT');
/** Words that start another clause, so a table list ends there; any other word goes on. */
const ENDS_LIST = words('WHERE GROUP HAVING ORDER OPTION FOR UNION EXCEPT INTERSECT VALUES WHEN THEN ELSE END');
/** Words behind which a query is no longer updatable (SQL Server messages 4403 and 4406). */
const READ_ONLY = words('UNION EXCEPT INTERSECT GROUP PIVOT UNPIVOT');
const SET_OPERATORS = words('UNION EXCEPT INTERSECT');
const QUERY_STARTS = words('SELECT WITH VALUES INSERT UPDATE DELETE MERGE');
/** Words behind which a parenthesis holds a statement of its own: composable DML. */
const NESTED_VERBS = words('INSERT UPDATE DELETE MERGE');
/** The word before the table in the arguments of a rowset function. */
const TABLE_ARGUMENT: Readonly<Record<string, RegExp>> = {
  CHANGETABLE: /^(CHANGES|VERSION)$/, CONTAINSTABLE: /^\($/, FREETEXTTABLE: /^\($/,
  SEMANTICKEYPHRASETABLE: /^\($/, SEMANTICSIMILARITYTABLE: /^\($/,
  SEMANTICSIMILARITYDETAILSTABLE: /^\($/, VECTOR_SEARCH: /^TABLE$/, PREDICT: /^DATA$/,
};
/** `sys.varchar(10)` is a type with a length, not a call. */
const SYSTEM_TYPE = /^(binary|char|datetime2|datetimeoffset|dec|decimal|float|nchar|numeric|nvarchar|time|varbinary|varchar|vector|xml)$/i;
/** File statements inside a string; a `'` is doubled there, so only a `"path"` is read. */
const FILES_IN_STRINGS = [
  ['openrowset', /\bOPENROWSET\s*\(\s*BULK\s*"([^"]+)"/gi],
  ['copy_from', /\bCOPY\s+INTO\s+\S+\s+FROM\s*"([^"]+)"/gi],
  ['bulk_from', /\bBULK\s+INSERT\s+\S+\s+FROM\s*"([^"]+)"/gi],
] as const;

/** `sys.varchar(10)` is a type: no object. */
const namesNoObject = (parts: readonly string[]): boolean =>
  parts.length === 2 && parts[0].toLowerCase() === 'sys' && SYSTEM_TYPE.test(parts[1]);

class SqlReader {
  private readonly tokens: readonly SqlToken[];
  private readonly close: ReadonlyMap<number, number>;
  /** Statements and parentheses still to read; a parenthesis is queued, never recursed into. */
  private ranges: Range[] = [];
  private readonly changes: Change[] = [];
  private readonly names: SqlName[] = [];
  private readonly files: ExternalRef[] = [];
  /** Table aliases of the statement being read. */
  private aliases = new Set<string>();
  /** Calls of three and more parts with the aliases of their statement, filled while reading. */
  private readonly qualified = new Map<SqlName, ReadonlySet<string>>();
  private readonly unsupported = new Set<'Cursor' | 'Dynamic SQL'>();
  private steps = 0;

  constructor(sql: string, private readonly caseSensitive: boolean) {
    this.tokens = tokenizeSql(sql);
    this.close = matchParens(this.tokens);
  }

  read(): SqlReading {
    this.ranges = splitStatements(this.tokens, this.close)
      .map(statement => ({ ...statement, aliases: new Set(['inserted', 'deleted']) }));
    // The list grows while it is read.
    for (let next = 0; next < this.ranges.length; next++) this.readRange(this.ranges[next]);
    for (const change of this.changes) {
      const parts = this.baseTable(this.target(change), change.column);
      if (parts) this.add(change.use, parts, change.changesRows);
    }
    // `alias.column.method(..)` names no object; `parts.at(-3)` is that alias.
    const names = this.names.filter(name => !this.qualified.get(name)?.has(this.fold(name.parts.at(-3)!)));
    const { files, unsupported, steps } = this;
    const strings = (unsupported.has('Dynamic SQL') ? this.tokens : []).filter(token => token.kind === 'string')
      .map(({ text }) => text.slice(text.indexOf("'") + 1, -1).replaceAll("''", "'"));
    // SQL Server reads such a file when the string runs.
    for (const [kind, pattern] of FILES_IN_STRINGS) {
      for (const string of strings) for (const [, url] of string.matchAll(pattern)) files.push({ url, kind });
    }
    return { names, strings, files, unsupported, steps };
  }

  private key(at: number): string {
    this.steps++;
    return this.tokens[at]?.key ?? '';
  }

  private fold(name: string): string {
    return schemaKey(name, this.caseSensitive);
  }

  private add(use: NameUse, parts: readonly string[], changesRows?: boolean): void {
    this.names.push({ use, parts, ...(changesRows && { changesRows }) });
  }

  /** The name at `at`; a reserved word names nothing unless quoted or part of a dotted name. */
  private nameAt(at: number): readonly string[] | undefined {
    const token = this.tokens[at];
    if (token?.kind !== 'name' && token?.kind !== 'word') return;
    if (token.kind === 'word' && KEYWORDS_RE.test(token.text)) return;
    return token.parts;
  }

  /** Queues the parenthesis at `at`; an unclosed one is read as if it were not there. */
  private enter(at: number, scope?: Scope, query?: Query): number {
    const end = this.close.get(at);
    if (end === undefined) return at + 1;
    const first = this.key(at + 1);
    this.ranges.push({
      from: at + 1, to: end, at: at + 1, verb: NESTED_VERBS.has(first) ? first : '',
      scope, query, trim: this.key(at - 1) === 'TRIM', aliases: this.aliases,
    });
    return end + 1;
  }

  /** Takes one token that no clause claims: a `schema.name(` is a call. */
  private pass(at: number, query?: Query): number {
    const { parts } = this.tokens[at];
    const word = this.key(at);
    if (parts.length > 1 && this.key(at + 1) === '(' && !namesNoObject(parts)) {
      this.add('call', parts);
      if (parts.length > 2) this.qualified.set(this.names.at(-1)!, this.aliases);
    }
    if (parts.at(-1)?.toLowerCase() === 'sp_executesql') this.unsupported.add('Dynamic SQL');
    else if (word === 'CURSOR') this.unsupported.add('Cursor');
    if (query && (READ_ONLY.has(word) || (word === 'DISTINCT' && this.key(at - 1) === 'SELECT'))) {
      query.readOnly = true;
    }
    return at + 1;
  }

  private readRange({ from, to, verb, at: verbAt, scope: outer, query, trim, aliases }: Range): void {
    this.aliases = aliases;
    let at = from;
    let scope = outer;
    let target: Change | undefined;
    if (this.key(at) === 'WITH') ({ at, scope } = this.readCtes(at + 1, outer));
    while (at < to) {
      if (at === verbAt && CHANGE_VERBS.has(verb)) {
        ({ at, change: target } = this.readTarget(at, verb, scope));
        continue;
      }
      const word = this.key(at);
      if (target && (word === 'SET' || (word === '(' && (at === target.at + 1 || this.key(at - 1) === 'INSERT'))))
        target.column ??= this.fold(this.nameAt(at + 1)?.at(-1) ?? '');
      if (word === '(') {
        // A query in a second pair of parentheses is still this query.
        at = this.enter(at, scope, at === from ? query : undefined);
      } else if (word === 'FROM') {
        if (trim) {
          trim = false;
          at++;
        } else if (this.key(at - 1) === 'DISTINCT' || NO_TABLE_LIST.has(verb)
          // `BEGIN DIALOG .. FROM SERVICE name`
          || (verb === 'BEGIN' && this.key(at + 1) === 'SERVICE')) at++;
        else if (verb === 'COPY' || verb === 'BULK') at = this.readFiles(at + 1, verb === 'COPY' ? 'copy_from' : 'bulk_from');
        else {
          const members: Member[] = [];
          at = this.readTableList(at + 1, to, members, scope, query);
          if (target) target.members ??= members;
          if (query) query.members = members;
        }
      } else if (this.joins(at) || (word === 'USING' && verb === 'MERGE')) {
        // Before USING stands the alias or the name of the MERGE target.
        if (word === 'USING') this.aliases.add(this.fold(this.tokens[at - 1].parts.at(-1) ?? ''));
        at = this.readTableList(at + 1, to, [], scope, query);
      } else if (word === 'INTO') {
        at = this.readChange('write', at + 1).at;
      } else if ((word === 'EXEC' || word === 'EXECUTE') && !PERMISSION.test(verb)) {
        at = this.readExec(at);
      } else if (word === 'BULK' && this.key(at - 1) === '(' && this.key(at - 2) === 'OPENROWSET') {
        // Synapse and Fabric also take a list: `BULK ('a', 'b')`.
        at = this.readFiles(this.key(at + 1) === '(' ? at + 2 : at + 1, 'openrowset');
      } else if (word === 'OPTION' && this.key(at + 1) === '(') {
        // Query hints name no table: `OPTION (LOOP JOIN, FAST 10)` is no table list.
        at = (this.close.get(at + 1) ?? at) + 1;
      } else if (DEFINED.has(word) || (word === 'ON' && (DDL_VERBS.has(verb) || PERMISSION.test(verb)))) {
        at = this.readDefined(at, verb);
      } else {
        at = this.pass(at, query);
      }
    }
  }

  /** Reads a CTE list behind `WITH`; a CTE holds for the one statement behind it. */
  private readCtes(at: number, outer?: Scope): { at: number; scope: Scope } {
    const scope: Scope = { ctes: new Map(), outer };
    if (this.key(at) === 'XMLNAMESPACES' && this.close.has(at + 1)) {
      at = this.close.get(at + 1)! + 1;
      if (this.key(at) === ',') at++;
    }
    for (;;) {
      const name = this.nameAt(at);
      if (!name) break;
      let as = at + 1;
      if (this.key(as) === '(') as = (this.close.get(as) ?? as) + 1;
      if (this.key(as) !== 'AS' || !this.close.has(as + 1)) break;
      const query: Query = { members: [], readOnly: false, from: as + 1 };
      scope.ctes.set(this.fold(name[0]), query);
      at = this.enter(as + 1, scope, query);
      if (this.key(at) !== ',') break;
      at++;
    }
    return { at, scope };
  }

  private readChange(use: Change['use'], at: number, scope?: Scope, byAlias?: boolean): { at: number; change?: Change } {
    const parts = this.nameAt(at);
    if (!parts) return { at };
    // A name that a stray `]` follows is damaged text.
    if (this.key(at + 1) === ']') return { at: at + 1 };
    this.aliases.add(this.fold(parts.at(-1)!));
    const change: Change = { use, parts, at, scope, byAlias };
    this.changes.push(change);
    return { at: at + 1, change };
  }

  /** Reads what the verb of a statement changes. */
  private readTarget(at: number, verb: string, scope?: Scope): { at: number; change?: Change } {
    let next = at + 1;
    if (verb === 'TRUNCATE') return this.key(next) === 'TABLE' ? this.readChange('truncate', next + 1) : { at: next };
    if (verb === 'BULK') return this.key(next) === 'INSERT' ? this.readChange('write', next + 1) : { at: next };
    if (this.key(next) === 'TOP' && this.key(next + 1) === '(') {
      next = this.enter(next + 1, scope);
      if (this.key(next) === 'PERCENT') next++;
    }
    const from = this.key(next) === 'FROM';
    if (from || this.key(next) === 'INTO' || this.key(next) === 'BULK') next++;
    const read = this.readChange(verb === 'DELETE' ? 'delete' : 'write', next, scope, verb === 'UPDATE' || verb === 'DELETE');
    // `DELETE FROM schema.table` also counts as a read of the table.
    if (verb === 'DELETE' && from && read.change && read.change.parts.length > 1) this.add('read', read.change.parts);
    if (read.change) read.change.changesRows = verb !== 'INSERT';
    return read;
  }

  private readExec(at: number): number {
    if (this.key(at + 1) === 'AS') return at + 1;
    const name = this.key(at + 2) === '=' ? at + 3 : at + 1;
    const parts = this.nameAt(name);
    const variable = parts?.[0].startsWith('@');
    if (!parts || variable || parts.at(-1)!.toLowerCase() === 'sp_executesql') this.unsupported.add('Dynamic SQL');
    if (!parts) return name;
    if (!variable) this.add('exec', parts);
    return name + 1;
  }

  /** The paths at `at`, separated by commas. */
  private readFiles(at: number, kind: string): number {
    for (;; at += 2) {
      const quoted = /^N?(['"])([\s\S]*)\1$/i.exec(this.tokens[at]?.text ?? '');
      if (!quoted) return at;
      const [, quote, url] = quoted;
      if (url) this.files.push({ url: url.replaceAll(quote + quote, quote), kind });
      if (this.key(at + 1) !== ',') return at + 1;
    }
  }

  /** Passes the name a statement defines; `CREATE TABLE .. AS` also writes it. */
  private readDefined(at: number, verb: string): number {
    const name = this.key(at + 2) === ':' ? at + 4 : at + 1; // OBJECT::name
    if (!this.nameAt(name)) return at + 1;
    if (this.key(at) === 'TABLE' && verb === 'CREATE') this.readCtas(name);
    return name + 1;
  }

  /** `CREATE TABLE name [(columns)] [WITH (options)] AS query` or `AS CLONE OF source`. */
  private readCtas(name: number): void {
    let as = name + 1;
    if (this.key(as) === '(') as = (this.close.get(as) ?? as) + 1;
    if (this.key(as) === 'WITH') as = (this.close.get(as + 1) ?? as) + 1;
    if (this.key(as) !== 'AS' || !/^(\(|SELECT|WITH|CLONE)$/.test(this.key(as + 1))) return;
    this.readChange('write', name);
    const source = this.key(as + 1) === 'CLONE' ? this.nameAt(as + 3) : undefined;
    if (source) this.add('read', source);
  }

  /** Reads the table list at `at` with its joins and parentheses. */
  private readTableList(at: number, to: number, members: Member[], scope?: Scope, query?: Query): number {
    for (;;) {
      for (let inner; this.key(at) === '(' && this.close.has(at) && (inner = this.joinStart(at)) >= 0;) at = inner;
      const count = members.length;
      at = this.readTable(at, members, scope);
      at = this.readBehindTable(at, to, members[count], scope, query);
      if (at >= to || !(this.key(at) === ',' || this.joins(at))) return at;
      at++;
    }
  }

  /** `JOIN` or `CROSS|OUTER APPLY`; `apply` alone can be an alias. */
  private joins(at: number): boolean {
    const word = this.key(at);
    return word === 'JOIN' || (word === 'APPLY' && /^(CROSS|OUTER)$/.test(this.key(at - 1)));
  }

  /** Index of the first table of the join in the parenthesis at `at`; `-1` when it is a query. */
  private joinStart(at: number): number {
    for (at++; this.key(at) === '('; at++) {
      const behind = this.key((this.close.get(at) ?? at) + 1);
      if (behind !== ')' && !SET_OPERATORS.has(behind)) return at;
    }
    if (QUERY_STARTS.has(this.key(at))) return -1;
    return this.key(at) === 'OJ' ? at + 1 : at;
  }

  /** Reads one object or subquery of a table list; returns the index behind it. */
  private readTable(at: number, members: Member[], scope?: Scope): number {
    if (this.key(at) === '(') {
      const query: Query = { members: [], readOnly: false, from: at };
      members.push({ alias: '', query });
      return this.enter(at, scope, query);
    }
    const parts = this.nameAt(at);
    const argument = this.tableArgument(at);
    if (!parts || argument) {
      // A rowset function: built in, or named by a reserved word.
      if (this.key(at + 1) !== '(') return at;
      if (argument) this.add('read', argument);
      members.push({ alias: '' });
      return at + 1;
    }
    const cte = this.cteOf(parts, at, scope);
    const alias = this.fold(parts.at(-1)!);
    this.aliases.add(alias);
    if (cte) members.push({ alias, query: cte });
    else {
      const call = this.key(at + 1) === '(';
      members.push({ alias, implied: parts.length > 1, parts, call });
      // `x.nodes(..)` shreds an XML value and names no table.
      this.add(call && parts.at(-1)!.toLowerCase() === 'nodes' ? 'call' : 'read', parts);
    }
    return at + 1;
  }

  /** The table a rowset function names in its arguments. */
  private tableArgument(at: number): readonly string[] | undefined {
    const marker = TABLE_ARGUMENT[this.key(at)];
    const end = this.close.get(at + 1);
    if (!marker || end === undefined) return;
    for (let next = at + 1; next < end; next++) {
      if (marker.test(this.key(next))) return this.nameAt(this.key(next + 1) === '=' ? next + 2 : next + 1);
      if (next > at + 1) next = this.close.get(next) ?? next;
    }
  }

  /**
   * Passes over the alias, hints, clauses and join condition of a table, up to the word that starts
   * the next table or another clause; inside `CASE .. END` neither a comma nor a clause word does.
   */
  private readBehindTable(at: number, to: number, member: Member | undefined, scope?: Scope, query?: Query): number {
    let aliased = false;
    let cases = 0;
    while (at < to) {
      const word = this.key(at);
      if (this.joins(at) || (cases === 0 && (word === ',' || this.endsList(at)))) return at;
      if (word === '(') {
        at = this.enter(at, scope);
        continue;
      }
      if (word === 'CASE') cases++;
      else if (word === 'END') cases--;
      // An alias stands before `ON` and TABLESAMPLE, never behind them.
      if (word === 'ON' || word === 'TABLESAMPLE') aliased = true;
      if (member && !aliased && this.isAlias(at)) {
        Object.assign(member, { alias: this.fold(this.tokens[at].parts[0]), implied: false });
        this.aliases.add(member.alias);
        aliased = true;
      }
      at = this.pass(at, query);
    }
    return at;
  }

  private endsList(at: number): boolean {
    const word = this.key(at);
    // `WINDOW name AS (..)` is a clause; `window` alone can be an alias.
    if (word === 'WINDOW') return this.key(at + 2) === 'AS';
    if (word === 'FOR') return !/^(SYSTEM_TIME|PATH)$/.test(this.key(at + 1));
    if (word === 'GROUP') return this.key(at - 1) !== 'WITHIN';
    return ENDS_LIST.has(word);
  }

  private isAlias(at: number): boolean {
    const name = this.nameAt(at);
    if (name?.length !== 1 || name[0].startsWith('@')) return false;
    return !/^(FOR|SYSTEM_TIME)$/.test(this.key(at - 1));
  }

  /** The CTE a name without schema stands for, known inside its own query and behind it. */
  private cteOf(parts: readonly string[], at: number, scope?: Scope): Query | undefined {
    if (parts.length > 1) return;
    for (let next = scope; next; next = next.outer) {
      const query = next.ctes.get(this.fold(parts[0]));
      if (query && query.from < at) return query;
    }
  }

  /** What the target of a change names: an entry of its table list, a CTE or the object itself. */
  private target({ parts, at, scope, byAlias, members = [] }: Change): Member | undefined {
    if (byAlias && parts.length === 1) {
      this.steps += members.length;
      const alias = this.fold(parts[0]);
      const found = members.filter(member => member.alias === alias);
      const written = found.filter(member => !member.implied);
      if (written.length === 1) return written[0];
      // Two entries of the same name: the SQL names no single one.
      if (found.length > 0) return written.length === 0 && found.length === 1 ? found[0] : undefined;
    }
    return { alias: '', parts, query: this.cteOf(parts, at, scope) };
  }

  /** The `q` or `schema.q` of the `q.column` listed as `column`; no computed column is written. */
  private qualifier({ from }: Query, column: string): string[] | undefined {
    const end = this.close.get(from)!;
    // A column list, of the CTE or of the derived table, renames by position.
    const behind = end + (this.key(end + 1) === 'AS' ? 3 : 2);
    if ((this.key(from - 2) === ')' && this.key(from - 1) === 'AS') || this.key(behind) === '(') return;
    for (let at = from + 1, source, name; at < end && this.key(at - 1) !== 'FROM'; at = (this.close.get(at) ?? at) + 1) {
      const key = this.key(at), parts = this.nameAt(at);
      if (parts && parts.length > 1) source = parts;
      else if (key === '=' && /^(,|FROM)$/.test(this.key(at + 2))) name = this.nameAt(at - 1);
      if (key !== ',' && key !== 'FROM') continue;
      if (this.fold((name ?? this.nameAt(at - 1))?.at(-1) ?? '') === column) {
        return source?.slice(0, -1).map(part => this.fold(part));
      }
      source = name = undefined;
    }
  }

  /** Whether `qualifier` names the member: its alias, or its name with what is written of it. */
  private answersTo({ alias, implied, parts }: Member, qualifier: readonly string[]): boolean {
    if (qualifier.length === 1) return alias === qualifier[0];
    return Boolean(implied) && qualifier.every((part, i) => part === this.fold(parts!.at(i - qualifier.length) ?? ''));
  }

  /** The one table a change of `member` reaches through queries, if there is a single one. */
  private baseTable(member: Member | undefined, column?: string): readonly string[] | undefined {
    const seen = new Set<Query>();
    while (member?.query) {
      const { query } = member;
      if (query.readOnly || seen.has(query)) return;
      seen.add(query);
      this.steps += query.members.length;
      // A query of no table, such as `(SELECT 1 x)`, is nothing to change.
      const writable = query.members.filter(next => next.parts || (next.query?.members.length && !next.query.readOnly));
      // Of several tables, the written column names one; a function among others is no target.
      const wanted = writable.length > 1 && column && seen.size === 1 ? this.qualifier(query, column) : undefined;
      const named = writable.length > 1 ? writable.filter(next => wanted && this.answersTo(next, wanted)) : writable;
      member = named.length === 1 ? named[0] : undefined;
      if (query.members.length > 1 && member?.call) member = undefined;
    }
    return member?.parts;
  }
}

/**
 * @param sql - A body whose comments are blanked.
 * @param caseSensitive - Whether aliases and CTE names differ by case.
 */
export function readSql(sql: string, caseSensitive: boolean): SqlReading {
  return new SqlReader(sql, caseSensitive).read();
}
