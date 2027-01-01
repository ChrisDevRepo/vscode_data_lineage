import type { SqlToken } from './sqlTokens';

export interface SqlStatement {
  from: number;
  at: number;
  to: number;
  verb: string;
  into: boolean;
  plan: boolean;
}

export const START = new Set(
  `
  ADD ALTER BACKUP BEGIN BULK CLOSE COMMIT COPY CREATE DBCC DEALLOCATE DECLARE DELETE DENY DROP
  EXEC EXECUTE FETCH FROM GOTO GRANT IF INSERT MERGE OPEN PRINT RAISERROR READTEXT RECONFIGURE
  RESTORE RETURN REVOKE ROLLBACK SAVE SELECT SET SHUTDOWN TRUNCATE UPDATE UPDATETEXT USE WAITFOR
  WHILE WITH WRITETEXT
`
    .trim()
    .split(/\s+/),
);

const MODULE = new Set(['PROC', 'PROCEDURE', 'FUNCTION', 'VIEW', 'TRIGGER']);
const SET_OP = new Set(['UNION', 'EXCEPT', 'INTERSECT']);
const QUERY = new Set(['SELECT', 'FROM']);
const PERMISSION = new Set(['GRANT', 'DENY', 'REVOKE']);
const FROM_CLAUSE = new Set(['SELECT', 'UPDATE', 'DELETE', 'FETCH', 'BULK', 'COPY', 'RESTORE', 'REVOKE', 'RECEIVE', 'GET']);
const DEFINITION = new Set(['DDL', 'ALTER', 'DROP']);
const FROM_DEFINITION = new Set([
  'USER',
  'LOGIN',
  'ASSEMBLY',
  'TYPE',
  'LANGUAGE',
  'LIBRARY',
  'STOPLIST',
  'SEARCH',
  'SIGNATURE',
  'CERTIFICATE',
  'KEY',
  'DIALOG',
  'SENSITIVITY',
]);
const MODIFIER = new Set(['EXTERNAL', 'REMOTE', 'MATERIALIZED', 'FULLTEXT', 'COUNTER', 'ASYMMETRIC', 'SYMMETRIC']);
const END_VALUE = new Set(['ASC', 'DESC', 'NULL', ')']);

