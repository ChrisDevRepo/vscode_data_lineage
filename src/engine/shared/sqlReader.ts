/** Collect object occurrences, then bind targets once their sources are in scope. */
import { schemaKey } from '../../utils/sql';
import type { ExternalRef, ObjectType } from '../types';
import { KEYWORDS_RE } from './sqlRegex';
import { lookupCte, targetMember, writeTargets } from './sqlResolver';
import { splitStatements } from './sqlStatements';
import { matchParens, tokenizeSql, VARIABLE, type SqlToken } from './sqlTokens';

export type NameUse = 'read' | 'call' | 'write' | 'delete' | 'truncate' | 'exec';
export type RowsetKind = 'call' | 'hint';
export interface SqlName {
  use: NameUse;
  parts: readonly string[];
  rowset?: RowsetKind;
}
export interface Member {
  parts?: readonly string[];
  alias?: string;
  query?: Query;
  rowset?: RowsetKind;
}
interface Projection {
  name?: string;
  ref?: readonly string[];
  star?: boolean;
}
export interface Query {
  members: Member[];
  readOnly?: boolean;
  values?: true;
  union?: true;
  /** Behind APPLY the outer inputs are visible. */
  lateral?: boolean;
  outer?: Query;
  ctes?: Map<string, Query>;
  columns?: string[];
  outputs?: Projection[];
}
export interface SqlCatalog {
  /** The change names no table, or several that are possible. */
  unresolvedTarget?(possible: readonly Parts[]): void;
  resolveFile(source: string, path: string): string;
  localType(parts: readonly string[], use?: NameUse, rowset?: boolean): ObjectType | undefined;
  /** True for a table function the import reports, false where a system function can be meant. */
  bareTvf?(name: string): boolean | undefined;
  object(parts: readonly string[], physicalTarget?: boolean): string;
}
export interface SqlReading {
  names: SqlName[];
  defined: (readonly string[])[];
  suppressedExec: (readonly string[])[];
  created: string[];
  files: ExternalRef[];
  unsupported: Set<'Cursor' | 'Dynamic SQL' | 'Write target'>;
  steps: number;
}

/** Temporary objects and variables can occupy a table slot without becoming a graph node. */
export function isLineageName({ parts }: Pick<SqlName, 'parts'>): boolean {
  return parts[0] !== VARIABLE && !parts.at(-1)?.startsWith('#');
}

type Parts = readonly string[];
type Frame = {
  pos: number;
  start?: number;
  functionKey?: string;
  end: number;
  scope: Query;
  verb: string;
  list?: boolean;
  nested?: boolean;
  input?: Parts | null;
  group?: boolean;
  queue?: boolean;
  cte?: boolean;
  output?: boolean;
  field?: number;
  bind?: boolean;
  singleArgument?: Member;
  change?: { target: Member; use: NameUse; column?: string; first?: boolean; transfer?: boolean; old?: boolean; set?: boolean };
};
const projectionEnd = /^(,|FROM|INTO|UNION|EXCEPT|INTERSECT|WHERE|GROUP|HAVING|ORDER)$/;
const queryHead = /^(SELECT|FROM|WITH|VALUES|INSERT|UPDATE|DELETE|MERGE)$/;
const mutations = /^(UPDATE|INSERT|DELETE|MERGE|TRUNCATE|COPY|BULK)$/;
const endList = /^(WHERE|GROUP|HAVING|ORDER|COMPUTE|OPTION|QUALIFY|WINDOW|UNION|EXCEPT|INTERSECT|SET|WHEN|SELECT|OUTPUT)$/;

class Reader {
  readonly result: SqlReading = { names: [], defined: [], suppressedExec: [], created: [], files: [], unsupported: new Set(), steps: 0 };
  private readonly stack: Frame[] = [];
  private readonly close: Map<number, number>;
  private readonly calls: { parts: Parts; scope: Query; rowset?: RowsetKind }[] = [];
  private readonly aliases = new Map<string, Map<Query, Member>>();

