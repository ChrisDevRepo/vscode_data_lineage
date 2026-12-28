import { expect, it } from 'vitest';
import { tokenizeSql } from '../../../src/engine/shared/sqlTokens';

it.each(['1e', '1E+', '1e-', '1.0e3', '1.e-2'])('ends the number %s before the next clause', number => {
  expect(tokenizeSql(number + 'FROM').map(({ kind, text }) => [kind, text])).toEqual([
    ['number', number], ['word', 'FROM'],
  ]);
});

it('preserves the Unicode spelling and omitted parts of identifiers', () => {
  expect(tokenizeSql('\ufeffſELECT.T İ.T a\ufeff.T').map(({ parts }) => parts)).toEqual([
    ['ſELECT', 'T'], ['İ', 'T'], ['a\ufeff', 'T'],
  ]);
  expect(tokenizeSql('Iſ DISTINCT FROM').map(token => token.key)).toEqual(['no_clause']);
});

it.each(["N'unclosed", '[unclosed', '"unclosed'])('represents an unterminated token uniformly: %s', sql => {
  expect(tokenizeSql(sql)).toEqual([{ kind: 'open', text: '', key: '', parts: [] }]);
});
