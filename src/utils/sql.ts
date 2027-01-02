/** Returns a schema comparison key; exact casing requires checked source identifier metadata. */
export function schemaKey(name: string, identifierCaseSensitive = false): string {
  // JavaScript lowers final `Σ` to `ς`, SQL Server to `σ`; SQL Server also keeps `ẞ`, `ϴ`,
  // ohm (`Ω`) and kelvin (`K`) distinct from the letters JavaScript lowers them to.
  return identifierCaseSensitive ? name : name.replace(/[^\u1E9E\u03F4\u2126\u212A]+/g, run => run.toLowerCase()).replace(/ς/g, 'σ');
}


/**
 * One delimited identifier, `[bracketed]` (`]]` escapes `]`) or `"quoted"`, or a single stray
 * delimiter left by an unbalanced name.
 */
const DELIMITED_PART = /\[(?:[^\]]|\]\])*\]|"(?:""|[^"])*"|[\[\]"]/g;

/**
 * Removes `[]` or `""` delimiters, unescaping only the enclosing form (`]]`, `""`): `[dbo].[a]]b]`
 * becomes `dbo.a]b`. Escaped `]` stays one character, so a name containing `]` round-trips. SQL
 * Server ignores trailing blanks, so those go too; a name of blanks only keeps one.
 */
export function stripBrackets(name: string): string {
  return name.replace(DELIMITED_PART, part => {
    if (part.length < 2) return '';
    const written = part.slice(1, -1);
    const inner = written.replace(/(?<! ) +$/, '') || written.slice(0, 1);
    return part.startsWith('[') ? inner.replace(/\]\]/g, ']') : inner.replace(/""/g, '"');
  });
}

/**
 * Bracket-quotes one identifier part for T-SQL, doubling every `]` so the name round-trips through
 * {@link stripBrackets}: `a]b` becomes `[a]]b]`.
 */
export function quoteIdentifier(name: string): string {
  return `[${name.replace(/\]/g, ']]')}]`;
}

/**
 * Comparison key of a SQL **column** name: delimiters stripped, then case-folded, so `[ListPrice]`
 * matches DDL `ListPrice`. Not `normalizeName`, which would read a dotted column as an object.
 *
 * @param identifierCaseSensitive - Checked catalog policy; absent/false retains CI equality.
 * @returns Delimiter-free key, preserving casing only for a checked CS catalog.
 */
export function normalizeColName(name: string, identifierCaseSensitive = false): string {
  const input = name.trim();
  const normalized = /^(?:\[(?:[^\]]|\]\])*\]|"(?:""|[^"])*")$/.test(input) ? stripBrackets(input) : input;
  return schemaKey(normalized, identifierCaseSensitive);
}

/**
 * Splits a qualified SQL name, retaining the omitted database in `server..schema.object`.
 * Dots inside bracketed or quoted identifiers are not separators. A doubled `]` does not close
 * the name.
 *
 * @example
 * ```typescript
 * splitSqlName("[schema].[obj.with.dot]") // returns ["[schema]", "[obj.with.dot]"]
 * splitSqlName("[dbo].[a]].b]") // returns ["[dbo]", "[a]].b]"]
 * ```
 */
export function splitSqlName(name: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inBracket = false;
  let inQuote = false;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (ch === '[' && !inQuote) { inBracket = true; current += ch; }
    else if (ch === ']' && inBracket) {
      if (name[i + 1] === ']') { current += ']]'; i++; continue; }
      inBracket = false; current += ch;
    }
    else if (ch === '"' && !inBracket) {
      if (inQuote && name[i + 1] === '"') { current += '""'; i++; continue; }
      inQuote = !inQuote; current += ch;
    }
    else if (ch === '.' && !inBracket && !inQuote) {
      if (current || parts.length) { parts.push(current); current = ''; }
    }
    else { current += ch; }
  }
  if (current) parts.push(current);
  return parts.length === 4 || !name.includes('..') ? parts : parts.filter(Boolean);
}

