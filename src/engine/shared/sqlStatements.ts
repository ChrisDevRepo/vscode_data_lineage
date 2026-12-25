/**
 * Where each statement of a T-SQL body starts and ends. `;` is optional, so a statement is found by
 * its first word: a reserved word, or `COPY INTO`. Such a word can also go on with the running
 * statement, as in `INSERT .. SELECT`; those cases are a closed list. Only words outside every
 * parenthesis and `CASE .. END` count.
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
}

export const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
/** Verbs of a permission statement, whose word list names no action of its own. */
export const PERMISSION = /^(GRANT|DENY|REVOKE)$/;

/** Reserved words that start a statement: no alias or name can be one without quotes. */
const START = words('ALTER BACKUP BEGIN BREAK BULK CHECKPOINT CLOSE COMMIT CONTINUE CREATE DBCC '
  + 'DEALLOCATE DECLARE DELETE DENY DROP EXEC EXECUTE FETCH GOTO GRANT IF INSERT KILL MERGE OPEN '
  + 'PRINT RAISERROR READTEXT RECONFIGURE RESTORE RETURN REVERT REVOKE ROLLBACK SAVE SELECT SET '
  + 'SETUSER SHUTDOWN TRUNCATE UPDATE UPDATETEXT USE WAITFOR WHILE WITH WRITETEXT');

/** Start words that go on behind this word, some only inside a statement with this verb. */
const GOES_ON: ReadonlyArray<readonly [word: RegExp, behind: RegExp, verb?: RegExp]> = [
  [/^SELECT$/, /^(UNION|ALL|EXCEPT|INTERSECT)$/],
  [/^(UPDATE|INSERT|DELETE)$/, /^THEN$/, /^MERGE$/],
  [/^(UPDATE|DELETE)$/, /^ON$/, /^(CREATE|ALTER)$/],
  [/^SET$/, /^(UPDATE|DELETE)$/],
  [/^INSERT$/, /^BULK$/],
  [/^BULK$/, /^INSERT$/],
  // A permission list, as in `REVOKE GRANT OPTION FOR SELECT, UPDATE`.
  [/./, /^(,|FOR)$/, PERMISSION],
  [/./, PERMISSION, PERMISSION],
];

/** A word a statement takes once before it ends: `UPDATE .. SET`, `INSERT .. SELECT`. */
const TAKES_ONCE: Readonly<Record<string, RegExp>> = {
  UPDATE: /^SET$/, INSERT: /^(SELECT|EXEC|EXECUTE)$/,
  WITH: /^(SELECT|INSERT|UPDATE|DELETE|MERGE)$/,
};

/** A module header runs up to `AS`; a function also ends it with `BEGIN` or `RETURN`. */
type Header = '' | 'module' | 'function';

export function splitStatements(tokens: readonly SqlToken[], close: ReadonlyMap<number, number>): SqlStatement[] {
  let current: SqlStatement = { from: 0, to: tokens.length, verb: '', at: 0 };
  const statements = [current];
  /** The next start word opens a statement, whatever stands before it. */
  let due = true;
  let once = false;
  let cases = 0;
  let header: Header = '';

  const key = (at: number): string => tokens[at]?.key ?? '';

  const start = (at: number, verb: string): void => {
    current.to = at;
    current = { from: at, to: tokens.length, verb, at };
    statements.push(current);
    due = once = false;
  };
  const end = (at: number): void => {
    start(at, '');
    due = true;
  };

  /** `(SELECT` can open a statement, or follow the target of INSERT. */
  const openParen = (at: number): void => {
    if (header || (!due && !(current.verb === 'INSERT' && !once)) || key(at + 1) !== 'SELECT') return;
    if (due) start(at, 'SELECT');
    else once = true;
  };

  /** Whether the start word at `at` belongs to the running statement. */
  const goesOn = (at: number, word: string): boolean => {
    const behind = key(at - 1);
    if (GOES_ON.some(([w, b, verb]) => w.test(word) && b.test(behind) && (!verb || verb.test(current.verb)))) return true;
    if (word === 'MERGE' && key(at + 1) === 'JOIN') return true;
    if (word !== 'WITH') return false;
    // Only `WITH name AS (` or `WITH name (` opens a list of common table expressions.
    const name = tokens[at + 1];
    const named = name?.kind === 'name' || (name?.kind === 'word' && !START.has(name.key));
    return !(named && (key(at + 2) === '(' || (key(at + 2) === 'AS' && key(at + 3) === '(')));
  };

  for (let at = 0; at < tokens.length; at++) {
    const { kind, key: word } = tokens[at];
    if (word === '(') {
      openParen(at);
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
    if (kind !== 'word') continue;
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
    const label = key(at + 1) === ':' && key(at + 2) !== ':' && !START.has(word);
    if (label || word === 'ELSE' || word === 'END') {
      end(at);
      continue;
    }
    if (!START.has(word) && !(word === 'COPY' && key(at + 1) === 'INTO')) continue;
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
      const kind = key(key(at + 1) === 'OR' ? at + 3 : at + 1);
      header = /^(PROC|PROCEDURE|TRIGGER|VIEW)$/.test(kind) ? 'module'
        : kind === 'FUNCTION' ? 'function' : '';
    }
  }
  return statements;
}
