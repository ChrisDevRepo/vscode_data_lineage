/**
 * Virtual external nodes built by `modelBuilder` from SQL bodies: OPENROWSET and
 * COPY INTO / BULK INSERT file references, qualified cross-database references, and
 * the CETAS external-table target.
 *
 * @remarks
 * The suppression rules matter most: a T-SQL CLR method call such as
 * `EMP_cte.OrganizationNode.GetAncestor(...)` is textually identical to
 * `[db].[schema].[object]`, and admitting one invents a database that does not exist.
 */

import { describe, expect, it } from 'vitest';
import { computeNeighborSchemas, filterBySchemas } from '../../../src/engine/shared/modelFilters';
import { buildModel } from '../../../src/engine/modelBuilder';
import { compileExclusionMatcher } from '../../../src/utils/sql';
import { PARSE_RULES } from '../helpers/testUtils';

type BuildObject = Parameters<typeof buildModel>[1][number];

const procedure = (fullName: string, bodyScript: string): BuildObject =>
  ({ fullName, type: 'procedure' as const, bodyScript }) as BuildObject;
const table = (fullName: string): BuildObject => ({ fullName, type: 'table' as const }) as BuildObject;

describe('external file references — OPENROWSET', () => {
  const url = 'https://storage.blob.core.windows.net/data/sales_2024.parquet';
  const model = () => buildModel(PARSE_RULES, 
    [
      procedure('[dbo].[spLoadSales]', `
        CREATE PROCEDURE [dbo].[spLoadSales] AS
        INSERT INTO dbo.Sales
        SELECT * FROM OPENROWSET(BULK '${url}', FORMAT = 'PARQUET') AS src
        UNION ALL
        SELECT * FROM Staging.dbo.Orders
      `),
      table('[dbo].[Sales]'),
    ],
    [{ sourceName: '[dbo].[spLoadSales]', targetName: '[dbo].[Sales]' }],
  );

  it('creates a file node carrying the full URL and the last segment as its name', () => {
    const fileNode = model().nodes.find(node => node.externalType === 'file');
    expect(fileNode).toBeDefined();
    expect(fileNode!.externalUrl).toBe(url);
    expect(fileNode!.name).toBe('sales_2024.parquet');
  });

  it('gives the file node an empty schema and the external id prefix', () => {
    const fileNode = model().nodes.find(node => node.externalType === 'file')!;
    expect(fileNode.schema).toBe('');
    expect(fileNode.id.startsWith('[__ext__].')).toBe(true);
  });

  it('points the file node at the procedure that reads it', () => {
    const built = model();
    const fileNode = built.nodes.find(node => node.externalType === 'file')!;
    expect(built.edges).toContainEqual(
      expect.objectContaining({ source: fileNode.id, target: '[dbo].[sploadsales]' }),
    );
  });

  it('registers both virtual nodes in the catalog with their kind', () => {
    const built = model();
    const fileNode = built.nodes.find(node => node.externalType === 'file')!;
    const dbNode = built.nodes.find(node => node.externalType === 'db')!;
    expect(built.catalog[fileNode.id]?.externalType).toBe('file');
    expect(built.catalog[dbNode.id]?.externalType).toBe('db');
  });

  it('creates one node for a URL referenced by two procedures, with an edge to each', () => {
    const shared = 'https://storage.blob.core.windows.net/data/shared.csv';
    const built = buildModel(PARSE_RULES, [
      procedure('[dbo].[spA]', `CREATE PROCEDURE [dbo].[spA] AS SELECT * FROM OPENROWSET(BULK '${shared}', FORMAT = 'CSV') AS r`),
      procedure('[dbo].[spB]', `CREATE PROCEDURE [dbo].[spB] AS SELECT * FROM OPENROWSET(BULK '${shared}', FORMAT = 'CSV') AS r`),
    ], []);

    const fileNodes = built.nodes.filter(node => node.externalType === 'file');
    expect(fileNodes).toHaveLength(1);
    expect(built.edges.filter(edge => edge.source === fileNodes[0].id)).toHaveLength(2);
  });
});

