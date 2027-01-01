/** External tables, files and remote names through the live catalog and the package import. */
import { describe, expect, it } from 'vitest';
import { LOADS, expected, lineageOf, load, type SourceObject } from '../helpers/loadPaths';

const OBJECTS: SourceObject[] = [{ name: 'ext.Sales', type: 'external' }, { name: 'dbo.T' }, { name: 'dbo.S' }, { name: 'dbo.B' }];
const URL = 'https://acct.blob.core.windows.net/raw/a.csv';

describe.each(LOADS)('external cells via %s', path => {
  const links = async (type: SourceObject['type'], sql: string) =>
    lineageOf(await load(path, { database: 'Own', objects: [...OBJECTS, { name: 'dbo.M', type, sql }] }));

  it.each<[SourceObject['type'], string, string]>([
    ['view', 'SELECT * FROM ext.Sales', 'ext.sales>m'],
    ['function', 'BEGIN DECLARE @r int; SELECT @r = MAX(id) FROM ext.Sales; RETURN @r END', 'ext.sales>m'],
    ['view', 'SELECT * FROM Own.ext.Sales', 'ext.sales>m'],
    ['view', 'SELECT * FROM Other.dbo.T', 'other.dbo.t>m'],
    ['procedure', 'WITH c AS (SELECT id FROM Other.dbo.T) UPDATE c SET id = 1', 'm>other.dbo.t, other.dbo.t>m'],
    ['procedure', 'INSERT dbo.T OUTPUT inserted.id INTO Other.dbo.Log(id) SELECT id FROM dbo.S', 'm>other.dbo.log, m>t, s>m'],
    ['procedure', 'UPDATE LS.Other.dbo.T SET id = 1', 'm>ls.other.dbo.t'],
    ['procedure', 'CREATE TABLE dbo.B AS SELECT * FROM Other.dbo.T', 'm>b, other.dbo.t>m'],
    ['procedure', `INSERT dbo.T SELECT * FROM OPENROWSET(BULK '${URL}', FORMAT='CSV') WITH (id int) AS r`, `${URL}>m, m>t`],
    ['function', `BEGIN DECLARE @r int; SELECT @r = COUNT(*) FROM OPENROWSET(BULK '${URL}', FORMAT='CSV') AS r; RETURN @r END`, `${URL}>m`],
    ['view', "SELECT * FROM OPENROWSET(BULK 'Files/a.parquet', FORMAT='PARQUET') AS r", 'Files/a.parquet>m'],
    ['view', "SELECT q.* FROM OPENQUERY(LS, 'SELECT id FROM dbo.T') AS q", ''],
  ])('%s: %s', async (type, sql, want) => {
    expect(await links(type, sql)).toEqual(expected(want));
  });
});