  constructor(
    private readonly tokens: SqlToken[],
    private readonly cs: boolean,
    private readonly catalog?: SqlCatalog,
  ) {
    this.close = matchParens(tokens);
  }

  private key(i: number): string {
    return this.tokens[i]?.key ?? '';
  }
  private name(i: number): Parts | undefined {
    const t = this.tokens[i];
    if (!t?.parts.at(-1) || (t.kind !== 'name' && (t.kind !== 'word' || KEYWORDS_RE.test(t.key)))) return;
    return t.parts.length <= 4 && !t.period && t.text.startsWith('.') && !t.parts.slice(0, -1).some(Boolean)
      ? t.parts.slice(-1)
      : t.parts;
  }
  private next(i: number): number {
    return (this.close.get(i) ?? i) + 1;
  }
  private literal(i: number): string | undefined {
    const token = this.tokens[i];
    if (token?.kind === 'string') return token.text.slice(token.text.indexOf("'") + 1, -1).replaceAll("''", "'");
    if (token?.parts.length === 1 && token.text.startsWith('"')) return token.parts[0];
  }
  private add(use: NameUse, parts?: Parts, rowset?: RowsetKind): void {
    if (parts?.length && isLineageName({ parts })) this.result.names.push({ use, parts, ...(rowset && { rowset }) });
  }

  read(): SqlReading {
    const { result } = this;
    result.steps = this.tokens.length;
    for (const { from, to, verb } of splitStatements(this.tokens, this.close)) {
      const scope: Query = { members: [] };
      const bind = mutations.test(verb);
      this.stack.push({ pos: from, end: to, scope, verb, bind });
      while (this.stack.length) {
        const frame = this.stack.at(-1)!;
        if (frame.pos < frame.end) this.visit(frame);
        else {
          this.stack.pop();
          this.finish(frame);
        }
      }
    }
    for (const { parts, scope, rowset } of this.calls) {
      if (this.isTypeCall(parts, scope, !!rowset)) this.result.defined.push(parts);
      else this.add(rowset ? 'read' : 'call', parts, rowset);
    }
    return result;
  }

  /** A 3+ part call whose prefix is a temp table, trigger table, or in-scope alias is a method. */
  private isTypeCall(parts: Parts, scope: Query, rowset = false): boolean {
    if (parts.length < 3 || this.catalog?.localType(parts, 'call', rowset) === 'function') return false;
    if (parts[0].startsWith('#')) return true;
    const prefix = schemaKey(parts.at(-3)!, this.cs);
    if (/^(inserted|deleted)$/i.test(prefix)) return true;
    const owners = this.aliases.get(prefix);
    for (let q: Query | undefined = scope; owners && q; q = q.outer) {
      this.result.steps++;
      if (owners.has(q)) return true;
    }
    return false;
  }

  private remember(scope: Query, member: Member): void {
    const alias = member.alias ?? member.parts?.at(-1);
    if (!alias) return;
    const key = schemaKey(alias, this.cs);
    if (!this.aliases.has(key)) this.aliases.set(key, new Map());
    this.aliases.get(key)!.set(scope, member);
  }

  private finish(f: Frame): void {
    const { scope, change } = f;
    if (f.group) return;
    if (f.input) this.input(scope.outer!, f.input);
    let direct: Member | undefined;
    if (change) {
      const { target, use, column, transfer, old } = change;
      const name = target.parts ?? (target.alias ? [target.alias] : undefined);
      const entry = name && /^(UPDATE|DELETE)$/.test(f.verb) ? targetMember(scope, name, this.cs, this.catalog) : undefined;
      direct = entry ?? undefined;
      const member = direct ?? target;
      const targets = entry === null ? [] : writeTargets(member, column, this.cs, this.catalog, !column && (f.verb === 'INSERT' || !!change.first));
      this.result.steps += scope.members.length + (member.query?.members.length ?? 0);
      if (targets.length > 1 || (!targets.length && (member.query || entry === null))) {
        this.result.unsupported.add('Write target');
        this.catalog?.unresolvedTarget?.(targets);
      }
      // Several possible tables are no proof for one of them.
      if (targets.length === 1) {
        const [parts] = targets;
        if (old && (transfer || f.nested)) this.add('read', parts);
        this.add(use, parts);
      }
    }
    for (const m of scope.members) {
      if (m === direct) continue;
      if (m.rowset && m.parts && m.parts.length >= 3) this.calls.push({ parts: m.parts, scope, rowset: m.rowset });
      else this.add('read', m.parts, m.rowset);
    }
  }

