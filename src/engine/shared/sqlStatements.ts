/**
 * Where each statement of a T-SQL body starts and ends. `;` is optional, so a statement is found by
 * its first word: a reserved word, `COPY INTO` or `RECEIVE`. Such a word can also go on with the
 * running statement, as in `INSERT .. SELECT`; those cases are a closed list. Only words outside
 * every parenthesis and `CASE .. END` count.
 *
 * @packageDocumentation
 */

import type { SqlToken } from './sqlTokens';

/** Tokens `[from, to)` of one statement and its verb, as `UPDATE` in `WITH c AS (..) UPDATE`. */
export interface SqlStatement {
  from: number;
  to: number;
  /** Upper-case; empty for the text between statements. */
  verb: string;
  /** Index of the verb. */
  at: number;
  plan?: boolean;
}

export const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
/** Verbs of a permission statement, whose word list names no action of its own. */
const PERMISSION = /^(GRANT|DENY|REVOKE)$/;

/** First words of a statement that defines, permits or keeps: no name in it is read or written. */
export const NO_DATA = words('ADD ALTER BACKUP CREATE DBCC DENY DROP FETCH GRANT RESTORE REVOKE set_identity_insert update_statistics');
/**
 * Reserved words that start a statement: no alias or name can be one without quotes. A word that
 * no name follows, such as `BREAK`, is left out, as it can change no link.
 */
export const START = new Set([...NO_DATA, ...words('BEGIN bulk_insert CLOSE COMMIT DEALLOCATE '
  + 'DECLARE DELETE EXEC EXECUTE GOTO IF INSERT MERGE OPEN PRINT RAISERROR RECONFIGURE RETURN ROLLBACK '
  + 'SAVE SELECT SET SHUTDOWN TRUNCATE UPDATE USE WAITFOR WHILE WITH')]);
/** `UNION ALL` is read as `UNION`; any other `ALL` can end a statement. */
export const SET_OPERATOR = /^(UNION|EXCEPT|INTERSECT)$/;
/** Start words that go on behind this word, some only inside a statement with this verb. */
const GOES_ON: ReadonlyArray<readonly [word: RegExp, behind: RegExp, verb?: RegExp]> = [
  [/^SELECT$/, SET_OPERATOR],
  [/^(UPDATE|INSERT|DELETE)$/, /^THEN$/, /^MERGE$/],
  [/^SET$/, /^(UPDATE|DELETE)$/],
  // A permission list, as in `REVOKE GRANT OPTION FOR SELECT, UPDATE`.
  [/./, /^(,|FOR|GRANT|DENY|REVOKE)$/, PERMISSION],
];

/** A word a statement takes once before it ends: `UPDATE .. SET`, `INSERT .. SELECT`. */
const TAKES_ONCE: Readonly<Record<string, RegExp>> = {
  UPDATE: /^SET$/, INSERT: /^SELECT$/, WITH: /^(SELECT|INSERT|UPDATE|DELETE|MERGE)$/,
};

/** A module header runs up to `AS`; a function also ends it with `BEGIN` or `RETURN`. */
type Header = '' | 'module' | 'function';