describe('external file references — COPY INTO and BULK INSERT', () => {
  const built = () => buildModel(PARSE_RULES, [
    procedure('[dbo].[spCopy]', `
      CREATE PROCEDURE [dbo].[spCopy] AS
      COPY INTO dbo.FactSales
      FROM 'https://datalake.dfs.core.windows.net/raw/fact_sales/*.parquet'
      WITH (FILE_TYPE = 'PARQUET')
    `),
    procedure('[dbo].[spBulk]', `
      CREATE PROCEDURE [dbo].[spBulk] AS
      BULK INSERT dbo.DimProduct
      FROM '\\\\fileserver\\share\\products.csv'
      WITH (FIELDTERMINATOR = ',')
    `),
    table('[dbo].[FactSales]'),
    table('[dbo].[DimProduct]'),
  ], []);

  it('creates one file node per external source', () => {
    expect(built().nodes.filter(node => node.externalType === 'file')).toHaveLength(2);
  });

  it.each([
    ['COPY INTO', 'fact_sales'],
    ['BULK INSERT', 'products.csv'],
  ])('creates the %s file node', (_label, marker) => {
    const files = built().nodes.filter(node => node.externalType === 'file');
    expect(files.some(node => node.externalUrl?.includes(marker))).toBe(true);
  });
});

describe('cross-database references', () => {
  it('preserves the separate database, schema and object names of a cross-database reference', () => {
    const built = buildModel(PARSE_RULES, 
      [
        procedure('[dbo].[spLoadSales]', `
          CREATE PROCEDURE [dbo].[spLoadSales] AS SELECT * FROM Staging.dbo.Orders
        `),
      ],
      [],
    );
    const crossDb = built.nodes.find(node => node.externalType === 'db');
    expect(crossDb).toBeDefined();
    expect(crossDb!.schema).toBe('dbo');
    expect(crossDb!.externalDatabase).toBe('staging');
    expect(crossDb!.name).toBe('orders');
    expect(built.catalog[crossDb!.id]).toMatchObject({ schema: 'dbo', name: 'orders' });
  });

  it.each(['model', 'master', 'msdb', 'tempdb'])('links an object of another database in a schema named %s', schema => {
    const model = buildModel(PARSE_RULES, [
      procedure('[dbo].[spCar]', `CREATE PROCEDURE dbo.spCar AS SELECT * FROM DW.${schema}.Car; INSERT INTO DW.${schema}.Part SELECT 1 a`),
    ], []);
    expect(model.edges.map(edge => [edge.source, edge.target])).toEqual(expect.arrayContaining([
      [`[dw].[${schema}].[car]`, '[dbo].[spcar]'], ['[dbo].[spcar]', `[dw].[${schema}].[part]`],
    ]));
  });

  it.each(['tempdb', 'master', 'msdb', 'model'])('shows no object and no link of the system database %s', database => {
    const name = `${database}.dbo.Stage`;
    const model = buildModel(PARSE_RULES, [
      procedure('[dbo].[spLoad]', `CREATE PROCEDURE dbo.spLoad AS INSERT INTO ${name}(a) SELECT a FROM ${name} JOIN DW.dbo.X x ON 1=1; EXEC ${database}.dbo.uspRun`),
    ], [{ sourceName: '[dbo].[spLoad]', targetName: `[${database}].[dbo].[Stage]` }]);
    expect(model.edges.map(edge => [edge.source, edge.target])).toEqual([['[dw].[dbo].[x]', '[dbo].[spload]']]);
    expect(model.nodes.map(node => node.id)).toEqual(['[dbo].[spload]', '[dw].[dbo].[x]']);
  });

  it('keeps remote schemas out of local schema focus and neighbor expansion', () => {
    const built = buildModel(PARSE_RULES, [
      procedure('[dbo].[V]', "SELECT * FROM [OtherDb].[sales].[T] UNION ALL SELECT * FROM OPENROWSET(BULK 'https://host/path.csv', FORMAT='CSV') AS f"),
      table('[sales].[Unrelated]'),
    ], []);
    const neighbors = computeNeighborSchemas(built, 'dbo');
    expect([...neighbors]).toEqual(['dbo']);
    expect([...computeNeighborSchemas(built, 'sales')]).toEqual(['sales']);
    expect(filterBySchemas(built, neighbors).nodes.map(node => node.externalType ?? node.schema).sort())
      .toEqual(['db', 'dbo', 'file']);
    expect(filterBySchemas(built, new Set(['sales'])).nodes.map(node => node.name)).toEqual(['Unrelated']);
  });

  it('points a written cross-database target outward from the procedure', () => {
    const built = buildModel(PARSE_RULES, 
      [
        table('[dbo].[LocalData]'),
        procedure('[dbo].[spArchive]', `
          CREATE PROCEDURE [dbo].[spArchive] AS
          INSERT INTO ArchiveDB.dbo.ArchivedSales
          SELECT * FROM [dbo].[LocalData]
        `),
      ],
      [{ sourceName: '[dbo].[spArchive]', targetName: '[dbo].[LocalData]' }],
    );
    const crossDb = built.nodes.find(node => node.externalType === 'db')!;

    expect(built.edges).toContainEqual(
      expect.objectContaining({ source: '[dbo].[sparchive]', target: crossDb.id }),
    );
    expect(built.edges).toContainEqual(
      expect.objectContaining({ source: '[dbo].[localdata]', target: '[dbo].[sparchive]' }),
    );
  });

  const sameDbObjects = () => [
    procedure('[dbo].[spLoad]', 'CREATE PROCEDURE [dbo].[spLoad] AS SELECT * FROM MyDB.dbo.Sales'),
    table('[dbo].[Sales]'),
  ];
  const sameDbDeps = [{ sourceName: '[dbo].[spLoad]', targetName: '[dbo].[Sales]' }];

  it('resolves a same-database reference locally when the current database is known (DMV path)', () => {
    const built = buildModel(PARSE_RULES, sameDbObjects(), sameDbDeps, undefined, 'MyDB');
    expect(built.nodes.find(node => node.externalType === 'db')).toBeUndefined();
  });

  it('resolves a same-database reference locally when the local object exists (dacpac path)', () => {
    const built = buildModel(PARSE_RULES, sameDbObjects(), sameDbDeps);
    expect(built.nodes.find(node => node.externalType === 'db')).toBeUndefined();
  });

  it('keeps a three-part name of another database external, despite an equal local name', () => {
    const built = buildModel(PARSE_RULES, sameDbObjects(), sameDbDeps, undefined, 'Warehouse');
    expect(built.nodes.find(node => node.externalType === 'db')?.id).toBe('[mydb].[dbo].[sales]');
  });
});