  private nested(f: Frame, open: number, scope: Query = { members: [], outer: f.scope }, list = false): void {
    const end = this.close.get(open);
    if (end === undefined) return;
    const verb = this.key(open + 1);
    this.stack.push({
      pos: open + 1,
      start: open + 1,
      end,
      scope,
      verb,
      nested: true,
      list,
      group: list,
      bind: f.bind,
    });
  }

  private columns(i: number): string[] {
    const columns = [];
    for (let k = i + 1; k < (this.close.get(i) ?? i); k += 2) columns.push(this.tokens[k].parts[0]);
    return columns;
  }

  // Register before visiting the body for recursion. Later siblings are still invisible.
  private cte(f: Frame, i: number): boolean {
    const name = this.name(i);
    if (!name || name.length !== 1) return false;
    const as = this.key(i + 1) === '(' ? this.next(i + 1) : i + 1;
    if (this.key(as) !== 'AS' || !this.close.has(as + 1)) return false;
    const query: Query = { members: [], outer: f.scope };
    if (as !== i + 1) query.columns = this.columns(i + 1);
    (f.scope.ctes ??= new Map()).set(schemaKey(name[0], this.cs), query);
    f.pos = this.next(as + 1);
    f.cte = this.key(f.pos) === ',';
    this.nested(f, as + 1, query);
    return true;
  }

  // Consume a direct projection now. Leave expressions to the ordinary call and subquery reader.
  private projection(f: Frame, start: number): void {
    const field: Projection = {};
    (f.scope.outputs ??= []).push(field);
    let at = start;
    if (this.key(at + 1) === '=') {
      field.name = this.literal(at) ?? this.tokens[at].parts[0];
      at += 2;
    }
    // Check the closing syntax before classifying a name. A call or an expression belongs
    // to the normal reader. Keep just the delimiter for each transparent wrapper.
    const ends: { separator: string; after: number }[] = [];
    while (at < f.end) {
      const word = this.key(at);
      if (word === '+') at++;
      else if (word === '(') {
        ends.push({ separator: ')', after: this.next(at) });
        at++;
      } else if (/^(TRY_)?(CAST|CONVERT)$/.test(word) && this.key(at + 1) === '(') {
        const convert = word.endsWith('CONVERT');
        ends.push({ separator: convert ? ')' : 'AS', after: this.next(at + 1) });
        at += 2;
        if (convert) at = (this.key(at + 1) === '(' ? this.next(at + 1) : at + 1) + 1;
      } else if (word === '{' && this.key(at + 1) === 'FN' && this.key(at + 2) === 'CONVERT') {
        ends.push({ separator: ',', after: this.next(at + 3) + 1 });
        at += 4;
      } else break;
    }
    const operand = at++;
    while (ends.length) {
      const { separator, after } = ends.pop()!;
      if (this.key(at) !== separator) return;
      at = after;
    }
    if (this.key(at) === 'AS') at++;
    if (at < f.end && !projectionEnd.test(this.key(at))) {
      if (at + 1 < f.end && !projectionEnd.test(this.key(at + 1))) return;
      const alias = this.literal(at) ?? this.name(at)?.[0];
      if (!alias) return;
      field.name = alias;
      at++;
    }
    const ref = this.name(operand);
    const star = this.key(operand) === '*' || ref?.at(-1) === '*';
    if (!ref && !star && !/^(number|string)$/.test(this.tokens[operand]?.kind)) return;
    field.name ??= ref?.at(-1);
    field.ref = ref;
    field.star = star;
    f.pos = at;
  }

