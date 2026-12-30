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
import { isTypeMethod } from './sqlMetadata';
import { KEYWORDS_RE } from './sqlRegex';
import { NO_DATA, SET_OPERATOR, START, splitStatements, words, type SqlStatement } from './sqlStatements';
import { VARIABLE, matchParens, tokenizeSql, type SqlToken } from './sqlTokens';

export interface SqlCatalog {
  resolveFile(source: string, path: string): string;
  localFunction(parts: readonly string[]): boolean;
  targetSchema(name: string): string;
  /** The columns of a loaded table or view in their order. */
  columns(parts: readonly string[]): readonly string[] | undefined;
  /** An `xml` column can be a column set; `*` then leaves out the sparse columns. */
  hasXmlColumn(parts: readonly string[]): boolean;
}

export type NameUse = 'read' | 'call' | 'write' | 'delete' | 'truncate' | 'exec';

/** A name of the body with what its statement does with it; aliases and CTEs are resolved. */
export interface SqlName {
  use: NameUse;
  parts: readonly string[];
  /** The change is to rows that are there: `UPDATE`, `DELETE` or `MERGE`. */
  changesRows?: boolean;
}

/** Variables and temp tables are never lineage nodes. */
export function isLineageName({ parts }: Pick<SqlName, 'parts'>): boolean {
  return parts[0] !== VARIABLE && !parts.at(-1)?.startsWith('#');
}

export interface SqlReading {
  names: SqlName[];
  /** Names that hold no data, such as `ALTER TABLE T` or a sequence of another database. */
  defined: (readonly string[])[];
  /** Names without schema of the tables the body creates itself. */
  created: string[];
  files: ExternalRef[];
  unsupported: ReadonlySet<'Cursor' | 'Dynamic SQL'>;
  /** Tokens looked at and table-list entries visited: the work done, for the linear-time test. */
  steps: number;
}

/** One entry of a table list: a named object or a query; a rowset function is neither. */
interface Member {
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
  /** Where the arguments of a function open. */
  args?: number;
  /** The built-in function, and whether the database has one of its own with that name. */
  builtIn?: string;
  local?: boolean;
  query?: Query;
}

