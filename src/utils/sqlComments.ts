import { SQL_BLOCK_COMMENT, SQL_LINE_COMMENT, sqlCommentMask } from '../engine/shared/sqlSpans';

/** Separate adjacent block comments, which share a mask value. Nested comments stay together. */
function* comments(sql: string) {
  const mask = sqlCommentMask(sql);
  for (let i = 0; i < sql.length;) {
    const start = i;
    if (mask[i] === SQL_LINE_COMMENT) {
      while (mask[i] === SQL_LINE_COMMENT) i++;
    } else if (mask[i] === SQL_BLOCK_COMMENT) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
    } else {
      i++;
      continue;
    }
    yield { start, end: i, text: sql.slice(start, i) };
  }
}

function key(text: string): string {
  const body = text.startsWith('/*') ? text.slice(2).replace(/\*\/$/, '') : text.slice(2);
  return text.slice(0, 2) + body.trim().replace(/\r\n?/g, '\n');
}

/** Monaco splits block comments into several tokens. Keep the whole marked span together. */
export function aiCommentMask(sql: string): Uint8Array {
  const mask = new Uint8Array(sql.length);
  for (const { start, end, text } of comments(sql)) {
    if (/^\s*@ai(?=\s|\*\/|$)/i.test(text.slice(2))) mask.fill(1, start, end);
  }
  return mask;
}

/** Marks only comments absent from the quoted object's DDL. SQL and its delimiters stay intact. */
export function markSqlComments(sql: string, ddl?: string): string {
  const originals = new Set(Array.from(comments(ddl ?? ''), comment => key(comment.text)));
  let out = '', cursor = 0;
  for (const { start, end, text } of comments(sql)) {
    if (originals.has(key(text)) || key(text) === '--...') continue;
    const open = text.slice(0, 2);
    const rest = text.slice(2).replace(/^(?:\s*@ai(?=\s|\*\/|$))*[ \t]*/i, '');
    const body = rest && !/^\s/.test(rest) ? ' ' + rest : rest;
    const plain = open + body;
    const original = originals.has(key(plain)) || key(plain) === '--...';
    out += sql.slice(cursor, start) + (original ? plain : open + ' @ai' + body);
    cursor = end;
  }
  return out + sql.slice(cursor);
}
