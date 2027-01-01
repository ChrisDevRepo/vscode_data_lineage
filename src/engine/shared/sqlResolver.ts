/** SQLLens scope.js (lookupCte, sourceKey) and SQLGlot resolver.py, restricted to DML targets. */
import { schemaKey } from '../../utils/sql';
import type { Member, Query, SqlCatalog } from './sqlReader';

type Parts = readonly string[];

/** Called at the reference, before later declarations can shadow a table. */
export function lookupCte(scope: Query, name: string, cs: boolean): Query | undefined {
  const key = schemaKey(name, cs);
  for (let at: Query | undefined = scope; at; at = at.outer) {
    const hit = at.ctes?.get(key);
    if (hit) return hit;
  }
}

/** A qualifier matches the exposed name or the complete suffix of an unaliased table. */
function matches(member: Member, parts: Parts, cs: boolean): boolean {
  const name = member.alias ? [member.alias] : member.parts;
  return (
    !!name &&
    parts.length <= name.length &&
    parts.every((part, i) => schemaKey(part, cs) === schemaKey(name[name.length - parts.length + i], cs))
  );
}

/** A change can also name the physical object of a single aliased occurrence. */
export function targetMember(scope: Query, parts: Parts, cs: boolean, catalog?: SqlCatalog): Member | null | undefined {
  const visible = scope.members.filter((m) => matches(m, parts, cs));
  const exposed = visible.filter((m) => m.alias);
  if (exposed.length) return exposed.length === 1 ? exposed[0] : null;
  if (visible.length) return visible.length === 1 ? visible[0] : null;
  const id = catalog?.object(parts, true);
  const physical = scope.members.filter(
    (m) =>
      m.parts &&
      !m.query &&
      (id ? catalog?.object(m.parts, true) === id : m.parts.length === parts.length && matches({ parts: m.parts }, parts, cs)),
  );
  return physical.length > 1 ? null : physical[0];
}

/** Index once per writable scope. Its successive APPLYs can see different prefixes. */
function bindings(cs: boolean, catalog?: SqlCatalog) {
  const aliases = new Map<Query, Map<string, number[]>>();
  const fields = new Map<Query, Map<string, number[]>>();
  function index(query: Query, qualified: boolean) {
    const indexes = qualified ? aliases : fields;
    const cached = indexes.get(query);
    if (cached) return cached;
    const entries = new Map<string, number[]>();
    query.members.forEach((m, i) => {
      const add = (key: string) => {
        if (!entries.has(key)) entries.set(key, []);
        entries.get(key)!.push(i);
      };
      if (qualified) {
        const alias = m.alias ?? m.parts?.at(-1);
        if (alias) add(schemaKey(alias, cs));
        return;
      }
      if (m.parts) add('table');
      const names = columns(m, catalog);
      if (names) for (const name of names) if (name) add('c' + schemaKey(name, cs));
      const star = !m.query?.columns && m.query?.outputs?.some((o) => o.star);
      if (!m.query?.readOnly && (star || (!query.readOnly && !names && m.width === undefined))) add('?');
    });
    indexes.set(query, entries);
    return entries;
  }
  return (query: Query, ref: Parts) => {
    const qualifier = ref.slice(0, -1),
      qualified = qualifier.length > 0;
    const key = qualified ? schemaKey(qualifier.at(-1)!, cs) : 'c' + schemaKey(ref.at(-1)!, cs);
    const id = qualifier.length > 1 && catalog?.object(qualifier);
    const fallback: Member[] = [];
    let range = { from: 0, to: query.members.length };
    for (;;) {
      const group = query.members,
        entries = index(query, qualified);
      const get = (name: string) => (entries.get(name) ?? []).filter((i) => i >= range.from && i < range.to).map((i) => group[i]);
      const direct = get(key);
      const hits = qualified
        ? direct.filter((m) => matches(m, qualifier, cs) || (id && m.parts && !m.alias && catalog?.object(m.parts) === id))
        : direct.length
          ? direct
          : get('?');
      if (hits.length) return hits.length === 1 ? hits[0] : undefined;
      const others = qualified ? direct.filter((m) => m.query && qualifier.length === 2) : get('table');
      for (const member of others) fallback.push(member);
      while (query.outer && !query.lateral) query = query.outer;
      if (!query.outer || !query.lateral) break;
      range = query.lateral;
      query = query.outer;
    }
    return fallback.length === 1 ? fallback[0] : undefined;
  };
}

function columns(m: Member, catalog?: SqlCatalog, hide = false) {
  return (
    m.columns ??
    m.query?.columns ??
    (m.parts
      ? catalog
          ?.columns(m.parts)
          ?.filter((c) => !hide || !c.hidden)
          .map((c) => c.name)
      : m.query?.outputs?.map((o) => o.name ?? o.ref?.at(-1)))
  );
}

/** SQLGlot disambiguation restricted to the requested name behind a star. */
function supplier(members: Member[], key: string, cs: boolean, catalog?: SqlCatalog, hide = false) {
  const unknown: Member[] = [],
    known: Member[] = [];
  for (const m of members) {
    const fields = columns(m, catalog, hide);
    if (fields?.some((name) => name && schemaKey(name, cs) === key)) known.push(m);
    else if (!fields || (!m.query?.columns && m.query?.outputs?.some((o) => o.star))) unknown.push(m);
  }
  const eligible = known.length ? known : unknown;
  if (eligible.length === 1) return eligible[0];
}

