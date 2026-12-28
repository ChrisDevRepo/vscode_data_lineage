/**
 * The tokens of a T-SQL text and the pairs of its parentheses, one pass each. A dotted name is one
 * token, so no part of it is ever taken for a keyword.
 *
 * @packageDocumentation
 */

import { stripBrackets } from '../../utils/sql';
import { KEYWORD } from './sqlRegex';

export interface SqlToken {
  /** A `word` is one unquoted identifier, a `name` is quoted or dotted, `open` is never closed. */
  kind: 'word' | 'name' | 'string' | 'number' | 'mark' | 'open';
  /** Upper-case text of a word, the mark itself or the name of its {@link PHRASES}; else empty. */
  key: string;
  /** Decoded name parts; an omitted part (`db..T`) is empty, a variable is `VARIABLE`. */
  parts: readonly string[];
  text: string;
}

// A closing delimiter that is doubled is an escape, so it never ends the quoted text.
const QUOTED = String.raw`\[[^\]]*(?:\]\][^\]]*)*\](?!\])|"[^"]*(?:""[^"]*)*"(?!")`;
const PART = String.raw`(?:${QUOTED}|[\p{ID_Start}\p{Pc}@#][\p{ID_Continue}\u180e\u2060\ufeff@$#]*)`;
/** What SQL Server takes for a blank besides `\s`. */
const BLANK = String.raw`[\s\x01-\x1f\x85\u200b]`;
const NAME = String.raw`${PART}(?:${BLANK}*\.(?:${BLANK}|\.)*${PART})*`;
/** Fixed word groups, read as one mark. A group in capitals reads as that word. */
const PHRASES: Readonly<Record<string, string>> = {
  JOIN: '(?:INNER|(?:LEFT|RIGHT|FULL)(?: OUTER)?)(?: (?:HASH|LOOP|MERGE|REMOTE|REDUCE|REPLICATE|REDISTRIBUTE))? JOIN|(?:CROSS|OUTER) APPLY',
  bulk_insert: 'BULK INSERT',
  INSERT: 'INSERT BULK',
  TRUNCATE: 'TRUNCATE TABLE',
  update_statistics: 'UPDATE STATISTICS',
  group_by: 'GROUP BY',
  no_clause: 'IS(?: NOT)? DISTINCT FROM|MERGE RANGE(?=\\s*\\()|(?:CONSTRAINT|TRIGGER) ALL|ROWS? FETCH (?:NEXT|FIRST)(?! FROM)'
    + '|FOR (?:SYSTEM_TIME|PATH)|ON (?:UPDATE|DELETE) (?:CASCADE|NO ACTION|SET (?:NULL|DEFAULT))'
    + `|FROM SERVICE(?= ${PART} TO SERVICE)`,
};
const PHRASE = Object.entries(PHRASES).map(([key, words]) => `(?<${key}>${words.replaceAll(' ', `${BLANK}+`)})`).join('|');
const TOKEN_RE = new RegExp([
  String.raw`(?<string>N?'[^']*(?:''[^']*)*'(?!'))`,
  String.raw`(?<unclosed>N?'[\s\S]*)`,
  // The first letters only save time.
  String.raw`(?=[BCFGILMORTUW])(?:${PHRASE})(?![\p{ID_Continue}@$#])`,
  // No name starts with a reserved word: `FROM .T` is two tokens. `USING` is not reserved, so
  // `using.T` is a name until a MERGE expects its source.
  String.raw`(?<keyword>${KEYWORD})(?=${BLANK}*\.)`,
  `(?<name>${NAME})`,
  // An unclosed quote or bracket takes the rest of the text, as on the server.
  String.raw`(?<open>["\[][\s\S]*)`,
  String.raw`(?<number>0x[\da-f]*|\d+(?:\.\d*)?(?:e[+-]?\d+)?)`,
  // No unquoted name starts with `$`: `$action` and `$PARTITION.pf` are words of T-SQL.
  String.raw`(?<mark>\$(?:${NAME})?|(?!${BLANK})\S)`,
].join('|'), 'giu');
/** A part of a dotted name; a period that another period follows stands for an omitted part. */
const PART_RE = new RegExp(String.raw`${PART}|\.(?=${BLANK}*\.)`, 'gu');

// NUL cannot occur in a SQL identifier. A delimited [@] is an ordinary name.
export const VARIABLE = '\0';

const decode = (name: string): string[] =>
  name.match(PART_RE)!.map(part => (part === '.' ? '' : part.startsWith('@') ? VARIABLE : stripBrackets(part) || (part.length > 2 ? ' ' : '')));

/** A name in prose: a blank at a period ends it, as the period then ends a sentence. */
const PROSE_NAME = String.raw`${PART}(?:\.+${PART})*`;

/** Every name in a text that is no SQL, decoded, wherever it stands. */
export const namesIn = (text: string): string[][] => (text.match(new RegExp(PROSE_NAME, 'gu')) ?? []).map(decode);

/** The braces of an ODBC escape such as `{oj ..}` group like parentheses. */
const BRACES: Readonly<Record<string, string>> = { '{': '(', '}': ')' };

function tokenOf(groups: Record<string, string | undefined>): SqlToken {
  const { string, name = groups.keyword, number, mark } = groups;
  const token = (kind: SqlToken['kind'], text: string, key = '', parts: readonly string[] = []) =>
    ({ kind, text, key, parts });
  if (string !== undefined) return token('string', string);
  if (number !== undefined) return token('number', number);
  if (mark !== undefined) return token('mark', mark, BRACES[mark] ?? mark);
  if (name === undefined) {
    const phrase = Object.keys(PHRASES).find(key => groups[key] !== undefined);
    return phrase ? token('mark', groups[phrase]!, phrase) : token('open', '');
  }
  const parts = decode(name);
  const word = parts.length === 1 && !/^["[]/.test(name);
  return token(word ? 'word' : 'name', name, word && /^[a-z_]+$/i.test(name) ? name.toUpperCase() : '', parts);
}

/** @param sql - A body whose comments are blanked. */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let omitted = false;
  for (const { groups } of sql.matchAll(TOKEN_RE)) {
    const token = tokenOf(groups!);
    // No name stands before this period: `.dbo.T` omits the database, `.T` the schema too.
    // The empty schema stays, as `.T` is no CTE and no alias.
    if (token.key !== '.') tokens.push(omitted && token.parts.length === 1 ? { ...token, parts: ['', ...token.parts] } : token);
    omitted = token.key === '.';
  }
  return tokens;
}

/**
 * Closing index by opening index. An unclosed parenthesis pairs with nothing, and a `;` ends every
 * open one, so broken text never hides the statements behind it.
 */
export function matchParens(tokens: readonly SqlToken[]): Map<number, number> {
  const close = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach(({ key }, at) => {
    if (key === '(') open.push(at);
    // `OPENROWSET('provider', 'server';'user';'password', ..)` separates strings with it.
    else if (key === ';' && tokens[at - 1]?.kind === 'string' && tokens[at + 1]?.kind === 'string') return;
    else if (key === ';') open.length = 0;
    else if (key === ')') {
      const from = open.pop();
      if (from !== undefined) close.set(from, at);
    }
  });
  return close;
}
