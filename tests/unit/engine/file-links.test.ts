import { expect, it } from 'vitest';

import { joinSqlLines } from '../../../src/engine/shared/sqlSpans';
import { nodeId } from '../../../src/engine/shared/sqlIdentifier';
import { parseName } from '../../../src/engine/modelBuilder';
import { LOADS, load, tables } from '../helpers/loadPaths';

const LONG = `${'x'.repeat(50)}.csv`;

it.each([
  ['https://Acct.blob.core.windows.net/c/a.csv', 'a.csv'],
  ['C:\\Data\\a.csv', 'C:\\Data\\a.csv'],
  ['https://h/c/folder/', 'folder'],
  ['?x', '?x'],
  [`https://h/${LONG}`, LONG.slice(-40)],
  ['https://h/a.csv?sig=abc&v=1', 'a.csv'],
  ['https://h/a.csv#part', 'a.csv'],
  ['https://h/raw/PO #1.csv', 'PO #1.csv'],
  ['https://h/raw/key-customers-2024.csv', 'key-customers-2024.csv'],
  ['https://h/raw/token=daily/x', 'x'],
  ['abfss://box@acct.dfs.core.windows.net/Umsätze 2024/a.csv', 'a.csv'],
  ['abs://$web@acct.blob.core.windows.net/a.csv', 'a.csv'],
  ['adls://raw@$(Account).dfs.core.windows.net/a.csv', 'a.csv'],
  ['D:\\landing\\api_customers.csv', 'D:\\landing\\api_customers.csv'],
  [`D:\\exports\\2024\\${'y'.repeat(30)}#1.csv`, `${'y'.repeat(30)}#1.csv`],
  [`\\\\nas01\\exports\\2024\\${'y'.repeat(30)}.csv`, `${'y'.repeat(30)}.csv`],
])('a file shows its address as the SQL writes it: %s', async (url, name) => {
  const sql = `BULK INSERT dbo.T FROM '${url}'`;
  const model = await load('model', { objects: [...tables('dbo.T'), { name: 'dbo.p', type: 'procedure', sql }] });
  const file = model.nodes.find(({ externalType }) => externalType === 'file')!;
  expect([file.externalUrl, file.name]).toEqual([url, name]);
});

it.each(LOADS)('key-like partition names retain separate file nodes through %s', async path => {
  const urls = ['api_customers', 'api_products'].map(folder => `https://h/raw/${folder}/x.parquet`);
  const sql = urls.map(url => `SELECT * FROM OPENROWSET(BULK '${url}', SINGLE_BLOB) f`).join(';');
  const model = await load(path, { objects: [{ name: 'dbo.p', type: 'procedure', sql }] });
  const files = model.nodes.filter(node => node.externalType === 'file');
  expect(files.map(node => node.externalUrl).sort()).toEqual(urls);
  expect(model.edges.map(edge => edge.source).sort()).toEqual(files.map(file => file.id).sort());
});

it.each(LOADS)('local files whose names differ behind # are two nodes through %s', async path => {
  const paths = [1, 2].map(i => `C:\\in\\a#key=${i}.csv`);
  const sql = paths.map(name => `BULK INSERT dbo.T FROM '${name}'`).join(';');
  const model = await load(path, { objects: [...tables('dbo.T'), { name: 'dbo.p', type: 'procedure', sql }] });
  expect(model.nodes.filter(node => node.externalType === 'file').map(node => node.externalUrl)).toEqual(paths);
});

it.each([
  ['[C:\\in\\a.csv]', 'C:\\in\\a.csv'],
  ['[C:\\in\\a]]b.csv]', 'C:\\in\\a]b.csv'],
  ['orders_file', 'orders_file'],
  ['@file', undefined],
])('BULK INSERT takes the file name also as one identifier: %s', async (name, shown) => {
  const sql = `BULK INSERT dbo.T FROM ${name}`;
  const model = await load('model', { objects: [...tables('dbo.T'), { name: 'dbo.p', type: 'procedure', sql }] });
  expect(model.nodes.find(node => node.externalType === 'file')?.externalUrl).toBe(shown);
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

it('canonicalizes scheme, host and Azure container address while keeping blob path case', async () => {
  const urls = [
    'HTTPS://Acct.Blob.Core.Windows.Net/raw/Orders.csv',
    'https://acct.blob.core.windows.net/raw/Orders.csv',
    'https://acct.blob.core.windows.net/raw/orders.csv',
    'ABS://Box@Acct.Blob.Core.Windows.Net/raw/Orders.csv',
    'abs://acct.blob.core.windows.net/box/raw/Orders.csv',
    'abs://acct.blob.core.windows.net/box/raw/orders.csv',
    'ADLS://Raw@Acct.Dfs.Core.Windows.Net/in/Data.parquet',
    'adls://acct.dfs.core.windows.net/raw/in/Data.parquet',
    'abs://box@acct?sv=1',
    'abs://acct/box?sv=1',
    'abs://acct?sig=a@b',
    'abs://b/acct?sig=a',
    'abs://acct#a@b',
    'abs://b/acct#a',
  ];
  const sql = urls.map(url => `SELECT * FROM OPENROWSET(BULK '${url}', SINGLE_BLOB) f`).join(';');
  const model = await load('model', { objects: [{ name: 'dbo.p', type: 'procedure', sql }] });
  const files = model.nodes.filter(node => node.externalType === 'file');
  expect(files).toHaveLength(10);
  expect(files.map(node => node.externalUrl)).toEqual([
    'HTTPS://Acct.Blob.Core.Windows.Net/raw/Orders.csv',
    'https://acct.blob.core.windows.net/raw/orders.csv',
    'ABS://Box@Acct.Blob.Core.Windows.Net/raw/Orders.csv',
    'abs://acct.blob.core.windows.net/box/raw/orders.csv',
    'ADLS://Raw@Acct.Dfs.Core.Windows.Net/in/Data.parquet',
    'abs://box@acct?sv=1',
    'abs://acct?sig=a@b',
    'abs://b/acct?sig=a',
    'abs://acct#a@b',
    'abs://b/acct#a',
  ]);
});