export function splitStatements(tokens: readonly SqlToken[], close: ReadonlyMap<number, number>): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const key = (i: number) => tokens[i]?.key ?? '';
  const after = (i: number) => (close.get(i) ?? i) + 1;
  const queue = (i: number) => key(i) === 'RECEIVE' || (key(i) === 'GET' && key(i + 1) === 'CONVERSATION' && key(i + 2) === 'GROUP');
  function afterWith(start: number): number {
    let i = start;
    do {
      const name = key(i + 1);
      i += 2;
      if (name !== 'XMLNAMESPACES' && name !== 'CHANGE_TRACKING_CONTEXT') {
        if (key(i) === '(') i = after(i);
        if (key(i++) !== 'AS') return start;
      }
      if (key(i) !== '(' || !close.has(i)) return start;
      i = after(i);
    } while (key(i) === ',');
    return i < tokens.length ? i : start;
  }
  function parenthesizedQuery(i: number): boolean {
    while (key(i) === '(' && close.has(i)) i++;
    return QUERY.has(key(i));
  }
  for (let from = 0; from < tokens.length; ) {
    if (key(from) === ';') {
      from++;
      continue;
    }
    const plan = key(from) === 'EXPLAIN';
    if (plan) from += key(from + 1) === 'WITH_RECOMMENDATIONS' ? 2 : 1;
    if (from >= tokens.length) break;
    const at = key(from) === 'WITH' ? afterWith(from) : from;
    const first = key(at);
    const second = key(at + 1);
    const kind = key(at + (second === 'OR' ? 3 : MODIFIER.has(second) ? 2 : 1));
    if ((first === 'CREATE' || (first === 'ALTER' && second !== 'MATERIALIZED')) && MODULE.has(kind)) {
      from = at + 2;
      while (from < tokens.length && key(from) !== 'BEGIN' && key(from) !== 'RETURN') {
        const prev = key(from - 1);
        if (key(from) === 'AS' && prev !== 'EXECUTE' && prev !== 'EXEC' && !prev.startsWith('@')) {
          from++;
          break;
        }
        from = after(from);
      }
      continue;
    }
    const inert =
      (first === 'CREATE' && kind !== 'TABLE') ||
      (first === 'UPDATE' && second === 'STATISTICS') ||
      (first === 'BEGIN' && second === 'DIALOG') ||
      ((first === 'ENABLE' || first === 'DISABLE') && second === 'TRIGGER');
    const verb = inert ? 'DDL' : START.has(first) || queue(at) ? first : first === '(' && parenthesizedQuery(at) ? 'SELECT' : '';
    let source = verb === 'INSERT',
      set = verb === 'UPDATE',
      offset = false,
      top = -1;
    let select = first === 'FROM',
      into = false;
    let table = FROM_CLAUSE.has(verb) || (DEFINITION.has(verb) && FROM_DEFINITION.has(kind));
    let to = after(at);
    for (; to < tokens.length && key(to) !== ';'; to = after(to)) {
      const word = key(to),
        prev = key(to - 1),
        next = key(to + 1);
      if (word === 'INTO' && QUERY.has(verb)) into = true;
      if (word === 'VALUES') source = false;
      if (word === 'OFFSET') offset = true;
      if (word === 'TOP') top = after(to + 1);
      if (word === '(' && prev !== 'TOP' && to !== top && parenthesizedQuery(to)) {
        const before = tokens[to - 1];
        if (source) source = false;
        else if (
          DEFINITION.has(verb) ||
          (verb === 'SET' && kind === 'IDENTITY_INSERT') ||
          END_VALUE.has(prev) ||
          before.kind === 'number' ||
          before.kind === 'string' ||
          prev.startsWith('@') ||
          (to - 2 > at && key(to - 2) === 'AS' && !QUERY.has(prev))
        )
          break;
      }
      if ((verb === 'BEGIN' || prev === ':') && (word === 'EXPLAIN' || queue(to))) break;
      if (!START.has(word)) continue;
      if (word === 'WITH') {
        const head = afterWith(to);
        if (head === to) continue;
        if (verb !== 'CREATE' || prev !== 'AS') break;
        to = head - 1;
        source = true;
        continue;
      }
      if (PERMISSION.has(verb) && (prev === verb || prev === ',' || prev === 'WITH' || (verb === 'REVOKE' && prev === 'FOR'))) continue;
      if (verb === 'ALTER' || verb === 'DDL') {
        if (word === 'ADD' || (second === 'FULLTEXT' && next === 'POPULATION')) continue;
        if (kind === 'TABLE' && word === 'SET' && next === '(') continue;
        if (kind === 'TABLE' && prev === 'ON' && (next === 'CASCADE' || next === 'NO' || next === 'SET')) {
          to++;
          continue;
        }
        if (
          kind === 'SECURITY' &&
          key(at + 2) === 'POLICY' &&
          (prev === 'BEFORE' ||
            prev === 'AFTER' ||
            ((word === 'DROP' || word === 'ALTER') && (next === 'BLOCK' || next === 'FILTER' || next === 'NOT')))
        )
          continue;
      }
      if (word === 'FETCH' && offset && (prev === 'ROW' || prev === 'ROWS')) continue;
      if (word === 'FROM' && prev === 'SYSTEM_TIME' && key(to - 2) === 'FOR') continue;
      if (word === 'IF' && verb === 'DROP' && next === 'EXISTS') continue;
      if ((word === 'COPY' && next !== 'INTO') || (word === 'BULK' && next !== 'INSERT')) continue;
      if ((word === 'INSERT' && prev === 'BULK') || (word === 'UPDATE' && (next === '(' || prev === 'FOR'))) continue;
      if (word === 'MERGE' && verb === 'ALTER' && next === 'RANGE') continue;
      if (verb === 'MERGE' && (prev === 'THEN' || word === 'SET')) continue;
      if (word === 'SET' && set) {
        set = false;
        continue;
      }
      if (source && (word === 'EXEC' || word === 'EXECUTE')) {
        source = false;
        continue;
      }
      if (QUERY.has(word)) {
        if (source || (verb === 'CREATE' && prev === 'AS') || SET_OP.has(key(to - (prev === 'ALL' ? 2 : 1)))) {
          source = false;
          select = word === 'FROM';
          table = !select;
          continue;
        }
        if (word === 'SELECT' && select) {
          select = false;
          continue;
        }
        if (word === 'FROM' && table) {
          table = verb === 'DELETE' && (to === at + 1 || prev === ')');
          continue;
        }
      }
      break;
    }
    statements.push({ from, at, to, verb, into, plan });
    from = to;
  }
  return statements;
}
