/**
 * Reads the names a T-SQL body reads, calls, changes and executes. Each statement and each
 * parenthesis is read once, from its first token to its last; what the resolver needs is kept:
 * tables, SELECT entries and names with their scope. Only what names an object is understood,
 * everything else is passed over, so incomplete SQL ends one table list and never the reading.
 *
 * @packageDocumentation
 */

import { schemaKey } from '../../utils/sql';
import type { ExternalRef } from '../types';
import { isTypeMethod } from './sqlMetadata';
import { KEYWORDS_RE } from './sqlRegex';
import { SqlResolver, type Change, type Member, type NameUse, type Output, type Query, type ReadName, type Scope,
  type Sources, type SqlCatalog, type SqlName, type Taken } from './sqlResolver';
import { NO_DATA, SET_OPERATOR, START, splitStatements, words, type SqlStatement } from './sqlStatements';
import { VARIABLE, matchParens, tokenizeSql, type SqlToken } from './sqlTokens';

export type { NameUse, Query, SqlCatalog, SqlName } from './sqlResolver';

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
  /** The query of a view or an inline function. */
  query?: Query;
  /** Tokens looked at and table-list entries visited: the work done, for the linear-time test. */
  steps: number;
}

/** A left operand of APPLY; `end` closes its parenthesis, a join without its `ON` has none. */
type Operand = Omit<Sources, 'members'> & { start: number };

/**
 * A list of values. As in a Pratt parser, a token is either an operand or behind one, where only an
 * operator, a name for the entry or the end can stand; no tree is built.
 */
interface Values {
  operand: boolean;
  /** Operands and operators of the entry so far. */
  count: number;
  entry: Output;
  /** The parentheses or the conversion the entry starts with. */
  wrapped?: Wrapped;
  /** The next parenthesis holds arguments. */
  args?: boolean;
  /** Where the entries are kept: the SELECT list of a query or arguments. */
  entries?: Output[];
  /** Where the names go while a variable takes the value. */
  taken?: Taken[];
  /** Each entry keeps the names of its own value. */
  each?: boolean;
  list?: 'SELECT' | 'SET';
}

/** What a parenthesis is to the values around it. */
type Inside = Pick<Values, 'entries' | 'taken' | 'each'>;

/** An entry that is one operand in parentheses or in a conversion, which hands on its column. */
interface Wrapped {
  entry: Output;
  inside: Output[];
  /** Which argument of the conversion is the value. */
  value?: number;
}

/** A statement or the inside of a parenthesis, with how far it is read. */
interface Range extends SqlStatement {
  /** It belongs to an UPDATE, DELETE or MERGE, the statement itself or a change nested in it. */
  changesRows: boolean;
  scope?: Scope;
  /** What stands around it. */
  outer?: Sources;
  /** The tables of the query at hand; each query of a set operator has its own. */
  own: Sources;
  /** The query this range is, so that its table list and its restrictions are kept. */
  query?: Query;
  /** The query or the row of `VALUES` at hand; `query` is the first of them. */
  branch?: Query;
  /** Where the query at hand starts. */
  start: number;
  inside?: Inside;
  /** The table-list entry that the arguments of a rowset function tell about. */
  tells?: Member;
  /** The columns a table variable is declared with, filled while its parenthesis is read. */
  names?: string[];
  /** The word in front of the parenthesis, such as the function it holds the arguments of. */
  before: string;
  /** They are the arguments of an ODBC function: `{fn CONVERT(a, SQL_INTEGER)}`. */
  odbc?: boolean;
  change?: Change;
  /** The change is to rows that are there, so `OUTPUT` hands them on. */
  changesOld?: boolean;
  output?: boolean;
  values?: Values;
  /** The SELECT list of the query is read. */
  listed?: boolean;
  /** Each parenthesis is a row of `VALUES`. */
  rows?: boolean;
  /** Behind the values of a query: what stands there hands none on. */
  closed?: boolean;
  /** How many `CASE` are open. */
  cases: number;
}

const TEXT_VERBS = words('READTEXT WRITETEXT UPDATETEXT');
const CHANGE_VERBS = words('INSERT UPDATE DELETE MERGE TRUNCATE bulk_insert');
/** Verbs of a change to rows that are there. */
const ROW_VERBS = words('UPDATE DELETE MERGE');
/** Arithmetic and bitwise operators, also as part of a compound assignment. */
const OPERATOR = /^[+*/%&|^-]$/;
/** Words that start another clause: a list of values or tables ends there. */
const CLAUSE = words('SELECT FROM INTO WHERE group_by HAVING ORDER OPTION FOR WHEN UNION EXCEPT INTERSECT');
/** Words behind which a query is no longer updatable (SQL Server messages 4403 and 4406). */
const READ_ONLY = words('DISTINCT UNION EXCEPT INTERSECT group_by');
/** Words behind which a parenthesis holds a statement of its own: composable DML. */
const NESTED_VERBS = words('INSERT UPDATE DELETE MERGE');
/** Reserved words that are a value of their own. */
const VALUE_WORD = words('NULL DEFAULT USER CURRENT_USER SESSION_USER SYSTEM_USER CURRENT_DATE CURRENT_TIME '
  + 'CURRENT_TIMESTAMP IDENTITYCOL ROWGUIDCOL');