  // ScriptDom openRowsetBulk, COPY and BULK INSERT share the literal file list.
  private files(i: number, end: number, kind: string): void {
    const paths: string[] = [];
    const plain = this.key(i) !== '(';
    const stop = plain ? end : (this.close.get(i) ?? i);
    if (!plain) i++;
    while (i < stop) {
      const file =
        this.literal(i) ??
        (kind === 'bulk_from' && this.name(i)?.length === 1 && this.name(i)![0] !== VARIABLE ? this.name(i)![0] : undefined);
      if (!file) break;
      paths.push(file);
      if (this.key(++i) !== ',' || this.literal(i + 1) === undefined) break;
      i++;
    }
    if (!plain) i = stop + 1;
    let dataSource: string | undefined;
    if (kind === 'bulk_from' && this.key(i) === 'WITH' && this.key(i + 1) === '(') i++;
    if (kind !== 'copy_from' && (this.key(i) === ',' || this.key(i) === '(')) {
      for (; i < end; i++) {
        if (this.key(i) !== 'DATA_SOURCE' || this.key(i + 1) !== '=') continue;
        const source = this.literal(i + 2);
        if (source) dataSource = schemaKey(source, this.cs);
      }
    }
    for (const url of paths) this.result.files.push({ kind, url, dataSource });
  }

  private provider(i: number): Member | undefined {
    const end = this.close.get(i + 1);
    if (!end) return;
    const word = this.key(i),
      inside = word === 'OPENROWSET';
    if (inside && this.key(i + 2) === 'BULK') {
      this.files(i + 3, end, 'openrowset');
      return;
    }
    const parts = this.name(inside ? end - 1 : end + 1);
    if (!parts || parts[0] === VARIABLE || parts.length > 3) return;
    if (inside ? this.key(end - 2) !== ',' : !this.tokens[end + 1]?.period || (parts.length !== 3 && !(parts.length === 2 && !parts[0])))
      return;
    return { parts: [word, ...Array<string>(3 - parts.length).fill(''), ...parts] };
  }

  /** A pivot chain replaces its source once. Its fields never prove a written table. */
  private pivot(f: Frame, i: number): void {
    const { scope } = f;
    const source = scope.members.pop()!;
    this.add('read', source.parts, source.rowset);
    const pivot: Member = { query: { members: source.query ? [source] : [], readOnly: true } };
    do {
      const parts = this.name(i + 2);
      if (this.key(i) === 'PIVOT' && parts && parts.length > 1) this.calls.push({ parts, scope });
      const end = this.next(i + 1);
      i = end + Number(this.key(end) === 'AS');
      pivot.alias = this.name(i)?.[0];
      if (pivot.alias) i++;
    } while (/^(PIVOT|UNPIVOT)$/.test(this.key(i)) && this.close.has(i + 1));
    f.pos = i;
    scope.members.push(pivot);
    this.remember(scope, pivot);
  }

  /** Built-in T-SQL rowsets stay out of members; the catalog settles user functions and hints. */
  private rowset(f: Frame, i: number, open: number, end: number): Member {
    const word = this.key(i), parts = this.name(i);
    const builtin =
      parts?.length === 1 &&
      (parts[0].toUpperCase() === 'STRING_SPLIT' ||
        (word === 'CHANGETABLE'
          ? /^(CHANGES|VERSION)$/.test(this.key(open + 1))
          : word === 'PREDICT'
            ? /^(MODEL|DATA)$/.test(this.key(open + 1)) && this.key(open + 2) === '='
            : /^(OPENJSON|GENERATE_SERIES|REGEXP_SPLIT_TO_TABLE|VECTOR_SEARCH|AI_GENERATE_CHUNKS)$/.test(word) ||
              (word === 'REGEXP_MATCHES' && !this.catalog)));
    let member: Member = {};
    const kind: RowsetKind =
      end === open + 2 && this.tokens[open + 1].kind === 'word' && this.tokens[open + 1].parts[0] !== VARIABLE ? 'hint' : 'call';
    if (parts && !builtin && !this.tokens[i].member && !(parts[0] === VARIABLE && parts.length > 1)) {
      if (this.isTypeCall(parts, f.scope, true)) this.result.defined.push(parts);
      else if (parts.length > 1 || this.catalog?.bareTvf?.(parts[0]) !== false) member = { parts, rowset: kind };
    }
    if (/^(CONTAINSTABLE|FREETEXTTABLE|SEMANTIC.*TABLE)$/.test(word)) this.input(f.scope, this.name(open + 1));
    if (word === 'CHANGETABLE' && this.key(open + 3) === ',') this.input(f.scope, this.name(open + 2));
    this.nested(f, open);
    const args = this.stack.at(-1)!;
    args.functionKey = word;
    if (word === 'REGEXP_MATCHES' && member.parts) args.singleArgument = member;
    return member;
  }