describe('names of the own database', () => {
  const build = (body: string, database?: string) => buildModel(PARSE_RULES, [
    procedure('[dbo].[p]', body), table('[dbo].[T1]'),
  ], [], undefined, database);
  const links = (body: string, database?: string) =>
    build(body, database).edges.map(edge => `${edge.source}>${edge.target}`);

  it('leaves no object, link or mark for a missing object of the own database', () => {
    const model = build('SELECT * FROM Warehouse.dbo.Gone; INSERT INTO Warehouse.dbo.Gone2 VALUES (1);'
      + ' EXEC Warehouse.dbo.uspGone; SELECT * FROM [$(DatabaseName)].dbo.Gone', 'Warehouse');
    expect(model.edges).toEqual([]);
    expect(model.nodes.map(node => node.id)).toEqual(['[dbo].[p]', '[dbo].[t1]']);
    expect(model.nodes[0].notLoaded).toBeUndefined();
  });

  it('gives a name of its own database what its two-part name gives, for an object not loaded', () => {
    const unloaded: BuildObject[] = [table('[raw].[S]'), table('[raw].[T]'), table('[raw].[U]'),
      procedure('[raw].[usp]', 'SELECT 1'),
      { fullName: '[raw].[fn]', type: 'function' }];
    const near = (database: string) => {
      const loaded = procedure('[dbo].[p]', `SELECT ${database}raw.fn(1) FROM ${database}raw.S;`
        + ` TRUNCATE TABLE ${database}raw.T; UPDATE ${database}raw.U SET a = 1; EXEC ${database}raw.usp;`);
      const listed = [{ sourceName: '[dbo].[p]', targetName: `${database}raw.U` }];
      return buildModel(PARSE_RULES, [loaded], listed, [loaded, ...unloaded], 'Warehouse').neighborIndex['[dbo].[p]'];
    };
    expect(near('Warehouse.')).toEqual(near(''));
    expect(near('Warehouse.')).toEqual({ in: ['[raw].[s]', '[raw].[fn]'], out: ['[raw].[u]', '[raw].[usp]', '[raw].[t]'] });
  });

  it('without a database name takes a name the model holds for the local object, as before', () => {
    expect(links('SELECT * FROM Any.dbo.T1')).toEqual(['[dbo].[t1]>[dbo].[p]']);
    expect(links('SELECT * FROM Any.dbo.Gone')).toEqual(['[any].[dbo].[gone]>[dbo].[p]']);
    expect(links('SELECT * FROM [$(DatabaseName)].dbo.Gone')).toEqual([]);
    expect(links('SELECT * FROM master.dbo.T1')).toEqual([]);
  });

  it('gives a linked server without a database no link and no dot at the end of a name', () => {
    expect(build('SELECT * FROM srv..dbo.T1', 'Warehouse').nodes.map(node => node.externalDatabase))
      .toEqual([undefined, undefined]);
  });
});

