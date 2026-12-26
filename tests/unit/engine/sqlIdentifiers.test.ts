/**
 * Identifier-normalization tests for `src/utils/sql.ts`: the delimiter strip and the qualified-name
 * split must agree with T-SQL, where `]]` inside a bracketed name is one literal `]`.
 */
import { describe, expect, it } from 'vitest';
import { splitSqlName, stripBrackets } from '../../../src/utils/sql';

describe('stripBrackets', () => {
  it.each([
    ['unwraps a plain bracketed identifier', '[a]', 'a'],
    ['unescapes a doubled bracket to the single literal character', '[a]]b]', 'a]b'],
    ['leaves doubled quotes inside brackets', '[a""b]', 'a""b'],
    ['unwraps every part of a qualified name', '[dbo].[Table]', 'dbo.Table'],
    ['unescapes a bracket inside a qualified name', '[dbo].[a]]b]', 'dbo.a]b'],
    ['unwraps double-quoted identifiers', '"dbo"."Table"', 'dbo.Table'],
    ['leaves undelimited text alone', 'dbo.Table', 'dbo.Table'],
    ['unescapes a doubled quote to the single literal character', '"a""b"', 'a"b'],
    ['leaves doubled brackets inside quotes', '"a]]b"', 'a]]b'],
    ['unescapes each part by its own delimiter', '[a]]b]."c""d"', 'a]b.c"d'],
    ['drops stray delimiters from an unbalanced name', 'dbo].[Table', 'dbo.Table'],
  ])('%s: %s', (_rule, raw, plain) => {
    expect(stripBrackets(raw)).toBe(plain);
  });
});

describe('splitSqlName', () => {
  it.each([
    ['keeps a doubled bracket inside the part it belongs to', '[dbo].[a]]b]', ['[dbo]', '[a]]b]']],
    ['does not split on a dot that follows an escaped bracket inside a name', '[dbo].[a]].b]', ['[dbo]', '[a]].b]']],
    ['splits a bracketed name whose part holds a dot', '[schema].[obj.with.dot]', ['[schema]', '[obj.with.dot]']],
    ['splits an undelimited three-part name', 'db.schema.obj', ['db', 'schema', 'obj']],
    ['does not close a quoted identifier at an escaped quote', '"dbo"."a""b"', ['"dbo"', '"a""b"']],
  ])('%s: %s', (_rule, raw, parts) => {
    expect(splitSqlName(raw)).toEqual(parts);
  });
});
