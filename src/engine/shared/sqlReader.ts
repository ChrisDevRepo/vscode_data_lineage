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
import { CLR_TYPE_METHODS } from './sqlMetadata';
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
  /** The alias is the last part of a qualified name, so a written alias wins over it. */
  implied?: boolean;
  pivoted?: boolean;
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

/** A common table expression or subquery; `readOnly` when no change passes through it. */
interface Query {
  members: Member[];
  readOnly: boolean;
  from: number;
  outputs?: readonly Output[];
}

/** One entry of a SELECT list: its name and the column it passes on, or `*` and its table. */
interface Output {
  label?: string;
  ref?: readonly string[];
  star?: boolean;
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
  members?: Member[];
  /** The first column written; through a query that joins, it names the table. */
  column?: string;
  /** `OUTPUT` or a variable hands its rows on, so it is read too. */
  handsOn?: boolean;
  /** The alias of a MERGE target, which stands in no table list. */
  alias?: string;
  /** From where to where `SET @v = ..` gives a value to a variable. */
  values?: [number, number][];
  changesRows?: boolean;
}

/** A query in such a value with its tables; `end` closes its parenthesis. */
interface Subquery {
  end?: number;
  outer?: Subquery;
  members: readonly Member[];
  /** Where its tables start; in front of it stands the SELECT list. */
  from: number;
  /** The table list is being read. */
  listing?: boolean;
}