describe('what an external object shows', () => {
  it.each(['D:\\data\\x.csv', 'HTTPS://Acct.example/data/My File.csv'])(
    'keeps the path %s as written when nothing secret is cut', path => {
      const model = buildModel(PARSE_RULES, [
        procedure('[dbo].[p]', `BULK INSERT dbo.T1 FROM '${path}'`), table('[dbo].[T1]'),
      ], []);
      expect(model.nodes.find(node => node.externalType === 'file')?.externalUrl).toBe(path);
    });

  it('is not hidden by an exclusion pattern for a local schema', () => {
    const model = buildModel(PARSE_RULES, [
      procedure('[dbo].[p]', 'SELECT * FROM Other.dbo.T1 JOIN dbo.T1 t ON 1 = 1'), table('[dbo].[T1]'),
    ], [], undefined, 'Warehouse');
    const excluded = compileExclusionMatcher(['^dbo\\.'])!;
    expect(model.nodes.filter(node => !excluded(node)).map(node => node.id)).toEqual(['[other].[dbo].[t1]']);
  });

  it('keeps the schema of an external table that is known but not loaded in the catalog', () => {
    const external = { fullName: '[hr].[Remote]', type: 'external', externalType: 'et' } as BuildObject;
    const model = buildModel(PARSE_RULES, [procedure('[dbo].[p]', 'SELECT * FROM hr.Remote')], [],
      [procedure('[dbo].[p]', ''), external]);
    expect(model.catalog['[hr].[remote]']).toMatchObject({ schema: 'hr', name: 'Remote', externalType: 'et' });
  });
});

describe('what the database reports', () => {
  const build = (bodyScript: string, listed: string[], type: 'procedure' | 'view' = 'procedure') => buildModel(
    PARSE_RULES,
    [{ fullName: '[dbo].[p]', type, bodyScript } as BuildObject, table('[dbo].[T1]'), table('[dbo].[T2]'),
      table('[tempdb].[S]')],
    listed.map(targetName => ({ sourceName: '[dbo].[p]', targetName })),
  );

  it('links a user schema named like a system database', () => {
    const model = build('UPDATE tempdb.S SET a = 1', ['[tempdb].[S]']);
    expect(model.edges.map(edge => [edge.source, edge.target])).toEqual([['[dbo].[p]', '[tempdb].[s]']]);
  });

  it('lists a missing name that reads like a method of a type', () => {
    expect(build('SELECT x.value(1) FROM dbo.T1 x', ['[x].[value]']).nodes[0].notLoaded).toEqual(['[x].[value]']);
  });

  it.each(['procedure', 'view'] as const)('counts in the log only what the SQL of a %s names', type => {
    const { parseStats } = build('SELECT * FROM dbo.T1', ['[dbo].[T1]', '[dbo].[T2]', '[dbo].[Gone]'], type);
    expect(parseStats).toMatchObject({ parsedRefs: type === 'view' ? 0 : 1, resolvedEdges: type === 'view' ? 0 : 1 });
  });

  it('lists no log entry for a view the SQL adds nothing to', () => {
    expect(build('SELECT 1 a', ['[dbo].[T1]'], 'view').parseStats?.spDetails).toEqual([]);
  });
});

describe('CETAS external-table target', () => {
  it('links the procedure to the external table it writes', () => {
    const built = buildModel(PARSE_RULES, 
      [
        procedure('[dbo].[spExport]', `
          CREATE PROCEDURE [dbo].[spExport] AS
          CREATE EXTERNAL TABLE ext.SalesExport
          WITH (LOCATION = '/export/sales/', DATA_SOURCE = MyDataSource)
          AS SELECT * FROM dbo.Sales
        `),
        table('[dbo].[Sales]'),
        { fullName: '[ext].[SalesExport]', type: 'external' as const, externalType: 'et' as const } as BuildObject,
      ],
      [{ sourceName: '[dbo].[spExport]', targetName: '[dbo].[Sales]' }],
    );

    expect(built.nodes.map(node => node.id)).toEqual(
      expect.arrayContaining(['[dbo].[spexport]', '[ext].[salesexport]']),
    );
    expect(built.edges).toContainEqual(
      expect.objectContaining({ source: '[dbo].[spexport]', target: '[ext].[salesexport]' }),
    );
  });
});

