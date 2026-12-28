import { describe, expect, it } from 'vitest';

import { joinSqlLines } from '../../../src/engine/shared/sqlSpans';
import { nodeId } from '../../../src/engine/shared/sqlIdentifier';
import { parseName } from '../../../src/engine/modelBuilder';
import { LOADS, load, tables } from '../helpers/loadPaths';

const LONG = `${'x'.repeat(50)}.csv`;

describe('a file link keeps no secret', () => {
  it.each<[string, string, string, string, boolean?]>([
    ['a plain address stays as written', 'https://Acct.blob.core.windows.net/c/a.csv', 'https://Acct.blob.core.windows.net/c/a.csv', 'a.csv'],
    ['a path of the server', 'C:\\Data\\a.csv', 'C:\\Data\\a.csv', 'C:\\Data\\a.csv'],
    ['a folder', 'https://h/c/folder/', 'https://h/c/folder/', 'folder'],
    ['no path at all', '?x', '?x', '?x'],
    ['a long name', `https://h/${LONG}`, `https://h/${LONG}`, LONG.slice(-40)],
    ['a signature', 'https://h/a.csv?sig=abc&v=1', 'https://h/a.csv?sig=REDACTED&v=1', 'a.csv'],
    ['a user with a password', 'https://user:pw@h/a.csv', 'https://h/a.csv', 'a.csv'],
    ['the container of a storage account', 'abfss://box@acct.dfs.core.windows.net/a.csv', 'abfss://box@acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['a container with a password', 'abfss://box:pw@acct.dfs.core.windows.net/a.csv', 'abfss://acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['ABS uppercase host', 'abs://west@acct.BLOB.core.windows.net/a.csv', 'abs://west@acct.BLOB.core.windows.net/a.csv', 'a.csv'],
    ['ABS container', 'abs://west@acct.blob.core.windows.net/a.csv', 'abs://west@acct.blob.core.windows.net/a.csv', 'a.csv'],
    ['ABS credential', 'abs://west:pw@acct.blob.core.windows.net/a.csv', 'abs://acct.blob.core.windows.net/a.csv', 'a.csv'],
    ['ABS unrelated host', 'abs://west@acct.blob.core.windows.net.example/a.csv', 'abs://acct.blob.core.windows.net.example/a.csv', 'a.csv'],
    ['ADLS credential', 'adls://box:pw@acct.dfs.core.windows.net/a.csv', 'adls://acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['ADLS invalid container', 'adls://User@acct.dfs.core.windows.net/a.csv', 'adls://acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['ADLS adjacent hyphens', 'adls://a--b@acct.dfs.core.windows.net/a.csv', 'adls://acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['ADLS unrelated host', 'adls://user@acct.dfs.core.windows.net.example/a.csv', 'adls://acct.dfs.core.windows.net.example/a.csv', 'a.csv'],
    ['ADLS encoded credential', 'adls://user%3Apw@acct.dfs.core.windows.net/a.csv', 'adls://acct.dfs.core.windows.net/a.csv', 'a.csv'],
    ['ADLS signature', 'adls://box@acct.blob.core.windows.net/a.csv?sig=abc', 'adls://box@acct.blob.core.windows.net/a.csv?sig=REDACTED', 'a.csv'],
    ['a container before no valid host', 'abfss://box@acct name/a.csv', 'abfss://box@acct name/a.csv', 'a.csv'],
    ['a warehouse file name', 'https://h/raw/key_metrics2024.csv', 'https://h/raw/key_metrics2024.csv', 'key_metrics2024.csv', true],
    ['a dimension folder', 'https://h/sk_dimension1/x', 'https://h/sk_dimension1/x', 'x', true],
    ['a Windows file name', 'D:\\landing\\api_customers.csv', 'D:\\landing\\api_customers.csv', 'D:\\landing\\api_customers.csv', true],
    ['a credential in a folder', 'https://h/raw/ghp_012345678901234567890/x', 'https://h/raw/[token removed]/x', 'x'],
    ['a key-like query value', 'https://h/x?q=api_012345678901', 'https://h/x?q=REDACTED', 'x'],
    ['a password in the path', 'https://h/password=abc/a.csv', 'https://h/password=[removed]/a.csv', 'a.csv'],
    ['an encoded password in the path', 'https://h/password%3Dabc/a.csv', 'https://h/password=[removed]/a.csv', 'a.csv'],
    ['an encoded password as a parameter', 'https://h/a.csv?password%253Dabc=1', 'https://h/a.csv?REDACTED=1', 'a.csv'],
    ['a token in the fragment', 'https://h/a.csv#token=abc&part&k=v', 'https://h/a.csv#token=REDACTED&part&k=v', 'a.csv'],
  ])('%s', async (_case, url, shown, name, legacyAlias = false) => {
    const sql = `BULK INSERT dbo.T FROM '${url}'`;
    const model = await load('model', { objects: [...tables('dbo.T'), { name: 'dbo.p', type: 'procedure', sql }] });
    const file = model.nodes.find(({ externalType }) => externalType === 'file')!;
    expect([file.externalUrl, file.name]).toEqual([shown, name]);
    expect(Boolean(file.externalFileIdAliases)).toBe(shown !== url || legacyAlias);
  });
});

it.each(LOADS)('redacted folder names keep their topology across credential rotation through %s', async path => {
  const urls = ['daily', 'monthly', 'daily'].map((name, i) => `https://user:pw${i}@h/raw/token=${name}/x?sig=${i}`);
  const sql = urls.map(url => `SELECT * FROM OPENROWSET(BULK '${url}', SINGLE_BLOB) f`).join(';');
  const model = await load(path, { objects: [{ name: 'dbo.p', type: 'procedure', sql }] });
  const files = model.nodes.filter(node => node.externalType === 'file');
  expect(files.map(node => node.externalUrl)).toEqual(Array(2).fill('https://h/raw/token=[removed]/x?sig=REDACTED'));
  expect(model.edges.map(edge => edge.source).sort()).toEqual(files.map(file => file.id).sort());
});

it.each(LOADS)('key-like partition names retain separate file nodes through %s', async path => {
  const urls = ['api_customers', 'api_products'].map(folder => `https://h/raw/${folder}/x.parquet`);
  const sql = urls.map(url => `SELECT * FROM OPENROWSET(BULK '${url}', SINGLE_BLOB) f`).join(';');
  const model = await load(path, { objects: [{ name: 'dbo.p', type: 'procedure', sql }] });
  const files = model.nodes.filter(node => node.externalType === 'file');
  expect(files.map(node => node.externalUrl).sort()).toEqual(urls);
  expect(model.edges.map(edge => edge.source).sort()).toEqual(files.map(file => file.id).sort());
});

it.each(LOADS)('ADLS container is part of the file identity through %s', async path => {
  const urls = ['region-a', 'region-b'].map(box => `adls://${box}@acct.dfs.core.windows.net/orders.csv`);
  const sql = urls.map(url => `SELECT * FROM OPENROWSET(BULK '${url}', SINGLE_BLOB) f`).join(';');
  const model = await load(path, { objects: [{ name: 'dbo.p', type: 'procedure', sql }] });
  const files = model.nodes.filter(node => node.externalType === 'file');
  expect(files.map(node => node.externalUrl).sort()).toEqual(urls);
  expect(model.edges.map(edge => edge.source).sort()).toEqual(files.map(file => file.id).sort());
});

// A package lists the dependencies of the loaded objects only.
it.each(LOADS.filter(path => path !== 'dacpac'))('a loaded object knows the neighbor that is not loaded, loaded through %s', async path => {
  const model = await load(path, { objects: tables('dbo.T dbo.S'), unloaded: [{ name: 'hr.v', type: 'view', sql: 'SELECT a FROM dbo.T' }],
    listed: [['hr.v', 'dbo.T'], ['hr.v', 'hr.Gone']] });
  expect(model.neighborIndex['[dbo].[t]']).toEqual({ in: [], out: ['[hr].[v]'] });
});

it.each([
  ['a leading and trailing SQL layout break', '\n  dbo.T.id \r\n', 'dbo.T.id'],
  ['comment punctuation inside an escaped identifier', '[a]]--b] + x', '[a]]--b] + x'],
  ['a break with no following blanks', 'a+\nb', 'a+ b'],
  ['a comment between two lines', 'a -- one\n + b', 'a + b'],
  ['a block comment', 'a /* one */ + b', 'a   + b'],
  ['a line break inside a string', "'a\r\nb'", "'a⏎b'"],
])('an expression on one line: %s', (_case, sql, line) => {
  expect(joinSqlLines(sql)).toBe(line);
});

it('a name of five parts is an external object, one without schema is dbo', () => {
  expect(nodeId(['a', 'b', 'c', 'd', 'E'])).toBe('[__external__].[e]');
  expect(parseName('[T]')).toEqual({ schema: 'dbo', objectName: 'T' });
});

it('keeps an absolute BULK path even with a named source', async () => {
  const sql = "BULK INSERT dbo.T FROM 'https://h/file.csv' WITH (DATA_SOURCE='store')";
  const model = await load('model', { objects: [...tables('dbo.T'), { name: 'dbo.P', type: 'procedure', sql }] });
  expect(model.nodes.find(n => n.externalType === 'file')?.externalUrl).toBe('https://h/file.csv');
});