export function splitStatements(tokens: readonly SqlToken[], close: ReadonlyMap<number, number>): SqlStatement[] {
  let current: SqlStatement = { from: 0, to: tokens.length, verb: '', at: 0 };
  const statements = [current];
  /** The next start word opens a statement, whatever stands before it. */
  let due = true;
  let once = false;
  let cases = 0, topEnd = -1;
  let header: Header = '';

  const key = (at: number): string => tokens[at]?.key ?? '';

  const start = (at: number, verb: string): void => {
    current.to = at;
    // EXPLAIN is also a legal alias. Only a statement prefix suppresses changes.
    const prefix = at - (key(at - 1) === 'WITH_RECOMMENDATIONS' ? 2 : 1);
    const plan = due && key(prefix) === 'EXPLAIN' && prefix === current.from + Number(current.verb === 'BEGIN' || key(current.from) === ';');
    current = { from: at, to: tokens.length, verb, at, ...(plan && { plan }) };
    statements.push(current);
    due = once = false;
  };
  const end = (at: number): void => {
    start(at, '');
    due = true;
  };

  /** Whether the start word at `at` belongs to the running statement. */
  const goesOn = (at: number, word: string): boolean => {
    const behind = key(at - 1);
    if (GOES_ON.some(([w, b, verb]) => w.test(word) && b.test(behind) && (!verb || verb.test(current.verb)))) return true;
    if (word === 'IF' && current.verb === 'DROP') return key(at + 1) === 'EXISTS' && key(at + 2) !== '(';
    if (word !== 'WITH') return false;
    // TOP's operand is a number token (including a trailing point) or a closed expression.
    if (/^(TIES|APPROXIMATE)$/.test(key(at + 1)) &&
        (tokens[at - 1]?.kind === 'number' || behind === ')' || behind === 'PERCENT')) return true;
    // Only `WITH name AS (` or `WITH name (` opens a list of common table expressions.
    return !(key(at + 2) === '(' || (key(at + 2) === 'AS' && key(at + 3) === '('));
  };

  for (let at = 0; at < tokens.length; at++) {
    const word = key(at);
    if (word === 'TOP') topEnd = close.get(at + 1) ?? at + 1;
    if (word === '(') {
      const prev = key(at - 1);
      const main = current.verb === 'WITH' && prev === ')';
      let first = at + 1;
      // A query may stand in several pairs; looking only from the first one stays linear.
      while (prev !== '(' && key(first) === '(') first++;
      if (key(first) === 'SELECT' && topEnd < at - 1) {
        // The query belongs to a WITH, is the rows of an INSERT or starts the next statement.
        if (main) Object.assign(current, { verb: 'SELECT', at });
        else if (current.verb === 'INSERT' && !once) once = true;
        else if (!cases && (prev === ')' || /^(NULL|ASC|DESC)$/.test(prev)
          || tokens[at - 1]?.text.startsWith('@') || current.verb === 'SELECT' && key(at - 2) === 'AS'
          || tokens[at - 1]?.kind === 'number' || tokens[at - 1]?.kind === 'string')) end(at);
      }
      at = close.get(at) ?? at;
      continue;
    }
    if (word === ';') {
      end(at);
      continue;
    }
    if (header) {
      if (word === 'AS') {
        header = '';
        end(at + 1);
        continue;
      }
      if (header !== 'function' || (word !== 'BEGIN' && word !== 'RETURN')) continue;
      header = '';
      due = true;
    }
    if (word === 'CASE') {
      cases++;
      continue;
    }
    if (cases > 0) {
      if (word === 'END') cases--;
      // No statement stands inside CASE: a start word there ends a CASE that was never closed.
      if (!START.has(word) || goesOn(at, word)) continue;
      cases = 0;
    }
    // A label ends the statement before it, so it is never the alias of its last table.
    const label = tokens[at].kind === 'word' && key(at + 1) === ':' && key(at + 2) !== ':';
    if (label || word === 'ELSE' || word === 'END') {
      end(at);
      continue;
    }
    // The rows of an INSERT stand here, so a SELECT behind them is a statement of its own.
    if (word === 'VALUES' && current.verb === 'INSERT') once = true;
    if (!START.has(word) && !(word === 'COPY' && key(at + 1) === 'INTO') && !(due && word === 'RECEIVE')) continue;
    if (!due) {
      if (goesOn(at, word)) continue;
      if (!once && TAKES_ONCE[current.verb]?.test(word)) {
        if (current.verb === 'WITH') Object.assign(current, { verb: word, at });
        else once = true;
        continue;
      }
    }
    start(at, word);
    if (word === 'BEGIN') due = true;
    else if (word === 'CREATE' || word === 'ALTER') {
      const kind = key(at + (key(at + 1) === 'OR' ? 3 : word === 'CREATE' && key(at + 1) === 'MATERIALIZED' ? 2 : 1));
      header = /^(PROC|PROCEDURE|TRIGGER|VIEW)$/.test(kind) ? 'module'
        : kind === 'FUNCTION' ? 'function' : '';
    }
  }
  return statements;
}