/** Escapes special characters in a string for safe interpolation into HTML. */
export function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


const SCHEMA_PLACEHOLDER = '{{SCHEMAS}}';

/**
 * Expands a `{{SCHEMAS}}` placeholder in a SQL template into a comma-separated list of Unicode
 * `N'…'` schema-name literals, so a name outside the server code page keeps its characters:
 * `IN ({{SCHEMAS}})` becomes `IN (N'dbo', N'Sales')`.
 *
 * Safe for string-literal contexts only (`IN (…)`, `= '…'`); embedded `'` is escaped to `''`. Not
 * safe as a SQL identifier: never interpolate into `[schema]`/`"schema"`; an identifier context
 * needs a dedicated helper that validates against `sys.schemas` or bracket-escapes.
 */
function sqlStringLiteral(value: string): string {
  return value.split(/([\x00-\x08\x0b\x0c\x0e-\x1f\x7f])/g)
    .filter((part, i) => part.length > 0 || i === 0)
    .map((part) => (/^[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]$/.test(part)
      ? `CHAR(${part.charCodeAt(0)})`
      : `N'${part.replace(/'/g, "''")}'`))
    .join(' + ');
}

export function expandSchemaPlaceholder(sql: string, schemas: string[]): string {
  if (!sql.includes(SCHEMA_PLACEHOLDER)) return sql;
  const list = schemas.map(sqlStringLiteral).join(', ');
  return sql.replace(/\{\{SCHEMAS\}\}/g, () => list);
}

/**
 * Validates that a SQL template holds the schema placeholder its execution phase requires (Phase 2
 * needs it for filtering); returns a warning message, or `undefined` when valid.
 */
export function validateSchemaPlaceholder(name: string, sql: string, phase: number): string | undefined {
  if (phase === 2 && !sql.includes(SCHEMA_PLACEHOLDER)) {
    return `Phase 2 query '${name}' is missing ${SCHEMA_PLACEHOLDER} placeholder — results will be unfiltered`;
  }
  return undefined;
}


/**
 * Compiles an exclusion pattern into a case-insensitive RegExp; the `%` wildcard becomes `.*`, so
 * `%tmp%` matches any string containing "tmp".
 */
export function compileExclusionPattern(pattern: string): RegExp {
  return new RegExp(pattern.replace(/%/g, '.*'), 'i');
}

/**
 * Compiles exclusion patterns into one predicate over a node's `schema.name` or `fullName`.
 *
 * @param onInvalidPattern - Called for each pattern that does not compile; that pattern is skipped.
 * @returns The predicate, or `null` when no pattern compiles.
 */
export function compileExclusionMatcher(
  patterns: readonly string[],
  onInvalidPattern?: (pattern: string, err: unknown) => void,
): ((node: { schema: string; name: string; fullName: string; externalType?: string }) => boolean) | null {
  const regexes: RegExp[] = [];
  for (const pattern of patterns) {
    try {
      regexes.push(compileExclusionPattern(pattern));
    } catch (err) {
      onInvalidPattern?.(pattern, err);
    }
  }
  if (regexes.length === 0) return null;
  return (node) => {
    // The schema of another database is no local one: a pattern for it starts behind the period.
    const name = `${node.externalType === 'db' ? `.${node.schema}` : node.schema}.${node.name}`;
    return regexes.some((r) => r.test(name) || r.test(node.fullName));
  };
}

/** Escapes a string for literal use in a regular expression or exclusion pattern (`%` wildcard). */
export function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('%', '\\x25');
}

/**
 * Normalizes a raw DDL script for display: removes blank lines, trims trailing whitespace, converts
 * tabs to two-space indentation.
 */
export function normalizeBodyScript(raw: string): string {
  return raw
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => line.trimEnd().replace(/\t/g, '  '))
    .join('\n');
}

/** Lowercase base type name without length/precision ('varchar(max)' -\> 'varchar'). */
export function extractBaseType(typeStr: string): string {
  return typeStr.replace(/\(.*$/, '').trim().toLowerCase();
}