describe('mixed local, file and cross-database references', () => {
  const built = () => buildModel(PARSE_RULES, 
    [
      table('[dbo].[FactSales]'),
      table('[dim].[Product]'),
      procedure('[dbo].[spETL]', `CREATE PROCEDURE [dbo].[spETL] AS
        INSERT INTO [dbo].[FactSales]
        SELECT p.*, r.* FROM [dim].[Product] p
        CROSS JOIN OPENROWSET(BULK 'https://lake/raw.parquet', FORMAT='PARQUET') AS r
        UNION ALL
        SELECT * FROM Staging.dbo.Orders`),
    ],
    [
      { sourceName: '[dbo].[spETL]', targetName: '[dbo].[FactSales]' },
      { sourceName: '[dbo].[spETL]', targetName: '[dim].[Product]' },
    ],
  );

  it('keeps the local write and read edges', () => {
    expect(built().edges).toContainEqual(
      expect.objectContaining({ source: '[dbo].[spetl]', target: '[dbo].[factsales]' }),
    );
    expect(built().edges).toContainEqual(
      expect.objectContaining({ source: '[dim].[product]', target: '[dbo].[spetl]' }),
    );
  });

  it.each(['file', 'db'] as const)('creates the %s virtual node with an edge into the procedure', (kind) => {
    const model = built();
    const virtual = model.nodes.find(node => node.externalType === kind);
    expect(virtual).toBeDefined();
    expect(model.edges).toContainEqual(
      expect.objectContaining({ source: virtual!.id, target: '[dbo].[spetl]' }),
    );
  });

  it('adds exactly the two virtual nodes to the three real ones', () => {
    expect(built().nodes).toHaveLength(5);
  });
});

describe('virtual-node suppression', () => {
  const externalObjects = () => [
    table('[dbo].[Sales]'),
    procedure('[dbo].[spLoad]', `CREATE PROCEDURE [dbo].[spLoad] AS
      SELECT * FROM OPENROWSET(BULK 'https://lake/data.parquet', FORMAT='PARQUET') AS r
      UNION ALL SELECT * FROM OtherDB.dbo.Remote`),
  ];
  const externalDeps = [{ sourceName: '[dbo].[spLoad]', targetName: '[dbo].[Sales]' }];

  it('creates none when externalRefsEnabled is false', () => {
    const built = buildModel(PARSE_RULES, externalObjects(), externalDeps, undefined, undefined, false);
    expect(built.nodes.filter(node => node.externalType === 'file' || node.externalType === 'db')).toEqual([]);
    expect(built.nodes).toHaveLength(2);
  });

  it('creates virtual nodes regardless of real node count — no admission budget', () => {
    const built = buildModel(PARSE_RULES, 
      [table('[dbo].[Sales]'), table('[dbo].[Products]'), externalObjects()[1]],
      [{ sourceName: '[dbo].[spLoad]', targetName: '[dbo].[Sales]' }],
      undefined, undefined, true,
    );
    const virtual = built.nodes.filter(node => node.externalType === 'file' || node.externalType === 'db');
    expect(virtual.length).toBeGreaterThan(0);
    expect(built.nodes).toHaveLength(3 + virtual.length);
  });
});