/** Rowset functions whose first argument is a table. */
const TABLE_FIRST = words('CONTAINSTABLE FREETEXTTABLE SEMANTICKEYPHRASETABLE SEMANTICSIMILARITYTABLE SEMANTICSIMILARITYDETAILSTABLE');
/** The first words of others; a function of the database with that name takes none of them. */
const FIRST_WORDS: Readonly<Record<string, RegExp>> = { CHANGETABLE: /^(CHANGES|VERSION) {2},$/, VECTOR_SEARCH: /^TABLE =/, PREDICT: /^MODEL =/ };
/** The name of the argument that is a table, whose rows and alias the query sees too. */
const TABLE_ARGUMENT: Readonly<Record<string, string>> = { VECTOR_SEARCH: 'TABLE', PREDICT: 'DATA' };
/** Table functions of SQL Server; an own one of the same name needs its schema in the SQL. */
const BUILT_IN = words('STRING_SPLIT GENERATE_SERIES OPENJSON REGEXP_MATCHES REGEXP_SPLIT_TO_TABLE AI_GENERATE_CHUNKS');
/** Functions whose first argument is a date part or a type. */
const TAKES_WORD = words('DATEADD DATEDIFF DATEDIFF_BIG DATENAME DATEPART DATETRUNC DATE_BUCKET CONVERT TRY_CONVERT EXTRACT');
/** How many arguments a conversion has before its value, which takes a change like a column. */
const CONVERSIONS: Readonly<Record<string, number>> = { CAST: 0, TRY_CAST: 0, CONVERT: 1, TRY_CONVERT: 1 };
/** Table hints that may stand without `WITH`, as in `FROM dbo.T (NOLOCK)`. */
const HINTS = words('NOLOCK READUNCOMMITTED UPDLOCK REPEATABLEREAD SERIALIZABLE READCOMMITTED TABLOCK '
  + 'TABLOCKX PAGLOCK ROWLOCK NOWAIT READPAST XLOCK HOLDLOCK SNAPSHOT NOEXPAND READCOMMITTEDLOCK '
  + 'FORCESCAN FORCESEEK');
/** `sys.varchar(10)` is a type with a length, not a call. */
const SYSTEM_TYPE = /^sys\.(binary|char|datetime2|datetimeoffset|dec|decimal|float|nchar|numeric|nvarchar|time|varbinary|varchar|vector|xml)$/i;

class SqlReader {
  private readonly tokens: readonly Readonly<SqlToken>[];
  private readonly close: ReadonlyMap<number, number>;
  /** Statements and parentheses still to read; a parenthesis is queued, never recursed into. */
  private readonly ranges: Range[] = [];
  /** The one being read. */
  private range!: Range;
  private readonly changes: Change[] = [];
  private readonly names: ReadName[] = [];
  /** The columns of the table variables and temp tables; none for one made twice or altered. */
  private readonly declared = new Map<string, Pick<Member, 'names' | 'like'>>();
  /** The table-list entries that name one of them. */
  private readonly local: { name: string; member: Member }[] = [];
  /** From the outermost to the innermost. */
  private readonly wrapped: Wrapped[] = [];
  /** What an inline function returns in parentheses. */
  private returned?: Query;
  private readonly files: ExternalRef[] = [];
  private readonly defined: (readonly string[])[] = [];
  private readonly created: string[] = [];
  private readonly unsupported = new Set<'Cursor' | 'Dynamic SQL'>();
  private steps = 0;

  constructor(sql: string, private readonly caseSensitive: boolean, private readonly catalog?: SqlCatalog) {
    this.tokens = tokenizeSql(sql);
    this.close = matchParens(this.tokens);
  }

  read(): SqlReading {
    for (const statement of splitStatements(this.tokens, this.close)) {
      this.ranges.push(this.statement(statement, statement.verb === 'SELECT'));
    }
    // The list grows while it is read.
    for (this.range of this.ranges) this.readRange();
    for (const wrapped of this.wrapped.reverse()) this.unwrap(wrapped);
    // A called procedure or dynamic SQL can alter a temp table, never a table variable.
    const altered = this.unsupported.has('Dynamic SQL') || this.names.some(({ use }) => use === 'exec');
    for (const { name, member } of this.local) if (!altered || name[0] === '@') Object.assign(member, this.declared.get(name));
    const resolver = new SqlResolver(this.caseSensitive, this.catalog);
    const names = resolver.resolve(this.names, this.changes);
    const { files, defined, created, unsupported } = this;
    const query = this.returned ?? this.ranges.find(({ verb }) => verb === 'SELECT')?.query;
    return { names, query, files, defined, created, unsupported, steps: this.steps + resolver.steps };
  }

  /** A range for a statement; a query keeps its SELECT list, as a table can be made of it. */
  private statement(statement: SqlStatement, isQuery: boolean): Range {
    const query: Query | undefined = isQuery ? { members: [], readOnly: false, from: statement.from - 1, outputs: [] } : undefined;
    return { ...statement, changesRows: ROW_VERBS.has(statement.verb), own: query ?? { members: [] }, query, branch: query, start: statement.from, before: '', cases: 0 };
  }

  private key(at: number): string {
    this.steps++;
    return this.tokens[at]?.key ?? '';
  }

  private fold(name: string): string {
    return schemaKey(name, this.caseSensitive);
  }

  private add(use: NameUse, parts: readonly string[], seen?: Pick<ReadName, 'member' | 'sources'>): void {
    this.names.push({ use, parts, ...seen });
  }

  /** The name at `at`; a reserved word names nothing unless quoted or part of a dotted name. */
  private nameAt(at: number): readonly string[] | undefined {
    const token = this.tokens[at];
    if (token?.kind !== 'name' && token?.kind !== 'word') return;
    if (token.kind === 'word' && KEYWORDS_RE.test(token.text)) return;
    return token.parts;
  }

  /** The last part of the name at `at` as the database compares it; empty for none. */
  private last(at: number): string {
    return this.fold(this.nameAt(at)?.at(-1) ?? '');
  }

  /** The index behind the token at `at`, or behind the whole parenthesis that opens there. */
  private behind(at: number): number {
    return (this.close.get(at) ?? at) + 1;
  }

  /** Queues the parenthesis at `at`; an unclosed one is read as if it were not there. */
  private enter(at: number, outer?: Sources, query?: Query, inside?: Inside, more?: Pick<Range, 'tells' | 'names'>): number {
    const end = this.close.get(at);
    if (end === undefined) return at + 1;
    const first = this.key(at + 1), { scope, plan } = this.range;
    this.ranges.push({
      from: at + 1, to: end, at: at + 1, verb: NESTED_VERBS.has(first) ? first : '', before: this.key(at - 1), odbc: this.isOdbc(at - 1),
      scope, plan, changesRows: CHANGE_VERBS.has(first) ? ROW_VERBS.has(first) : this.range.changesRows, outer, query, branch: query, start: at + 1, own: query ?? { members: [], outer }, inside, cases: 0, ...more,
    });
    return end + 1;
  }

