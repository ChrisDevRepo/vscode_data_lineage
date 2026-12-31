/** The names of a body grouped by direction and distance, as the parser tests state them. */
import { runInNewContext } from 'vm';
import * as parser from '../../../src/engine/sqlBodyParser';
import { nodeId } from '../../../src/engine/shared/sqlIdentifier';
import type { NameUse } from '../../../src/engine/shared/sqlReader';

type Rules = parser.CompiledParseRules;

export function parseSqlBody(rules: Rules, sql: string, object?: string, cs = false) {
  const { names, unsupported, steps } = parser.parseSqlBody(rules, sql, object, cs);
  const key = (part: string) => (cs ? part : part.toLowerCase());
  const used = (...uses: NameUse[]) => names.filter(name => uses.includes(name.use));
  const once = (list: string[]) => [...new Set(list)];
  const local = (...uses: NameUse[]) => once(used(...uses)
    .filter(({ parts }) => parts.length === 2 && parts.every(Boolean)).map(({ parts }) => nodeId(parts, cs)));
  const remote = (...uses: NameUse[]) => once(used(...uses)
    .filter(({ parts }) => parts.length === 3 || parts.length === 4)
    .map(({ parts }) => parts.map(part => (/[.\[\]"]/.test(part) || !part ? `[${key(part).replaceAll(']', ']]')}]` : key(part))).join('.')));
  const changes = new Map(used('write', 'delete', 'truncate').map(({ use, parts }) => [JSON.stringify([parts, use]), { parts: [...parts], kind: use }]));
  const readOrWritten = new Set(local('read', 'write'));
  return {
    sources: local('read', 'call'), targets: local('write'), execCalls: local('exec'), mutations: [...changes.values()],
    localReads: once(used('read').filter(({ parts }) => parts.length === 1).map(({ parts }) => parts[0])),
    crossDbSources: remote('read', 'call'), crossDbTargets: remote('write'), crossDbExecCalls: remote('exec'),
    methodCalls: once(used('call').filter(name => name.parts.length === 2 && parser.readsAsTypeMethod(name)).map(({ parts }) => nodeId(parts, cs)))
      .filter(call => !readOrWritten.has(call)),
    unsupported, steps,
  };
}

export const extractExternalRefs = (rules: Rules, sql: string) => parser.parseSqlBody(rules, sql).files;

/** The result of `read`; a reader that never ends throws instead of stopping the test run. */
export function within<T>(milliseconds: number, read: () => T): T {
  return runInNewContext('read()', { read }, { timeout: milliseconds }) as T;
}
