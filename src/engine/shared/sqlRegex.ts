/**
 * SQL regex fragments and compositional builders shared by the parsing engine, kept ReDoS-safe.
 *
 * @packageDocumentation
 */

/**
 * Matches a bracketed identifier like `[schema]`. A literal `]` inside the name is written `]]`, so
 * `[a]]b]` is the single identifier `a]b`; ending the name at the first `]` truncates it and leaves
 * the rest of the statement misread.
 */
export const BRACKET_IDENT = /\[(?:[^\]]|\]\])+\]/;

/** Matches a regular SQL identifier: Unicode letters, then letters/digits or _/\@/#/$. */
const WORD_IDENT = /[\p{L}_@#][\p{L}\p{Nd}_@$#]*/u;

export const ANY_IDENT = new RegExp(`(?:${BRACKET_IDENT.source}|${WORD_IDENT.source})`, 'u');

/**
 * Reserved keywords of Transact-SQL, which never name an object, alias or CTE unless delimited.
 * Source: "Reserved Keywords (Transact-SQL)"
 * (https://learn.microsoft.com/sql/t-sql/language-elements/reserved-keywords-transact-sql), less
 * the words the SQL Server 2025 parser accepts as an undelimited alias (`DISK`, `DUMP`, `LABEL`,
 * `LOAD`, `PRECISION`, `SECURITYAUDIT`, `WITHIN`). Words that are not reserved, such as `THROW`,
 * `SOURCE` or `TARGET`, stay valid identifiers.
 */
const RESERVED_KEYWORDS = `add all alter and any as asc authorization backup begin between break browse bulk by cascade case check
  checkpoint close clustered coalesce collate column commit compute constraint contains containstable
  continue convert create cross current current_date current_time current_timestamp current_user cursor
  database dbcc deallocate declare default delete deny desc distinct distributed double drop else end
  errlvl escape except exec execute exists exit external fetch file fillfactor for foreign freetext
  freetexttable from full function goto grant group having holdlock identity identity_insert identitycol
  if in index inner insert intersect into is join key kill left like lineno merge national nocheck
  nonclustered not null nullif of off offsets on open opendatasource openquery openrowset openxml option
  or order outer over percent pivot plan primary print proc procedure public raiserror read readtext
  reconfigure references replication restore restrict return revert revoke right rollback rowcount
  rowguidcol rule save schema select semantickeyphrasetable semanticsimilaritydetailstable
  semanticsimilaritytable session_user set setuser shutdown some statistics system_user table
  tablesample textsize then to top tran transaction trigger truncate try_convert tsequal union unique
  unpivot update updatetext use user values varying view waitfor when where while with writetext`.split(/\s+/);

/** Any reserved keyword, to build a pattern with. */
export const KEYWORD = `(?:${RESERVED_KEYWORDS.join('|')})`;

/** Matches a whole regular identifier that is a reserved keyword; a delimited one never matches. */
export const KEYWORDS_RE = new RegExp(`^${KEYWORD}$`, 'i');

/**
 * Leftmost-match pattern for the spans of a SQL text that hold no column name of their own,
 * identifying:
 * 1. Brackets: the `]]` escape is honoured as in {@link BRACKET_IDENT}, and an unterminated `[`
 *   consumes to the end of input once, so a run of unbalanced `[` scans in linear time.
 * 2. Double-quoted identifiers; `""` is an escaped quote.
 * 3. Single-quoted strings; `''` is an escaped quote.
 * 4. Line comments.
 */
export const PASS1_CLEANSE_RE = new RegExp(
  `\\[(?:[^\\]]|\\]\\])*(?:\\]|$)|"(?:""|[^"])*"|'(?:''|[^'])*'|--[^\\r\\n]*`, 'g'
);
