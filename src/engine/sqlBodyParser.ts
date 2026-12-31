/**
 * T-SQL dependency extraction. The statement reader (`shared/sqlReader.ts`) finds what a body
 * reads, writes and calls; a user's YAML rules add to it, or stand for it on the objects they name.
 *
 * @packageDocumentation
 */

import * as z from 'zod';
import { isLineageName, readSql, type Query, type SqlCatalog, type SqlName } from './shared/sqlReader';
import { namesIn } from './shared/sqlTokens';
import { isTypeMethod } from './shared/sqlMetadata';
import { SQL_BLOCK_COMMENT, SQL_LINE_COMMENT, sqlCommentMask } from './shared/sqlSpans';
import type { ExternalRef } from './types';

/** A name of a body, from the parser or from a rule of the user. */
export type BodyName = SqlName & { rule?: ParseRule };

/**
 * A call named like a method of a type, such as `.value()`, which `t.value()` reads like.
 * `column.WRITE(..)` is the large-value clause of UPDATE; in three parts `Write` is a function.
 */
export const readsAsTypeMethod = ({ use, parts }: SqlName): boolean => {
  const method = parts.at(-1)!;
  return use === 'call' && (isTypeMethod(method, true) || (parts.length === 2 && /^(write|filepath|filename)$/i.test(method)));
};

/** What one SQL body uses. */
export interface ParsedBody {
  /** Every name with its use, in the order of the text; the model builder looks each one up. */
  names: BodyName[];
  /** The rules of the user that hold for the object. */
  rules: CompiledParseRules;
  /** A rule of the user stands for the parser and for what the database reports. */
  replaced: boolean;
  /** Names that hold no data, such as `ALTER TABLE T` or a sequence of another database. */
  defined: (readonly string[])[];
  /** Names without schema of the tables the body creates itself. */
  created: string[];
  /** The files and URLs it reads or loads, one entry per path. */
  files: ExternalRef[];
  /**
   * Body constructs that can leave links incomplete (cursor) or missing (dynamic SQL is not read);
   * the references around them still count.
   */
  unsupported: string[];
  /** The work of the statement reader on the body and its strings, see `SqlReading.steps`. */
  steps: number;
}

/**
 * `\p{..}` or `\P{..}` whose own backslash is not escaped: a property only with the flag `u`, which
 * rejects escapes such as `\-`; so only an expression that holds one gets it.
 */
const UNICODE_PROPERTY = /(?<!\\)(?:\\\\)*\\[pP]\{/;

const regex = (flags: string) => z.string().min(1).transform((pattern, ctx) => {
  try {
    return new RegExp(pattern, UNICODE_PROPERTY.test(pattern) ? `${flags}u` : flags);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: `invalid regular expression, ${String(error).split(': ').at(-1)}` });
    return z.NEVER;
  }
});

/** An `objects` entry anchored to the whole name, one expression per case policy of a database. */
const objectName = regex('').transform(({ source, flags }) => ({
  caseSensitive: new RegExp(`^(?:${source})$`, flags),
  caseInsensitive: new RegExp(`^(?:${source})$`, `${flags}i`),
}));

/** One rule of a user's rule file; `docs/PARSE_RULES.md` describes each field. */
const ParseRuleSchema = z.strictObject({
  name: z.string().min(1),
  replace: z.boolean().default(false),
  verify: z.boolean().default(true),
  objects: z.array(objectName).min(1),
  source: regex('gi').optional(),
  target: regex('gi').optional(),
}).refine(rule => rule.source ?? rule.target, "'source' or 'target' is missing");

type ParseRule = z.infer<typeof ParseRuleSchema>;

/** Validated parse rules; the host passes one list to each parse. */
export type CompiledParseRules = readonly ParseRule[];

/** A rule file as YAML gives it; {@link compileParseRules} checks each entry. */
export interface RawParseRulesConfig { rules: readonly unknown[] }

