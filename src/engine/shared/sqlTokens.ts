/**
 * The tokens of a T-SQL text and the pairs of its parentheses, one pass each. A dotted name is one
 * token, so no part of it is ever taken for a keyword.
 *
 * @packageDocumentation
 */

import { stripBrackets } from '../../utils/sql';

export interface SqlToken {
  /** A `word` is one unquoted identifier, a `name` is quoted or dotted, `open` is never closed. */
  kind: 'word' | 'name' | 'string' | 'number' | 'mark' | 'open';
  /** Upper-case text of a word, or the mark itself; empty for every other kind. */
  key: string;
  /** Decoded parts of a word or name; an omitted part, as in `db..T`, is empty. */
  parts: readonly string[];
  text: string;
}

// A closing delimiter that is doubled is an escape, so it never ends the quoted text.
const QUOTED = String.raw`\[[^\]]*(?:\]\][^\]]*)*\](?!\])|"[^"]*(?:""[^"]*)*"(?!")`;
const PART = String.raw`(?:${QUOTED}|[\p{L}_@#][\p{L}\p{Nd}_@$#]*)`;
const NAME = String.raw`${PART}(?:\s*\.[\s.]*${PART})*`;
const TOKEN_RE = new RegExp([
  String.raw`(?<string>N?'[^']*(?:''[^']*)*'(?!'))`,
  String.raw`(?<unclosed>N?'[\s\S]*)`,
  `(?<name>${NAME})`,
  // An unclosed quote or bracket takes the rest of the text, as on the server.
  String.raw`(?<open>["\[][\s\S]*)`,
  String.raw`(?<number>0x[\da-f]*|\d+(?:\.\d*)?(?:e[+-]?\d+)?)`,
  // No unquoted name starts with `$`: `$action` and `$PARTITION.pf` are words of T-SQL.
  String.raw`(?<mark>\$(?:${NAME})?|\S)`,
].join('|'), 'giu');
/** A part of a dotted name; a period that another period follows stands for an omitted part. */
const PART_RE = new RegExp(String.raw`${PART}|\.(?=\s*\.)`, 'gu');

const decode = (name: string): string[] =>
  (name.match(PART_RE) ?? []).map(part => (part === '.' ? '' : stripBrackets(part)));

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
  if (mark !== undefined) return token('mark', mark, BRACES[mark] ?? mark);
  if (name === undefined) return token('open', '');
  const parts = decode(name);
  const word = parts.length === 1 && !/^["[]/.test(name);
  return token(word ? 'word' : 'name', name, word ? name.toUpperCase() : '', parts);
}

/** @param sql - A body whose comments are blanked. */
export function tokenizeSql(sql: string): SqlToken[] {
  return Array.from(sql.matchAll(TOKEN_RE), match => tokenOf(match.groups!));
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
    else if (key === ';') open.length = 0;
    else if (key === ')') {
      const from = open.pop();
      if (from !== undefined) close.set(from, at);
    }
  });
  return close;
}
