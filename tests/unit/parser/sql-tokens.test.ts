import { expect, it } from 'vitest';
import { tokenizeSql } from '../../../src/engine/shared/sqlTokens';

it.each([
  ['CROSS JOIN', 'CROSS_JOIN'], ['outer APPLY', 'APPLY'], ['CROSS APPLY', 'APPLY'],
  ['INNER JOIN', 'JOIN'], ['LEFT OUTER JOIN', 'JOIN'], ['RIGHT LOOP JOIN', 'JOIN'],
  ['FULL OUTER LOCAL MERGE JOIN', 'JOIN'], ['INNER REMOTE JOIN', 'JOIN'], ['left hash join', 'JOIN'],
  ['INNER REDUCE JOIN', 'JOIN'], ['RIGHT REPLICATE JOIN', 'JOIN'], ['FULL REDISTRIBUTE JOIN', 'JOIN'],
  ['LEFT OUTER REDISTRIBUTE(4) JOIN', 'JOIN'],
])('groups %s without absorbing either name', (words, key) => {
  const [alias, op, name] = tokenizeSql(`[left] ${words} .dbo.[apply]`);
  expect(alias.parts).toEqual(['left']);
  expect(op).toMatchObject({ key, parts: [] });
  expect(name.parts).toEqual(['dbo', 'apply']);
});

it('retains a function before JOIN, even if its name also denotes a hint', () => {
  expect(tokenizeSql('FROM REDISTRIBUTE(4) JOIN dbo.S').map(t => t.text))
    .toEqual(['FROM', 'REDISTRIBUTE', '(', '4', ')', 'JOIN', 'dbo.S']);
});

it('retains identifiers and aliases that resemble join words', () => {
  const sql = 'FROM apply.T hash JOIN dbo.U [cross] JOIN dbo.V apply JOIN dbo.W CROSS_JOIN JOIN dbo.X';
  expect(tokenizeSql(sql).map(t => t.parts)).toEqual([
    ['FROM'], ['apply', 'T'], ['hash'], ['JOIN'], ['dbo', 'U'], ['cross'], ['JOIN'],
    ['dbo', 'V'], ['apply'], ['JOIN'], ['dbo', 'W'], ['CROSS_JOIN'], ['JOIN'], ['dbo', 'X'],
  ]);
});

it('marks only EXTRACT opened by an ODBC function escape', () => {
  const sql = '{ fn extract(year FROM d) }, dbo.extract(d), fn extract(d), ODBC_EXTRACT(d)';
  expect(tokenizeSql(sql).filter(t => t.key === 'ODBC_EXTRACT').map(t => t.text)).toEqual(['extract']);
});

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

it('retains FROM during editing when DISTINCT has no projection yet', () => {
  expect(tokenizeSql('SELECT DISTINCT FROM dbo.S').map(token => token.text)).toEqual(['SELECT', 'DISTINCT', 'FROM', 'dbo.S']);
});

it('reads every format character SQL Server takes as a part of a name', () => {
  const format = '\u06dd\u070f\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2061\u2062\u2063\u206a\u206b\u206c\u206d\u206e\u206f\ufff9\ufffa\ufffb';
  for (const c of format) {
    expect(tokenizeSql(`a${c}b SELECT${c}x GROUP BY${c}x`).map(token => [token.text, token.key])).toEqual([
      [`a${c}b`, ''], [`SELECT${c}x`, ''], ['GROUP', 'GROUP'], [`BY${c}x`, ''],
    ]);
  }
});

it('reads a format character before a word joiner as a part of the name', () => {
  expect(tokenizeSql('a\u200e\u2060b x').map(({ text }) => text)).toEqual(['a\u200e\u2060b', 'x']);
});

it('keeps a pseudocolumn in its dotted name, but not $PARTITION', () => {
  expect(tokenizeSql('a.$rowguid db.$Partition.pf').map(({ text }) => text)).toEqual(['a.$rowguid', 'db', '$Partition.pf']);
  expect(tokenizeSql('a . $rowguid')[0].parts).toEqual(['a', '$rowguid']);
});

it.each(["N'unclosed", '[unclosed', '"unclosed'])('represents an unterminated token uniformly: %s', sql => {
  expect(tokenizeSql(sql)).toEqual([{ kind: 'open', text: '', key: '', parts: [] }]);
});

it('reads a name with many word joiners in linear time', () => {
  const name = 'a\u2060'.repeat(26) + 'a', start = performance.now();
  expect(tokenizeSql(`BEGIN DIALOG @h FROM SERVICE ${name} x`).at(-2)?.text).toBe(name);
  expect(performance.now() - start).toBeLessThan(1_000);
});
