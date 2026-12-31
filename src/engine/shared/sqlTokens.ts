/**
 * The tokens of a T-SQL text and the pairs of its parentheses, one pass each. A dotted name is one
 * token, so no part of it is ever taken for a keyword.
 *
 * @packageDocumentation
 */

import { stripBrackets } from '../../utils/sql';
import { KEYWORDS_RE } from './sqlRegex';

export interface SqlToken {
  /** A `word` is one unquoted identifier, a `name` is quoted or dotted, `open` is never closed. */
  kind: 'word' | 'name' | 'string' | 'number' | 'mark' | 'open';
  /** Upper-case text of a word, the mark itself or the name of its {@link PHRASES}; else empty. */
  key: string;
  /** Decoded name parts; an omitted part (`db..T`) is empty, a variable is `VARIABLE`. */
  parts: readonly string[];
  text: string;
  /** A period stands in front of it. */
  period?: boolean;
  /** It is a member of the value in parentheses before it: `f().p.m()`. */
  member?: boolean;
}

// A closing delimiter that is doubled is an escape, so it never ends the quoted text.
const QUOTED = String.raw`\[[^\]]*(?:\]\][^\]]*)*\](?!\])|"[^"]*(?:""[^"]*)*"(?!")`;
/** What goes on with a name; some format characters do so inside it, but not at its end. */
const TAIL = String.raw`(?:[\p{ID_Continue}\u180e\u2060\ufeff@$#]|[\u06dd\u070f\u200e\u200f\u202a-\u202e\u2061-\u2063\u206a-\u206f\ufff9-\ufffb]+(?=[\p{ID_Continue}\u2060@$#]))`;
/** `$(Archive).dbo.T`, a variable of an SQL project, is a name part too. */
const PART = String.raw`(?:${QUOTED}|\$\([\w-]+\)|[\p{ID_Start}\p{Pc}@#]${TAIL}*)`;
/** What SQL Server takes for a blank besides `\s`. */
const BLANK = String.raw`[\s\x01-\x1f\x85\u200b]`;
// `a.$rowguid` and `a.$identity` name a column.
const NAME = String.raw`${PART}(?:${BLANK}*\.(?:${BLANK}|\.)*(?:\$(?:rowguid|identity)(?![\p{ID_Continue}$#])|${PART}))*`;
/** Fixed word groups, read as one mark. A group in capitals reads as that word. */
const PHRASES: Readonly<Record<string, string>> = {
  JOIN: '(?:INNER|(?:LEFT|RIGHT|FULL)(?: OUTER)?)(?: (?:HASH|LOOP|MERGE|REMOTE|REDUCE|REPLICATE|REDISTRIBUTE(?:\\s*\\(\\s*\\d+\\s*\\))?))? JOIN|(?:CROSS|OUTER) APPLY|CROSS JOIN',
  bulk_insert: 'BULK INSERT',
  INSERT: 'INSERT BULK',
  TRUNCATE: 'TRUNCATE TABLE',
  RECEIVE: 'GET CONVERSATION GROUP',
  ALTER: '(?:ENABLE|DISABLE) TRIGGER',
  update_statistics: 'UPDATE STATISTICS',
  set_identity_insert: 'SET IDENTITY_INSERT',
  group_by: 'GROUP BY',
  UNION: 'UNION ALL',
  FOR: 'FOR UPDATE',
  no_clause: 'IS(?: NOT)? DISTINCT FROM|MERGE RANGE(?=\\s*\\()|ROWS? FETCH (?:NEXT|FIRST)(?! FROM)'
    + '|FOR (?:SYSTEM_TIME(?: FROM)?|PATH)|ON (?:UPDATE|DELETE) (?:CASCADE|NO ACTION|SET (?:NULL|DEFAULT))'
    + `|FROM SERVICE(?= ${PART} TO SERVICE)`,
};
const PHRASE = Object.entries(PHRASES).map(([key, words]) => `(?<${key}>${words.replaceAll(' ', `${BLANK}+`)})`).join('|');
const STRING_RE = /(?<string>N?'[^']*(?:''[^']*)*'(?!'))|(?<unclosed>N?'[\s\S]*)/iy;
const PHRASE_RE = new RegExp(`(?:${PHRASE})(?!${TAIL})`, 'iuy');
const NAME_RE = new RegExp(`(?<name>${NAME})|(?<open>["\\[][\\s\\S]*)`, 'iuy');
// `$1` is an amount of money, which has no exponent.
const NUMBER_RE = /(?<number>\$\d+(?:\.\d*)?|0x[\da-f]*|\d+(?:\.\d*)?(?:e[+-]?\d*)?)/iy;
const MARK_RE = new RegExp(`(?<mark>\\$(?:${NAME})?|\\{${BLANK}*fn(?!${TAIL})|[\\s\\S])`, 'iuy');
const BLANK_RE = new RegExp(`${BLANK}+`, 'uy');
const IS_NAME = /[\p{ID_Start}\p{Pc}@#"\[]|\$(?=\([\w-]+\))/uy;
// A bare word that cannot begin a phrase skips the phrase alternatives.
const PHRASE_FIRST = /^[BCDEFGILMORSTUW]/iu;
const BARE = new RegExp(`[A-Za-z_]+(?!${TAIL})`, 'uy');
const DOTTED = new RegExp(`${BLANK}*\\.`, 'uy');

/** A part of a dotted name; a period that another period follows stands for an omitted part. */
const PART_RE = new RegExp(String.raw`\$?${PART}|\.(?=${BLANK}*\.)`, 'gu');

// NUL cannot occur in a SQL identifier. A delimited [@] is an ordinary name.
export const VARIABLE = '\0';

const decode = (name: string): string[] =>
  name.match(PART_RE)!.map(part => (part === '.' ? '' : part.startsWith('@') ? VARIABLE : stripBrackets(part)));

/** A name in prose: a blank at a period ends it, as the period then ends a sentence. */
const PROSE_NAME = String.raw`${PART}(?:\.+${PART})*`;

/** Every name in a text that is no SQL, decoded, wherever it stands. */
export const namesIn = (text: string): string[][] => (text.match(new RegExp(PROSE_NAME, 'gu')) ?? []).map(decode);

/** The braces of an ODBC escape such as `{oj ..}` group like parentheses. */
const BRACES: Readonly<Record<string, string>> = { '{': '(', '}': ')' };

function tokenOf(groups: Record<string, string | undefined>): SqlToken {
  const { string, name, number, mark } = groups;
  const token = (kind: SqlToken['kind'], text: string, key = '', parts: readonly string[] = []) =>
    ({ kind, text, key, parts });
  if (string !== undefined) return token('string', string);
  if (number !== undefined) return token('number', number);
  if (mark !== undefined) return token('mark', mark, BRACES[mark[0]] ?? mark);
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
  for (let at = 0; at < sql.length;) {
    const read = (pattern: RegExp) => {
      pattern.lastIndex = at;
      return pattern.exec(sql);
    };
    if (read(BLANK_RE)) {
      at = BLANK_RE.lastIndex;
      continue;
    }
    const ch = sql[at];
    let token: SqlToken;
    if (ch === "'" || ((ch === 'N' || ch === 'n') && sql[at + 1] === "'")) {
      token = tokenOf(read(STRING_RE)!.groups!);
      at = STRING_RE.lastIndex;
    } else if (read(IS_NAME)) {
      const bare = read(BARE)?.[0], word = bare?.toUpperCase();
      const phrase = PHRASE_FIRST.test(ch) && read(PHRASE_RE);
      DOTTED.lastIndex = BARE.lastIndex;
      if (phrase) {
        token = tokenOf(phrase.groups!);
        at = PHRASE_RE.lastIndex;
      } else if (word && bare && (!DOTTED.test(sql) || KEYWORDS_RE.test(bare))) {
        token = { kind: 'word', text: bare, key: word, parts: [bare] };
        at = BARE.lastIndex;
      } else {
        token = tokenOf(read(NAME_RE)!.groups!);
        at = NAME_RE.lastIndex;
      }
    } else {
      const pattern = /^\$?\d/.test(sql.slice(at, at + 2)) ? NUMBER_RE : MARK_RE;
      token = tokenOf(read(pattern)!.groups!);
      at = pattern.lastIndex;
    }
    // No name stands before this period: `.dbo.T` omits the database, `.T` the schema too.
    // The empty schema stays, as `.T` is no CTE and no alias.
    if (token.key !== '.') tokens.push(omitted ? { ...token, period: true, member: tokens.at(-1)?.key === ')', parts: token.parts.length === 1 ? ['', ...token.parts] : token.parts } : token);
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