  private relation(f: Frame, i: number, target = false, apply = false): Member {
    const word = this.key(i),
      open = i + 1,
      end = this.close.get(open);
    const parts = this.name(i);
    let member: Member = {};
    let after = i + 1;
    if (word === '(') {
      if (!this.close.has(i)) return member;
      const outer = f.scope;
      let first = open;
      while (this.key(first) === '(' && this.next(first) === this.close.get(first - 1)) first++;
      const set = this.key(first) === '(' && /^(UNION|EXCEPT|INTERSECT)$/.test(this.key(this.next(first)));
      if (!set && !queryHead.test(this.key(first))) {
        f.pos = this.next(i);
        this.nested(f, first - 1, f.scope, true);
        return member;
      }
      const query: Query = { members: [], outer, lateral: apply || outer.lateral };
      member = { query };
      after = this.next(i);
      this.nested(f, first - 1, query);
    } else if (word === 'OPENROWSET' || word === 'OPENDATASOURCE') {
      member = this.provider(i) ?? {};
      after = this.next(open) + Number(word === 'OPENDATASOURCE' && !!member.parts);
    } else if (!target && end !== undefined) {
      member = this.rowset(f, i, open, end);
      after = end + 1;
    } else if (parts) {
      const query = parts.length === 1 && !this.tokens[i].text.startsWith('.') && lookupCte(f.scope, parts[0], this.cs);
      member = query ? { query, alias: parts[0] } : { parts };
    }
    if (!target || f.verb === 'MERGE') {
      if (word === 'OPENXML' && this.key(after) === 'WITH' && this.name(after + 1)) {
        this.add('read', this.name(after + 1));
        after += 2;
      }
      if (end && this.key(after) === 'WITH' && this.key(after + 1) === '(' && !member.parts) after = this.next(after + 1);
      if (this.key(after) === 'FOR' && this.key(after + 1) === 'SYSTEM_TIME') {
        after += 2;
        const mode = this.key(after++);
        if (mode === 'AS') after = this.next(after + 1);
        else if (mode === 'CONTAINED') after = this.next(after + 1);
        else if (mode !== 'ALL') after = this.next(this.next(after) + 1);
      }
      const explicit = this.key(after) === 'AS';
      if (explicit) after++;
      const alias = after < f.end ? this.name(after) : undefined;
      if (
        alias?.length === 1 &&
        this.key(after + 1) !== ':' &&
        (explicit ||
          !(
            (this.key(after) === 'USING' && f.verb === 'MERGE') ||
            (this.key(after) === 'QUALIFY' && this.name(after + 1)) ||
            (this.key(after) === 'WINDOW' && this.name(after + 1) && this.key(after + 2) === 'AS' && this.key(after + 3) === '(')
          ))
      ) {
        member.alias = alias[0];
        after++;
        if ((!member.parts || member.rowset) && this.key(after) === '(' && this.name(after + 1)) {
          if (member.query) member.query.columns = this.columns(after);
          after = this.next(after);
        }
      }
    }
    this.remember(f.scope, member);
    if (!target) f.scope.members.push(member);
    f.pos = after;
    return member;
  }

  private input(scope: Query, parts?: Parts): void {
    if (parts && !(parts.length === 1 && lookupCte(scope, parts[0], this.cs))) this.add('read', parts);
  }