describe('CLR method suppression', () => {
  it.each([
    ['HierarchyID GetAncestor', '[EMP_cte].[OrganizationNode].[GetAncestor]'],
    ['HierarchyID ToString', '[EMP_cte].[OrganizationNode].[ToString]'],
    ['HierarchyID GetLevel', '[EMP_cte].[OrganizationNode].[GetLevel]'],
    ['XML nodes', '[jc].[Resume].[nodes]'],
    ['XML value', '[ref].[col].[value]'],
    ['Geometry STDistance', '[loc].[point].[STDistance]'],
  ])('creates no cross-database node for a DMV-reported %s call', (_label, targetName) => {
    const built = buildModel(PARSE_RULES, 
      [procedure('[dbo].[spTest]', 'CREATE PROCEDURE [dbo].[spTest] AS SELECT 1')],
      [{ sourceName: '[dbo].[spTest]', targetName }],
    );
    expect(built.nodes.find(node => node.externalType === 'db')).toBeUndefined();
  });

  it('creates no cross-database node for CLR method calls captured from a SQL body', () => {
    const built = buildModel(PARSE_RULES, 
      [
        procedure('[dbo].[spHierarchy]', `
          CREATE PROCEDURE [dbo].[spHierarchy] AS
          SELECT EMP_cte.OrganizationNode.GetAncestor(1),
                 EMP_cte.OrganizationNode.ToString(),
                 jc.Resume.nodes('/n:n/@id', 'varchar(max)'),
                 loc.point.STDistance(geography::Point(0,0,4326))
          FROM dbo.Employees
        `),
        table('[dbo].[Employees]'),
      ],
      [{ sourceName: '[dbo].[spHierarchy]', targetName: '[dbo].[Employees]' }],
    );
    expect(built.nodes.filter(node => node.externalType === 'db')).toEqual([]);
  });

  it('still creates a node for a genuine cross-database INSERT — the filter is name-based', () => {
    const built = buildModel(PARSE_RULES, 
      [
        procedure('[dbo].[spArchive]', `
          CREATE PROCEDURE [dbo].[spArchive] AS
          INSERT INTO ArchiveDB.dbo.ArchivedSales
          SELECT * FROM dbo.Source
        `),
        table('[dbo].[Source]'),
      ],
      [{ sourceName: '[dbo].[spArchive]', targetName: '[dbo].[Source]' }],
    );
    const dbNodes = built.nodes.filter(node => node.externalType === 'db');
    expect(dbNodes).toHaveLength(1);
    expect(dbNodes[0].externalDatabase).toBe('archivedb');
  });

  it('still creates a node for a genuine bracketed three-part reference', () => {
    const built = buildModel(PARSE_RULES, 
      [procedure('[dbo].[spCrossDb]', 'CREATE PROCEDURE [dbo].[spCrossDb] AS SELECT * FROM [OtherDB].[dbo].[FactSales]')],
      [],
    );
    const dbNodes = built.nodes.filter(node => node.externalType === 'db');
    expect(dbNodes).toHaveLength(1);
    expect(dbNodes[0].externalDatabase).toBe('otherdb');
  });
});

describe('qualified names matching a local object', () => {
  it.each([
    ['procedure calling itself recursively', 'procedure', 'CREATE PROCEDURE [dbo].[pSelf] AS EXEC MyDb.dbo.pSelf', '[dbo].[pSelf]', null],
    ['view reading itself by three-part name', 'view', 'CREATE VIEW [dbo].[vSelf] AS SELECT * FROM MyDb.dbo.vSelf', '[dbo].[vSelf]', null],
    ['view reading its remote namesake', 'view', 'CREATE VIEW [dbo].[vSelf] AS SELECT * FROM Srv.MyDb.dbo.vSelf', '[dbo].[vSelf]', '[Srv].[MyDb].[dbo].[vSelf]'],
  ] as const)('creates no self-loop edge for a %s', (_label, type, bodyScript, fullName, remote) => {
    for (const caseSensitive of [false, true]) {
      const objects = [{ fullName, type, bodyScript } as BuildObject];
      const disabled = buildModel(PARSE_RULES, objects, [], undefined, 'MyDb', false, undefined, caseSensitive);
      expect(disabled.edges).toEqual([]);
      expect(disabled.nodes.filter(node => node.externalType === 'db')).toEqual([]);
      const enabled = buildModel(PARSE_RULES, objects, [], undefined, 'MyDb', true, undefined, caseSensitive);
      expect(enabled.edges.map(e => [e.source, e.target])).toEqual(remote ? [
        caseSensitive ? [remote, fullName] : [remote.toLowerCase(), fullName.toLowerCase()],
      ] : []);
    }
  });

  it('still links a three-part reference to another local object', () => {
    const model = buildModel(PARSE_RULES, 
      [procedure('[dbo].[pLoad]', 'CREATE PROCEDURE [dbo].[pLoad] AS SELECT * FROM MyDb.dbo.Src'), table('[dbo].[Src]')],
      [], undefined, 'MyDb');
    expect(model.edges.some(edge => edge.source === '[dbo].[src]' && edge.target === '[dbo].[pload]')).toBe(true);
  });
});