/** The tables a name can mean: those of its query, then those around it. */
interface Sources {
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

/** A left operand of APPLY; `end` closes its parenthesis, a join without its `ON` has none. */
interface Operand {
  start: number;
  end?: number;
  outer?: Sources;
}

/**
 * A common table expression, subquery or pivot; `readOnly` when no change reaches its own tables,
 * only a column of a table around it that it passes on, and `union` when not even that. Of several
 * queries with a set operator, the first one names the columns, so its tables stand here.
 */
interface Query extends Sources {
  readOnly: boolean;
  union?: boolean;
  /** Whether a column list shows that each `*` in it gives all columns the catalog has. */
  exact?: boolean;
  from: number;
  outputs?: readonly Output[];
  /** All its columns; `null` when one is unknown. */
  columns?: Columns | null;
  /** The columns looked for behind a `*`: `true` for one it has, `false` for one it may have. */
  found?: Map<string, boolean>;
  /** The columns looked for and not found. */
  lacks?: Set<string>;
}

/** The columns of a source in their order, as far as they have a name. */
interface Columns {
  names: (string | undefined)[];
  /** A table has an `xml` column, which can be a column set: its `*` leaves out others. */
  xml: boolean;
}

/** A query with those whose `*` led to it. */
interface Path {
  query: Query;
  by?: Path;
}

/** One entry of a SELECT list: its name and the column it passes on, or `*` and its table. */
interface Output {
  label?: string;
  ref?: readonly string[];
  star?: boolean;
  /** The columns a pivot uses up, which its `*` leaves out. */
  uses?: ReadonlySet<string>;
}

/** The common table expressions of a statement, with those of the statement around it. */
interface Scope {
  ctes: Map<string, Query>;
  outer?: Scope;
}

/** A statement, or the inside of a parenthesis. */
interface Range extends SqlStatement {
  scope?: Scope;
  /** What stands around it. */
  sources?: Sources;
  /** Table aliases of the whole statement. */
  aliases: Set<string>;
  /** The query this range is, so that its table list and its restrictions are kept. */
  query?: Query;
  /** The first `FROM` separates function operands. */
  operandFrom?: boolean;
}

/** A change whose target is resolved when every table list has been read. */
interface Change {
  use: 'write' | 'delete' | 'truncate';
  parts: readonly string[];
  at: number;
  scope?: Scope;
  /** UPDATE and DELETE can name their target by an alias of their table list. */
  byAlias?: boolean;
  /** The tables of the statement: its `FROM` or, in a MERGE, `USING`. */
  sources: Sources;
  /** The first column written; through a query that joins, it names the table. */
  column?: string;
  /** `OUTPUT` or a variable hands its rows on, so it is read too. */
  handsOn?: boolean;
  /** The target of a MERGE, which stands in no table list. */
  member?: Member;
  /** From where to where `SET @v = ..` gives a value to a variable. */
  values?: [number, number][];
  changesRows?: boolean;
}

/** A name where a value can stand; `direct` behind `=` or an operator, so no function option. */
interface Taken {
  ref: readonly string[];
  direct: boolean;
  sources?: Sources;
}

/** The columns of built-in functions without a list; `ordinal` needs the third argument 1. */
const ROWSET_COLUMNS: Record<string, string[]> = {
  STRING_SPLIT: ['value'], 'STRING_SPLIT 1': ['value', 'ordinal'], OPENJSON: ['key', 'value', 'type'], GENERATE_SERIES: ['value'],
  REGEXP_SPLIT_TO_TABLE: ['value', 'ordinal'],
  REGEXP_MATCHES: ['match_id', 'start_position', 'end_position', 'match_value', 'substring_matches'],
};

const CONDITION = /^(ON|WHERE|group_by|HAVING|ORDER|FOR)$/;
const BEHIND_ON = /^(\)|,|JOIN|WHERE|group_by|HAVING|ORDER|FOR|UNION|EXCEPT|INTERSECT)$/;
const BEHIND_WHERE = /^(\)|UNION|EXCEPT|INTERSECT)$/;
const TEXT_VERBS = words('READTEXT WRITETEXT UPDATETEXT');
const CHANGE_VERBS = words('INSERT UPDATE DELETE MERGE TRUNCATE bulk_insert');
/** Arithmetic and bitwise operators, also as part of a compound assignment. */
const OPERATOR = /^[+*/%&|^-]$/;
/** Words that start another clause, so a table list ends there; any other word goes on. */
const ENDS_LIST = words('SELECT FROM WHERE group_by ORDER OPTION FOR WHEN UNION EXCEPT INTERSECT');
/** A SELECT list or a table holds at most this many columns. */
const MAX_COLUMNS = 4096;
/** Words behind which a query is no longer updatable (SQL Server messages 4403 and 4406). */
const READ_ONLY = words('DISTINCT UNION EXCEPT INTERSECT group_by');
/** Words behind which a parenthesis holds a statement of its own: composable DML. */
const NESTED_VERBS = words('INSERT UPDATE DELETE MERGE');
/** The word before the table in the arguments of a rowset function. */
const TABLE_ARGUMENT: Readonly<Record<string, RegExp>> = {
  CHANGETABLE: /^(CHANGES|VERSION)$/, CONTAINSTABLE: /^\($/, FREETEXTTABLE: /^\($/,
  SEMANTICKEYPHRASETABLE: /^\($/, SEMANTICSIMILARITYTABLE: /^\($/,
  SEMANTICSIMILARITYDETAILSTABLE: /^\($/, VECTOR_SEARCH: /^TABLE$/, PREDICT: /^DATA$/,
};
/** Table functions of SQL Server; an own one of the same name needs its schema in the SQL. */
const BUILT_IN = words('STRING_SPLIT GENERATE_SERIES OPENJSON REGEXP_MATCHES REGEXP_SPLIT_TO_TABLE AI_GENERATE_CHUNKS');
/** Functions whose first argument is a date part or a type. */
const TAKES_WORD = /^(DATEADD|DATEDIFF|DATEDIFF_BIG|DATENAME|DATEPART|DATETRUNC|DATE_BUCKET|CONVERT|TRY_CONVERT|EXTRACT)$/;
/** Table hints that may stand without `WITH`, as in `FROM dbo.T (NOLOCK)`. */
const HINTS = words('NOLOCK READUNCOMMITTED UPDLOCK REPEATABLEREAD SERIALIZABLE READCOMMITTED TABLOCK '
  + 'TABLOCKX PAGLOCK ROWLOCK NOWAIT READPAST XLOCK HOLDLOCK SNAPSHOT NOEXPAND READCOMMITTEDLOCK '
  + 'FORCESCAN FORCESEEK');
/** `sys.varchar(10)` is a type with a length, not a call. */
const SYSTEM_TYPE = /^sys\.(binary|char|datetime2|datetimeoffset|dec|decimal|float|nchar|numeric|nvarchar|time|varbinary|varchar|vector|xml)$/i;

/** The entries of a table list seen from a place, from the last; a pivot hides those it reads. */
function* fromLast({ members, start = 0, end = members.length }: Sources): Generator<Member> {
  for (let at = end; at-- > start; at = members[at].first ?? at) yield members[at];
}

const entries = (sources: Sources): Member[] => [...fromLast(sources)].reverse();

class SqlReader {
  private readonly tokens: SqlToken[];
  private readonly close: ReadonlyMap<number, number>;
  /** Statements and parentheses still to read; a parenthesis is queued, never recursed into. */
  private ranges: Range[] = [];
  private readonly changes: Change[] = [];
  private readonly names: SqlName[] = [];
  private readonly files: ExternalRef[] = [];
  private readonly defined: (readonly string[])[] = [];
  private readonly created: string[] = [];
  /** Table aliases of the statement being read. */
  private aliases = new Set<string>();
  /** What a name sees behind the parenthesis, set operator or `FROM` at an index. */
  private readonly sourcesAt = new Map<number, Sources>();
  /** The positions of each alias in a table list, filled when a name asks for one. */
  private readonly byAlias = new Map<readonly Member[], Map<string, number[]>>();
  /** Calls of three and more parts with what they see, filled while reading. */
  private readonly qualified = new Map<SqlName, Sources>();
  private readonly unsupported = new Set<'Cursor' | 'Dynamic SQL'>();
  private steps = 0;
  private plan = false;

  constructor(sql: string, private readonly caseSensitive: boolean, private readonly catalog?: SqlCatalog) {
    this.tokens = tokenizeSql(sql);
    this.close = matchParens(this.tokens);
  }

  read(): SqlReading {
    this.ranges = splitStatements(this.tokens, this.close)
      .map(statement => ({ ...statement, aliases: new Set(['inserted', 'deleted']) }));
    // The list grows while it is read.
    for (let next = 0; next < this.ranges.length; next++) this.readRange(this.ranges[next]);
    for (const change of this.changes) {
      const target = change.member = this.target(change);
      const parts = this.baseTable(target, change);
      if (!parts) continue;
      if (change.handsOn || change.values?.some(([at, end]) => this.taken(at, end, change.sources).some(name => this.isFrom(target!, name, change)))) this.add('read', parts);
      this.add(change.use, parts, change.changesRows);
    }
    const names = this.names.filter(name => !this.isMethod(name));
    const { files, defined, created, unsupported, steps } = this;
    return { names, files, defined, created, unsupported, steps };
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

  /** The index behind the token at `at`, or behind the whole parenthesis that opens there. */
  private behind(at: number): number {
    return (this.close.get(at) ?? at) + 1;
  }

  /** Where a column list can start behind a changed table. */
  private behindHint(table: number): number {
    return this.key(table + 1) === 'WITH' ? this.behind(table + 2) : table + 1;
  }

  /** Queues the parenthesis at `at`; an unclosed one is read as if it were not there. */
  private enter(at: number, scope?: Scope, sources?: Sources, query?: Query): number {
    const end = this.close.get(at);
    if (end === undefined) return at + 1;
    const first = this.key(at + 1);
    this.ranges.push({
      from: at + 1, to: end, at: at + 1, verb: NESTED_VERBS.has(first) ? first : '',
      scope, sources, query, plan: this.plan, aliases: this.aliases,
      operandFrom: first !== 'SELECT' && (this.key(at - 1) === 'TRIM'
        || (this.key(at - 1) === 'EXTRACT' && this.key(at - 2) === 'FN')),
    });
    return end + 1;
  }

  /** Takes one token that no clause claims: a `schema.name(` is a call. */
  private pass(at: number, own: Sources, query?: Query): number {
    const { parts } = this.tokens[at];
    const word = this.key(at);
    if (parts.at(-2) && this.key(at + 1) === '(' && !SYSTEM_TYPE.test(parts.join('.'))) {
      this.add('call', parts);
      if (parts.length > 2 && !this.catalog?.localFunction(parts)) this.qualified.set(this.names.at(-1)!, own);
    }
    // `RESULT SETS (AS OBJECT dbo.T)` takes the columns of T, no rows.
    const shape = word === 'OBJECT' && this.key(at - 1) === 'AS' && this.nameAt(at + 1);
    if (shape) this.defined.push(shape);
    if (word === 'CURSOR') this.unsupported.add('Cursor');
    const sequence = word === 'NEXT' && this.key(at + 1) === 'VALUE' && this.key(at + 2) === 'FOR' && this.nameAt(at + 3);
    if (sequence && sequence.length > 2) this.defined.push(sequence);
    if (query && READ_ONLY.has(word)) {
      query.readOnly = true;
      query.union ||= word === 'UNION';
    }
    return at + 1;
  }

  private readRange({ from, to, verb, at: verbAt, scope: outer, sources, query, operandFrom, aliases, plan }: Range): void {
    this.plan = Boolean(plan);
    this.aliases = aliases;
    let own: Sources = query ?? { members: [], outer: sources };
    this.sourcesAt.set(from - 1, own);
    if (NO_DATA.has(verb)) {
      const end = verb === 'CREATE' ? this.readCtas(from, to, own) : to;
      for (let at = from; at < end; at++) {
        const name = this.nameAt(at);
        if (name) this.defined.push(name);
      }
      return;
    }
    let at = from;
    let scope = outer;
    let target: Change | undefined;
    let needsSource = verb === 'MERGE';
    let output = false;
    // An INSERT, also of a MERGE, hands on no row the table held.
    let changesOld = verb === 'UPDATE' || verb === 'DELETE';
    if (at < to && this.key(at) === 'WITH') ({ at, scope } = this.readCtes(at + 1, outer));
    while (at < to) {
      if (at === verbAt && CHANGE_VERBS.has(verb)) {
        ({ at, change: target } = this.readTarget(at, verb, own, scope));
        own.change = target;
        continue;
      }
      if (at === verbAt && TEXT_VERBS.has(verb)) return this.readText(at, to, verb);
      const word = this.key(at);
      if (SET_OPERATOR.test(word)) {
        own = { members: [], outer: sources };
        this.sourcesAt.set(at, own);
      }
      // OUTPUT can also name a SET column before the clause or label a field at its end.
      if (word === 'OUTPUT' && target && !output && !/^(=|,|INTO|FROM|WHERE|\))$/.test(this.key(at + 1))
        && this.key(at - 1) !== '=' && !OPERATOR.test(this.key(at - 1))) {
        output = true;
        // `INSERT .. SELECT .. FROM (UPDATE .. OUTPUT ..) d`
        target.handsOn ||= changesOld && Boolean(query);
      }
      if (verb === 'MERGE' && word === 'THEN' && /^(UPDATE|DELETE)$/.test(this.key(at + 1))) changesOld = true;
      if (target && word === 'SET') {
        target.values ??= [];
        for (let entry = at; entry === at || this.key(entry) === ',';) {
          const value = entry + 1;
          // The first word is a field, even `OUTPUT`.
          entry = this.behindEntry(value + 1, to);
          if (this.tokens[value]?.parts[0] === VARIABLE) target.values.push([value, entry]);
        }
      }
      if (target && (target.column ?? VARIABLE) === VARIABLE
        && (word === 'SET' || (word === '(' && (at === this.behindHint(target.at) || this.key(at - 1) === 'INSERT')))) {
        const field = word === 'SET' ? this.writtenField(at + 1, to) : at + 1;
        // `column.WRITE(..)` and `column.STSrid =` name the column first.
        const name = this.nameAt(field), first = name?.at(-2);
        const member = word === 'SET' && (this.key(field + 1) === '(' || (first && !this.aliases.has(this.fold(first))));
        target.column = this.fold((member ? first : name?.at(-1)) ?? '');
      }
      if (word === '(') {
        // A query in a second pair of parentheses is still this query.
        at = at === from ? this.enter(at, scope, sources, query) : this.enter(at, scope, own);
      } else if (word === 'FROM') {
        if (operandFrom) {
          operandFrom = false;
          at++;
          // RECEIVE and GET CONVERSATION GROUP name a queue, not a table.
        } else if (this.nameAt(at + 1)?.length !== 2 && (this.key(verbAt) === 'RECEIVE' || this.key(at - 2) === 'GROUP')) {
          const queue = this.nameAt(at + 1);
          if (queue) this.defined.push(queue);
          at += 2;
        } else if (verb === 'COPY' || verb === 'bulk_insert') at = this.readFiles(at + 1, verb === 'COPY' ? 'copy_from' : 'bulk_from');
        else {
          this.sourcesAt.set(at, own);
          at = this.readTableList(at + 1, to, own, scope, query);
        }
      } else if (needsSource && this.tokens[at].parts[0]?.toUpperCase() === 'USING'
        && /^using/i.test(this.tokens[at].text)) {
        // Only at the MERGE source does USING.T mean USING .T instead of an alias.
        needsSource = false;
        const alias = this.fold(this.tokens[at - 1].parts.at(-1) ?? '');
        this.aliases.add(alias);
        if (target) target.member = { ...this.target(target)!, ...(alias && { alias }) };
        const [, ...source] = this.tokens[at].parts;
        if (source.length) this.tokens[at] = { ...this.tokens[at], parts: source.length === 1 ? ['', ...source] : source };
        else at++;
        at = this.readTableList(at, to, own, scope, query);
      } else if (word === 'JOIN') {
        at = this.readTableList(at + 1, to, { members: [], outer: sources }, scope, query);
      } else if (word === 'INTO') {
        const sink = this.readChange('write', at + 1, own);
        if (target && output) target.handsOn ||= changesOld;
        else if (verb !== 'COPY') this.creates(sink.change?.parts);
        output = false;
        at = sink.at;
      } else if (word === 'EXEC' || word === 'EXECUTE') {
        at = this.readExec(at);
      } else if (word === 'BULK' && this.key(at - 1) === '(' && this.key(at - 2) === 'OPENROWSET') {
        // Synapse and Fabric also take a list: `BULK ('a', 'b')`.
        at = this.readFiles(at + 1, 'openrowset');
      } else if (word === 'OPTION' && this.key(at + 1) === '(') {
        // Query hints name no table: `OPTION (LOOP JOIN, FAST 10)` is no table list.
        at = this.behind(at + 1);
      } else {
        at = this.pass(at, own, query);
      }
    }
  }

  /** `UPDATETEXT dbo.T.column @p 0 0 dbo.S.column @q`: the first name is the target. */
  private readText(at: number, to: number, verb: string): void {
    const names = this.tokens.slice(at + 1, to).filter(({ parts }) => parts.length > 1);
    names.forEach(({ parts }, i) => this.add(i || verb === 'READTEXT' ? 'read' : 'write', parts.slice(0, -1)));
  }

  /** Behind the entry of a SET list at `at`. */
  private behindEntry(at: number, end: number): number {
    let cases = 0;
    for (; at < end; at = this.behind(at)) {
      const word = this.key(at);
      if (word === 'CASE') cases++;
      else if (word === 'END') cases--;
      else if (cases === 0 && /^(,|OUTPUT|FROM|WHERE|OPTION|WHEN)$/.test(word)) break;
    }
    return at;
  }

  /**
   * The names in the value that the SET entry from `at` to `end` gives to a variable: `@v = a + 1`,
   * `@v += a`, `@v = a = a + 1`. The condition of a subquery hands no value on.
   */
  private taken(at: number, end: number, sources: Sources): Taken[] {
    const names: Taken[] = [];
    // The value and its open parentheses: what a name sees there, whether it stands in a query and
    // whether in its table list.
    const open: { end?: number; sources?: Sources; query?: boolean; listing?: boolean }[] = [{ sources }];
    // Behind `SELECT TOP (1)`, `AT TIME ZONE`, `{fn` and `TRIM(BOTH` a value starts.
    let start = -1;
    at += this.compound(at) ? 3 : 2;
    // `@v = field += 1` also takes the old value of the field.
    if (this.key(at + 1) === '=') at += 2;
    for (; at < end; at++) {
      const word = this.key(at), inside = open.at(-1)!, own = this.sourcesAt.get(at);
      if (at === inside.end) open.pop();
      else if (word === '(' && this.close.has(at)) {
        if (at !== start + 2 && this.isList(at)) at = this.close.get(at)!;
        else {
          open.push({ end: this.close.get(at), sources: own, query: inside.query });
          if (this.tokens[at].text === '{' && this.key(at + 1) === 'FN') start = ++at;
          // `UNPIVOT (v FOR k IN (a, b))` hands on the values of the list.
          if (this.key(at - 1) === 'UNPIVOT') at += 4;
        }
      } else if (word === 'SELECT' || SET_OPERATOR.test(word) || (word === 'FROM' && own)) {
        // In Fabric the tables can stand first: `(FROM dbo.T SELECT a)`.
        Object.assign(inside, { query: true, listing: word === 'FROM' }, own && { sources: own });
        if (inside.listing) at = this.behindTableName(at);
        else if (word === 'SELECT') start = at = this.selectList(at) - 1;
      } else if (inside.listing && (word === ',' || word === 'JOIN')) at = this.behindTableName(at);
      else if (inside.query && CONDITION.test(word)) {
        const stop = word === 'ON' ? BEHIND_ON : BEHIND_WHERE;
        while (at + 1 < end && !stop.test(this.key(at + 1))) at = this.behind(at + 1) - 1;
      } else if (word === 'TIME' && this.key(at + 1) === 'ZONE') start = ++at;
      else if (word === 'NEXT' && this.key(at + 1) === 'VALUE') at += 3;
      else if (this.key(at - 2) === 'TRIM' && /^(BOTH|LEADING|TRAILING)$/.test(word) && this.key(at + 1) !== 'FROM') start = at;
      else if (this.isOperand(at, start)) {
        const ref = this.nameAt(at)!.map(part => this.fold(part)), before = this.key(at - 1), call = this.key(at + 1) === '(';
        if (call && !(ref.length > 1 && isTypeMethod(this.nameAt(at)!.at(-1)!))) continue;
        if (this.key(at + 1) === '*' && /^(,|\)|FROM|FOR)$/.test(this.key(at + 2))) ref.push('*');
        names.push({ ref: call ? ref.slice(0, -1) : ref, direct: before === '=' || OPERATOR.test(before), sources: inside.sources });
      }
    }
    return names;
  }

  /** The last token of the table name behind `at`; before a function or a query, `at` itself. */
  private behindTableName(at: number): number {
    for (let inner; this.close.has(at + 1) && (inner = this.joinStart(at + 1)) >= 0;) at = inner - 1;
    return this.nameAt(at + 1) && this.key(at + 2) !== '(' ? at + 1 : at;
  }

  /** Whether the parenthesis at `at` holds no value: the columns of an alias, a size, a window. */
  private isList(at: number): boolean {
    const before = this.key(at - 2);
    return /^(AS|OVER|WITH)$/.test(this.key(at - 1)) || (this.nameAt(at - 1) !== undefined
      && (before === ')' || before === 'AS' || this.nameAt(at - 2) !== undefined || (before === '(' && TAKES_WORD.test(this.key(at - 3)))));
  }

  /** Whether a name stands at `at` where a value can: not behind another word, a literal or `)`. */
  private isOperand(at: number, start: number): boolean {
    const name = this.nameAt(at), before = this.tokens[at - 1], next = this.tokens[at + 1];
    // `{d '2026-01-01'}` and `geometry::Parse(..)` start with a word of their own.
    if (!name || name[0] === VARIABLE || next?.kind === 'string' || (next?.key === ':' && this.key(at + 2) === ':')) return false;
    // `SELECT label = value`
    if (next?.key === '=' && (at === start + 1 || before.key === ',')) return false;
    return at === start + 1 || (!this.nameAt(at - 1) && !/^(string|number)$/.test(before.kind)
      && !/^(\)|AS|END|NULL|COLLATE|FOR|ON|OVER)$/.test(before.key) && !(before.key === '(' && TAKES_WORD.test(this.key(at - 2))));
  }

  /**
   * Whether the value `ref` comes from the changed table. As in SQL Server, a prefix names a table
   * of the own subquery first, then of those around it; a column does so too.
   */
  private isFrom(target: Member, { ref, direct, sources }: Taken, { sources: own }: Change): boolean {
    const inner: Sources[] = [];
    for (let next = sources; next && next !== own; next = next.outer) inner.push(next);
    const prefixes = ref.slice(1).map((_, i) => ref.slice(0, i + 1));
    const isPrefix = (next: Sources) => prefixes.some(prefix => this.named(next, prefix).length > 0);
    if (inner.some(isPrefix)) return false;
    if (prefixes.some(prefix => this.answersTo(target, prefix))) return true;
    if (isPrefix(own)) return false;
    if (inner.some(next => entries(next).some(member => this.hasColumn(member, ref[0]) !== false))) return false;
    const known = this.hasColumn(target, ref[0]) ?? (direct && ref.length === 1 ? undefined : false);
    return known ?? entries(own).every(member => member === target || this.hasColumn(member, ref[0]) === false);
  }

  /** The first entry behind the `SELECT` at `at`: behind `DISTINCT TOP (1) PERCENT WITH TIES`. */
  private selectList(at: number): number {
    if (/^(ALL|DISTINCT)$/.test(this.key(++at))) at++;
    if (this.key(at) !== 'TOP') return at;
    at = this.behind(at + 1);
    if (this.key(at) === 'PERCENT') at++;
    return this.key(at) === 'WITH' ? at + 2 : at;
  }

  /** The first assignment to a field determines the writable side of a join.
   * `SET @p = expression` only assigns a variable. `SET @p = field = expression` writes both.
   */
  private writtenField(at: number, end: number): number {
    while (this.tokens[at]?.parts[0] === VARIABLE) {
      const variable = at;
      at += 2;
      if (this.key(at + 1) === '=' || this.compound(at)) break;
      at = this.behindEntry(at, end);
      if (this.key(at++) !== ',') return variable;
    }
    return at;
  }

  private compound(at: number): boolean {
    return OPERATOR.test(this.key(at + 1)) && this.key(at + 2) === '=';
  }

  /** Reads a CTE list behind `WITH`; a CTE holds for the one statement behind it. */
  private readCtes(at: number, outer?: Scope): { at: number; scope: Scope } {
    const scope: Scope = { ctes: new Map(), outer };
    if (/^(XMLNAMESPACES|CHANGE_TRACKING_CONTEXT)$/.test(this.key(at)) && this.close.has(at + 1)) {
      at = this.close.get(at + 1)! + 1;
      if (this.key(at) === ',') at++;
    }
    for (;;) {
      const name = this.nameAt(at);
      if (!name) break;
      let as = at + 1;
      if (this.key(as) === '(') as = this.behind(as);
      if (this.key(as) !== 'AS' || !this.close.has(as + 1)) break;
      const query: Query = { members: [], readOnly: false, from: as + 1 };
      scope.ctes.set(this.fold(name[0]), query);
      at = this.enter(as + 1, scope, undefined, query);
      if (this.key(at) !== ',') break;
      at++;
    }
    return { at, scope };
  }

  private readChange(use: Change['use'], at: number, sources: Sources, scope?: Scope, byAlias?: boolean): { at: number; change?: Change } {
    const parts = this.nameAt(at);
    if (!parts) return { at };
    // A name that a stray `]` follows is damaged text.
    if (this.key(at + 1) === ']') return { at: at + 1 };
    this.aliases.add(this.fold(parts.at(-1)!));
    const change: Change = { use, parts, at, sources, scope, byAlias };
    if (!this.plan) this.changes.push(change);
    return { at: at + 1, change };
  }

  /** Reads what the verb of a statement changes. */
  private readTarget(at: number, verb: string, sources: Sources, scope?: Scope): { at: number; change?: Change } {
    let next = at + 1;
    if (this.key(next) === 'TOP' && this.key(next + 1) === '(') {
      next = this.enter(next + 1, scope);
      if (this.key(next) === 'PERCENT') next++;
    }
    const from = this.key(next) === 'FROM';
    if (from || this.key(next) === 'INTO') next++;
    next = this.behindSource(next);
    const use = verb === 'DELETE' ? 'delete' : verb === 'TRUNCATE' ? 'truncate' : 'write';
    const read = this.readChange(use, next, sources, scope, verb === 'UPDATE' || verb === 'DELETE');
    // `DELETE FROM schema.table` also counts as a read of the table.
    if (verb === 'DELETE' && from && read.change?.parts.at(-2)) this.add('read', read.change.parts);
    if (read.change) read.change.changesRows = /^(UPDATE|DELETE|MERGE)$/.test(verb);
    return read;
  }

  private readExec(at: number): number {
    if (this.key(at + 1) === 'AS') return at + 1;
    const name = this.behindSource(this.key(at + 2) === '=' ? at + 3 : at + 1);
    const parts = this.nameAt(name);
    const variable = parts?.[0] === VARIABLE;
    const dynamic = !parts || variable || parts.at(-1)!.toLowerCase() === 'sp_executesql';
    if (dynamic) this.unsupported.add('Dynamic SQL');
    if (!parts) return name;
    if (!dynamic) this.add('exec', parts);
    return name + 1;
  }

  private literal(i: number): string | undefined {
    const match = /^N?(['"])([\s\S]*)\1$/i.exec(this.tokens[i].text);
    return match?.[2].replaceAll(match[1] + match[1], match[1]);
  }

  /** String literals name fields only in projection alias positions. */
  private label(at: number): string | undefined {
    return this.tokens[at].kind === 'string' ? this.literal(at) : this.nameAt(at)?.at(-1);
  }

  /** BULK paths share the DATA_SOURCE of their own option list. */
  private readFiles(at: number, kind: string): number {
    const rowset = kind === 'openrowset';
    const open = at - 2; // OPENROWSET ( BULK ...
    const list = rowset && this.key(at) === '(';
    const first = this.files.length;
    if (list) at++;
    while (at < this.tokens.length) {
      // BULK INSERT also takes its file as a name.
      const url = this.literal(at)
        ?? (kind === 'bulk_from' && this.tokens[at].text[0] !== '@' ? this.nameAt(at)?.[0] : undefined);
      if (url === undefined) break;
      if (url) this.files.push({ url, kind });
      at++;
      if (this.key(at) !== ',' || (rowset && !list)) break;
      at++;
    }
    if (list && this.key(at) === ')') at++;
    // Options end at the matching parenthesis of OPENROWSET or BULK INSERT ... WITH (...).
    if (!rowset && (kind !== 'bulk_from' || this.key(at) !== 'WITH' || this.key(at + 1) !== '(')) return at;
    const end = this.close.get(rowset ? open : at + 1) ?? at;
    for (let i = rowset ? at + 1 : at + 2; i < end; i = this.behind(i)) {
      if (this.key(i) !== 'DATA_SOURCE' || this.key(i + 1) !== '=') continue;
      // If '=' ends the list, the next token is its closing parenthesis, which is no literal.
      const source = this.literal(i + 2);
      if (!source) break;
      const key = this.fold(source);
      for (let j = first; j < this.files.length; j++) this.files[j].dataSource = key;
      break;
    }
    return at;
  }

  private creates(name: readonly string[] | undefined): void {
    if (name?.length === 1) this.created.push(this.fold(name[0]));
  }

  /**
   * Reads `CREATE [EXTERNAL] TABLE name [(columns)] [WITH (options)] AS query` or
   * `AS CLONE OF name`. Returns where the definition ends: at that `AS`, else at `to`.
   */
  private readCtas(at: number, to: number, sources: Sources): number {
    const name = at + (this.key(at + 1) === 'TABLE' ? 2 : 3);
    if (this.key(name - 1) !== 'TABLE') return to;
    this.creates(this.nameAt(name));
    let as = name + 1;
    if (this.key(as) === '(') as = this.behind(as);
    if (this.key(as) === 'WITH') as = this.behind(as + 1);
    if (this.key(as) !== 'AS' || !/^(\(|WITH|CLONE|SELECT|FROM)$/.test(this.key(as + 1))) return to;
    this.readChange('write', name, sources);
    const source = this.key(as + 1) === 'CLONE' ? this.nameAt(as + 3) : undefined;
    if (source) this.add('read', source);
    else this.ranges.push({ from: as + 1, to, at: to, verb: '', aliases: this.aliases });
    return as;
  }

  /** Reads the table list at `at` with its joins and parentheses. */
  private readTableList(at: number, to: number, own: Sources, scope?: Scope, query?: Query): number {
    const { members } = own;
    const operands: Operand[] = [{ start: members.length, end: to, outer: own.outer }];
    for (;;) {
      const { key, text } = this.tokens[at - 1], operand = operands.at(-1)!;
      let { outer } = operand;
      if (key === ',') operand.start = members.length;
      else if (/APPLY$/i.test(text)) outer = { members, start: operand.start, end: members.length, outer };
      else if (key === 'JOIN' && this.key(at - 2) !== 'CROSS') operands.push({ start: members.length, outer });
      for (let inner; this.key(at) === '(' && this.close.has(at) && (inner = this.joinStart(at)) >= 0; at = inner) {
        operands.push({ start: members.length, end: this.close.get(at), outer });
      }
      const count = members.length;
      at = this.readTable(at, members, scope, outer);
      at = this.readBehindTable(at, to, operands, own, members[count], scope, query);
      if (at >= to || !(this.key(at) === ',' || this.key(at) === 'JOIN')) return at;
      at++;
    }
  }

  /** Index of the first table of the join in the parenthesis at `at`; `-1` when it is a query. */
  private joinStart(at: number): number {
    for (at++; this.key(at) === '('; at++) {
      const behind = this.key(this.behind(at));
      if (behind !== ')' && !SET_OPERATOR.test(behind)) return at;
    }
    if (START.has(this.key(at)) || this.key(at) === 'VALUES') return -1;
    return this.tokens[at - 1].text === '{' && this.key(at) === 'OJ' ? at + 1 : at;
  }

  /**
   * `OPENDATASOURCE('p', 'c').Db.dbo.T` and `OPENROWSET('p', 'c', Db.dbo.T)` are a table of another
   * server: the function stands for the server name, so a database named like the own one stays the
   * other one. Returns the index of that name.
   */
  private behindSource(at: number): number {
    const word = this.key(at), last = this.close.get(at + 1);
    if (last === undefined || !/^(OPENDATASOURCE|OPENROWSET)$/.test(word)) return at;
    const inside = word === 'OPENROWSET';
    const name = this.nameAt(inside ? last - 1 : last + 1);
    if (!name || name[0] === VARIABLE || (inside ? this.key(at + 2) === 'BULK' || this.key(last - 2) !== ',' || name.length > 3
      : name.length !== 3 && (name.length !== 2 || name[0]))) return at;
    const to = inside ? last : last + 1;
    this.tokens[to] = { kind: 'name', key: '', text: '', parts: [word, ...Array<string>(3 - name.length).fill(''), ...name] };
    return to;
  }

  /** Reads one object or subquery of a table list; returns the index behind it. */
  private readTable(at: number, members: Member[], scope?: Scope, outer?: Sources): number {
    if (this.key(at) === '(') {
      const query: Query = { members: [], outer, readOnly: false, from: at };
      members.push({ alias: '', at, query });
      return this.enter(at, scope, outer, query);
    }
    at = this.behindSource(at);
    const parts = this.nameAt(at);
    const argument = this.tableArgument(at);
    const callName = parts && !parts.at(-2) && this.key(at + 1) === '(' ? parts.at(-1)!.toUpperCase() : '';
    // `[OPENJSON](..)` is never the built-in one. An older compatibility level may call a function
    // of the database instead: certain for one argument of a REGEXP rowset, which requires two.
    const builtIn = BUILT_IN.has(callName) && (callName !== 'OPENJSON' || this.key(at) !== '');
    const local = builtIn && this.catalog?.localFunction(parts!);
    if (!parts || argument || (builtIn && !(local && callName.startsWith('REGEXP_') && this.behind(at + 2) === this.close.get(at + 1)))) {
      // A rowset function: built in, or named by a reserved word.
      if (this.key(at + 1) !== '(') return at;
      // `OPENXML(..) WITH dbo.T` takes the columns of T, no rows.
      const columns = this.key(at) === 'OPENXML' && this.key(this.behind(at + 1)) === 'WITH' && this.nameAt(this.behind(at + 1) + 1);
      if (columns) this.defined.push(columns);
      if (argument && !this.cteOf(argument.parts, at, scope)) this.add('read', argument.parts);
      // Only the function of the database can take a change.
      members.push(local ? { alias: this.fold(parts!.at(-1)!), at, parts, call: true, args: at + 1, builtIn: callName, local }
        : { alias: '', at, args: at + 1, builtIn: callName || this.key(at) });
      if (argument) members.push({ alias: argument.alias, at });
      return this.enter(at + 1, scope, outer);
    }
    const cte = this.cteOf(parts, at, scope);
    const alias = this.fold(parts.at(-1)!);
    this.aliases.add(alias);
    if (cte) {
      members.push({ alias, at, query: cte });
      return at + 1;
    }
    const call = this.key(at + 1) === '(' && !HINTS.has(this.key(at + 2));
    members.push({ alias, at, implied: parts.length > 1, parts, call, args: call ? at + 1 : undefined });
    // `x.nodes(..) AS n (c)` shreds an XML value and names no table; no function takes such a list.
    if (!call || !this.close.has(this.listBehind(at + 1))) this.add('read', parts);
    return call ? this.enter(at + 1, scope, outer) : at + 1;
  }

  /** The table a rowset function names in its arguments, with its alias. */
  private tableArgument(at: number): { parts: readonly string[]; alias: string } | undefined {
    const marker = TABLE_ARGUMENT[this.key(at)];
    const end = this.close.get(at + 1);
    if (!marker || end === undefined) return;
    for (let next = at + 1; next < end; next++) {
      if (marker.test(this.key(next))) {
        if (this.key(at) === 'PREDICT' && (this.key(next - 1) !== ',' || this.key(next + 1) !== '=')) continue;
        if (this.key(at) === 'CHANGETABLE' && (next !== at + 2 || this.key(next + 2) !== ',')) continue;
        const name = this.key(next + 1) === '=' ? next + 2 : next + 1;
        const parts = this.nameAt(name), alias = this.fold(this.nameAt(name + (this.key(name + 1) === 'AS' ? 2 : 1))?.[0] ?? '');
        return parts && { parts, alias };
      }
      if (next > at + 1) next = this.close.get(next) ?? next;
    }
  }

  /**
   * Passes over the alias, hints, clauses and join condition of a table, up to the word that starts
   * the next table or another clause; inside `CASE .. END` neither a comma nor a clause word does.
   */
  private readBehindTable(at: number, to: number, operands: Operand[], own: Sources, member?: Member, scope?: Scope, query?: Query): number {
    let aliased = false;
    let cases = 0;
    while (at < to) {
      const word = this.key(at);
      if (word === 'JOIN' || (cases === 0 && (word === ',' || ENDS_LIST.has(word)
        || (word === 'WINDOW' && this.key(at + 2) === 'AS' && this.key(at + 3) === '(')))) return at;
      if (word === '(') {
        let input = own;
        if (/^(UN)?PIVOT$/.test(this.key(at - 1))) {
          const { members } = own, { start, outer } = operands.at(-1)!;
          input = { members, start, end: members.length, outer };
          member = this.readPivot(at, input);
          // The alias of a pivot stands behind it.
          aliased = false;
        }
        at = this.enter(at, scope, input);
        continue;
      }
      const { end } = operands.at(-1)!;
      if (at === end || (word === 'ON' && end === undefined)) operands.pop();
      if (word === 'CASE') cases++;
      else if (word === 'END') cases--;
      // An alias stands before `ON` and TABLESAMPLE, never behind them.
      if (word === 'ON' || word === 'TABLESAMPLE') aliased = true;
      // The temporal clause precedes the alias. CONTAINED IN is part of the range.
      if (word === 'CONTAINED' && this.key(at + 1) === 'IN') { at++; continue; }
      if (member && !aliased && this.isAlias(at)) {
        Object.assign(member, { alias: this.fold(this.tokens[at].parts[0]), implied: false });
        this.aliases.add(member.alias);
        aliased = true;
      }
      at = this.pass(at, own, query);
    }
    return at;
  }

  /**
   * Adds the pivot whose parenthesis opens at `at` in place of the left operand it reads: a
   * read-only query that gives all columns it does not use up and then its own.
   */
  private readPivot(at: number, input: Sources): Member {
    for (const member of fromLast(input)) member.pivotedAt = input.end;
    // `(MAX(v) FOR k IN ([1], [2]))` uses up v and k, `(v FOR k IN (a, b))` a and b.
    const pivots = this.key(at - 1) === 'PIVOT', value = pivots ? at + 2 : at + 1, list = this.behind(value) + 3;
    const pair = this.lastParts(value, list - 1), names = this.lastParts(list, this.close.get(list)!);
    const [uses, gives] = pivots ? [pair, names] : [names, pair];
    const outputs = [{ star: true, uses: new Set(uses) }, ...gives.map(label => ({ label }))];
    const pivot: Member = { alias: '', at, first: input.start, query: { ...input, from: at, readOnly: true, outputs } };
    input.members.push(pivot);
    return pivot;
  }

  /** The last part of each name from `from` to `to`. */
  private lastParts(from: number, to: number): string[] {
    const names: string[] = [];
    for (let at = from; at < to; at++) {
      const name = this.nameAt(at);
      if (name) names.push(this.fold(name.at(-1)!));
    }
    return names;
  }

  private isAlias(at: number): boolean {
    const name = this.nameAt(at);
    return name?.length === 1 && name[0] !== VARIABLE;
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
  private target({ parts, at, scope, byAlias, member: merged, sources }: Change): Member | undefined {
    if (merged) return merged;
    const members = byAlias ? entries(sources) : [];
    if (byAlias && parts.length === 1) {
      this.steps += members.length;
      const alias = this.fold(parts[0]);
      const found = members.filter(member => member.alias === alias);
      const written = found.filter(member => !member.implied);
      if (written.length === 1) return written[0];
      // Two entries of the same name: the SQL names no single one.
      if (found.length > 0) return written.length === 0 && found.length === 1 ? found[0] : undefined;
    }
    const query = this.cteOf(parts, at, scope);
    if (query && byAlias && this.catalog) {
      // UPDATE C FROM schema.C q can bind the physical target despite the CTE.
      const schema = this.fold(this.catalog.targetSchema(parts[0]));
      const table = members.find(m => m.parts?.length === 2 && this.fold(m.parts[0]) === schema
        && this.fold(m.parts[1]) === this.fold(parts[0]));
      if (table) return table;
    }
    return { alias: this.fold(parts.at(-1)!), at, parts, query };
  }

  /** The entries of the SELECT list of a query. */
  private outputs(query: Query): readonly Output[] {
    if (query.outputs) return query.outputs;
    const outputs: Output[] = [];
    query.outputs = outputs;
    let { from } = query;
    while (this.close.has(from + 1)) from++;
    let end = this.close.get(from)!, start = from + 1;
    // In Fabric the list can stand behind the tables or be left out: `FROM .. SELECT ..`.
    if (this.key(start) === 'FROM') {
      while (start < end && this.key(start) !== 'SELECT') start = this.behind(start);
      if (start >= end) outputs.push({ star: true });
    }
    // The first row of `VALUES (..), (..)` has a value for every column.
    if (this.key(start) === 'VALUES') {
      end = this.close.get(start + 1)!;
      start += 2;
    } else if (this.key(start) === 'SELECT') start = this.selectList(start);
    else {
      // `(UPDATE .. OUTPUT ..) d` gives columns of its own.
      outputs.push({ star: true });
      return outputs;
    }
    for (let at = start; at <= end; at = this.behind(at)) {
      const key = this.key(at), ends = at === end || key === 'FROM' || CONDITION.test(key) || SET_OPERATOR.test(key);
      if (key !== ',' && !ends) continue;
      outputs.push(this.output(start, at));
      if (ends) break;
      start = at + 1;
    }
    return outputs;
  }

  /** The entry of a SELECT list from `start` to `end`. */
  private output(start: number, end: number): Output {
    const name = (parts?: readonly string[]) => parts?.map(part => this.fold(part));
    if (this.key(end - 1) === '*' && end - start < 3) return { star: true, ref: end - start === 2 ? name(this.nameAt(start)?.concat('*')) : undefined };
    const assigned = this.key(start + 1) === '=';
    let first = assigned ? start + 2 : start;
    const next = this.behind(first);
    let last = next - 1;
    while (this.close.get(first) === last) { first++; last--; }
    const ref = first === last ? this.nameAt(first) : undefined;
    const alias = next + Number(this.key(next) === 'AS');
    const label = assigned ? this.label(start) : next === end ? ref?.at(-1)
      : OPERATOR.test(this.key(end - 2)) ? undefined : this.label(end - 1);
    const direct = next === end || (!assigned && alias === end - 1);
    return { label: label && this.fold(label), ref: direct ? name(ref) : undefined };
  }

  /** The names a column list gives a query: `c (p, q) AS (..)`, `(..) AS d (p, q)`. */
  private columnList({ from }: Pick<Query, 'from'>): string[] | undefined {
    let open: number;
    if (this.key(from - 1) === 'AS') {
      if (this.key(from - 2) !== ')') return;
      for (open = from - 3; this.key(open) !== '(';) open--;
    } else {
      const end = this.close.get(from)!;
      open = end + (this.key(end + 1) === 'AS' ? 3 : 2);
      if (this.key(open) !== '(' || HINTS.has(this.key(open + 1))) return;
    }
    const names: string[] = [];
    for (let at = open + 1; at < this.close.get(open)!; at += 2) names.push(this.fold(this.nameAt(at)?.at(-1) ?? ''));
    return names;
  }

  /** The columns of a named object, as far as the catalog holds them. */
  private columnsOf({ parts, args, builtIn, local }: Member): string[] | undefined {
    const columns = (args === undefined ? undefined : this.rowsetColumns(args, local ? '' : builtIn ?? ''))
      ?? (parts && builtIn === undefined ? this.catalog?.columns(parts) : undefined);
    return columns?.map(column => this.fold(column));
  }

  /** Whether neither the built-in function nor the one of the database has this column. */
  private hasNone({ parts, args, builtIn, local }: Member, column: string): boolean {
    const both = local ? [this.rowsetColumns(args!, builtIn!), this.catalog?.columns(parts!)] : [undefined];
    return both.every(columns => columns?.every(name => this.fold(name) !== column));
  }

  /** Columns in the SQL (`f(..) n (a, b)`, `OPENJSON(..) WITH (..)`) or of a built-in `name`. */
  private rowsetColumns(args: number, name: string): string[] | undefined {
    let open = this.behind(args);
    if (this.key(open) === 'WITH' && /^OPEN(JSON|ROWSET|XML)$/.test(name) && this.close.has(open + 1)) {
      const names: string[] = [], end = this.close.get(open + 1)!;
      for (let at = open + 2; at < end; at = this.behind(at)) {
        if (at === open + 2 || this.key(at - 1) === ',') names.push(this.nameAt(at)?.at(-1) ?? '');
      }
      return names;
    }
    open = this.listBehind(args);
    if (this.close.has(open)) return this.columnList({ from: args });
    if (name !== 'STRING_SPLIT') return ROWSET_COLUMNS[name];
    const end = this.close.get(args)!, commas: number[] = [];
    for (let at = args + 1; at < end; at = this.behind(at)) if (this.key(at) === ',') commas.push(at);
    const third = commas[1] === undefined ? '' : this.tokens.slice(commas[1] + 1, end).map(({ text }) => text).join('').replace(/^[(+]+|\)+$/g, '');
    return /^(0*|NULL)$/i.test(third) ? ROWSET_COLUMNS[name] : /^0*1$/.test(third) ? ROWSET_COLUMNS['STRING_SPLIT 1'] : undefined;
  }

  /** Where the column list of the alias behind the arguments at `args` would open, or `-1`. */
  private listBehind(args: number): number {
    const alias = this.behind(args) + Number(this.key(this.behind(args)) === 'AS');
    return this.isAlias(alias) ? alias + 1 : -1;
  }

  /**
   * Whether a call is `source.column.method(..)`, which names no object: a source of that name is
   * in sight and can have the column. As `dbo` mostly is a schema, `source.dbo.name(..)` also
   * needs the name of a method; other columns take such a name without a source in sight.
   */
  private isMethod(name: SqlName): boolean {
    const sources = this.qualified.get(name);
    if (!sources) return false;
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
      const target = next.change?.member;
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
    return Boolean(parts || (query && (!query.readOnly || this.hasColumn(member, column))));
  }

  /** The members a `*` stands for; a name that no table has is one of unknown columns. */
  private starred(query: Query, { ref }: Output): Member[] {
    const named = ref ? this.owners(query, ref) : entries(query);
    return named.length ? named : [{ alias: '', at: query.from }];
  }

  /** Whether the member has this column; `undefined` when a part of it is unknown. */
  private hasColumn(member: Member, column: string): boolean | undefined {
    const open: { member: Member; by?: Path }[] = [{ member }], seen = new Set<Query>();
    let unknown = false;
    // Each query on the way keeps the answer, so a chain of queries is walked once.
    const keep = (path: Path | undefined, has: boolean) => {
      for (let next = path; next && next.query.found?.get(column) !== has; next = next.by) (next.query.found ??= new Map()).set(column, has);
      return has;
    };
    for (const { member: next, by } of open) {
      this.steps++;
      const { query } = next;
      const columns = query ? this.columnList(query) : this.columnsOf(next);
      if (columns?.includes(column)) return keep(by, true);
      if (columns || (query && seen.has(query))) continue;
      if (!query || query.found?.get(column) === false) {
        if (!this.hasNone(next, column)) unknown = !keep(by, false);
        continue;
      }
      if (query.found?.get(column)) return keep(by, true);
      if (query.lacks?.has(column)) continue;
      seen.add(query);
      const path = { query, by };
      for (const output of this.outputs(query)) {
        if (output.label === column) return keep(path, true);
        if (output.star && !output.uses?.has(column)) for (const each of this.starred(query, output)) open.push({ member: each, by: path });
      }
    }
    if (unknown) return;
    for (const query of seen) (query.lacks ??= new Set()).add(column);
    return false;
  }

  /** The columns of the member in their order, if all are known. */
  private columnsIn(member: Member): Columns | undefined {
    const open = [member];
    for (let next = open.at(-1); next; next = open.at(-1)) {
      this.steps++;
      const { query } = next;
      if (query && query.columns === undefined) {
        // Unknown until those behind it are known, so a query that names itself stays unknown.
        query.columns = null;
        for (const output of this.outputs(query)) if (output.star) for (const each of this.starred(query, output)) open.push(each);
        continue;
      }
      open.pop();
      if (query?.columns === null) query.columns = this.gathered(query);
    }
    return this.keptColumns(member);
  }

  /** The columns of a query from those its members keep. */
  private gathered(query: Query): Columns | null {
    const all: Columns = { names: [], xml: false };
    for (const output of this.outputs(query)) {
      for (const each of output.star ? this.starred(query, output) : [undefined]) {
        const columns = each ? this.keptColumns(each) : { names: [output.label], xml: false };
        if (!columns || all.names.length > MAX_COLUMNS) return null;
        for (const name of columns.names) if (!output.uses?.has(name ?? '')) all.names.push(name);
        all.xml ||= columns.xml;
      }
    }
    return all;
  }

  /** The columns of the member as its column list, its query or the catalog tells them. */
  private keptColumns(member: Member): Columns | undefined {
    const { parts, query } = member, names = query ? this.columnList(query) : this.columnsOf(member);
    return names ? { names, xml: Boolean(parts && this.catalog?.hasXmlColumn(parts)) } : query?.columns ?? undefined;
  }

  /**
   * The members of `query`, or of a scope around it, that can supply its column `wanted`, a name or
   * a position, and that column in the member.
   */
  private supplier(query: Query, wanted: string | number, closed?: Query): [readonly Member[], string | number] | undefined {
    const names = this.columnList(query);
    let at = typeof wanted === 'number' ? wanted : names ? names.indexOf(wanted) : -1;
    let ref: readonly string[] | undefined;
    let sources: Sources = query;
    if (at >= 0) {
      const parts = this.outputs(query).flatMap((output): { member?: Member; ref?: readonly string[]; width?: number; xml?: boolean }[] => {
        if (!output.star) return [{ ref: output.ref, width: 1 }];
        return this.starred(query, output).map(member => {
          const columns = this.columnsIn(member);
          return { member, width: columns?.names.length, xml: columns?.xml };
        });
      });
      const sum = () => parts.reduce((all, { width }) => all + (width ?? NaN), 0);
      // As a `*` never gives more than the catalog has, widths that add up to the list are right.
      if (names) query.exact = sum() === names.length;
      if (!query.exact) for (const part of parts) if (part.xml) part.width = undefined;
      if (names) {
        // The list names every column: it gives the width from the first unknown star to the last.
        const unknown = parts.flatMap(({ width }, i) => (width === undefined ? [i] : []));
        const stars = unknown.length ? parts.splice(unknown[0], unknown.at(-1)! - unknown[0] + 1) : [];
        const width = names.length - sum();
        // Another length than the list has means that a `*` gives other columns than the catalog.
        if (stars.length ? width < stars.length : width) return;
        if (stars.length) parts.splice(unknown[0], 0, { member: stars.length === 1 ? stars[0].member : undefined, width });
      }
      for (const { member, width, ref: source } of parts) {
        if (width === undefined) return;
        if (at < width) {
          if (member?.query) member.query.exact = query.exact;
          if (member) return [[member], at];
          ref = source;
          break;
        }
        at -= width;
      }
    } else if (typeof wanted === 'string' && !names) {
      const outputs = this.outputs(query), direct = outputs.find(({ label }) => label === wanted);
      ref = direct ? direct.ref : [wanted];
      if (!direct) {
        const stars = [...new Set(outputs.flatMap(output => (output.star ? this.starred(query, output) : [])))].filter(member => this.passes(member, wanted));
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

  /** The one table a change of `member` reaches through queries, if there is a single one. */
  private baseTable(member: Member | undefined, { column: written, byAlias }: Change): readonly string[] | undefined {
    // `UPDATE v .. CROSS APPLY (VALUES (t.a)) v(a)`: a query without a table cannot be the target.
    if (member?.query?.members.length === 0) return;
    // Where only variables change, the server takes the first table, or a function that reads one.
    if (member?.query && written === VARIABLE) {
      const tables = this.tablesBehind([member]);
      return (tables.find(({ call }) => !call) ?? tables[0])?.parts;
    }
    // Without a column list, an INSERT or MERGE writes the first column.
    let wanted: string | number | undefined = written || (byAlias ? undefined : 0);
    const seen = new Set<Query>();
    // The query whose own tables take no change.
    let closed: Query | undefined;
    while (member?.query) {
      const { query } = member;
      if (query.union || seen.has(query)) return;
      seen.add(query);
      // A CTE stands elsewhere, but its tables belong to the query that names it.
      if (closed ? !this.isOwn(query.from, closed) : query.readOnly) closed = query;
      // A pivot leaves out columns of the tables it reads, so a position in it is none in them.
      if (typeof wanted === 'number' && query.start !== undefined) wanted = this.columnsIn(member)?.names[wanted];
      const [members, column] = (wanted !== undefined && this.supplier(query, wanted, closed))
        // A column that is not found can come from around the query, a changed row cannot.
        || [wanted !== undefined && query.outer ? [] : entries(query)];
      if (column === undefined || members.length !== 1) return this.onlyTable(closed ? [] : members, typeof wanted === 'string');
      [[member], wanted] = [members, column];
      if (!this.isOwn(member.at, closed)) closed = undefined;
    }
    return closed ? undefined : member?.parts;
  }

  /** The one table behind `members`, if any; a column that is `named` can be a function's. */
  private onlyTable(members: readonly Member[], named: boolean): readonly string[] | undefined {
    const tables = this.tablesBehind(members);
    const sure = named || tables.length === 1 ? tables : tables.filter(({ call }) => !call);
    return sure.length === 1 ? sure[0].parts : undefined;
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
      for (const each of fromLast(query)) open.push(each);
    }
    return tables;
  }
}

/**
 * @param sql - A body whose comments are blanked.
 * @param caseSensitive - Whether aliases and CTE names differ by case.
 */
export function readSql(sql: string, caseSensitive: boolean, catalog?: SqlCatalog): SqlReading {
  return new SqlReader(sql, caseSensitive, catalog).read();
}