  private change(f: Frame, i: number): void {
    const { verb } = f;
    if (this.key(i) === 'TOP') {
      if (this.key(i + 1) !== '(') return;
      this.nested(f, i + 1);
      i = this.next(i + 1);
      if (this.key(i) === 'PERCENT') i++;
    }
    if (/^(FROM|INTO|TABLE|INSERT|OVER|BULK)$/.test(this.key(i))) i++;
    if (this.key(i) === '(') return;
    const target = this.relation(f, i, true);
    const use = verb === 'DELETE' ? 'delete' : verb === 'TRUNCATE' ? 'truncate' : 'write';
    f.change = { target, use, old: verb === 'UPDATE' || verb === 'DELETE' };
    if (verb === 'INSERT' && this.key(f.pos) === 'WITH') f.pos = this.next(f.pos + 1);
    if (verb === 'INSERT' && this.key(f.pos) === '(' && this.name(f.pos + 1)) {
      f.change.column = this.name(f.pos + 1)!.at(-1);
      f.pos = this.next(f.pos);
    }
  }

  private execute(f: Frame, i: number): void {
    if (this.key(i + 1) === '=') i += 2;
    const parts = this.key(i) === 'OPENDATASOURCE' ? this.provider(i)?.parts : this.name(i);
    const schema = parts?.at(-2) ?? '';
    // A case-sensitive catalog runs its own routine for any other spelling of a local name.
    const exact = !this.cs || (parts?.at(-1) === 'sp_executesql' && /^(sys|dbo)?$/.test(schema));
    const system = parts && /^(sys|dbo)?$/i.test(schema) && (exact || (parts.length > 2 && this.catalog?.localType(parts, 'exec') !== 'procedure'));
    if (this.key(i) === '(' || parts?.[0] === VARIABLE || (system && /^sp_executesql$/i.test(parts.at(-1)!))) {
      this.result.unsupported.add('Dynamic SQL');
      if (parts && parts[0] !== VARIABLE) this.result.suppressedExec.push(parts);
    } else this.add('exec', parts);
    f.pos = i + 1;
  }

  // Set operators take names from the left arm. Later arms have their own aliases.
  private setTail(f: Frame, op: number): void {
    f.scope.readOnly = true;
    if (this.key(op) === 'UNION') f.scope.union = true;
    const pos = op + (this.key(op + 1) === 'ALL' ? 2 : 1);
    const scope = { members: [], outer: f.scope.outer, ctes: f.scope.ctes };
    // Schedule the sibling below the current arm so sources finish in SQL order.
    this.stack.splice(-1, 0, { pos, end: f.end, scope, verb: 'SELECT' });
    f.end = op;
  }

