import { describe, expect, it } from 'vitest';
import { LOADS, expected, lineageOf, load } from '../helpers/loadPaths';

describe.each(LOADS)('external object identity via %s', path => {
  it.each([
    ['SELECT * FROM ext.Sales;', 'ext.sales>p'],
    ['INSERT dbo.T SELECT * FROM ext.Sales;', 'ext.sales>p, p>t'],
    ["CREATE EXTERNAL TABLE ext.Sales (a int) WITH (LOCATION='/x', DATA_SOURCE=ds, FILE_FORMAT=ff);", ''],
    ['SELECT * FROM Other.dbo.S;', 'other.dbo.s>p'],
    ['SELECT * FROM LS.Other.dbo.S;', 'ls.other.dbo.s>p'],
    ['INSERT Other.dbo.T SELECT * FROM LS.Db.dbo.S;', 'ls.db.dbo.s>p, p>other.dbo.t'],
    ['SELECT * FROM Other..S;', ''],
    ['SELECT * FROM LS.Other..S;', ''],
    ['SELECT * FROM Own..S;', 's>p'],
    ['EXEC Other.dbo.RunSales;', 'p>other.dbo.runsales:exec'],
    ['EXEC LS.Other.dbo.RunSales;', 'p>ls.other.dbo.runsales:exec'],
    ["SELECT * FROM OPENROWSET(BULK 'https://x/y.parquet', FORMAT='PARQUET') AS r JOIN dbo.S ON 1=1;", 'https://x/y.parquet>p, s>p'],
    ["SELECT * FROM OPENROWSET(BULK 'sales.csv', DATA_SOURCE='Store', SINGLE_CLOB) AS r;", '[store]/sales.csv>p'],
    ["BULK INSERT dbo.T FROM 'c:/x.csv' WITH (FIRSTROW=2);", 'c:/x.csv>p, p>t'],
    ["COPY INTO dbo.T FROM 'https://x/y.csv' WITH (FILE_TYPE='CSV');", 'https://x/y.csv>p, p>t'],
    ["CREATE EXTERNAL TABLE ext.Sales WITH (LOCATION='/x', DATA_SOURCE=ds, FILE_FORMAT=ff) AS SELECT a FROM dbo.S;", 'p>ext.sales, s>p'],
    ["SELECT * FROM OPENQUERY(LS,'SELECT * FROM dbo.Hidden') q JOIN dbo.S ON 1=1;", 's>p'],
    ["SELECT * FROM OPENDATASOURCE('MSOLEDBSQL','x').Db.dbo.Q q JOIN dbo.S ON 1=1;", 'opendatasource.db.dbo.q>p, s>p'],
    ["SELECT * FROM OPENROWSET('MSOLEDBSQL','x','SELECT * FROM dbo.Hidden') q JOIN dbo.S ON 1=1;", 's>p'],
    ["SELECT * FROM OPENROWSET(BULK ('https://x/a.parquet','https://x/b.parquet'), FORMAT='PARQUET') r;", 'https://x/a.parquet>p, https://x/b.parquet>p'],
    ["COPY INTO dbo.T FROM 'https://x/a.csv','https://x/b.csv' WITH (FILE_TYPE='CSV');", 'https://x/a.csv>p, https://x/b.csv>p, p>t'],
    ['INSERT dbo.T EXEC Other.dbo.RunSales;', 'p>t, p>other.dbo.runsales:exec'],
    ["SELECT * FROM OPENROWSET('MSOLEDBSQL','x',Db.dbo.Q) q JOIN dbo.S ON 1=1;", 'openrowset.db.dbo.q>p, s>p'],
    ['SELECT * FROM Other.dbo.T JOIN Own.dbo.T x ON 1=1', 'other.dbo.t>p, t>p'],
    ['UPDATE x SET id=1 FROM [Srv].[Other].[dbo].[T] x JOIN ext.Sales y ON x.id=y.id', 'ext.sales>p, p>srv.other.dbo.t'],
    ['SELECT * FROM Srv..dbo.T; SELECT * FROM Srv...T', 'srv..dbo.t>p, srv...t>p'],
    ['SELECT * FROM Other.sys.tables; SELECT * FROM master.dbo.T; SELECT * FROM Other.dbo.#stage', ''],
    ["EXEC(N'SELECT * FROM Other.dbo.T'); SELECT * FROM ext.Sales", 'ext.sales>p'],
  ])('%s', async (sql, links) => {
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.P', type: 'procedure', sql },
      { name: 'ext.Sales', type: 'external' }, { name: 'dbo.T' }, { name: 'dbo.S' }, { name: 'dbo.Hidden' },
    ] });
    expect(lineageOf(model)).toEqual(expected(links));
    expect(model.nodes.filter(n => n.type === 'external').map(n => n.externalType).sort()).toEqual([
      'et', ...expected(links).flatMap(link => {
        if (link.includes('/')) return ['file'];
        return /(?:ls|srv|other|opendatasource|openrowset)\./.test(link) ? ['db'] : [];
      }),
    ].sort());
  });

  it('keeps physical external reads and writes with virtual references off', async () => {
    const model = await load(path, { database: 'Own', externalRefsEnabled: false, objects: [
      { name: 'dbo.P', type: 'procedure', sql: `INSERT dbo.T SELECT * FROM ext.E;
        SELECT * FROM Other.dbo.T;
        SELECT * FROM OPENROWSET(BULK 'https://lake/a.csv', SINGLE_CLOB) f;
        CREATE EXTERNAL TABLE ext.Outbox WITH (LOCATION='/out', DATA_SOURCE=Lake, FILE_FORMAT=Csv) AS SELECT * FROM dbo.T` },
      { name: 'dbo.T' }, { name: 'ext.E', type: 'external' }, { name: 'ext.Outbox', type: 'external' },
    ] });
    expect(lineageOf(model)).toEqual(expected('ext.e>p, p>t, t>p, p>ext.outbox'));
    expect(model.nodes.filter(n => n.type === 'external').map(n => n.externalType)).toEqual(['et', 'et']);
  });

  it.each(['Other.dbo.T', 'Srv.Other.dbo.T'])('keeps the reported remote target %s distinct from dbo.T', async name => {
    const remote = name.toLowerCase();
    const model = await load(path, { database: 'Own', objects: [
      { name: 'dbo.T' },
      { name: 'dbo.P', type: 'procedure', sql: `UPDATE x SET id=1 FROM ${name} x` },
      { name: 'dbo.Q', type: 'procedure', sql: `WITH c AS (SELECT id FROM ${name}) UPDATE c SET id=1` },
    ], listed: ['dbo.P', 'dbo.Q'].map(from => [from, 'dbo.T', 'Other', name.startsWith('Srv.') ? 'Srv' : undefined]) });
    expect(lineageOf(model)).toEqual(expected(`p>${remote}, q>${remote}, ${remote}>q`));
  });
});
