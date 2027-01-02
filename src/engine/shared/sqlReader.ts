/** Collect object occurrences, then bind targets once their sources are in scope. */
import { schemaKey } from '../../utils/sql';
import type { ColumnDef, ExternalRef, ObjectType } from '../types';
import { isTypeMethod } from './sqlMetadata';
import { KEYWORDS_RE } from './sqlRegex';
import { baseTarget, lookupCte, targetMember } from './sqlResolver';
import { splitStatements } from './sqlStatements';
import { matchParens, tokenizeSql, VARIABLE, type SqlToken } from './sqlTokens';

export type NameUse = 'read' | 'call' | 'write' | 'delete' | 'truncate' | 'exec';
export interface SqlName {
  use: NameUse;
  parts: readonly string[];
  rowset?: true;
}
export interface Member {
  width?: number | null;
  columns?: string[];
  parts?: readonly string[];
  alias?: string;
  query?: Query;
  rowset?: true;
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
  lateral?: { from: number; to: number };
  outer?: Query;
  ctes?: Map<string, Query>;
  columns?: string[];
  outputs?: Projection[];
}
export interface SqlCatalog {
  unresolvedTarget?(): void;
  resolveFile(source: string, path: string): string;
  localType(parts: readonly string[], use?: NameUse): ObjectType | undefined;
  /** True for a table function the import reports, false where a system function can be meant. */
  bareTvf?(name: string): boolean | undefined;
  query(parts: readonly string[]): Query | undefined;
  object(parts: readonly string[], physicalTarget?: boolean): string;
  columns(parts: readonly string[]): readonly Pick<ColumnDef, 'name' | 'type' | 'hidden'>[] | undefined;
}
export interface SqlReading {
  names: SqlName[];
  defined: (readonly string[])[];
  suppressedExec: (readonly string[])[];
  created: string[];
  files: ExternalRef[];
  unsupported: Set<'Cursor' | 'Dynamic SQL'>;
  query?: Query;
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
  plan?: boolean;
  list?: boolean;
  left?: number;
  nested?: boolean;
  joins?: number[];
  inherited?: Query;
  input?: Parts | null;
  singleArgument?: Member;
  split?: Member;
  group?: boolean;
  queue?: boolean;
  cte?: boolean;
  output?: boolean;
  field?: number;
  bind?: boolean;
  change?: { target: Member; use: NameUse; column?: string; transfer?: boolean; old?: boolean };
};
const hints = new Set(
  (
    'FASTFIRSTROW HOLDLOCK NOLOCK PAGLOCK READCOMMITTED READPAST READUNCOMMITTED ' +
    'REPEATABLEREAD ROWLOCK SERIALIZABLE TABLOCK TABLOCKX UPDLOCK XLOCK NOEXPAND NOWAIT SNAPSHOT READCOMMITTEDLOCK FORCESCAN FORCESEEK'
  ).split(' '),
);
const builtins = new Set(
  (
    'OPENROWSET OPENXML OPENQUERY OPENJSON STRING_SPLIT GENERATE_SERIES REGEXP_MATCHES REGEXP_SPLIT_TO_TABLE ' +
    'PREDICT VECTOR_SEARCH AI_GENERATE_CHUNKS CHANGETABLE CONTAINSTABLE FREETEXTTABLE SEMANTICKEYPHRASETABLE ' +
    'SEMANTICSIMILARITYTABLE SEMANTICSIMILARITYDETAILSTABLE VALUES'
  ).split(' '),
);
const projectionEnd = /^(,|FROM|INTO|UNION|EXCEPT|INTERSECT|WHERE|GROUP|HAVING|ORDER)$/;
const queryHead = /^(SELECT|FROM|WITH|VALUES|INSERT|UPDATE|DELETE|MERGE)$/;
const mutations = /^(UPDATE|INSERT|DELETE|MERGE|TRUNCATE|COPY|BULK)$/;
const endList = /^(WHERE|GROUP|HAVING|ORDER|COMPUTE|OPTION|QUALIFY|WINDOW|UNION|EXCEPT|INTERSECT|SET|WHEN|SELECT|OUTPUT)$/;