  /** Whether the function named at `at` is that of `{fn name(..)}`. */
  private isOdbc(at: number): boolean {
    return at === this.range.from && /^\{.*fn$/is.test(this.tokens[at - 1]?.text ?? '');
  }

  private readRange(): void {
    const { from, to, verb, at: verbAt, inside, query } = this.range;
    if (NO_DATA.has(verb)) return this.readDefinition();
    if (TEXT_VERBS.has(verb)) return this.readText();
    let at = from;
    if (at < to && this.key(at) === 'WITH') at = this.readCtes(at + 1);
    if (inside && !query && !/^(SELECT|FROM|VALUES)$/.test(this.key(at))) at = this.startArguments(at, inside);
    if (this.range.names) return this.readColumns(this.range.names);
    while (at < to) at = at === verbAt && CHANGE_VERBS.has(verb) ? this.readTarget(at) : this.readClause(at);
    this.endQuery();
  }

  /** Reads what starts at `at`: a clause, a parenthesis or one token of a value. */
  private readClause(at: number): number {
    const { range } = this, { verb, values, change } = range, word = this.key(at);
    if (values?.list && this.endsClause(at)) this.endValues();
    switch (word) {
      case '(': return this.readParenthesis(at);
      case 'SELECT': return this.readSelect(at);
      case 'FROM': return this.readFrom(at);
      case 'JOIN':
        range.own = { members: [], outer: range.outer };
        return this.readTableList(at + 1);
      case 'INTO': return this.readInto(at);
      case 'EXEC': case 'EXECUTE': return this.readExec(at);
      // Query hints name no table: `OPTION (LOOP JOIN, FAST 10)` is no table list.
      case 'OPTION': if (this.key(at + 1) === '(') return this.behind(at + 1); break;
      // Synapse and Fabric also take a list: `BULK ('a', 'b')`.
      case 'BULK': if (at === range.from && range.before === 'OPENROWSET') return this.readFiles(at + 1, 'openrowset', range.tells); break;
      case 'RETURN':
        if (this.key(at + 1) !== '(') break;
        this.returned = { members: [], readOnly: false, from: at + 1, outputs: [] };
        return this.enter(at + 1, undefined, this.returned);
      case 'SET':
        if (!change) break;
        range.values = { operand: true, count: 0, entry: {}, list: 'SET' };
        return this.readField(range.values, at + 1);
      case 'VALUES':
        range.rows = range.query && !range.listed;
        break;
      case 'OUTPUT': this.startOutput(); break;
      case 'THEN':
        if (verb !== 'MERGE' || !change) break;
        if (/^(UPDATE|DELETE)$/.test(this.key(at + 1))) range.changesOld = true;
        // A DELETE names no column: the server takes the first table, as with variables only.
        if (this.key(at + 1) === 'DELETE') change.firstTable = true;
        else if (this.key(at + 1) === 'INSERT') this.readFirstColumn(at + 2, change);
        break;
      case 'UNION': case 'EXCEPT': case 'INTERSECT':
        this.endQuery();
        this.startBranch(at + (this.key(at + 1) === 'ALL' ? 2 : 1), word === 'UNION');
        range.closed = range.rows = false;
    }
    return range.values ? this.readValue(range.values, at) : this.pass(at);
  }

  /** Takes one token that no clause claims: a `schema.name(` is a call. */
  private pass(at: number): number {
    const { range } = this, { query, own } = range, { parts, member } = this.tokens[at], word = this.key(at);
    // `geometry::[Null].STAsText()` and `f().p.m()`: a member of a value names no object.
    if (word === ':' && this.key(at + 1) === ':') return at + 3;
    if (!member && parts.at(-2) && this.key(at + 1) === '(' && !SYSTEM_TYPE.test(parts.join('.'))) {
      this.add('call', parts, parts.length > 2 && !this.catalog?.localFunction(parts) ? { sources: own } : undefined);
    }
    if (word === 'CASE') range.cases++;
    else if (word === 'END' && range.cases) range.cases--;
    else if (word === 'CURSOR') this.unsupported.add('Cursor');
    // `DECLARE @t AS TABLE (a int)`
    else if (word === 'TABLE' && this.close.has(at + 1)) {
      const names: string[] = [];
      this.declare(at - (this.key(at - 1) === 'AS' ? 2 : 1), { names });
      return this.enter(at + 1, own, undefined, undefined, { names });
    }
    // `RESULT SETS (AS OBJECT dbo.T)` takes the columns of T, no rows.
    else if (word === 'AS' && this.key(at + 1) === 'OBJECT') this.define(at + 2);
    else if (word === 'NEXT' && this.key(at + 1) === 'VALUE' && (this.nameAt(at + 3)?.length ?? 0) > 2) this.define(at + 3);
    else if (query && READ_ONLY.has(word)) {
      query.readOnly = true;
      query.union ||= word === 'UNION';
    }
    return at + 1;
  }

  /** The table variable or temp table named at `at`, also as `tempdb..#t`. */
  private localTable(at: number): string | undefined {
    const { text, parts } = this.tokens[at], name = parts[0] === VARIABLE ? text : parts.at(-1);
    return name && /^[@#]/.test(name) ? this.fold(name) : undefined;
  }

  private declare(at: number, columns: Pick<Member, 'names' | 'like'>): void {
    const name = this.localTable(at);
    if (name) this.declared.set(name, this.declared.has(name) ? {} : columns);
  }

  private define(at: number): void {
    const name = this.nameAt(at);
    if (name) this.defined.push(name);
  }

  /** Whether another clause starts at `at`; inside `CASE .. END` none does. */
  private endsClause(at: number): boolean {
    const word = this.key(at);
    return this.range.cases === 0 && (CLAUSE.has(word)
      || (word === 'WINDOW' && this.key(at + 2) === 'AS' && this.key(at + 3) === '('));
  }

  private readParenthesis(at: number): number {
    const { range } = this, { start, outer, inside, values, closed } = range;
    if (range.rows) {
      if (range.listed) this.startBranch(at, true);
      range.listed = true;
      return this.enter(at, range.own, undefined, { taken: inside?.taken, each: !inside?.taken, entries: range.branch!.outputs });
    }
    // A query in a second pair of parentheses is still this query.
    if (at === start && range.branch) {
      range.listed = true;
      return this.enter(at, outer, range.branch, inside);
    }
    const { own } = range;
    if (values) return this.enter(at, own, undefined, this.insideValue(values, at));
    return this.enter(at, own, undefined, closed ? undefined : inside && { taken: inside.taken });
  }

  /** Starts another query of a set operator or row of `VALUES`; if it `adds`, it gives values. */
  private startBranch(at: number, adds: boolean): void {
    const { range } = this, { query, outer } = range;
    range.own = { members: [], outer };
    range.start = at;
    range.listed = false;
    if (!query) return;
    const branch: Query = { members: [], outer, readOnly: true, from: at, outputs: [] };
    range.own = range.branch = branch;
    if (adds) (query.added ??= []).push(branch);
  }

  /** Reads the head of the query at `at`: `SELECT DISTINCT TOP (1) PERCENT WITH TIES`. */
  private readSelect(at: number): number {
    const { range } = this, { branch, own, inside } = range;
    at = this.pass(at);
    if (/^(ALL|DISTINCT)$/.test(this.key(at))) at = this.pass(at);
    at = this.readTop(at, own);
    if (!branch && !inside?.taken) return at;
    const entries = own === branch && !range.listed ? branch.outputs : undefined;
    range.listed = true;
    range.values = this.startEntry({ operand: true, count: 0, entry: {}, entries, taken: inside?.taken, each: !inside?.taken, list: 'SELECT' });
    return this.readLabel(range.values, at);
  }

  /** Reads `TOP (1) PERCENT WITH TIES`, if it stands at `at`. */
  private readTop(at: number, outer?: Sources): number {
    if (this.key(at) !== 'TOP') return at;
    at = this.key(at + 1) === '(' ? this.enter(at + 1, outer) : at + 2;
    if (this.key(at) === 'PERCENT') at++;
    return this.key(at) === 'WITH' ? at + 2 : at;
  }

  /** Reads the name in front of an entry: `label = value`. */
  private readLabel(values: Values, at: number): number {
    const token = this.tokens[at];
    if (values.list !== 'SELECT' || this.key(at + 1) !== '=' || token.parts[0] === VARIABLE) return at;
    values.entry.label = this.label(at);
    return at + 2;
  }

  /** Starts the values of the parenthesis in front of `at`; its first word can say how. */
  private startArguments(at: number, inside: Inside): number {
    const { range } = this, { before } = range;
    // `DATEADD(day, ..)`, `CONVERT(int, ..)` and `{d '2026-01-01'}` start with no value.
    const word = TAKES_WORD.has(before) && !(before === 'CONVERT' && range.odbc);
    range.values = this.startEntry({ ...inside, operand: !word && this.tokens[at - 1].text !== '{', count: 0, entry: {} });
    const side = before === 'TRIM' && /^(BOTH|LEADING|TRAILING)$/.test(this.key(at)) && this.key(at + 1) !== 'FROM';
    if (range.tells && TABLE_FIRST.has(before)) return this.readRows(at);
    if (range.tells && before === 'CHANGETABLE') return this.readRows(at + 1);
    return this.startArgument(at + Number(side));
  }

  /** Reads the argument at `at` if it is the table of a rowset function: `DATA = dbo.T AS d`. */
  private startArgument(at: number): number {
    const { tells, before } = this.range;
    return tells && this.key(at) === TABLE_ARGUMENT[before] && this.key(at + 1) === '=' ? this.readRows(at + 2, tells) : at;
  }

  /** Reads the table a rowset function names, with its alias, whose entry `rows` is. */
  private readRows(at: number, rows?: Member): number {
    const parts = this.nameAt(at);
    if (!parts) return at;
    if (!this.listedCte(parts, at)) this.add('read', parts);
    const alias = this.key(at + 1) === 'AS' ? at + 2 : at + 1;
    if (rows && this.isAlias(alias)) Object.assign(rows, { alias: this.last(alias), like: this.shapeOf(parts, at) });
    this.range.values!.operand = false;
    return rows ? alias + 1 : at + 1;
  }

  /** Reads the columns of a table variable: the first name of each entry. */
  private readColumns(names: string[]): void {
    const { from, to } = this.range;
    for (let at = from, first = true; at < to; first = this.key(at) === ',', at = this.key(at) === '(' ? this.readParenthesis(at) : this.pass(at)) if (first) names.push(this.last(at));
  }

  /** What the parenthesis at `at` is to the values: an operand, arguments or neither. */
  private insideValue(values: Values, at: number): Inside | undefined {
    const { operand, args, count, entry, entries, taken } = values;
    if (!operand && !args) return;
    if (operand) values.count++;
    values.operand = values.args = false;
    const converts = args ? CONVERSIONS[this.key(at - 1)] : undefined;
    if (!entries || count !== Number(!operand) || (args && converts === undefined)) return taken && { taken };
    // `{fn CONVERT(a, SQL_INTEGER)}` has the value first.
    const value = converts && this.isOdbc(at - 1) ? 0 : converts;
    values.wrapped = { entry, inside: [], value };
    return { taken, entries: values.wrapped.inside };
  }

  /** Gives an entry the column that its parentheses or its conversion hold. */
  private unwrap({ entry, inside, value }: Wrapped): void {
    const { ref, label, constant } = inside[value ?? 0] ?? {};
    if (value !== undefined) entry.ref = ref;
    else if (inside.length === 1) Object.assign(entry, { ref, constant, label: entry.label ?? label });
  }

  /** Reads the next token of a list of values, no parenthesis; returns the index behind it. */
  private readValue(values: Values, at: number): number {
    if (this.key(at) === ',') {
      this.endEntry(values);
      this.startEntry(Object.assign(values, { operand: true, count: 0, entry: {}, args: false, wrapped: undefined }));
      return values.list === 'SET' ? this.readField(values, at + 1) : this.startArgument(this.readLabel(values, at + 1));
    }
    if (values.operand) return this.readOperand(values, at);
    const word = this.key(at), { kind, period } = this.tokens[at], name = this.nameAt(at);
    if (word === 'AS' || kind === 'string' || (name && !period && word !== 'USING' && !/^(COLLATE|WITHIN|AT)$/.test(word))) {
      const label = word === 'AS' && this.label(at + 1) !== undefined ? at + 1 : at;
      values.entry.label = this.label(label);
      return label + 1;
    }
    if (period && word === '*') {
      const { entry, taken } = values, last = taken?.at(-1);
      Object.assign(entry, { star: true, ref: entry.ref?.concat('*') });
      if (last) last.ref = [...last.ref, '*'];
      return at + 1;
    }
    values.count++;
    if (word === 'AT' && this.key(at + 1) === 'TIME') {
      values.operand = true;
      return at + 3;
    }
    // `PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY a)` gives a value of a.
    if (word === 'WITHIN') values.args = true;
    if (word === 'COLLATE' || word === 'WITHIN' || (word === 'OVER' && this.key(at + 1) !== '(')) return at + 2;
    // `).method(..)`
    if (period) values.args = true;
    else if (word !== 'END' && word !== 'OVER' && kind !== 'number') values.operand = true;
    return this.pass(at);
  }

  /** Reads one token where an operand is expected; only there can a name be a column. */
  private readOperand(values: Values, at: number): number {
    const { entry, taken } = values, { kind, text } = this.tokens[at];
    const word = this.key(at), next = this.key(at + 1), name = this.nameAt(at);
    // `geometry::Parse(..)`
    if (name && next === ':' && this.key(at + 2) === ':') {
      values.count++;
      values.operand = false;
      values.args = this.key(at + 4) === '(';
      return at + 4;
    }
    if (values.count === 0) {
      if (kind === 'number' || word === 'NULL') entry.constant = text;
      else if (word === '*') entry.star = true;
      // `+1` is the constant 1.
      else if (word === '+') return at + 1;
    }
    // `$IDENTITY`, `$PARTITION.f(..)`
    const special = kind === 'mark' && text.length > 1 && text[0] === '$';
    // Also `CONVERT(..)` and `COALESCE(..)`, whose names are reserved words.
    values.args = next === '(' && (special || kind === 'word' || kind === 'name');
    values.operand = !(name || special || values.args || kind === 'string' || kind === 'number' || word === '*' || VALUE_WORD.has(word));
    if (name && name[0] !== VARIABLE) {
      const ref = name.map(part => this.fold(part));
      if (!values.args && values.count === 0) entry.ref = ref;
      if (!values.args || isTypeMethod(name.at(-1)!)) this.take(at, taken, values.args);
    }
    values.count++;
    this.pass(at);
    if (word !== 'NEXT' || next !== 'VALUE') return at + 1;
    values.operand = false;
    return at + 4;
  }

  /** Keeps the name at `at` as one a variable takes; a method gives the value of its column. */
  private take(at: number, taken?: Taken[], method = false, sources: Sources = this.range.own): void {
    const ref = this.nameAt(at)!.map(part => this.fold(part)), { values } = this.range;
    if (method) ref.pop();
    if (ref.length) taken?.push({ ref, sources, direct: Boolean(values?.count || values?.list) });
  }

  private startEntry(values: Values): Values {
    if (values.each) values.taken = values.entry.taken = [];
    return values;
  }

  /** Keeps the entry that ends here. */
  private endEntry({ entry, entries, count, wrapped }: Values): void {
    if (count !== 1) entry.ref = entry.constant = undefined;
    else if (wrapped) this.wrapped.push(wrapped);
    if (!entry.star) entry.label ??= entry.ref?.at(-1);
    entries?.push(entry);
  }

  private endValues(): void {
    const { range } = this;
    if (range.values) this.endEntry(range.values);
    range.values = undefined;
    range.closed = true;
  }

  private endQuery(): void {
    const { branch, own, listed } = this.range;
    this.endValues();
    // In Fabric the list can be left out, `FROM dbo.T`; `(UPDATE .. OUTPUT ..) d` has its own.
    if (own === branch && !listed) branch.outputs.push({ star: true });
    this.range.listed = true;
  }

  /**
   * Reads the field of a SET entry: `field = ..`, `@v = ..` or `@v = field = ..`. The first
   * assignment to a field determines the writable side of a join.
   */
  private readField(values: Values, at: number): number {
    const change = this.range.change!, variable = this.tokens[at]?.parts[0] === VARIABLE;
    const compound = (field: number) => OPERATOR.test(this.key(field + 1)) && this.key(field + 2) === '=';
    values.taken = variable ? change.taken : undefined;
    if (variable) change.firstTable = true;
    let value = at + 1;
    if (variable && (compound(at) || this.key(value) === '=')) {
      value = at = compound(at) ? at + 3 : at + 2;
      if (this.key(at + 1) === '=') value = at + 2;
      // `@v = field += 1` also takes the old value of the field.
      else if (!compound(at)) return at;
    }
    values.operand = variable;
    // `column.WRITE(..)` and `column.STSrid =` name the column first.
    const name = this.nameAt(at), first = name?.at(-2);
    const member = this.key(at + 1) === '(' || (first && this.fold(first) !== change.member.alias);
    change.column = this.fold((member ? first : name?.at(-1)) ?? '');
    return value;
  }

  /** Starts the clause; where a value is expected, `output` is a column. */
  private startOutput(): void {
    const { range } = this, { change, values } = range;
    if (!change || range.output || values?.operand) return;
    this.endValues();
    range.output = true;
    // `INSERT .. SELECT .. FROM (UPDATE .. OUTPUT ..) d`
    change.handsOn ||= range.changesOld && Boolean(range.query);
  }

  private readInto(at: number): number {
    const { range } = this, { change, verb } = range;
    const sink = this.readChange('INTO', at + 1);
    if (change && range.output) change.handsOn ||= range.changesOld;
    else if (verb !== 'COPY') {
      this.creates(sink.change?.parts);
      if (range.query && sink.change) this.declare(sink.at - 1, { like: range.query });
    }
    range.output = false;
    return sink.at;
  }

  private readFrom(at: number): number {
    const { range } = this, { verb, before, from, odbc } = range;
    if ((before === 'TRIM' || (before === 'EXTRACT' && odbc)) && this.key(from) !== 'SELECT') {
      // The first one separates the operands of the function.
      range.before = '';
      if (range.values) range.values.operand = true;
      return at + 1;
    }
    if (verb === 'COPY' || verb === 'bulk_insert') return this.readFiles(at + 1, verb === 'COPY' ? 'copy_from' : 'bulk_from');
    // RECEIVE names a queue, not a table.
    if (this.key(range.at) === 'RECEIVE' && this.nameAt(at + 1)?.length !== 2) {
      this.define(at + 1);
      return at + 2;
    }
    if (range.values) this.endValues();
    // A `CASE` that is still open was never closed.
    range.cases = 0;
    return this.readTableList(at + 1);
  }

  /** `UPDATETEXT dbo.T.column @p 0 0 dbo.S.column @q`: the first name is the target. */
  private readText(): void {
    const { at, to, verb } = this.range;
    // Behind `WITH`, `LOG .T.c` is the option and a name.
    const names = this.tokens.slice(at + 1, to).map(({ parts }, i) => (this.key(at + i) === 'WITH' ? parts.slice(1) : parts)).filter(parts => parts.length > 1);
    names.forEach((parts, i) => this.add(i || verb === 'READTEXT' ? 'read' : 'write', parts.slice(0, -1)));
  }

  /** Reads a CTE list behind `WITH`; a CTE holds for the one statement behind it. */
  private readCtes(at: number): number {
    const scope = this.range.scope = { ctes: new Map<string, Query>(), outer: this.range.scope };
    if (/^(XMLNAMESPACES|CHANGE_TRACKING_CONTEXT)$/.test(this.key(at)) && this.close.has(at + 1)) {
      at = this.behind(at + 1);
      if (this.key(at) === ',') at++;
    }
    for (;;) {
      const name = this.nameAt(at);
      if (!name) return at;
      const names = this.columnNames(at + 1), as = names ? this.behind(at + 1) : at + 1;
      if (this.key(as) !== 'AS' || !this.close.has(as + 1)) return at;
      const query: Query = { members: [], readOnly: false, givesHidden: this.range.changesRows, from: as + 1, outputs: [], names };
      scope.ctes.set(this.fold(name[0]), query);
      at = this.enter(as + 1, undefined, query);
      if (this.key(at) !== ',') return at;
      at++;
    }
  }

  /** The first name of each entry in the parenthesis at `at`: `(p, q)`, `(a int, b int)`. */
  private columnNames(at: number): string[] | undefined {
    const end = this.close.get(at);
    if (end === undefined) return;
    const names: string[] = [];
    for (let next = at + 1; next < end; next = this.behind(next)) {
      if (next === at + 1 || this.key(next - 1) === ',') names.push(this.last(next));
    }
    return names;
  }

  private readChange(verb: string, at: number): { at: number; change?: Change } {
    const { own: sources, plan } = this.range, { parts, last } = this.objectAt(at);
    if (!parts) return { at: last };
    // A name that a stray `]` follows is damaged text.
    if (this.key(last + 1) === ']') return { at: last + 1 };
    const member = { alias: this.fold(parts.at(-1)!), at: last, parts, query: this.cteOf(parts, last) };
    const change: Change = { verb, parts, sources, member, taken: [] };
    if (!plan) this.changes.push(change);
    return { at: last + 1, change };
  }

  /** Reads what the verb of a statement changes. */
  private readTarget(at: number): number {
    const { range } = this, { verb } = range;
    let next = this.key(at + 2) === '(' ? this.readTop(at + 1) : at + 1;
    if (this.key(next) === 'FROM' || this.key(next) === 'INTO' || (verb === 'INSERT' && this.key(next) === 'OVER')) next++;
    const { at: behind, change } = this.readChange(verb, next);
    if (change) {
      range.change = range.own.change = change;
      // An INSERT, also of a MERGE, hands on no row the table held.
      range.changesOld = verb === 'UPDATE' || verb === 'DELETE';
      if (verb === 'INSERT') this.readFirstColumn(this.key(behind) === 'WITH' ? this.behind(behind + 1) : behind, change);
    }
    return verb === 'MERGE' ? this.readMergeSource(behind, change) : behind;
  }

  /** The first name of an INSERT column list at `at`, if one is there. */
  private readFirstColumn(at: number, change: Change): void {
    if (this.key(at) === '(') change.column = this.last(at + 1);
  }

  /** Reads the alias of a MERGE target and its source: `MERGE dbo.T AS t USING dbo.S`. */
  private readMergeSource(at: number, change?: Change): number {
    const { to } = this.range;
    for (let next = at; next < to; next = this.behind(next)) {
      const { parts, text } = this.tokens[next];
      if (parts[0]?.toUpperCase() !== 'USING' || !/^using/i.test(text)) continue;
      const alias = this.tokens[next - 1].parts.at(-1);
      if (alias && change) change.member.alias = this.fold(alias);
      // Only here does USING.T mean USING .T instead of an alias.
      if (parts.length === 1) return this.readTableList(next + 1);
      return this.readTableList(next, parts.length === 2 ? ['', parts[1]] : parts.slice(1));
    }
    return at;
  }

  private readExec(at: number): number {
    if (this.key(at + 1) === 'AS') return at + 1;
    const { parts, last } = this.objectAt(this.key(at + 2) === '=' ? at + 3 : at + 1);
    if (!parts || parts[0] === VARIABLE || parts.at(-1)!.toLowerCase() === 'sp_executesql') this.unsupported.add('Dynamic SQL');
    else this.add('exec', parts);
    return parts ? last + 1 : last;
  }

  private literal(i: number): string | undefined {
    const match = /^N?(['"])([\s\S]*)\1$/i.exec(this.tokens[i].text);
    return match?.[2].replaceAll(match[1] + match[1], match[1]);
  }

  /** String literals name fields only in projection alias positions. */
  private label(at: number): string | undefined {
    return this.tokens[at]?.kind === 'string' ? this.fold(this.literal(at)!) : this.last(at) || undefined;
  }

  /** BULK paths share the DATA_SOURCE of their own option list. */
  private readFiles(at: number, kind: string, entry?: Member): number {
    const rowset = kind === 'openrowset';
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
    const end = rowset ? this.range.to : this.close.get(at + 1) ?? at;
    for (let i = rowset ? at + 1 : at + 2; i < end; i = this.behind(i)) {
      // `SINGLE_CLOB` gives the whole file as one column.
      if (entry && /^SINGLE_N?[BC]LOB$/.test(this.key(i))) entry.builtIn = 'SINGLE';
      if (this.key(i) !== 'DATA_SOURCE' || this.key(i + 1) !== '=') continue;
      // If '=' ends the list, the next token is its closing parenthesis, which is no literal.
      const source = this.literal(i + 2);
      if (!source) continue;
      const key = this.fold(source);
      for (let j = first; j < this.files.length; j++) this.files[j].dataSource = key;
    }
    return end;
  }

  private creates(name: readonly string[] | undefined): void {
    if (name?.length === 1) this.created.push(this.fold(name[0]));
  }

  /** The names of a statement that defines something; `CREATE TABLE .. AS` also has a query. */
  private readDefinition(): void {
    const { from, to, verb } = this.range, end = verb === 'CREATE' ? this.readCtas(from) : to;
    if (verb === 'ALTER' && this.key(from + 1) === 'TABLE') this.declared.set(this.localTable(from + 2) ?? '', {});
    for (let at = from; at < end; at++) this.define(at);
  }

  /**
   * Reads `CREATE [EXTERNAL] TABLE name [(columns)] [WITH (options)] AS query` or
   * `AS CLONE OF name`. Returns where the definition ends: at that `AS`, else at its end.
   */
  private readCtas(at: number): number {
    const { to } = this.range, name = at + (this.key(at + 1) === 'TABLE' ? 2 : 3);
    if (this.key(name - 1) !== 'TABLE') return to;
    this.creates(this.nameAt(name));
    let as = name + 1;
    if (this.key(as) === '(') {
      this.declare(name, { names: this.columnNames(as) });
      as = this.behind(as);
    }
    if (this.key(as) === 'WITH') as = this.behind(as + 1);
    if (this.key(as) !== 'AS' || !/^(\(|WITH|CLONE|SELECT|FROM)$/.test(this.key(as + 1))) return to;
    this.readChange('INTO', name);
    const source = this.key(as + 1) === 'CLONE' ? this.nameAt(as + 3) : undefined;
    if (source) this.add('read', source);
    else {
      const query = this.statement({ from: as + 1, to, at: to, verb: '' }, true);
      this.ranges.push(query);
      this.declare(name, { like: query.query });
    }
    return as;
  }

  /** Reads the table list at `at` with its joins and parentheses; `source` is its first name. */
  private readTableList(at: number, source?: readonly string[]): number {
    const { to, own } = this.range, { members } = own;
    const operands: Operand[] = [{ start: members.length, end: to, outer: own.outer }];
    for (;; source = undefined) {
      const { key, text } = this.tokens[at - 1], operand = operands.at(-1)!;
      let { outer } = operand;
      if (key === ',') operand.start = members.length;
      else if (/APPLY$/i.test(text)) outer = { members, start: operand.start, end: members.length, outer };
      else if (key === 'JOIN' && !/^CROSS/i.test(text)) operands.push({ start: members.length, outer });
      for (let inner; this.key(at) === '(' && this.close.has(at) && (inner = this.joinStart(at)) >= 0; at = inner) {
        operands.push({ start: members.length, end: this.close.get(at), outer });
      }
      const count = members.length;
      at = this.readTable(at, outer, source);
      at = this.readBehindTable(at, operands, members[count]);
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
   * The name at `at` and its last token. `OPENDATASOURCE('p', 'c').Db.dbo.T` and
   * `OPENROWSET('p', 'c', Db.dbo.T)` are a table of another server: the function stands for the
   * server name, so a database named like the own one stays the other one.
   */
  private objectAt(at: number): { parts?: readonly string[]; last: number } {
    const word = this.key(at), last = this.close.get(at + 1);
    if (last === undefined || !/^(OPENDATASOURCE|OPENROWSET)$/.test(word)) return { parts: this.nameAt(at), last: at };
    const inside = word === 'OPENROWSET', name = this.nameAt(inside ? last - 1 : last + 1);
    if (!name || name[0] === VARIABLE || (inside ? this.key(at + 2) === 'BULK' || this.key(last - 2) !== ',' || name.length > 3
      : name.length !== 3 && (name.length !== 2 || name[0]))) return { parts: this.nameAt(at), last: at };
    return { parts: [word, ...Array<string>(3 - name.length).fill(''), ...name], last: inside ? last : last + 1 };
  }

  /** Reads one object or subquery of a table list; returns the index behind it. */
  private readTable(at: number, outer?: Sources, source?: readonly string[]): number {
    const { own: { members }, inside: around } = this.range, inside = around?.taken && { taken: around.taken };
    if (this.key(at) === '(') {
      const query: Query = { members: [], outer, readOnly: false, givesHidden: this.range.changesRows, from: at, outputs: [] };
      members.push({ alias: '', at, query });
      return this.enter(at, outer, query, inside);
    }
    const { parts = source, last } = source ? { last: at } : this.objectAt(at);
    const open = last + 1, opens = this.key(open) === '(', word = this.key(at);
    const tabular = opens && (TABLE_FIRST.has(word) || FIRST_WORDS[word]?.test([1, 2, 3].map(i => this.key(open + i)).join(' ')));
    const callName = parts && !parts.at(-2) && opens ? parts.at(-1)!.toUpperCase() : '';
    // `[OPENJSON](..)` is never the built-in one. An older compatibility level may call a function
    // of the database instead: certain for one argument of a REGEXP rowset, which requires two.
    const builtIn = BUILT_IN.has(callName) && (callName !== 'OPENJSON' || this.key(at) !== '');
    const local = builtIn && this.catalog?.localFunction(parts!);
    const rowset = !parts || tabular || (builtIn && !(local && callName.startsWith('REGEXP_') && this.behind(open + 1) === this.close.get(open)));
    // A rowset function: built in, or named by a reserved word.
    if (rowset && !opens) return at;
    // Only the function of the database can take a change.
    const name = rowset && !local ? undefined : parts, query = !rowset && this.listedCte(parts, at) || undefined;
    const args: Output[] | undefined = rowset && callName === 'STRING_SPLIT' ? [] : undefined;
    // What a function gives is made of its arguments.
    const call = opens && !query && (Boolean(rowset) || !HINTS.has(this.key(open + 1))), taken = call ? inside?.taken ?? [] : undefined;
    const member: Member = { alias: this.fold(name?.at(-1) ?? ''), at, implied: !query && parts && parts.length > 1, parts: query ? undefined : name, query,
      call, taken, args, ...(rowset && { builtIn: callName || this.key(at), local }) };
    members.push(member);
    const table = parts && !query && this.localTable(at);
    if (table) this.local.push({ name: table, member });
    if (!rowset && !query) this.add('read', parts, { member });
    if (!member.call) return open;
    if (!rowset && isTypeMethod(parts.at(-1)!)) this.take(at, taken, true);
    if (!rowset) return this.enter(open, outer, undefined, { taken });
    const rows: Member | undefined = tabular && TABLE_ARGUMENT[word] ? { alias: '', at } : undefined;
    if (rows) members.push(rows);
    return this.enter(open, outer, undefined, { taken, entries: args }, { tells: rows ?? member });
  }

  /** A query that gives the columns of the table named at `at`. */
  private shapeOf(parts: readonly string[], at: number): Query {
    const query = this.cteOf(parts, at), member: Member = { alias: this.fold(parts.at(-1)!), at, ...(query ? { query } : { parts }) };
    return { members: [member], readOnly: true, from: at - 1, outputs: [{ star: true }] };
  }

  /**
   * Reads what stands behind a table: its alias with a column list, hints, pivots and the join
   * condition, up to the next table or another clause.
   */
  private readBehindTable(at: number, operands: Operand[], member?: Member): number {
    const { range } = this, { to, own } = range;
    let aliased = false;
    while (at < to) {
      const { start, end, outer } = operands.at(-1)!;
      // The temporal clause precedes the alias. CONTAINED IN is part of the range.
      if (this.key(at) === 'CONTAINED' && this.key(at + 1) === 'IN') at++;
      const word = this.key(at);
      if (word === 'JOIN' || (word === ',' && !range.cases) || this.endsClause(at)) return at;
      if ((word === 'PIVOT' || word === 'UNPIVOT') && this.close.has(at + 1)) {
        member = this.readPivot(at, { members: own.members, start, end: own.members.length, outer });
        // The alias of a pivot stands behind it.
        aliased = false;
        at = this.behind(at + 1);
      } else if (word === '(') at = this.enter(at, own);
      else if (word === 'WITH' && member?.builtIn && /^(OPEN|SINGLE|PREDICT)/.test(member.builtIn)) {
        // `OPENXML(..) WITH dbo.T` takes the columns of T.
        const table = member.builtIn === 'OPENXML' && this.nameAt(at + 1);
        if (table) {
          this.add('read', table);
          member.like = this.shapeOf(table, at + 1);
        }
        member.names = this.columnNames(at + 1);
        at = this.behind(at + 1);
      } else if (member && !aliased && this.isAlias(at)) {
        Object.assign(member, { alias: this.fold(this.tokens[at].parts[0]), implied: false });
        aliased = true;
        at++;
        // `(..) AS d (p, q)`, but not `dbo.T t (NOLOCK)`
        const names = member.call || member.builtIn || this.key(member.at) === '(' ? this.columnNames(at) : undefined;
        if (!names) continue;
        (member.query ?? member).names ??= names;
        at = this.behind(at);
      } else {
        if (at === end || (word === 'ON' && end === undefined)) operands.pop();
        // An alias stands before `ON` and TABLESAMPLE, never behind them.
        if (word === 'ON' || word === 'TABLESAMPLE') aliased = true;
        at = this.pass(at);
      }
    }
    return at;
  }

  /**
   * Reads the pivot at `at` in place of the left operand: a read-only query that gives all columns
   * it does not use up and then its own. `(MAX(v) FOR k IN ([1], [2]))` uses up v and k,
   * `(v FOR k IN (a, b))` a and b.
   */
  private readPivot(at: number, input: Sources): Member {
    const uses = new Set<string>(), taken: Taken[] = this.range.inside?.taken ?? [];
    const outputs: Output[] = [{ star: true, uses }];
    let given = this.key(at) === 'UNPIVOT';
    for (let next = at + 2; next < this.close.get(at + 1)!; next++) {
      if (this.key(next) === 'IN') given = !given;
      else if (this.key(next + 1) === '(') this.pass(next);
      else if (this.nameAt(next) && given) outputs.push({ label: this.last(next), taken });
      else if (this.nameAt(next)) {
        uses.add(this.last(next));
        this.take(next, taken, false, input);
      }
    }
    const pivot: Member = { alias: '', at, first: input.start, query: { ...input, givesHidden: this.range.changesRows, from: at, readOnly: true, outputs } };
    for (const member of input.members.slice(input.start)) member.pivotedAt ??= input.end;
    input.members.push(pivot);
    return pivot;
  }

  private isAlias(at: number): boolean {
    const name = this.nameAt(at);
    return name?.length === 1 && name[0] !== VARIABLE;
  }

  /** The CTE a table list names, which counts how often lists name it. */
  private listedCte(parts: readonly string[], at: number): Query | undefined {
    const query = this.cteOf(parts, at);
    if (query) query.named = (query.named ?? 0) + 1;
    return query;
  }

  /** The CTE a name without schema stands for, known inside its own query and behind it. */
  private cteOf(parts: readonly string[], at: number): Query | undefined {
    if (parts.length > 1) return;
    for (let next = this.range.scope; next; next = next.outer) {
      const query = next.ctes.get(this.fold(parts[0]));
      if (query && query.from < at) return query;
    }
  }
}

/**
 * @param sql - A body whose comments are blanked.
 * @param caseSensitive - Whether aliases and CTE names differ by case.
 */
export function readSql(sql: string, caseSensitive: boolean, catalog?: SqlCatalog): SqlReading {
  return new SqlReader(sql, caseSensitive, catalog).read();
}
