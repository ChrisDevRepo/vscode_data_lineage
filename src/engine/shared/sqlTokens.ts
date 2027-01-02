/** SQLGlot tokenizer_core.py and ScriptDom Identifier.cs (MIT, THIRD_PARTY_NOTICES.md). */
import { stripBrackets } from '../../utils/sql';
import { quotedEnd } from './sqlSpans';
import { KEYWORDS_RE } from './sqlRegex';

/** Unquoted variables must remain distinct from objects such as `[@orders]`. */
export const VARIABLE = '\0';

export interface SqlToken {
  kind: 'word' | 'name' | 'string' | 'number' | 'mark' | 'open';
  key: string;
  parts: readonly string[];
  text: string;
  period?: boolean;
  member?: boolean;
}

/** FROM.T starts a table list. In FROM apply.T the same dot qualifies a schema. */
function qualifies(tokens: SqlToken[], previous: SqlToken): boolean {
  const before = tokens.at(-2);
  if (previous.key === 'LOG' && before?.key === 'WITH') return false;
  if (previous.key === 'USING' && before?.parts.length) return KEYWORDS_RE.test(before.key);
  return !previous.key || !KEYWORDS_RE.test(previous.text);
}

/** ScriptDom qualifiedJoin, unqualifiedJoin and joinHint. Only a typed JOIN takes a hint. */
function joinPrefix(tokens: SqlToken[], key: string): number {
  const at = (n: number) => tokens.at(-n)?.key ?? '';
  const prev = at(1);
  if (key === 'APPLY') return Number(prev === 'CROSS' || prev === 'OUTER');
  if (prev === 'CROSS') return 1;
  let n = 1;
  if (/^(HASH|LOOP|MERGE)$/.test(prev)) n += at(2) === 'LOCAL' ? 2 : 1;
  else if (/^(REMOTE|REDUCE|REPLICATE|REDISTRIBUTE)$/.test(prev)) n++;
  else if (prev === ')' && at(4) === 'REDISTRIBUTE' && at(3) === '(' && /^\d+$/.test(tokens.at(-2)!.text)) n += 4;
  if (at(n) === 'INNER') return n;
  if (at(n) === 'OUTER') n++;
  return /^(LEFT|RIGHT|FULL)$/.test(at(n)) ? n : 0;
}

/** SQL Server ignores trailing directional controls, retaining word joiners before them. */
const TRAILING_FORMAT = /(?<!\p{Cf})\p{Cf}+$/u;