  private createTable(f: Frame, i: number): void {
    const parts = this.name(i + 1);
    let at = i + 2;
    if (this.key(at) === '(') {
      const stop = this.next(at);
      for (let j = at + 1; j < stop; j++) if (this.key(j) === 'REFERENCES' && this.name(j + 1)) this.result.defined.push(this.name(j + 1)!);
      at = stop;
    }
    if (this.key(at) === 'WITH') at = this.next(at + 1);
    if (parts && this.key(at) === 'AS' && /^(SELECT|FROM|CLONE|WITH|\()$/.test(this.key(at + 1))) {
      this.add('write', parts);
      if (this.key(at + 1) === 'CLONE') this.add('read', this.name(at + 3));
    } else if (parts) this.result.defined.push(parts);
    if (parts?.length === 1) this.result.created.push(schemaKey(parts[0], this.cs));
    f.pos = at;
  }

  private parenthesis(f: Frame, i: number, next: string): void {
    const { scope, verb } = f;
    f.pos = this.next(i);
    if ((i === f.start || verb === 'RETURN') && f.pos === f.end && f.bind) {
      f.start = f.pos = i + 1;
      f.end--;
      f.verb = next;
      return;
    }
    if (i === f.start && /^(UNION|EXCEPT|INTERSECT)$/.test(this.key(f.pos))) {
      this.setTail(f, f.pos);
      f.end--;
      f.start = f.pos = i + 1;
      f.verb = next;
      return;
    }
    if (verb === 'VALUES') scope.values = true;
    this.nested(f, i);
  }

  private assignment(f: Frame, i: number, word: string, next: string): void {
    const change = f.change!;
    if (word === 'THEN') {
      if (/^(UPDATE|DELETE)$/.test(next)) change.old = true;
      if (next === 'INSERT') {
        if (this.key(i + 2) === '(') change.column ??= this.name(i + 3)?.[0];
        else change.first = true;
      }
    }
    if (word === 'SET') change.set = true;
    if (word === 'SET' || (word === ',' && change.set && !f.list && !f.output)) {
      const target = this.name(i + 1);
      if (target && target[0] !== VARIABLE && this.key(i + 2) === '(') {
        change.column ??= target.at(-2);
        f.pos = i + 2;
      } else if (!change.column) {
        const field =
          target?.[0] === VARIABLE && (this.key(i + 4) === '=' || (/^[+*/%&|^-]$/.test(this.key(i + 4)) && this.key(i + 5) === '='))
            ? this.name(i + 3)
            : target;
        if (field && field[0] !== VARIABLE) change.column = field.at(-1);
      }
    }
  }

  private source(f: Frame, i: number, word: string): void {
    f.list = true;
    let start = i + 1;
    while (this.key(start) === '{') start += this.key(start + 1) === 'OJ' ? 2 : 1;
    this.relation(f, start, false, word === 'APPLY');
  }

  private visit(f: Frame): void {
    const i = f.pos++,
      word = this.key(i),
      next = this.key(i + 1);
    const { scope, verb, change } = f;
    this.result.steps++;
    if (f.singleArgument && word === ',') f.singleArgument.parts = undefined;
    if ((f.functionKey === 'PREDICT' || f.functionKey === 'VECTOR_SEARCH') && /^(DATA|TABLE|SOURCE)$/.test(word) && next === '=') {
      f.input = f.input === undefined ? this.name(i + 2) : null;
      if (this.key(i + 3) === 'AS') this.remember(scope.outer!, { alias: this.name(i + 4)?.[0] });
    }
    if (i === f.field) {
      this.projection(f, i);
      if (f.pos !== i + 1) return;
    } else if (f.field !== undefined && i > f.field && word === 'AS') {
      scope.outputs!.at(-1)!.name = this.name(i + 1)?.[0];
    } else if (f.field !== undefined && projectionEnd.test(word)) {
      f.field = word === ',' ? i + 1 : undefined;
    }
    if (word === 'WITH' && /^(XMLNAMESPACES|CHANGE_TRACKING_CONTEXT)$/.test(next)) {
      f.pos = this.next(i + 2);
      f.cte = true;
      return;
    }
    if ((word === 'WITH' || (word === ',' && f.cte)) && this.cte(f, i + 1)) return;
    if (/^(READTEXT|WRITETEXT|UPDATETEXT)$/.test(verb)) {
      const first = word === verb;
      if (first && next === 'BULK') f.pos++;
      const field = this.name(first ? f.pos++ : i);
      if (field && field.length >= 2) this.add(first && verb !== 'READTEXT' ? 'write' : 'read', field.slice(0, -1));
      return;
    }
    if (mutations.test(verb) && !change && word === verb) return this.change(f, i + 1);
    if (!/^(FROM|SELECT|UPDATE|DELETE|MERGE|INSERT)$/.test(verb) && (word === 'RECEIVE' || (word === 'GET' && next === 'CONVERSATION')))
      f.queue = true;
    if (f.queue && word === 'FROM') {
      const queue = this.name(i + 1);
      if (queue) this.result.defined.push(queue);
      f.pos++;
      return;
    }
    if (word === 'CURSOR' || verb === 'FETCH') this.result.unsupported.add('Cursor');
    if (word === 'TABLE' && verb === 'CREATE') return this.createTable(f, i);
    if (/^(DDL|DROP|ALTER|GRANT|DENY|REVOKE|FETCH|DBCC|BACKUP|RESTORE)$/.test(verb)) {
      if (/^(TABLE|VIEW|FUNCTION|ON|TO|REFERENCES|STATISTICS|PREDICATE)$/.test(word) || (word === 'FROM' && verb === 'DROP')) {
        const prefix = next === 'OBJECT' && this.key(i + 2) === ':' && this.key(i + 3) === ':';
        const name = this.name(prefix ? i + 4 : next === 'IF' ? i + 3 : i + 1);
        if (name) this.result.defined.push(name);
      }
      return;
    }
    if (word === 'EXEC' || word === 'EXECUTE') return this.execute(f, i + 1);
    if (word === 'IDENTITY_INSERT' || (word === 'AS' && next === 'OBJECT')) {
      const object = this.name(word === 'AS' ? i + 2 : i + 1);
      if (object) this.result.defined.push(object);
    }
    if (word === 'OUTPUT' && change) f.output = true;
    if (word === 'INTO' && (f.output || verb === 'SELECT' || verb === 'FROM')) {
      const parts = this.name(i + 1);
      this.add('write', parts);
      if (parts?.length === 1 && !f.output) this.result.created.push(schemaKey(parts[0], this.cs));
      if (change) change.transfer = true;
      f.output = false;
      f.pos++;
      return;
    }
    if (change) this.assignment(f, i, word, next);
    if (f.list && i === f.start && !queryHead.test(word)) {
      this.relation(f, i);
      return;
    }
    if (word === '(') return this.parenthesis(f, i, next);
    if (/^(UNION|EXCEPT|INTERSECT)$/.test(word)) return this.setTail(f, i);
    if (f.bind && ((word === 'SELECT' && next === 'DISTINCT') || (word === 'GROUP' && next === 'BY'))) scope.readOnly = true;
    if (word === 'SELECT' && f.bind && !scope.outputs) {
      let at = i + 1;
      if (/^(DISTINCT|ALL)$/.test(this.key(at))) at++;
      if (this.key(at) === 'TOP') {
        at = this.next(at + 1);
        if (this.key(at) === 'PERCENT') at++;
        if (this.key(at) === 'WITH' && this.key(at + 1) === 'TIES') at += 2;
      }
      f.field = at;
    }
    if ((endList.test(word) && word !== 'WHEN' && !(word === 'GROUP' && next === '(')) || (word === 'FOR' && next !== 'PATH'))
      f.list = false;
    if (word === 'FROM' && (verb === 'COPY' || verb === 'BULK')) {
      this.files(i + 1, f.end, verb === 'COPY' ? 'copy_from' : 'bulk_from');
      f.pos = f.end;
      return;
    }
    if (f.list && scope.members.length && (word === 'PIVOT' || word === 'UNPIVOT') && this.close.has(i + 1)) return this.pivot(f, i);
    if (word === 'FROM' && verb !== 'SELECT' && (f.functionKey === 'TRIM' || f.functionKey === 'ODBC_EXTRACT')) {
      f.functionKey = undefined;
      return;
    }
    if (word === 'FROM' || (word === 'USING' && verb === 'MERGE') || (f.list && /^(JOIN|CROSS_JOIN|APPLY|,)$/.test(word)))
      return this.source(f, i, word);
    if (word === 'NEXT' && next === 'VALUE') {
      const sequence = this.name(i + 3);
      if (sequence && (sequence.length > 2 || this.catalog?.localType(sequence))) this.result.defined.push(sequence);
      f.pos = i + 4;
      return;
    }
    if (word === ':' && next === ':') f.pos += 2;
    if (next !== '(') return;
    if ((word === 'TRIM' || word === 'ODBC_EXTRACT') && this.close.has(i + 1)) {
      f.pos = this.next(i + 1);
      this.nested(f, i + 1);
      this.stack.at(-1)!.functionKey = word;
      return;
    }
    const parts = this.name(i);
    if (parts && parts.length > 1 && !this.tokens[i].member) {
      this.calls.push({ parts, scope });
    }
  }
}

/** Collect real inputs and changes from a body with comments blanked. */
export function readSql(sql: string, cs: boolean, catalog?: SqlCatalog): SqlReading {
  return new Reader(tokenizeSql(sql), cs, catalog).read();
}