type Slot = { member?: Member; ref?: Parts; width?: number; sparse?: boolean };

/** A positional alias can lie before or after unknown stars. Never expand their fields. */
function position(slots: Slot[], index: number, total?: number) {
  // The only implicit ordinal is the first field of INSERT without a column list.
  if (total === undefined) return { slot: slots[0], field: 0 };
  const exact = slots.reduce((n, s) => n + (s.width ?? NaN), 0);
  if (exact !== total) for (const slot of slots) if (slot.sparse) slot.width = undefined;
  const known = slots.reduce((n, slot) => n + (slot.width ?? 0), 0);
  const gaps = slots.filter((slot) => slot.width === undefined);
  if (known + gaps.length > total || (!gaps.length && known !== total)) return;
  if (gaps.length === 1) gaps[0].width = total - known;
  let offset = 0;
  for (const slot of slots) {
    if (slot.width === undefined) break;
    if (index < offset + slot.width) return { slot, field: index - offset };
    offset += slot.width;
  }
  let end = total;
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    if (slot.width === undefined) break;
    end -= slot.width;
    if (index >= end) return { slot, field: index - end };
  }
}

/** A sparse column set can shorten a star. A missing width is not a zero width. */
function starSlot(member: Member | undefined, catalog?: SqlCatalog, hide = false): Slot {
  if (!member || member.width === null) return { member };
  const width = member.width ?? member.columns?.length ?? member.query?.columns?.length;
  if (width !== undefined) return { member, width };
  const outputs = member.query?.outputs;
  if (outputs) return { member, width: outputs.some((o) => o.star) ? undefined : outputs.length };
  const fields = member.parts && catalog?.columns(member.parts);
  return {
    member,
    width: hide ? fields?.filter((c) => !c.hidden).length : fields?.length,
    sparse: fields?.some((c) => /^xml$/i.test(c.type)),
  };
}

/** Follow only the requested output. A computed field supplies no writable object. */
function writtenField(
  owner: ReturnType<typeof bindings>,
  query: Query,
  field: string | number,
  total: number | undefined,
  cs: boolean,
  catalog?: SqlCatalog,
  hide = false,
) {
  const key = typeof field === 'string' ? schemaKey(field, cs) : undefined;
  if (query.columns && key !== undefined) {
    field = query.columns.findIndex((name) => name && schemaKey(name, cs) === key);
    if (field < 0) return;
  }
  const slots: Slot[] = [],
    stars: Member[] = [];
  for (const { name, ref, star } of query.outputs ?? []) {
    if (!star) {
      if (typeof field === 'number') slots.push({ ref, width: 1 });
      else if (schemaKey(name ?? '', cs) === key) {
        if (ref) return { member: owner(query, ref), field: ref.at(-1)! };
        return;
      }
    } else {
      const members = ref ? [owner(query, ref)] : query.members;
      for (const member of members) {
        if (typeof field === 'number') slots.push(starSlot(member, catalog, hide));
        else if (member) stars.push(member);
      }
    }
  }
  if (typeof field === 'string') return { member: supplier(stars, key!, cs, catalog, hide), field };
  const at = position(slots, field, query.columns?.length ?? total);
  if (!at?.slot) return;
  const { ref, member, width } = at.slot;
  if (ref) return { member: owner(query, ref), field: ref.at(-1)! };
  return { member, field: at.field, width };
}

/** A DELETE needs one table. MERGE DELETE and variable-only UPDATE use the first. */
function tableTarget(query: Query, only: boolean, catalog?: SqlCatalog): Parts | undefined {
  const stack: { member: Member; endpoint?: Parts }[] = [{ member: { query } }];
  const seen = new Set<Query>();
  let found: Parts | undefined;
  while (stack.length) {
    const { member, endpoint } = stack.pop()!;
    const parts = member.parts;
    const source = member.query ?? (parts && catalog?.query(parts));
    if (source) {
      if (source.readOnly || source.union) continue;
      if (seen.has(source)) return;
      seen.add(source);
      for (let i = source.members.length - 1; i >= 0; i--) {
        stack.push({ member: source.members[i], endpoint: endpoint ?? parts });
      }
    } else if (parts) {
      if (only && member.rowset && !endpoint) continue;
      if (found) return;
      found = endpoint ?? parts;
      if (!only) return found;
    }
  }
  return found;
}

/** Named views and functions remain endpoints. Only cross a query for an indirect write. */
export function baseTarget(
  member: Member,
  column: string | undefined,
  cs: boolean,
  catalog?: SqlCatalog,
  verb?: string,
): Parts | undefined {
  if (!member.query) return member.parts;
  if (member.query.values) return;
  if (!column && verb && verb !== 'INSERT') return tableTarget(member.query, verb === 'DELETE', catalog);
  const seen = new Set<Query>();
  let field: string | number = column ?? 0;
  let width: number | undefined;
  const owner = bindings(cs, catalog);
  let blocked = false;
  while (member.query) {
    const query = member.query;
    if (seen.has(query) || query.union) return;
    seen.add(query);
    const next = writtenField(owner, query, field, width, cs, catalog, verb === 'INSERT');
    if (!next?.member) return;
    blocked = (blocked || !!query.readOnly) && query.members.includes(next.member);
    if (blocked && !next.member.query) return;
    member = next.member;
    field = next.field;
    width = next.width;
  }
  return member.parts;
}