/** SQLGlot _scan, _scan_number and _scan_var with only T-SQL token classes. */
function scan(sql: string, rule: boolean): SqlToken[] {
  const tokens: SqlToken[] = [];
  const atom =
    /([\s\u0000-\u001f\u0085\u200b]+)|([nN]?'|"|\[)|(0[xX][\da-fA-F]*|\p{Sc} *[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d*)?)|(\$\([\w.-]+\)|[\p{L}\p{Nl}\p{Pc}@$#](?:(?!\u200b)[\p{L}\p{Nl}\p{Nd}\p{M}\p{Cf}\p{Pc}@$#])*)|./gsu;
  let dots = 0,
    firstDot = 0,
    start = 0,
    parts: string[] = [];
  for (let match = atom.exec(sql); match; match = atom.exec(sql)) {
    const [raw, space, quote, number, word] = match;
    if (space) continue;
    if (raw === '.') {
      if (rule && /\s/.test(sql[atom.lastIndex])) continue;
      if (!dots) firstDot = match.index;
      dots++;
      continue;
    }
    let text = raw,
      kind: SqlToken['kind'] = number ? 'number' : word ? 'word' : 'mark';
    if (quote) {
      const end = quote === '[' ? ']' : quote.at(-1)!;
      const close = quotedEnd(sql, atom.lastIndex, end);
      if (close < 0) {
        tokens.push({ kind: 'open', key: '', text: '', parts: [] });
        break;
      }
      atom.lastIndex = close + 1;
      text = sql.slice(match.index, atom.lastIndex);
      kind = end === "'" ? 'string' : 'name';
    }
    const previous = tokens.at(-1);
    let key = word ? (/[\p{Cf}\u0131]/u.test(word) ? '' : word.toUpperCase()) : kind === 'mark' ? raw : '';
    // ScriptDom DecodeIdentifier with the same SQL Server blank handling as imported names.
    const part =
      kind === 'name'
        ? stripBrackets(text)
        : word
          ? key
            ? word
            : word.replace(TRAILING_FORMAT, (tail) => tail.replace(/[^\u2060\ufeff].*/u, ''))
          : dots && raw === '*'
            ? '*'
            : undefined;
    if (word?.startsWith('$') && !/^\$(?:\(|rowguid$|identity$)/i.test(word)) {
      kind = 'mark';
      dots = 0;
    }
    if (dots && part && previous?.key === '$PARTITION') {
      previous.text = sql.slice(start, atom.lastIndex);
    } else if (dots && part && previous?.parts.length && qualifies(tokens, previous)) {
      // Leading dots omit the local server/database (`.dbo.T`, `..dbo.T`), not `[]..dbo.T`.
      if (!previous.period && previous.text.startsWith('.') && parts.length + dots <= 4) {
        while (parts.length > 1 && !parts[0]) parts.shift();
      }
      for (let i = 1; i < dots; i++) parts.push('');
      parts.push(part);
      previous.kind = 'name';
      previous.key = '';
      previous.text = sql.slice(start, atom.lastIndex);
    } else {
      start = dots ? firstDot : match.index;
      const period = dots > 0 && previous?.key === ')';
      parts = [];
      for (let i = period ? 1 : 0; i < dots; i++) parts.push('');
      if (part !== undefined && kind !== 'mark') parts.push(word?.startsWith('@') ? VARIABLE : part);
      if (!dots && (key === 'JOIN' || key === 'APPLY')) {
        const n = joinPrefix(tokens, key);
        if (n) {
          if (key === 'JOIN' && previous!.key === 'CROSS') key = 'CROSS_JOIN';
          text =
            tokens
              .splice(-n)
              .map((t) => t.text)
              .join(' ') +
            ' ' +
            text;
          tokens.push({ kind: 'mark', text, key, parts: [] });
          continue;
        }
      }
      if (key === 'APPLY' || key === 'CROSS_JOIN' || key === 'ODBC_EXTRACT') key = '';
      if (key === '(' && previous?.key === 'EXTRACT' && tokens.at(-2)?.key === 'FN' && tokens.at(-3)?.key === '{')
        previous.key = 'ODBC_EXTRACT';
      if (!dots && key === 'FROM' && previous?.key === 'DISTINCT') {
        const n = tokens.at(-2)?.key === 'NOT' ? 3 : 2;
        if (tokens.at(-n)?.key === 'IS') {
          tokens.length -= n;
          tokens.push({ kind: 'mark', text: n === 3 ? 'IS NOT DISTINCT FROM' : 'IS DISTINCT FROM', key: 'no_clause', parts: [] });
          continue;
        }
      }
      if (dots) {
        text = sql.slice(start, atom.lastIndex);
        kind = 'name';
      }
      tokens.push({ text, kind, key: kind === 'name' ? '' : key, parts, ...(period && { period, member: true }) });
    }
    dots = 0;
  }
  return tokens;
}

/** Scan SQL with comments already removed. */
export function tokenizeSql(sql: string): SqlToken[] {
  return scan(sql, false);
}

/** Pair parentheses once, even in deeply nested modules. */
export function matchParens(tokens: readonly SqlToken[]): Map<number, number> {
  const pairs = new Map<number, number>(),
    stack: number[] = [];
  tokens.forEach(({ key }, i) => {
    if (key === '(') stack.push(i);
    if (key === ')' && stack.length) pairs.set(stack.pop()!, i);
  });
  return pairs;
}

/** In a rule capture, a period followed by a space ends a sentence. */
export function namesIn(text: string): string[][] {
  return scan(text, true).flatMap((token) => (token.parts.length ? [[...token.parts]] : []));
}
