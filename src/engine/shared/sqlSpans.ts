/** Mask value of a character outside any comment, including string literals and quoted names. */
export const SQL_CODE = 0;
/** Mask value of a character inside a `/* … *\/` block comment, delimiters included. */
export const SQL_BLOCK_COMMENT = 1;
/** Mask value of a character inside a `--` line comment, up to but excluding the line break. */
export const SQL_LINE_COMMENT = 2;
/** Mask value of a character inside a `'…'`, `"…"` or `[…]` span, delimiters included. */
const SQL_LITERAL = 3;

/** Visit comments and quoted spans in order. A quote hides delimiters, and block comments nest. */
function scanSpans(sql: string, visit: (kind: number, from: number, to: number) => void): void {
  const opening = /--[^\r\n]*|\/\*|['"[]/g;
  const boundary = /\/\*|\*\//g;
  for (let match = opening.exec(sql); match; match = opening.exec(sql)) {
    const [token] = match;
    let kind = SQL_LINE_COMMENT;
    if (token === '/*') {
      kind = SQL_BLOCK_COMMENT;
      boundary.lastIndex = opening.lastIndex;
      let depth = 1;
      while (depth) {
        const pair = boundary.exec(sql);
        if (!pair) break;
        depth += pair[0] === '/*' ? 1 : -1;
      }
      opening.lastIndex = depth ? sql.length : boundary.lastIndex;
    } else if (token.length === 1) {
      kind = SQL_LITERAL;
      const end = quotedEnd(sql, opening.lastIndex, token === '[' ? ']' : token);
      opening.lastIndex = end < 0 ? sql.length : end + 1;
    }
    visit(kind, match.index, opening.lastIndex);
  }
}

/** DDL search and query checks need one classification per UTF-16 code unit. */
export function sqlCommentMask(sql: string, options?: { readonly markLiterals?: boolean }): Uint8Array {
  const mask = new Uint8Array(sql.length);
  scanSpans(sql, (kind, from, to) => {
    if (kind !== SQL_LITERAL || options?.markLiterals) mask.fill(kind, from, to);
  });
  return mask;
}

/** Preserve offsets and line breaks while separating the tokens on either side of a comment. */
export function uncommented(sql: string): string {
  if (!sql.includes('--') && !sql.includes('/*')) return sql;
  let start = 0, text = '';
  scanSpans(sql, (kind, from, to) => {
    if (kind === SQL_LITERAL) return;
    text += sql.slice(start, from) + sql.slice(from, to).replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
    start = to;
  });
  return text + sql.slice(start);
}

/**
 * A SQL expression on one line with its comments left out: joined behind a `--` comment, the rest
 * of the expression would read as part of it. A line break inside a string or a quoted name is
 * part of its value and shows as `⏎`.
 */
export function joinSqlLines(sql: string): string {
  const mask = sqlCommentMask(sql, { markLiterals: true });
  return sql.split('').map((ch, i) => (mask[i] === SQL_CODE ? ch
    : mask[i] === SQL_LITERAL ? ch.replace('\r', '').replace('\n', '⏎') : mask[i] === mask[i - 1] ? '' : ' '))
    .join('').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** SQLGlot _extract_string, restricted to T-SQL doubled delimiters. */
export function quotedEnd(sql: string, from: number, closer: string): number {
  for (;;) {
    const end = sql.indexOf(closer, from);
    if (end < 0 || sql[end + 1] !== closer) return end;
    from = end + 2;
  }
}