/** The valid rules of a parsed rule file, and per faulty one its name and the reason. */
export function compileParseRules(config: RawParseRulesConfig): { rules: CompiledParseRules; errors: string[] } {
  const rules: ParseRule[] = [];
  const errors: string[] = [];
  config.rules.forEach((raw, i) => {
    const { data, error } = ParseRuleSchema.safeParse(raw);
    if (data) rules.push(data);
    else errors.push(`${(raw as { name?: string } | null)?.name || `rule ${i + 1}`}: ${z.prettifyError(error).replace(/\s+/g, ' ')}`);
  });
  return { rules: Object.freeze(rules), errors };
}

/** Blanks every comment, keeping line breaks so a comment still separates the tokens around it. */
function blankComments(sql: string, mask: Uint8Array): string {
  const parts: string[] = [];
  let start = 0;
  const isBlanked = (i: number) =>
    (mask[i] === SQL_BLOCK_COMMENT || mask[i] === SQL_LINE_COMMENT) && sql[i] !== '\n' && sql[i] !== '\r';
  for (let i = 0; i < mask.length; i++) {
    if (!isBlanked(i)) continue;
    let end = i + 1;
    while (end < mask.length && isBlanked(end)) end++;
    parts.push(sql.slice(start, i), ' '.repeat(end - i));
    start = end;
    i = end - 1;
  }
  return start === 0 ? sql : parts.join('') + sql.slice(start);
}

const uncommented = (sql: string): string => blankComments(sql, sqlCommentMask(sql, { markLiterals: true }));

/** The query a view or an inline function stands for. */
export const queryOfBody = (sql: string, caseSensitive: boolean): Query | undefined => readSql(uncommented(sql), caseSensitive).query;

/** The names a rule finds; an own rule reads the raw SQL, comments and strings included. */
function* ruleNames(rule: ParseRule, sql: string): Generator<BodyName> {
  for (const [use, pattern] of [['read', rule.source], ['write', rule.target]] as const) {
    for (const match of pattern ? sql.matchAll(pattern) : []) {
      // Group 1 counts when the expression has one, else the whole match.
      const found = match.length > 1 ? match[1] ?? '' : match[0];
      for (const parts of namesIn(found)) yield { use, parts, rule };
    }
  }
}

/** Whether a rule holds for an object: `objects` names it whole, in the case of the database. */
const appliesTo = (rule: ParseRule, object: string, caseSensitive: boolean): boolean =>
  rule.objects.some(name => name[caseSensitive ? 'caseSensitive' : 'caseInsensitive'].test(object));

/**
 * Extracts what a raw T-SQL body uses: from the statement reader, from the user's rules for the
 * object, or from both.
 *
 * @param object - `schema.name` of the object the body belongs to.
 * @param identifierCaseSensitive - Checked catalog policy; absent keeps CI normalization.
 */
export function parseSqlBody(
  rules: CompiledParseRules, sql: string, object = '', identifierCaseSensitive = false, catalog?: SqlCatalog,
): ParsedBody {
  const own = rules.filter(rule => appliesTo(rule, object, identifierCaseSensitive));
  const replaced = own.some(({ replace }) => replace);
  const { names, files, defined, created, unsupported, steps } = readSql(uncommented(replaced ? '' : sql), identifierCaseSensitive, catalog);
  const byPath = new Map<string, ExternalRef>();
  for (const { url: path, kind, dataSource } of files) {
    const url = dataSource && catalog ? catalog.resolveFile(dataSource, path) : path;
    byPath.set(url, { url, kind });
  }
  return {
    names: [...names, ...own.flatMap(rule => [...ruleNames(rule, sql)])].filter(isLineageName),
    rules: own,
    files: [...byPath.values()],
    replaced,
    defined,
    created,
    unsupported: (['Cursor', 'Dynamic SQL'] as const).filter(label => unsupported.has(label)),
    steps,
  };
}