/** A name where a value can stand; `direct` behind `=` or an operator, so no function option. */
interface Taken {
  ref: readonly string[];
  at: number;
  direct: boolean;
  query?: Subquery;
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
const ENDS_LIST = words('SELECT FROM WHERE group_by ORDER OPTION FOR WHEN');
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
  /** The table list behind each `FROM`. */
  private readonly lists = new Map<number, readonly Member[]>();
  /** Calls of three and more parts with the aliases of their statement, filled while reading. */
  private readonly qualified = new Map<SqlName, ReadonlySet<string>>();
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
      const target = this.target(change);
      const parts = this.baseTable(target, change);
      if (!parts) continue;
      if (change.handsOn || change.values?.some(([at, end]) => this.taken(at, end).some(name => this.isFrom(target!, name, change)))) this.add('read', parts);
      this.add(change.use, parts, change.changesRows);
    }
    // `alias.column.method(..)` names no object; `parts.at(-3)` is that alias.
    // In front of `dbo` stands a database.
    const names = this.names.filter(({ parts }, at) => parts.at(-2)?.toLowerCase() === 'dbo'
      || !this.qualified.get(this.names[at])?.has(this.fold(parts.at(-3)!)));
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
  private enter(at: number, scope?: Scope, query?: Query): number {
    const end = this.close.get(at);
    if (end === undefined) return at + 1;
    const first = this.key(at + 1);
    this.ranges.push({
      from: at + 1, to: end, at: at + 1, verb: NESTED_VERBS.has(first) ? first : '',
      scope, query, plan: this.plan, aliases: this.aliases,
      operandFrom: first !== 'SELECT' && (this.key(at - 1) === 'TRIM'
        || (this.key(at - 1) === 'EXTRACT' && this.key(at - 2) === 'FN')),
    });
    return end + 1;
  }

  /** Takes one token that no clause claims: a `schema.name(` is a call. */
  private pass(at: number, query?: Query): number {
    const { parts } = this.tokens[at];
    const word = this.key(at);
    if (parts.at(-2) && this.key(at + 1) === '(' && !SYSTEM_TYPE.test(parts.join('.'))) {
      this.add('call', parts);
      if (parts.length > 2 && !this.catalog?.localFunction(parts)) this.qualified.set(this.names.at(-1)!, this.aliases);
    }
    // `RESULT SETS (AS OBJECT dbo.T)` takes the columns of T, no rows.
    const shape = word === 'OBJECT' && this.key(at - 1) === 'AS' && this.nameAt(at + 1);
    if (shape) this.defined.push(shape);
    if (word === 'CURSOR') this.unsupported.add('Cursor');
    const sequence = word === 'NEXT' && this.key(at + 1) === 'VALUE' && this.key(at + 2) === 'FOR' && this.nameAt(at + 3);
    if (sequence && sequence.length > 2) this.defined.push(sequence);
    if (query && READ_ONLY.has(word)) query.readOnly = true;
    return at + 1;
  }

  private readRange({ from, to, verb, at: verbAt, scope: outer, query, operandFrom, aliases, plan }: Range): void {
    this.plan = Boolean(plan);
    this.aliases = aliases;
    if (NO_DATA.has(verb)) {
      const end = verb === 'CREATE' ? this.readCtas(from, to) : to;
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
        ({ at, change: target } = this.readTarget(at, verb, scope));
        continue;
      }
      if (at === verbAt && TEXT_VERBS.has(verb)) return this.readText(at, to, verb);
      const word = this.key(at);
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
      if (target && target.column === undefined
        && (word === 'SET' || (word === '(' && (at === this.behindHint(target.at) || this.key(at - 1) === 'INSERT')))) {
        const field = word === 'SET' ? this.writtenField(at + 1, to) : at + 1;
        // `column.WRITE(..)` and `column.STSrid =` name the column first.
        const name = this.nameAt(field), first = name?.at(-2);
        const member = word === 'SET' && (this.key(field + 1) === '(' || (first && !this.aliases.has(this.fold(first))));
        target.column = this.fold((member ? first : name?.at(-1)) ?? '');
      }
      if (word === '(') {
        // A query in a second pair of parentheses is still this query.
        at = this.enter(at, scope, at === from ? query : undefined);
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
          const members: Member[] = [];
          this.lists.set(at, members);
          at = this.readTableList(at + 1, to, members, scope, query);
          if (target) target.members ??= members;
          if (query) {
            query.members = members;
            if (members.length && members.every(m => m.pivoted)) query.readOnly = true;
          }
        }
      } else if (needsSource && this.tokens[at].parts[0]?.toUpperCase() === 'USING'
        && /^using/i.test(this.tokens[at].text)) {
        // Only at the MERGE source does USING.T mean USING .T instead of an alias.
        needsSource = false;
        const alias = this.fold(this.tokens[at - 1].parts.at(-1) ?? '');
        const members: Member[] = [];
        this.aliases.add(alias);
        if (target) Object.assign(target, { alias, members });
        const [, ...source] = this.tokens[at].parts;
        if (source.length) {
          this.add('read', source.length === 1 ? ['', ...source] : source);
          members.push({ alias: this.fold(source.at(-1)!), parts: source });
          this.aliases.add(members[0].alias);
          at = this.readBehindTable(at + 1, to, members[0], scope, query);
        } else at = this.readTableList(at + 1, to, members, scope, query);
      } else if (word === 'JOIN') {
        at = this.readTableList(at + 1, to, [], scope, query);
      } else if (word === 'INTO') {
        const sink = this.readChange('write', at + 1);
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
        at = this.pass(at, query);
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
  private taken(at: number, end: number): Taken[] {
    const names: Taken[] = [];
    const ends: number[] = [];
    let query: Subquery | undefined;
    // Behind `TOP (1)`, `AT TIME ZONE`, `{fn` and `TRIM(BOTH` a value starts.
    let start = -1;
    at += this.compound(at) ? 3 : 2;
    // `@v = field += 1` also takes the old value of the field.
    if (this.key(at + 1) === '=') at += 2;
    for (; at < end; at++) {
      const word = this.key(at), list = this.lists.get(at), inside = ends.at(-1);
      if (at === inside) {
        ends.pop();
        if (query?.end === at) query = query.outer;
      } else if (word === '(' && this.close.has(at)) {
        if (at !== start + 2 && this.isList(at)) at = this.close.get(at)!;
        else {
          ends.push(this.close.get(at)!);
          if (this.tokens[at].text === '{' && this.key(at + 1) === 'FN') start = ++at;
        }
      } else if (SET_OPERATOR.test(word)) {
        if (query?.end === inside) query = query?.outer;
      } else if (word === 'SELECT' || list) {
        const known = query?.end === inside ? query : undefined;
        query = known ?? { end: inside, outer: query, members: [], from: Infinity };
        query.listing = Boolean(list);
        if (list) {
          query.members = list;
          // In Fabric the tables can stand first: `(FROM dbo.T SELECT a)`.
          if (known) query.from = at;
          at = this.behindTableName(at);
        }
      } else if (query?.listing && query.end === inside && (word === ',' || word === 'JOIN')) at = this.behindTableName(at);
      else if (query && CONDITION.test(word)) {
        const stop = word === 'ON' ? BEHIND_ON : BEHIND_WHERE;
        while (at + 1 < end && !stop.test(this.key(at + 1))) at = this.behind(at + 1) - 1;
      } else if (word === 'TOP') start = at = this.behindTop(at) - 1;
      else if (word === 'TIME' && this.key(at + 1) === 'ZONE') start = ++at;
      else if (word === 'NEXT' && this.key(at + 1) === 'VALUE') at += 3;
      else if (this.key(at - 2) === 'TRIM' && /^(BOTH|LEADING|TRAILING)$/.test(word) && this.key(at + 1) !== 'FROM') start = at;
      else if (this.isOperand(at, start)) {
        const ref = this.nameAt(at)!.map(part => this.fold(part)), before = this.key(at - 1), call = this.key(at + 1) === '(';
        if (call && !(ref.length > 1 && CLR_TYPE_METHODS.has(ref.at(-1)!.toLowerCase()))) continue;
        if (this.key(at + 1) === '*' && /^(,|\)|FROM|FOR)$/.test(this.key(at + 2))) ref.push('*');
        names.push({ ref: call ? ref.slice(0, -1) : ref, at, direct: before === '=' || OPERATOR.test(before), query });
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
    return /^(AS|OVER|WITH|PIVOT|UNPIVOT)$/.test(this.key(at - 1)) || (this.nameAt(at - 1) !== undefined
      && (before === ')' || before === 'AS' || this.nameAt(at - 2) !== undefined || (before === '(' && TAKES_WORD.test(this.key(at - 3)))));
  }

  /** Whether a name stands at `at` where a value can: not behind another word, a literal or `)`. */
  private isOperand(at: number, start: number): boolean {
    const name = this.nameAt(at), before = this.tokens[at - 1], next = this.tokens[at + 1];
    // `{d '2026-01-01'}` and `geometry::Parse(..)` start with a word of their own.
    if (!name || name[0] === VARIABLE || next?.kind === 'string' || (next?.key === ':' && this.key(at + 2) === ':')) return false;
    // `SELECT label = value`
    if (next?.key === '=' && (at === start + 1 || /^(SELECT|,)$/.test(before.key))) return false;
    return at === start + 1 || (!this.nameAt(at - 1) && !/^(string|number)$/.test(before.kind)
      && !/^(\)|AS|END|NULL|COLLATE|FOR|ON|OVER)$/.test(before.key) && !(before.key === '(' && TAKES_WORD.test(this.key(at - 2))));
  }

  /**
   * Whether the value `ref` comes from the changed table. As in SQL Server, a prefix names a table
   * of the own subquery first, then of those around it; a column does so too.
   */
  private isFrom(target: Member, { ref, at, direct, query }: Taken, { alias, members = [] }: Change): boolean {
    const self = { ...target, alias: (alias ?? target.alias) || this.fold(target.parts!.at(-1)!) };
    const others = members.filter(member => member !== target);
    // `dbo.T.a` never means a query with the alias T.
    const isPrefix = (member: Member) => ref.some((_, i) => i > 0 && (i === 1 || member.parts) && this.answersTo(member, ref.slice(0, i)));
    for (let next = query; next; next = next.outer) if (this.visible(next.members, at).some(isPrefix)) return false;
    if (isPrefix(self)) return true;
    if (others.some(isPrefix)) return false;
    for (let next = query; next; next = next.outer) {
      if (this.visible(next.members, at).some(member => this.hasColumn(member, ref[0]) !== false)) return false;
    }
    const known = this.hasColumn(target, ref[0]) ?? (direct && ref.length === 1 ? undefined : false);
    return known ?? others.every(member => this.hasColumn(member, ref[0]) === false);
  }

  /** The entries a name at `at` can use; an entry of the list sees those beside it behind APPLY. */
  private visible(members: readonly Member[], at: number): readonly Member[] {
    const own = members.find(({ query, args }) => {
      const from = query?.from ?? args;
      return from !== undefined && from < at && at < this.behind(from);
    });
    if (!own) return members;
    const before = own.query ? own.query.from - 1 : own.args! - 2;
    return /APPLY$/i.test(this.tokens[before].text) ? members.filter(member => member !== own) : [];
  }

  /** Behind `TOP (1) PERCENT WITH TIES`. */
  private behindTop(at: number): number {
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
    if (!this.plan) this.changes.push(change);
    return { at: at + 1, change };
  }

  /** Reads what the verb of a statement changes. */
  private readTarget(at: number, verb: string, scope?: Scope): { at: number; change?: Change } {
    let next = at + 1;
    if (this.key(next) === 'TOP' && this.key(next + 1) === '(') {
      next = this.enter(next + 1, scope);
      if (this.key(next) === 'PERCENT') next++;
    }
    const from = this.key(next) === 'FROM';
    if (from || this.key(next) === 'INTO') next++;
    next = this.behindSource(next);
    const use = verb === 'DELETE' ? 'delete' : verb === 'TRUNCATE' ? 'truncate' : 'write';
    const read = this.readChange(use, next, scope, verb === 'UPDATE' || verb === 'DELETE');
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
  private readCtas(at: number, to: number): number {
    const name = at + (this.key(at + 1) === 'TABLE' ? 2 : 3);
    if (this.key(name - 1) !== 'TABLE') return to;
    this.creates(this.nameAt(name));
    let as = name + 1;
    if (this.key(as) === '(') as = this.behind(as);
    if (this.key(as) === 'WITH') as = this.behind(as + 1);
    if (this.key(as) !== 'AS' || !/^(\(|WITH|CLONE|SELECT|FROM)$/.test(this.key(as + 1))) return to;
    this.readChange('write', name);
    const source = this.key(as + 1) === 'CLONE' ? this.nameAt(as + 3) : undefined;
    if (source) this.add('read', source);
    else this.ranges.push({ from: as + 1, to, at: to, verb: '', aliases: this.aliases });
    return as;
  }

  /** Reads the table list at `at` with its joins and parentheses. */
  private readTableList(at: number, to: number, members: Member[], scope?: Scope, query?: Query): number {
    for (;;) {
      for (let inner; this.key(at) === '(' && this.close.has(at) && (inner = this.joinStart(at)) >= 0;) at = inner;
      const count = members.length;
      at = this.readTable(at, members, scope);
      at = this.readBehindTable(at, to, members[count], scope, query);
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
  private readTable(at: number, members: Member[], scope?: Scope): number {
    if (this.key(at) === '(') {
      const query: Query = { members: [], readOnly: false, from: at };
      members.push({ alias: '', query });
      return this.enter(at, scope, query);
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
      if (argument && !this.cteOf(argument, at, scope)) this.add('read', argument);
      // Only the function of the database can take a change.
      members.push(local ? { alias: this.fold(parts!.at(-1)!), parts, call: true, args: at + 1, builtIn: callName, local }
        : { alias: '', args: at + 1, builtIn: callName || this.key(at) });
      return at + 1;
    }
    const cte = this.cteOf(parts, at, scope);
    const alias = this.fold(parts.at(-1)!);
    this.aliases.add(alias);
    if (cte) members.push({ alias, query: cte });
    else {
      const call = this.key(at + 1) === '(' && !HINTS.has(this.key(at + 2));
      members.push({ alias, implied: parts.length > 1, parts, call, args: call ? at + 1 : undefined });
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
      if (marker.test(this.key(next))) {
        if (this.key(at) === 'PREDICT' && (this.key(next - 1) !== ',' || this.key(next + 1) !== '=')) continue;
        if (this.key(at) === 'CHANGETABLE' && (next !== at + 2 || this.key(next + 2) !== ',')) continue;
        const name = this.key(next + 1) === '=' ? next + 2 : next + 1;
        const alias = this.nameAt(name + (this.key(name + 1) === 'AS' ? 2 : 1));
        if (alias) this.aliases.add(this.fold(alias[0]));
        return this.nameAt(name);
      }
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
      if (word === 'JOIN' || (cases === 0 && (word === ',' || ENDS_LIST.has(word)
        || (word === 'WINDOW' && this.key(at + 2) === 'AS' && this.key(at + 3) === '(')))) return at;
      if (word === '(') {
        at = this.enter(at, scope);
        continue;
      }
      if (word === 'CASE') cases++;
      else if (word === 'END') cases--;
      // An alias stands before `ON` and TABLESAMPLE, never behind them.
      if (word === 'ON' || word === 'TABLESAMPLE') aliased = true;
      // The alias of a pivot stands behind it.
      if (member && (word === 'PIVOT' || word === 'UNPIVOT')) {
        member.pivoted = true;
        aliased = false;
      }
      // The temporal clause precedes the alias. CONTAINED IN is part of the range.
      if (word === 'CONTAINED' && this.key(at + 1) === 'IN') { at++; continue; }
      if (member && !aliased && this.isAlias(at)) {
        Object.assign(member, { alias: this.fold(this.tokens[at].parts[0]), implied: false });
        this.aliases.add(member.alias);
        aliased = true;
      }
      at = this.pass(at, query);
    }
    return at;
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
    const query = this.cteOf(parts, at, scope);
    if (query && byAlias && this.catalog) {
      // UPDATE C FROM schema.C q can bind the physical target despite the CTE.
      const schema = this.fold(this.catalog.targetSchema(parts[0]));
      const table = members.find(m => m.parts?.length === 2 && this.fold(m.parts[0]) === schema
        && this.fold(m.parts[1]) === this.fold(parts[0]));
      if (table) return table;
    }
    return { alias: '', parts, query };
  }

  /** The entries of the SELECT list of a query. */
  private outputs(query: Query): readonly Output[] {
    if (query.outputs) return query.outputs;
    const outputs: Output[] = [];
    query.outputs = outputs;
    let { from } = query;
    let end = this.close.get(from)!;
    while (this.close.get(from + 1) === end - 1) { from++; end--; }
    let start = from + 1;
    // In Fabric the list can stand behind the tables or be left out: `FROM .. SELECT ..`.
    if (this.key(start) === 'FROM') {
      while (start < end && this.key(start) !== 'SELECT') start = this.behind(start);
      if (start >= end) outputs.push({ star: true });
    }
    if (this.key(start++) !== 'SELECT') return outputs;
    if (this.key(start) === 'ALL') start++;
    if (this.key(start) === 'TOP') start = this.behindTop(start);
    for (let at = start; at <= end; at = this.behind(at)) {
      const key = this.key(at), ends = at === end || /^(FROM|WHERE|group_by|ORDER)$/.test(key);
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
    if (this.key(end - 1) === '*' && end - start < 3) return { star: true, ref: end - start === 2 ? name(this.nameAt(start)) : undefined };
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
  private columnsOf({ parts, pivoted, args, builtIn, local }: Member): string[] | undefined {
    if (pivoted) return;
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
    if (this.key(open) === 'AS') open++;
    if (this.isAlias(open) && this.close.has(open + 1)) return this.columnList({ from: args });
    if (name !== 'STRING_SPLIT') return ROWSET_COLUMNS[name];
    const end = this.close.get(args)!, commas: number[] = [];
    for (let at = args + 1; at < end; at = this.behind(at)) if (this.key(at) === ',') commas.push(at);
    const third = commas[1] === undefined ? '' : this.tokens.slice(commas[1] + 1, end).map(({ text }) => text).join('').replace(/^[(+]+|\)+$/g, '');
    return /^(0*|NULL)$/i.test(third) ? ROWSET_COLUMNS[name] : /^0*1$/.test(third) ? ROWSET_COLUMNS['STRING_SPLIT 1'] : undefined;
  }

  /** The members a `*` stands for; a table of the outer query is one of unknown columns. */
  private starred({ members }: Query, { ref }: Output): Member[] {
    const named = ref ? members.filter(member => this.answersTo(member, ref)) : members;
    return named.length ? named : [{ alias: '' }];
  }

  /** Whether the member has this column; `undefined` when a part of it is unknown. */
  private hasColumn(member: Member, column: string): boolean | undefined {
    const open = [member], seen = new Set<Query>();
    let unknown = false;
    for (const next of open) {
      this.steps++;
      const columns = next.query ? this.columnList(next.query) : this.columnsOf(next);
      if (columns?.includes(column)) return true;
      if (columns || (next.query && seen.has(next.query))) continue;
      if (!next.query || next.pivoted) { unknown ||= !this.hasNone(next, column); continue; }
      seen.add(next.query);
      for (const output of this.outputs(next.query)) {
        if (output.label === column) return true;
        if (output.star) open.push(...this.starred(next.query, output));
      }
    }
    return unknown ? undefined : false;
  }

  /** How many columns the member has, if every part of it is known. */
  private width(member: Member): number | undefined {
    const open = [member];
    let width = 0;
    for (const next of open) {
      if (next.parts && !next.query && this.catalog?.hasXmlColumn(next.parts)) return;
      const columns = next.query && !next.pivoted ? this.columnList(next.query) : this.columnsOf(next);
      if (columns) width += columns.length;
      else if (!next.query || next.pivoted) return;
      else for (const output of this.outputs(next.query)) {
        if (output.star) open.push(...this.starred(next.query, output));
        else width++;
      }
      if (open.length + width > 2 * MAX_COLUMNS) return;
    }
    return width;
  }

  /**
   * The member of `query` that supplies its column `wanted`, a name or a position, and that column
   * in the member. As in sqlglot, the member that has it wins, else the only unknown one.
   */
  private supplier(query: Query, writable: readonly Member[], wanted: string | number): [Member, string | number] | undefined {
    const names = this.columnList(query);
    let at = typeof wanted === 'number' ? wanted : names ? names.indexOf(wanted) : -1;
    let ref: readonly string[] | undefined;
    let members = writable;
    if (at >= 0) {
      const parts = this.outputs(query).flatMap((output): { member?: Member; ref?: readonly string[]; width?: number }[] => (output.star
        ? this.starred(query, output).map(member => ({ member, width: this.width(member) }))
        : [{ ref: output.ref, width: 1 }]));
      if (names) {
        // The list names every column: it gives the width from the first unknown star to the last.
        const unknown = parts.flatMap(({ width }, i) => (width === undefined ? [i] : []));
        const stars = unknown.length ? parts.splice(unknown[0], unknown.at(-1)! - unknown[0] + 1) : [];
        const width = names.length - parts.reduce((sum, part) => sum + part.width!, 0);
        // Another length than the list has means that a `*` gives other columns than the catalog.
        if (stars.length ? width < stars.length : width) return;
        if (stars.length) parts.splice(unknown[0], 0, { member: stars.length === 1 ? stars[0].member : undefined, width });
      }
      for (const { member, width, ref: source } of parts) {
        if (width === undefined) return;
        if (at < width) {
          if (member) return [member, at];
          ref = source;
          break;
        }
        at -= width;
      }
    } else if (typeof wanted === 'string' && !names) {
      const outputs = this.outputs(query), direct = outputs.find(({ label }) => label === wanted);
      ref = direct ? direct.ref : [wanted];
      if (!direct) members = writable.filter(member => outputs.some(output => output.star && this.starred(query, output).includes(member)));
    }
    if (!ref) return;
    const column = ref.at(-1)!, qualifier = ref.slice(0, -1);
    if (qualifier.length) members = members.filter(member => this.answersTo(member, qualifier));
    else if (members.length > 1) {
      const known = members.map(member => this.hasColumn(member, column));
      members = members.filter((_, i) => (known.includes(true) ? known[i] : known[i] === undefined));
    }
    return members.length === 1 ? [members[0], column] : undefined;
  }

  /** Whether `qualifier` names the member: its alias, or its name with what is written of it. */
  private answersTo({ alias, parts }: Member, qualifier: readonly string[]): boolean {
    // One of the two can say more: `SELECT Own.dbo.T.a FROM dbo.T`.
    return alias === qualifier.at(-1) && (qualifier.length === 1
      || qualifier.every((part, i) => part === this.fold(parts?.at(i - qualifier.length) || part)));
  }

  /** The one table a change of `member` reaches through queries, if there is a single one. */
  private baseTable(member: Member | undefined, { column, byAlias }: Change): readonly string[] | undefined {
    // Without a column list, an INSERT or MERGE writes the first column.
    let wanted = column || (byAlias ? undefined : 0);
    const seen = new Set<Query>();
    while (member?.query) {
      const { query } = member;
      if (query.readOnly || seen.has(query)) return;
      seen.add(query);
      this.steps += query.members.length;
      // A query of no table, such as `(SELECT 1 x)`, is nothing to change.
      const writable = query.members.filter(next => !next.pivoted
        && (next.parts || (!next.query?.readOnly && next.query?.members.some(({ parts, query: inner }) => parts || inner?.members.length))));
      const found = wanted === undefined || (writable.length === 1 && !writable[0].query) ? undefined : this.supplier(query, writable, wanted);
      // Without a known column only a single table is certain; a function beside it is none.
      const tables = writable.filter(({ call }) => !call);
      const single = writable.length === 1 ? writable : typeof wanted === 'string' ? [] : tables;
      [member, wanted] = found ?? [single.length === 1 ? single[0] : undefined, undefined];
    }
    return member?.parts;
  }
}

/**
 * @param sql - A body whose comments are blanked.
 * @param caseSensitive - Whether aliases and CTE names differ by case.
 */
export function readSql(sql: string, caseSensitive: boolean, catalog?: SqlCatalog): SqlReading {
  return new SqlReader(sql, caseSensitive, catalog).read();
}
