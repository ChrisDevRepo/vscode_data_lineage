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

/** The input the prefix names, in this query or around it; null when the prefix fits several. */
function inputOf(query: Query, prefix: Parts, cs: boolean, catalog?: SqlCatalog): Member | null | undefined {
  const id = prefix.length > 1 ? catalog?.object(prefix) : undefined;
  for (let at: Query | undefined = query; at; at = at.outer) {
    const named = at.members.filter((m) => matches(m, prefix, cs) || (id && m.parts && !m.alias && catalog?.object(m.parts) === id));
    if (named.length) return named.length === 1 ? named[0] : null;
  }
}

/**
 * The tables a change of a CTE or subquery can mean. The prefix of the written column names its
 * table. Without one, every table in reach stays possible. No catalog column is consulted.
 */
export function writeTargets(
  start: Member,
  written: string | undefined,
  cs: boolean,
  catalog?: SqlCatalog,
  first = false,
): Parts[] {
  const found = new Map<string, Parts>();
  const seen = new Set<Query>();
  const outerSeen = new Set<Query>();
  const open: { member: Member; column?: string; first?: boolean; blocked?: boolean }[] = [
    { member: start, column: written, first },
  ];
  for (let next = open.pop(); next; next = open.pop()) {
    const { member, column } = next;
    const { query } = member;
    if (!query) {
      if (member.parts) found.set(member.parts.map((part) => schemaKey(part, cs)).join('.'), member.parts);
      continue;
    }
    if (seen.has(query) || query.values || query.union) continue;
    seen.add(query);
    const same = (name?: string): boolean => !!name && !!column && schemaKey(name, cs) === schemaKey(column, cs);
    const { columns, outputs = [], members } = query;
    const closed = next.blocked || query.readOnly;
    const at = !column && next.first ? 0 : columns ? columns.findIndex(same) : outputs.findIndex((o) => !o.star && same(o.name));
    const stars = outputs.filter((o) => o.star);
    // A star before a listed column hides which output the list names.
    const output = columns && outputs.slice(0, at + 1).some((o) => o.star) ? undefined : outputs[at];
    const star = (column || next.first) && stars.length === 1 && (!columns || outputs.length === 1) ? stars[0] : undefined;
    if (output && !output.ref && !output.star) continue;
    if (column && !output && !stars.length && outputs.length) continue;
    const ref = (output ?? star)?.ref;
    const inner = output && !output.star ? output.ref?.at(-1) : columns ? undefined : column;
    const named = ref && ref.length > 1 ? inputOf(query, ref.slice(0, -1), cs, catalog) : undefined;
    if (ref && ref.length > 1 && named === undefined) continue;
    if (named) {
      const blocked = !!closed && members.includes(named);
      if (!(blocked && !named.query)) open.push({ member: named, column: inner, first: !inner && next.first, blocked });
      continue;
    }
    // The result of a set or a grouping takes no change to its own tables.
    if (closed && members.length) continue;
    if (!closed) {
      for (let i = members.length - 1; i >= 0; i--) {
        open.push({ member: members[i], column: members.length === 1 ? inner : undefined, first: members.length === 1 && next.first });
      }
    }
    // A column without prefix or an outer-prefixed projection behind APPLY can reach outer tables.
    if (
      query.lateral &&
      query.outer &&
      !outerSeen.has(query.outer) &&
      ((column ? !stars.length : !members.length) ||
        (column ? stars : outputs).some((o) => o.ref && o.ref.length > 1 && !members.some((m) => matches(m, o.ref!.slice(0, -1), cs))))
    ) {
      for (let q = query; q.lateral && q.outer && !outerSeen.has(q.outer); q = q.outer) {
        outerSeen.add(q.outer);
        for (let i = q.outer.members.length - 1; i >= 0; i--) open.push({ member: q.outer.members[i] });
      }
    }
  }
  return [...found.values()];
}