class Reader {
  readonly result: SqlReading = { names: [], defined: [], suppressedExec: [], created: [], files: [], unsupported: new Set(), steps: 0 };
  private readonly stack: Frame[] = [];
  private readonly close: Map<number, number>;
  private readonly calls: { parts: Parts; scope: Query }[] = [];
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
    if (!t?.parts.at(-1) || this.key(i + 1) === ']' || (t.kind !== 'name' && (t.kind !== 'word' || KEYWORDS_RE.test(t.key)))) return;
    return t.parts.length === 2 && !t.parts[0] && t.text.startsWith('.') ? t.parts.slice(1) : t.parts;
  }
  private next(i: number): number {
    return (this.close.get(i) ?? i) + 1;
  }
  private literal(i: number): string | undefined {
    const token = this.tokens[i];
    if (token?.kind === 'string') return token.text.slice(token.text.indexOf("'") + 1, -1).replaceAll("''", "'");
    if (token?.parts.length === 1 && token.text.startsWith('"')) return token.parts[0];
  }
  private add(use: NameUse, parts?: Parts, rowset?: true): void {
    if (parts?.length && isLineageName({ parts })) this.result.names.push({ use, parts, ...(rowset && { rowset }) });
  }

  read(keepQuery: boolean): SqlReading {
    const { result } = this;
    result.steps = this.tokens.length;
    for (const { from, to, verb, plan } of splitStatements(this.tokens, this.close)) {
      const scope: Query = { members: [] };
      const bind = mutations.test(verb) || keepQuery;
      this.stack.push({ pos: from, end: to, scope, verb, plan, bind });
      while (this.stack.length) {
        const frame = this.stack.at(-1)!;
        if (frame.pos < frame.end) this.visit(frame);
        else {
          this.stack.pop();
          this.finish(frame);
        }
      }
      if (keepQuery && scope.outputs) result.query = scope;
    }
    for (const { parts, scope } of this.calls) {
      if (!this.method(parts, scope)) this.add('call', parts);
    }
    return result;
  }

  private method(parts: Parts, scope: Query): boolean {
    if (parts.length < 3 || this.catalog?.localType(parts) === 'function') return false;
    if (parts[0].startsWith('#')) return true;
    const prefix = schemaKey(parts.at(-3)!, this.cs);
    if (/^(inserted|deleted)$/i.test(prefix)) return true;
    const owners = this.aliases.get(prefix);
    const method = parts.at(-1)!;
    const dbo = /^dbo$/i.test(parts.at(-2)!);
    for (let q: Query | undefined = scope; owners && q; q = q.outer) {
      this.result.steps++;
      const owner = owners.get(q);
      if (!owner) continue;
      if (dbo && !isTypeMethod(method)) return false;
      const column = schemaKey(parts.at(-2)!, this.cs);
      const fields = owner.parts ? this.catalog?.columns(owner.parts) : owner.query?.outputs;
      return !fields || fields.some((field) => field.name && schemaKey(field.name, this.cs) === column);
    }
    return !dbo && isTypeMethod(method, true);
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
      const parts = entry === null ? undefined : baseTarget(member, column, this.cs, this.catalog, f.verb);
      this.result.steps += scope.members.length + (member.query?.members.length ?? 0);
      if (!parts && (member.query || entry === null)) this.catalog?.unresolvedTarget?.();
      if (old && (transfer || f.nested)) this.add('read', parts);
      if (!f.plan) this.add(use, parts);
    }
    for (const m of scope.members) if (m !== direct) this.add('read', m.parts, m.rowset);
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
      plan: f.plan,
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

  /** A pivot chain replaces its source once. Only grouping fields can retain outer bindings. */
  private pivot(f: Frame, i: number): void {
    const { scope } = f;
    const source = scope.members.pop()!;
    this.add('read', source.parts, source.rowset);
    const outputs = f.bind && source.query?.outputs;
    const kept = new Map<string | number, Projection>();
    if (outputs)
      outputs.forEach((o, n) => {
        const name = source.query?.columns?.[n] ?? o.name;
        kept.set(name && !o.star ? schemaKey(name, this.cs) : n, o);
      });
    let width =
      source.width ??
      source.columns?.length ??
      source.query?.columns?.length ??
      (source.parts && this.catalog?.columns(source.parts)?.length);
    if (outputs && width === undefined) {
      // A grouped input retains its arity through a derived projection, including p.*.
      width = 0;
      for (const { star, ref } of outputs) {
        const input = ref && this.aliases.get(schemaKey(ref[0], this.cs))?.get(source.query!);
        const size = !star
          ? 1
          : (input?.width ?? (!ref && source.query!.members.length === 1 ? source.query!.members[0].width : undefined));
        if (typeof size !== 'number') {
          width = undefined;
          break;
        }
        width += size;
      }
    }
    const pivot: Member = {};
    do {
      const turn = this.key(i) === 'PIVOT';
      const parts = this.name(i + 2);
      if (turn && parts && parts.length > 1) this.calls.push({ parts, scope });
      const end = this.next(i + 1);
      const value = turn ? i + 4 : i + 2;
      const key = turn ? this.next(i + 3) + 1 : i + 4;
      const open = key + 2;
      const names = this.columnsOfArguments(open, this.close.get(open) ?? open);
      const pair = [value, key];
      if (outputs) {
        const name = (at: number) => this.tokens[at]?.parts.at(-1) ?? '';
        for (const at of turn ? pair : names) kept.delete(schemaKey(name(at), this.cs));
        for (const at of turn ? names : pair) kept.set(schemaKey(name(at), this.cs), { name: name(at) });
      }
      if (width !== undefined) width += turn ? names.length - 2 : 2 - names.length;
      i = end + Number(this.key(end) === 'AS');
      pivot.alias = this.name(i)?.[0];
      if (pivot.alias) i++;
    } while (/^(PIVOT|UNPIVOT)$/.test(this.key(i)) && this.close.has(i + 1));
    pivot.width = width;
    if (outputs && source.query) {
      pivot.query = { ...source.query, readOnly: true, columns: undefined, outputs: [...kept.values()] };
    }
    f.pos = i;
    scope.members.push(pivot);
    this.remember(scope, pivot);
  }

  private rowset(f: Frame, i: number, open: number, end: number, apply: boolean): Member {
    const word = this.key(i),
      parts = this.name(i);
    let member: Member = {};
    const bare = parts?.length === 1;
    const name = bare ? parts[0].toUpperCase() : word;
    const intrinsic =
      word === 'CHANGETABLE'
        ? /^(CHANGES|VERSION)$/.test(this.key(open + 1))
        : word === 'PREDICT'
          ? /^(MODEL|DATA)$/.test(this.key(open + 1)) && this.key(open + 2) === '='
          : builtins.has(word);
    const alias = this.key(end + 1) === 'AS' ? end + 2 : end + 1;
    // XML.nodes requires a row and column alias. An ordinary TVF can also supply both.
    const nodes =
      parts?.at(-1)?.toLowerCase() === 'nodes' &&
      this.key(alias + 1) === '(' &&
      (parts.length !== 2 ||
        !this.catalog?.localType(parts) ||
        (apply &&
          f.scope.members.some(
            (m) =>
              m.parts &&
              this.catalog?.columns(m.parts)?.some((c) => c.type === 'xml' && schemaKey(c.name, this.cs) === schemaKey(parts[0], this.cs)),
          )));
    const bound = bare ? this.catalog?.bareTvf?.(parts[0]) : undefined;
    if (
      parts &&
      bound !== false &&
      !nodes &&
      (!bare ||
        ((!intrinsic || bound || word === 'REGEXP_MATCHES') &&
          (this.catalog ? this.catalog.localType(parts) === 'function' : !builtins.has(name)))) &&
      !this.tokens[i].member
    ) {
      member = { parts, rowset: true };
    }
    if (!member.parts && f.bind && name === 'OPENJSON') member.columns = ['key', 'value', 'type'];
    if (/^(CONTAINSTABLE|FREETEXTTABLE|SEMANTIC.*TABLE)$/.test(word)) this.input(f.scope, this.name(open + 1));
    if (word === 'CHANGETABLE' && this.key(open + 3) === ',') this.input(f.scope, this.name(open + 2));
    this.nested(f, open);
    const args = this.stack.at(-1)!;
    args.functionKey = word;
    // A second argument selects the built-in grammar over a one-argument catalog TVF.
    if (word === 'REGEXP_MATCHES' && member.parts && !bound) args.singleArgument = member;
    if (!member.parts && f.bind && name === 'STRING_SPLIT') {
      if (this.catalog?.localType(parts!) === 'function') member.width = null;
      args.split = member;
    }
    return member;
  }

  private splitColumns(member: Member, at: number, stop: number): void {
    if (!member.columns) {
      member.columns = ['value'];
      return;
    }
    while (this.close.get(at) === stop - 1) {
      at++;
      stop--;
    }
    if (this.key(at) === '+') at++;
    if (at + 1 !== stop) member.width = null;
    else if (this.key(at) !== 'NULL' && Number(this.tokens[at].text) !== 0) member.columns.push('ordinal');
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
      const outer = f.inherited ?? f.scope;
      const lateral = apply ? { from: f.left!, to: f.scope.members.length } : undefined;
      let first = open;
      while (this.key(first) === '(' && this.next(first) === this.close.get(first - 1)) first++;
      const set = this.key(first) === '(' && /^(UNION|EXCEPT|INTERSECT)$/.test(this.key(this.next(first)));
      if (!set && !queryHead.test(this.key(first))) {
        f.pos = this.next(i);
        this.nested(f, first - 1, f.scope, true);
        const group = this.stack.at(-1)!;
        group.left = f.scope.members.length;
        group.inherited = lateral ? { members: f.scope.members, outer, lateral } : f.inherited;
        return member;
      }
      const query: Query = { members: [], outer, lateral };
      member = { query };
      after = this.next(i);
      this.nested(f, first - 1, query);
    } else if (word === 'OPENROWSET' || word === 'OPENDATASOURCE') {
      member = this.provider(i) ?? {};
      after = this.next(open) + Number(word === 'OPENDATASOURCE' && !!member.parts);
    } else if (!target && end !== undefined) {
      // ScriptDom IsTableReference(false) accepts only a single legacy hint.
      const hint = end === open + 2 && hints.has(this.tokens[open + 1].parts[0]?.toUpperCase());
      if (hint) member.parts = parts;
      else {
        member = this.rowset(f, i, open, end, apply);
      }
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
      if (end && this.key(after) === 'WITH' && this.key(after + 1) === '(' && !member.parts) {
        member.columns = this.columnsOfArguments(after + 1, this.close.get(after + 1) ?? after + 1).map((k) => this.tokens[k].parts[0]);
        after = this.next(after + 1);
      }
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
          (member.query ?? member).columns = this.columns(after);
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

  private columnsOfArguments(open: number, end: number): number[] {
    const indices = [open + 1];
    for (let i = open + 1; i < end; i = this.next(i)) if (this.key(i) === ',') indices.push(i + 1);
    return indices;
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
      const column = this.name(f.pos + 1)!.at(-1);
      if (column?.toLowerCase() !== '$identity') f.change.column = column;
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
    } else if (!f.plan) this.add('exec', parts);
    f.pos = i + 1;
  }

  // Set operators take names from the left arm. Later arms have their own aliases.
  private setTail(f: Frame, op: number): void {
    f.scope.readOnly = true;
    if (this.key(op) === 'UNION') f.scope.union = true;
    const pos = op + (this.key(op + 1) === 'ALL' ? 2 : 1);
    const scope = { members: [], outer: f.scope.outer, ctes: f.scope.ctes };
    // Schedule the sibling below the current arm so sources finish in SQL order.
    this.stack.splice(-1, 0, { pos, end: f.end, scope, verb: 'SELECT', plan: f.plan });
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
      if (!f.plan) this.add('write', parts);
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
    if (verb === 'VALUES' && f.bind && !scope.outputs && this.close.has(i)) {
      scope.values = true;
      scope.outputs = [];
      const values: Query = { members: [], outer: scope, outputs: scope.outputs };
      this.nested(f, i, values);
      this.stack.at(-1)!.field = i + 1;
    } else this.nested(f, i);
  }

  private assignment(f: Frame, i: number, word: string, next: string): void {
    const change = f.change!;
    if (word === 'THEN') {
      if (/^(UPDATE|DELETE)$/.test(next)) change.old = true;
      if (next === 'INSERT' && this.key(i + 2) === '(') change.column ??= this.name(i + 3)?.[0];
    }
    if ((word === 'SET' || (word === ',' && !f.list && !f.output)) && !change.column) {
      const field =
        this.name(i + 1)?.[0] === VARIABLE && (this.key(i + 4) === '=' || (/^[+*/%&|^-]$/.test(this.key(i + 4)) && this.key(i + 5) === '='))
          ? this.name(i + 3)
          : this.name(i + 1);
      if (field && field[0] !== VARIABLE)
        change.column = field.at(this.key(i + 2) === '(' || field.at(-1)?.toUpperCase() === 'STSRID' ? -2 : -1);
    }
  }

  private source(f: Frame, i: number, word: string): void {
    const { scope } = f;
    // A pending JOIN exposes only its right input to APPLY until the matching ON.
    if (word === 'JOIN') (f.joins ??= []).push(f.left ?? 0);
    if (word === 'FROM' || word === ',' || word === 'JOIN') f.left = scope.members.length;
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
    if (f.split && word === ',') this.splitColumns(f.split, i + 1, f.end);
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
    if (word === 'REMOTE' && next === 'TABLE') f.pos++;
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
      if (!f.plan) this.add('write', parts);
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
    if (f.list && word === 'ON' && f.joins?.length) f.left = f.joins.pop();
    if (word === 'FROM' || (word === 'USING' && verb === 'MERGE') || (f.list && /^(JOIN|CROSS_JOIN|APPLY|,)$/.test(word)))
      return this.source(f, i, word);
    // A standalone BULK rowset still names a file in a partial SQL script.
    if (word === 'OPENROWSET' && next === '(' && this.key(i + 2) === 'BULK') this.provider(i);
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
    if (
      parts &&
      parts.length > 1 &&
      !(
        parts[0].toLowerCase() === 'sys' &&
        /^(?:n?(?:var)?char|(?:var)?binary|dec(?:imal)?|numeric|float|time|datetime2|datetimeoffset|vector|xml)$/i.test(parts[1])
      ) &&
      !this.tokens[i].member &&
      !parts[0].startsWith('$')
    ) {
      this.calls.push({ parts, scope });
      if (parts.length > 2 && isTypeMethod(parts.at(-1)!)) f.bind = true;
    }
  }
}

/** Collect real inputs and changes from a body with comments blanked. */
export function readSql(sql: string, cs: boolean, catalog?: SqlCatalog, keepQuery = true): SqlReading {
  return new Reader(tokenizeSql(sql), cs, catalog).read(keepQuery);
}
