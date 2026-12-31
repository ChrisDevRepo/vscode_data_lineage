/**
 * DMV Extractor test — uses synthetic DMV data to verify model building.
 */

import { readFileSync } from 'fs';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { buildModelFromDmv, buildSchemaPreview, validateQueryResult } from '../../../src/engine/dmvExtractor';
import { DMV_TYPE_MAP, ELEMENT_TYPE_MAP, OBJECT_TYPES, formatColumnType } from '../../../src/engine/types';
import type { DmvResults } from '../../../src/engine/dmvExtractor';
import type { SimpleExecuteResult, IDbColumn } from '../../../src/types/database';
import { expandSchemaPlaceholder, validateSchemaPlaceholder } from '../../../src/utils/sql';
import { isPhase2Query, type DmvQuery } from '../../../src/engine/connectionManager';
import { PARSE_RULES, linksOf, dmvColumnNames, makeDmvResult, rootPath } from '../helpers/testUtils';

describe('DMV Extractor', () => {

function buildSyntheticResults(): DmvResults {
  const nodesRows = [
    ['dbo', 'Customers', 'U ', null],
    ['dbo', 'Orders', 'U ', null],
    ['dbo', 'Products', 'U ', null],
    ['dbo', 'vActiveCustomers', 'V ', 'CREATE VIEW [dbo].[vActiveCustomers] AS\nSELECT * FROM [dbo].[Customers] WHERE Active = 1'],
    ['sales', 'uspGetOrdersByCustomer', 'P ', 'CREATE PROCEDURE [sales].[uspGetOrdersByCustomer]\nAS\nSELECT o.* FROM [dbo].[Orders] o\nINNER JOIN [dbo].[Customers] c ON o.CustomerId = c.Id'],
    ['sales', 'uspCreateOrder', 'P ', 'CREATE PROCEDURE [sales].[uspCreateOrder]\nAS\nINSERT INTO [dbo].[Orders] (CustomerId, ProductId)\nSELECT c.Id, p.Id FROM [dbo].[Customers] c\nCROSS JOIN [dbo].[Products] p'],
  ];

  const columnsRows = [
    ['dbo', 'Customers', '1', 'Id', 'int', '4', '10', '0', '0', '1', '0'],
    ['dbo', 'Customers', '2', 'Name', 'nvarchar', '200', '0', '0', '1', '0', '0'],
    ['dbo', 'Customers', '3', 'Active', 'bit', '1', '1', '0', '0', '0', '0'],
    ['dbo', 'Orders', '1', 'OrderId', 'int', '4', '10', '0', '0', '1', '0'],
    ['dbo', 'Orders', '2', 'CustomerId', 'int', '4', '10', '0', '0', '0', '0'],
    ['dbo', 'Orders', '3', 'ProductId', 'int', '4', '10', '0', '0', '0', '0'],
    ['dbo', 'Products', '1', 'Id', 'int', '4', '10', '0', '0', '1', '0'],
    ['dbo', 'Products', '2', 'Name', 'nvarchar', '510', '0', '0', '0', '0', '0'],
  ];

  const depsRows = [
    ['dbo', 'vActiveCustomers', 'dbo', 'Customers'],
    ['sales', 'uspGetOrdersByCustomer', 'dbo', 'Orders'],
    ['sales', 'uspGetOrdersByCustomer', 'dbo', 'Customers'],
    ['sales', 'uspCreateOrder', 'dbo', 'Orders'],
    ['sales', 'uspCreateOrder', 'dbo', 'Customers'],
    ['sales', 'uspCreateOrder', 'dbo', 'Products'],
  ];

  return {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, columnsRows),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, depsRows),
  };
}

  it('resolves BULK files under the named sources, retaining separate identities without catalog access', () => {
    const nodes = makeDmvResult(['schema_name', 'object_name', 'type_code', 'body_script'], [
      ['dbo', 'EastLoad', 'P', "BULK INSERT dbo.T FROM 'Orders.csv' WITH (FORMAT='CSV', DATA_SOURCE=N'east');"],
      ['dbo', 'WestLoad', 'P', "BULK INSERT dbo.T FROM 'Orders.csv' WITH (DATA_SOURCE='West', FORMAT='CSV');"],
      ['dbo', 'T', 'U', null],
    ]);
    const dataSources = makeDmvResult(['name', 'location'], [
      ['East', 'https://store/east?sig=hidden'], ['West', 'https://store/west/'],
    ]);
    const input = { ...buildSyntheticResults(), nodes, dependencies: makeDmvResult([], []) };
    const model = buildModelFromDmv(PARSE_RULES, { ...input, dataSources });
    expect(linksOf(model)).toEqual([
      'eastload>t', 'https://store/east/orders.csv>eastload', 'https://store/west/orders.csv>westload', 'westload>t',
    ]);
    expect(JSON.stringify(model)).not.toContain('hidden');
    const unresolved = buildModelFromDmv(PARSE_RULES, input);
    expect(unresolved.nodes.filter(n => n.externalType === 'file')).toHaveLength(2);
  });

  it.each([
    ['T10:00.csv', 'https://store/east/T10:00.csv'],
    ['C:\\in\\a.csv', 'C:\\in\\a.csv'],
    ['https://other/a.csv', 'https://other/a.csv'],
  ])('a BULK name is relative to its data source also with a colon: %s', (path, shown) => {
    const nodes = makeDmvResult(['schema_name', 'object_name', 'type_code', 'body_script'], [
      ['dbo', 'Load', 'P', `BULK INSERT dbo.T FROM '${path}' WITH (DATA_SOURCE='East');`],
    ]);
    const dataSources = makeDmvResult(['name', 'location'], [['East', 'https://store/east']]);
    const input = { ...buildSyntheticResults(), nodes, dependencies: makeDmvResult([], []), dataSources };
    const model = buildModelFromDmv(PARSE_RULES, input);
    expect(model.nodes.find(n => n.externalType === 'file')?.externalUrl).toBe(shown);
  });

  it('probes catalog case sensitivity directly on the built-in dbo schema', () => {
    const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: DmvQuery[] };
    const probe = config.queries.find(q => q.name === 'platform-info')?.sql.replace(/\s+/g, ' ');
    expect(probe).toContain("CASE WHEN name = N'DBO' THEN 0 ELSE 1 END AS identifier_case_sensitive");
    expect(probe).toContain('FROM sys.schemas WHERE schema_id = 1');
    expect(probe).not.toMatch(/sql_variant/i);
  });

  it('imports the bundled four-column result without legacy collation fields', () => {
    const platformInfo = makeDmvResult(
      ['engine_edition', 'major_version', 'edition', 'identifier_case_sensitive'],
      [['11', null, null, '1']],
    );
    const model = buildModelFromDmv(PARSE_RULES, { ...buildSyntheticResults(), platformInfo });
    expect(model.dbPlatform).toBe('Fabric Data Warehouse');
    expect(model.identifierCaseSensitive).toBe(true);
  });

  it.each([
    { flag: '1', style: '196609', count: 2 },
    { flag: '0', style: '196608', count: 1 },
    { flag: '1x', style: '196608', count: 2 },
    { flag: '2', style: '', count: 1 },
    { flag: '', style: '', count: 1 },
  ])('uses the checked catalog flag "$flag" before legacy style "$style" in both phases', ({ flag, style, count }) => {
    const platformInfo = makeDmvResult(
      ['engine_edition', 'major_version', 'edition', 'IDENTIFIER_CASE_SENSITIVE', 'identifier_collation', 'identifier_comparison_style'],
      [['3', '16', 'Enterprise', flag === '' ? null : flag, 'Latin1_General_100_CS_AS', style]],
    );
    const preview = makeDmvResult(['schema_name', 'type_code', 'object_count'], [
      ['Sales', 'U', '1'], ['sales', 'U', '1'],
    ]);
    expect(buildSchemaPreview(preview, platformInfo).schemas).toHaveLength(count);
    const model = buildModelFromDmv(PARSE_RULES, { ...buildSyntheticResults(), platformInfo });
    expect(model.identifierCaseSensitive ?? false).toBe(count === 2);
    expect(model.dbPlatform).toBe('SQL Server 2022');
  });

function testBuildModelFromDmv() {
  const results = buildSyntheticResults();
  const model = buildModelFromDmv(PARSE_RULES, results);

  expect(model.nodes.length, 'Should have 6 nodes').toBe(6);
  const tables = model.nodes.filter(n => n.type === 'table');
  const views = model.nodes.filter(n => n.type === 'view');
  const procs = model.nodes.filter(n => n.type === 'procedure');
  expect(tables.length, 'Should have 3 tables').toBe(3);
  expect(views.length, 'Should have 1 view').toBe(1);
  expect(procs.length, 'Should have 2 procedures').toBe(2);

  expect(model.schemas.length, 'Should have 2 schemas').toBe(2);
  const dboSchema = model.schemas.find(s => s.name === 'dbo');
  const salesSchema = model.schemas.find(s => s.name === 'sales');
  expect(dboSchema !== undefined, 'dbo schema found').toBe(true);
  expect(salesSchema !== undefined, 'sales schema found').toBe(true);
  expect(dboSchema!.nodeCount, 'dbo has 4 nodes').toBe(4);
  expect(salesSchema!.nodeCount, 'sales has 2 nodes').toBe(2);

  const customerNode = model.nodes.find(n => n.name === 'Customers');
  expect(customerNode?.id, 'Customer ID normalized to lowercase').toBe('[dbo].[customers]');
  expect(customerNode?.schema, 'Customer schema preserved in catalog-original casing').toBe('dbo');

  expect(Object.keys(model.catalog).length >= model.nodes.length, 'Catalog has at least one entry per node').toBe(true);
  expect(Object.keys(model.neighborIndex).length > 0, 'NeighborIndex populated').toBe(true);

  const viewId = '[dbo].[vactivecustomers]';
  expect(model.neighborIndex[viewId]?.in.includes('[dbo].[customers]'), 'neighborIndex: Customers → vActiveCustomers').toBe(true);
  expect(model.catalog['[dbo].[customers]']?.schema === 'dbo', 'catalog: Customers schema is dbo').toBe(true);

  expect(model.edges.length > 0, `Has ${model.edges.length} edges`).toBe(true);

  const viewEdge = model.edges.find(e =>
    e.source === '[dbo].[customers]' && e.target === '[dbo].[vactivecustomers]'
  );
  expect(viewEdge !== undefined, 'View has inbound edge from Customers').toBe(true);

  const spReadOrders = model.edges.find(e =>
    e.source === '[dbo].[orders]' && e.target === '[sales].[uspgetordersbycustomer]'
  );
  expect(spReadOrders !== undefined, 'SP uspGetOrdersByCustomer reads Orders').toBe(true);

  const spReadCustomers = model.edges.find(e =>
    e.source === '[dbo].[customers]' && e.target === '[sales].[uspgetordersbycustomer]'
  );
  expect(spReadCustomers !== undefined, 'SP uspGetOrdersByCustomer reads Customers').toBe(true);

  const spWriteOrders = model.edges.find(e =>
    e.source === '[sales].[uspcreateorder]' && e.target === '[dbo].[orders]'
  );
  expect(spWriteOrders !== undefined, 'SP uspCreateOrder writes to Orders').toBe(true);

  const spReadCustomers2 = model.edges.find(e =>
    e.source === '[dbo].[customers]' && e.target === '[sales].[uspcreateorder]'
  );
  expect(spReadCustomers2 !== undefined, 'SP uspCreateOrder reads Customers').toBe(true);

  const spReadProducts = model.edges.find(e =>
    e.source === '[dbo].[products]' && e.target === '[sales].[uspcreateorder]'
  );
  expect(spReadProducts !== undefined, 'SP uspCreateOrder reads Products').toBe(true);

  expect(model.parseStats !== undefined, 'Parse stats present').toBe(true);
  expect(model.parseStats!.spDetails.length, '2 SPs in parse details').toBe(2);

  const ordersNode = model.nodes.find(n => n.name === 'Orders');
  expect(!!ordersNode?.columns?.some(c => c.name === 'OrderId'), 'Orders table has OrderId column').toBe(true);
  expect(!!ordersNode?.columns?.some(c => c.type.includes('int')), 'Orders table has int type column').toBe(true);

  expect(model.warnings === undefined, 'No warnings for valid data').toBe(true);

  const emptyResults: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, []),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, []),
  };
  const emptyModel = buildModelFromDmv(PARSE_RULES, emptyResults);
  expect(emptyModel.nodes.length, 'Empty DB has 0 nodes').toBe(0);
  expect(emptyModel.edges.length, 'Empty DB has 0 edges').toBe(0);
  expect(emptyModel.warnings !== undefined && emptyModel.warnings.length > 0, 'Empty DB produces warning').toBe(true);

  const dupResults: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, [
      ['dbo', 'Customers', 'U ', null],
      ['dbo', 'Customers', 'U ', null],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, []),
  };
  expect(buildModelFromDmv(PARSE_RULES, dupResults).nodes.length, 'Duplicate nodes are deduplicated').toBe(1);

  const selfRefResults: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, [['dbo', 'MyTable', 'U ', null]]),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies,
      [['dbo', 'MyTable', 'dbo', 'MyTable']]),
  };
  expect(buildModelFromDmv(PARSE_RULES, selfRefResults).edges.length, 'Self-references produce no edges').toBe(0);
}

function testValidateQueryResult() {

  const validCases: [string, string[]][] = [
    ['nodes', ['schema_name', 'object_name', 'type_code', 'body_script']],
    ['dependencies', ['referencing_schema', 'referencing_name', 'referenced_schema', 'referenced_name']],
    ['constraints', ['schema_name', 'table_name', 'constraint_type', 'constraint_name', 'column_name', 'column_ordinal', 'ref_schema', 'ref_table', 'ref_column', 'on_delete']],
    ['platform-info', ['engine_edition', 'major_version', 'edition']],
  ];
  for (const [name, colNames] of validCases) {
    expect(validateQueryResult(name, makeDmvResult(colNames, [])).length, `Valid ${name}: no missing`).toBe(0);
  }

  const missing = validateQueryResult('nodes', makeDmvResult(['schema_name', 'object_name'], []));
  expect(missing.length, 'Invalid nodes: 2 missing').toBe(2);
  expect(
    validateQueryResult('platform-info', makeDmvResult(['engine_edition'], [])).length,
    'Invalid platform-info: 2 missing',
  ).toBe(2);

  expect(validateQueryResult('nodes', makeDmvResult(['Schema_Name', 'Object_Name', 'Type_Code', 'Body_Script'], [])).length, 'Case-insensitive').toBe(0);

  expect(validateQueryResult('unknown', makeDmvResult([], [])).length, 'Unknown query: no missing').toBe(0);
}

function testFormatColumnType() {

  const cases: [string, string, string, string, string][] = [
    ['int',       '4',   '10', '0', 'int'],
    ['bigint',    '8',   '19', '0', 'bigint'],
    ['bit',       '1',   '1',  '0', 'bit'],
    ['datetime',  '8',   '23', '3', 'datetime'],
    ['varchar',   '50',  '0',  '0', 'varchar(50)'],
    ['varchar',   '-1',  '0',  '0', 'varchar(max)'],
    ['nvarchar',  '200', '0',  '0', 'nvarchar(100)'],  // bytes ÷ 2
    ['nvarchar',  '-1',  '0',  '0', 'nvarchar(max)'],
    ['nchar',     '20',  '0',  '0', 'nchar(10)'],      // bytes ÷ 2
    ['varbinary', '-1',  '0',  '0', 'varbinary(max)'],
    ['decimal',   '9',   '18', '2', 'decimal(18,2)'],
    ['numeric',   '9',   '10', '0', 'numeric(10,0)'],
  ];
  for (const [type, len, prec, scale, expected] of cases) {
    expect(formatColumnType(type, len, prec, scale), expected).toBe(expected);
  }
}

function testFallbackBodyDirection() {

  const nodesRows = [
    ['dbo', 'WriteTarget', 'U ', null],
    ['dbo', 'ReadSource',  'U ', null],
    ['dbo', 'TestFallbackSP', 'P ',
      'CREATE PROCEDURE dbo.TestFallbackSP AS UPDATE WriteTarget SET x = 1; SELECT * FROM ReadSource'],
  ];

  const depsRows = [
    ['dbo', 'TestFallbackSP', 'dbo', 'WriteTarget'],
    ['dbo', 'TestFallbackSP', 'dbo', 'ReadSource'],
  ];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, depsRows),
  };

  const model = buildModelFromDmv(PARSE_RULES, results);

  const writeEdge = model.edges.find(e =>
    e.source === '[dbo].[testfallbacksp]' && e.target === '[dbo].[writetarget]'
  );
  expect(writeEdge !== undefined, 'Fallback: unqualified UPDATE → WRITE edge (SP → table)').toBe(true);

  const readEdge = model.edges.find(e =>
    e.source === '[dbo].[readsource]' && e.target === '[dbo].[testfallbacksp]'
  );
  expect(readEdge !== undefined, 'Fallback: unqualified FROM → READ edge (table → SP)').toBe(true);
}

function testCrossSchemaReference() {

  const nodesRows = [
    ['HumanResources', 'uspUpdateEmployeePersonalInfo', 'P ',
      'CREATE PROCEDURE [HumanResources].[uspUpdateEmployeePersonalInfo] AS BEGIN EXECUTE [dbo].[uspLogError]; END'],
  ];

  const depsRows = [
    ['HumanResources', 'uspUpdateEmployeePersonalInfo', 'dbo', 'uspLogError'],
  ];

  const unlisted: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, depsRows),
  };

  const unresolved = buildModelFromDmv(PARSE_RULES, unlisted);

  const missing = unresolved.parseStats?.spDetails.find(d => d.name.toLowerCase() === 'humanresources.uspupdateemployeepersonalinfo');
  expect(missing !== undefined, 'spDetails entry found for SP').toBe(true);
  const hasUnresolved = missing?.unrelated.some(r => r.toLowerCase().includes('usplogerror'));
  expect(hasUnresolved === true,
    `spDetails.unrelated contains uspLogError (got: ${JSON.stringify(missing?.unrelated)})`).toBe(true);

  const unknownId = '[dbo].[usplogerror]';
  expect(unresolved.neighborIndex[unknownId] === undefined,
    'No neighborIndex entry for unknown dbo.uspLogError').toBe(true);

  const allObjectsCols = ['schema_name', 'object_name', 'type_code'];
  const allObjectsRows = [
    ['dbo', 'uspLogError', 'P '],
    ['HumanResources', 'uspUpdateEmployeePersonalInfo', 'P '],
  ];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, depsRows),
    allObjects: makeDmvResult(allObjectsCols, allObjectsRows),
  };

  const model = buildModelFromDmv(PARSE_RULES, results);

  const spId = '[humanresources].[uspupdateemployeepersonalinfo]';
  const logErrId = '[dbo].[usplogerror]';

  const detail = model.parseStats?.spDetails.find(d => d.name.toLowerCase() === 'humanresources.uspupdateemployeepersonalinfo');
  expect(detail !== undefined, 'spDetails entry found for SP').toBe(true);
  expect(detail!.unrelated.every(r => !r.toLowerCase().includes('usplogerror')),
    `spDetails.unrelated must NOT contain uspLogError (got: ${JSON.stringify(detail?.unrelated)})`).toBe(true);

  const logErrNeighbors = model.neighborIndex[logErrId];
  expect(logErrNeighbors !== undefined, 'neighborIndex entry exists for known dbo.uspLogError').toBe(true);
  const linked = [...(logErrNeighbors?.in ?? []), ...(logErrNeighbors?.out ?? [])];
  expect(linked.includes(spId),
    `dbo.uspLogError is linked to the SP in the neighbor index (got: ${JSON.stringify(logErrNeighbors)})`).toBe(true);
}

function testExternalTableNodes() {

  const nodesRows = [
    ['dbo', 'LocalOrders', 'U ', null],
    ['ext', 'ExternalSales', 'ET', null],
    ['dbo', 'uspLoadSales', 'P ',
      'CREATE PROCEDURE [dbo].[uspLoadSales] AS\nINSERT INTO [dbo].[LocalOrders]\nSELECT * FROM [ext].[ExternalSales]'],
    ['dbo', 'SourceData', 'U ', null],
    ['ext', 'ExportTarget', 'ET', null],
    ['dbo', 'uspExportData', 'P ',
      'CREATE PROCEDURE [dbo].[uspExportData] AS\nINSERT INTO [ext].[ExportTarget]\nSELECT * FROM [dbo].[SourceData]'],
  ];

  const depsRows = [
    ['dbo', 'uspLoadSales', 'dbo', 'LocalOrders'],
    ['dbo', 'uspLoadSales', 'ext', 'ExternalSales'],
    ['dbo', 'uspExportData', 'dbo', 'SourceData'],
    ['dbo', 'uspExportData', 'ext', 'ExportTarget'],
  ];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult(dmvColumnNames.dependencies, depsRows),
  };

  const model = buildModelFromDmv(PARSE_RULES, results);

  expect(model.nodes.length, '2 tables, 2 external, 2 SPs').toBe(6);
  const extNodes = model.nodes.filter(n => n.type === 'external');
  expect(extNodes.length, 'Should have 2 external nodes').toBe(2);

  const extNode = extNodes.find(n => n.name === 'ExternalSales');
  expect(extNode !== undefined, 'External node exists').toBe(true);
  expect(extNode?.schema, 'External node has correct schema').toBe('ext');
  expect(extNode?.name, 'External node has correct name (original casing)').toBe('ExternalSales');
  expect(extNode?.id, 'External node ID is lowercase-normalized').toBe('[ext].[externalsales]');
  expect(extNode?.externalType, 'External node has externalType=et').toBe('et');
  expect(extNode?.bodyScript === undefined || extNode?.bodyScript === null,
    'External node has no bodyScript (ET has no SQL body)').toBe(true);

  const extSchema = model.schemas.find(s => s.name === 'ext');
  expect(extSchema !== undefined, 'ext schema present in schemas').toBe(true);
  expect(extSchema?.types?.external ?? 0, 'ext schema counts 2 external nodes').toBe(2);

  const extId = '[ext].[externalsales]';
  const catEntry = model.catalog[extId];
  expect(catEntry !== undefined, 'External node in catalog').toBe(true);
  expect(catEntry?.type, 'catalog entry type=external').toBe('external');

  const readEdge = model.edges.find(e =>
    e.source === extId && e.target === '[dbo].[uspLoadsales]'.toLowerCase()
  );
  expect(readEdge !== undefined,
    `Read edge external → SP exists (edges: ${model.edges.map(e => `${e.source}→${e.target}`).join(', ')})`).toBe(true);

  const writeEdge = model.edges.find(e =>
    e.source === '[dbo].[uspLoadsales]'.toLowerCase() && e.target === '[dbo].[localorders]'
  );
  expect(writeEdge !== undefined, 'Write edge SP → LocalOrders exists').toBe(true);

  const spId = '[dbo].[uspLoadsales]'.toLowerCase();
  const extNeighbors = model.neighborIndex[extId];
  expect(extNeighbors !== undefined, 'neighborIndex entry for external node').toBe(true);
  expect(extNeighbors?.out.includes(spId),
    `External node out-neighbors include SP (got: ${JSON.stringify(extNeighbors?.out)})`).toBe(true);

  const links = model.edges.map(e => `${e.source}→${e.target}`);
  expect(links, 'write edge SP → external table').toContain('[dbo].[uspexportdata]→[ext].[exporttarget]');
  expect(links, 'read edge local table → SP').toContain('[dbo].[sourcedata]→[dbo].[uspexportdata]');
}

function buildConstraintsResult(): SimpleExecuteResult {
  const constraintCols = [
    'schema_name', 'table_name', 'constraint_type', 'constraint_name',
    'column_name', 'column_ordinal', 'ref_schema', 'ref_table', 'ref_column', 'on_delete',
  ];
  const rows = [
    ['dbo', 'Orders', 'FK', 'FK_Orders_Customers',
      'CustomerId', '1', 'dbo', 'Customers', 'Id', 'NO ACTION'],
    ['dbo', 'Orders', 'FK', 'FK_Orders_Products',
      'ProductId', '1', 'dbo', 'Products', 'Id', 'CASCADE'],
    ['dbo', 'Customers', 'UQ', 'UQ_Customers_Name',
      'Name', '1', null, null, null, null],
    ['dbo', 'Products', 'CK', 'CK_Products_Id',
      'Id', null, null, null, null, null],
  ];
  return makeDmvResult(constraintCols, rows);
}

function testConstraintMapsEnrichColumns() {

  const baseResults = buildSyntheticResults();
  const resultsWithConstraints: DmvResults = {
    ...baseResults,
    constraints: buildConstraintsResult(),
  };
  const model = buildModelFromDmv(PARSE_RULES, resultsWithConstraints);

  const customersNode = model.nodes.find(n => n.name === 'Customers');
  expect(customersNode !== undefined, 'Customers node found').toBe(true);
  expect(!!customersNode?.columns?.some(c => c.unique !== undefined && c.unique !== ''), 'Customers has UQ flag on column').toBe(true);
  expect(customersNode?.fks !== undefined && customersNode.fks.length === 0, 'Customers has empty fks array (no FKs)').toBe(true);

  const ordersNode = model.nodes.find(n => n.name === 'Orders');
  expect(ordersNode !== undefined, 'Orders node found').toBe(true);
  expect((ordersNode?.fks?.length ?? 0) > 0, 'Orders has FK constraints').toBe(true);
  expect(ordersNode!.fks!.some(fk => fk.name === 'FK_Orders_Customers'), 'Orders has FK_Orders_Customers').toBe(true);
  expect(ordersNode!.fks!.some(fk => fk.name === 'FK_Orders_Products'), 'Orders has FK_Orders_Products').toBe(true);
  expect(ordersNode!.fks!.some(fk => fk.onDelete === 'CASCADE'), 'Orders FK has CASCADE on delete').toBe(true);
  expect(ordersNode!.fks!.some(fk => fk.refTable === 'Customers'), 'Orders FK references Customers').toBe(true);

  const productsNode = model.nodes.find(n => n.name === 'Products');
  expect(productsNode !== undefined, 'Products node found').toBe(true);
  expect(!!productsNode?.columns?.some(c => c.check !== undefined && c.check !== ''), 'Products has CK flag on column').toBe(true);

  const noConstraintResults = buildSyntheticResults();  // no constraints field
  const noConstraintModel = buildModelFromDmv(PARSE_RULES, noConstraintResults);
  const ordersNoConst = noConstraintModel.nodes.find(n => n.name === 'Orders');
  expect(ordersNoConst !== undefined, 'Orders node found without constraints').toBe(true);
  expect(ordersNoConst?.fks === undefined || ordersNoConst.fks.length === 0, 'No FKs when constraints absent').toBe(true);
  expect(!ordersNoConst?.columns?.some(c => c.unique !== undefined && c.unique !== ''), 'No UQ flags when constraints absent').toBe(true);
  expect(!!ordersNoConst?.columns?.some(c => c.name === 'OrderId'), 'Columns still present without constraints').toBe(true);
}

function testCrossDbDepsFromDmv() {

  const nodesRows = [
    ['dbo', 'Sales', 'U ', null],
    ['dbo', 'spLoadFromArchive', 'P ',
      'CREATE PROCEDURE [dbo].[spLoadFromArchive] AS\nINSERT INTO [dbo].[Sales]\nSELECT * FROM [ArchiveDB].[dbo].[ArchivedSales]\nEXEC [ArchiveDB].[dbo].[uspPurge]'],
  ];

  const depsRows = [
    ['dbo', 'spLoadFromArchive', 'dbo', 'Sales', null],
    ['dbo', 'spLoadFromArchive', 'dbo', 'ArchivedSales', 'ArchiveDB'],
    ['dbo', 'spLoadFromArchive', 'dbo', 'uspPurge', 'ArchiveDB'],
  ];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult([...dmvColumnNames.dependencies, 'referenced_database'], depsRows),
  };

  const model = buildModelFromDmv(PARSE_RULES, results);

  const crossDbNode = model.nodes.find(n => n.externalType === 'db' && n.name.toLowerCase() === 'archivedsales');
  expect(crossDbNode !== undefined, 'CrossDB-DMV: virtual db node created from referenced_database').toBe(true);
  expect(crossDbNode?.externalDatabase?.toLowerCase(), 'CrossDB-DMV: externalDatabase set correctly').toBe('archivedb');
  expect(crossDbNode?.schema, 'CrossDB-DMV: remote schema').toBe('dbo');
  expect(crossDbNode?.name.toLowerCase(), 'CrossDB-DMV: remote object name').toBe('archivedsales');

  const crossDbEdge = model.edges.find(e =>
    e.target === '[dbo].[sploadfromarchive]' && e.source === crossDbNode!.id
  );
  expect(crossDbEdge !== undefined,
    `CrossDB-DMV: cross-DB → SP edge exists (edges: ${model.edges.map(e => `${e.source}→${e.target}`).join(', ')})`).toBe(true);

  const localEdge = model.edges.find(e =>
    e.source === '[dbo].[sploadfromarchive]' && e.target === '[dbo].[sales]'
  );
  expect(localEdge !== undefined, 'CrossDB-DMV: local SP → Sales write edge exists').toBe(true);

  expect(model.nodes.length, 'CrossDB-DMV: 2 real + 2 virtual = 4 nodes').toBe(4);
  const purge = model.nodes.find(n => n.name.toLowerCase() === 'usppurge')!;
  expect(model.edges.filter(e => e.source === purge.id || e.target === purge.id),
    'CrossDB-DMV: a call to another database is one outbound call')
    .toEqual([{ source: '[dbo].[sploadfromarchive]', target: purge.id, type: 'exec' }]);
}

function testCrossDbSameDbSuppression() {

  const nodesRows = [
    ['dbo', 'Sales', 'U ', null],
    ['dbo', 'ArchivedSales', 'U ', null],
    ['dbo', 'spLoad', 'P ',
      'CREATE PROCEDURE [dbo].[spLoad] AS SELECT * FROM [dbo].[ArchivedSales]'],
  ];

  const depsRows = [
    ['dbo', 'spLoad', 'dbo', 'ArchivedSales', 'MyDB'],
    ['dbo', 'spLoad', 'dbo', 'Sales', null],
  ];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult([...dmvColumnNames.dependencies, 'referenced_database'], depsRows),
  };

  const model = buildModelFromDmv(PARSE_RULES, results, 'MyDB');
  expect(model.nodes.some(n => n.externalType === 'db'), 'CrossDB-SameDB: no virtual node when referenced_database = currentDatabase').toBe(false);
  expect(model.edges).toContainEqual(expect.objectContaining({ source: '[dbo].[archivedsales]', target: '[dbo].[spload]' }));
  expect(model.nodes.length, 'CrossDB-SameDB: only 3 real nodes').toBe(3);
}

it('builds a model from DMV results', testBuildModelFromDmv);
it('validates query results against their required columns', testValidateQueryResult);
it('formats column types', testFormatColumnType);
it('falls back to body-derived edge direction', testFallbackBodyDirection);
it('resolves a cross-schema reference only when the catalog knows the object', testCrossSchemaReference);
it('creates external table nodes and keeps their read and write direction', testExternalTableNodes);
it('derives cross-database dependencies from DMV rows', testCrossDbDepsFromDmv);
it.each([
  ['with', [['dbo', 'spRun', 'dbo', 'uspStep', 'MyDB']]],
  ['without', []],
])('reads a call that names the loaded database as a call, %s its catalog row', (_name, depsRows) => {
  const model = buildModelFromDmv(PARSE_RULES, {
    nodes: makeDmvResult(dmvColumnNames.nodes, [
      ['dbo', 'spRun', 'P ', 'CREATE PROCEDURE [dbo].[spRun] AS EXEC [MyDB].[dbo].[uspStep]'],
      ['dbo', 'uspStep', 'P ', 'CREATE PROCEDURE [dbo].[uspStep] AS SELECT 1'],
    ]),
    columns: makeDmvResult(dmvColumnNames.columns, []),
    dependencies: makeDmvResult([...dmvColumnNames.dependencies, 'referenced_database'], depsRows),
  }, 'MyDB');
  expect(model.edges).toEqual([{ source: '[dbo].[sprun]', target: '[dbo].[uspstep]', type: 'exec' }]);
});
it('suppresses a cross-database reference to the current database', testCrossDbSameDbSuppression);
it('enriches columns from constraint maps', testConstraintMapsEnrichColumns);

it('builds unique keys from the unique-index rows alone, each column set once, and marks columns by constraint only', () => {
  const constraints = buildConstraintsResult();
  const uqRows = [
    ['Orders', 'UQ_A', 'CustomerId', '1'], ['Orders', 'UQ_A', 'ProductId', '2'],
    ['Orders', 'UQ_B', 'CustomerId', '1'], ['Orders', 'UQ_B', 'OrderId', '2'],
  ].map(([table, name, column, ordinal]) => ['dbo', table, 'UQ', name, column, ordinal, null, null, null, null]);
  const added = makeDmvResult(constraints.columnInfo.map(c => c.columnName), uqRows);
  const withConstraints = { ...constraints, rows: [...constraints.rows, ...added.rows] };
  const node = (model: ReturnType<typeof buildModelFromDmv>, name: string) => model.nodes.find(n => n.name === name);

  const fallback = buildModelFromDmv(PARSE_RULES, { ...buildSyntheticResults(), constraints: withConstraints });
  expect(node(fallback, 'Orders')?.uniqueKeys, 'without the query: the UQ rows').toEqual([['CustomerId', 'ProductId'], ['CustomerId', 'OrderId']]);

  const indexRows = [
    ['Orders', 'UX_same_set_as_UQ_A', 'ProductId', '1'], ['Orders', 'UX_same_set_as_UQ_A', 'CustomerId', '2'],
    ['Orders', 'UX_C', 'OrderId', '1'],
    ['Products', 'UX_P', 'Id', '1'], ['Products', 'UX_open', 'Name', '1', '([Id] IS NULL)'],
  ].map(([table, name, column, ordinal, filter = null]) => ['dbo', table, name, column, ordinal, filter]);
  const uniqueIndexes = makeDmvResult(['schema_name', 'table_name', 'index_name', 'column_name', 'column_ordinal', 'filter_definition'], indexRows);
  const model = buildModelFromDmv(PARSE_RULES, { ...buildSyntheticResults(), constraints: withConstraints, uniqueIndexes });
  expect(node(model, 'Orders')?.uniqueKeys).toEqual([['ProductId', 'CustomerId'], ['OrderId']]);
  expect(node(model, 'Customers')?.uniqueKeys, 'a table it lists no key for has none, whatever the UQ rows say').toBeUndefined();
  expect(node(model, 'Products')?.uniqueKeys, 'a filtered index is never served without its filter').toEqual([['Id'], ['Name', 'WHERE ([Id] IS NULL)']]);
  expect(node(model, 'Products')?.columns?.every(c => c.unique === ''), 'an index marks no column').toBe(true);
  expect(node(model, 'Orders')?.columns?.find(c => c.name === 'OrderId')?.unique, 'only the constraint marks OrderId').toBe('UQ_B');

  const alone = buildModelFromDmv(PARSE_RULES, { ...buildSyntheticResults(), uniqueIndexes });
  expect(node(alone, 'Products')?.uniqueKeys?.[0], 'without the constraints query').toEqual(['Id']);
});

function testExpandSchemaPlaceholder() {

  const sql = `SELECT * FROM sys.objects o\nINNER JOIN sys.schemas s ON o.schema_id = s.schema_id\nWHERE s.name IN ({{SCHEMAS}})`;
  const expanded = expandSchemaPlaceholder(sql, ['dbo', 'Sales']);
  expect(expanded.includes("s.name IN (N'dbo', N'Sales')"), 'Basic: schema list expanded as Unicode literals').toBe(true);
  expect(!expanded.includes('{{SCHEMAS}}'), 'Basic: no placeholder remnants').toBe(true);

  const depsSql = `SELECT * FROM sys.sql_expression_dependencies d\nWHERE (s1.name IN ({{SCHEMAS}}) OR d.referenced_schema_name IN ({{SCHEMAS}}))`;
  const expandedDeps = expandSchemaPlaceholder(depsSql, ['dbo']);
  expect(expandedDeps.includes("s1.name IN (N'dbo')"), 'Multi: first placeholder expanded').toBe(true);
  expect(expandedDeps.includes("d.referenced_schema_name IN (N'dbo')"), 'Multi: second placeholder expanded').toBe(true);
  expect(!expandedDeps.includes('{{SCHEMAS}}'), 'Multi: no placeholder remnants').toBe(true);

  const noPlaceholder = `SELECT * FROM sys.objects`;
  const unchanged = expandSchemaPlaceholder(noPlaceholder, ['dbo']);
  expect(unchanged === noPlaceholder, 'No placeholder: SQL unchanged').toBe(true);

  const injected = expandSchemaPlaceholder(sql, ["O'Brien"]);
  expect(injected.includes("N'O''Brien'"), 'SQL injection: single quote escaped').toBe(true);

  const dollar = expandSchemaPlaceholder(sql, ["x$'y$&"]);
  expect(dollar.includes("N'x$''y$&'"), 'Replacement patterns: $\' and $& in a schema name stay literal').toBe(true);

  const unicode = expandSchemaPlaceholder(sql, ['Ärger日本']);
  expect(unicode.includes("N'Ärger日本'"), 'Unicode: a non-ASCII schema name keeps its characters (N literal)').toBe(true);

  const empty = expandSchemaPlaceholder(sql, []);
  expect(empty.includes('s.name IN ()'), 'Empty: produces IN ()').toBe(true);

  expect(validateSchemaPlaceholder('q', 'SELECT 1', 2) !== undefined, 'Phase 2 no placeholder → warning').toBe(true);
  expect(validateSchemaPlaceholder('q', 'WHERE IN ({{SCHEMAS}})', 2) === undefined, 'Phase 2 with placeholder → ok').toBe(true);
  expect(validateSchemaPlaceholder('q', 'SELECT 1', 1) === undefined, 'Phase 1 no placeholder → ok').toBe(true);
}

function testYamlQueriesHavePlaceholder() {

  const yamlContent = readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8');
  const config = yaml.load(yamlContent) as { queries: Array<{ name: string; sql: string; phase?: number }> };

  const phase2 = config.queries.filter(q => (q.phase ?? 2) !== 1);
  expect(phase2.length >= 4, `At least 4 Phase 2 queries (got ${phase2.length})`).toBe(true);

  for (const q of phase2) {
    expect(q.sql.includes('{{SCHEMAS}}'), `YAML Phase 2 query '${q.name}' has {{SCHEMAS}} placeholder`).toBe(true);

    const expanded = expandSchemaPlaceholder(q.sql, ['dbo', 'Sales']);
    expect(!expanded.includes('{{'), `'${q.name}': no {{ remnants`).toBe(true);
    expect(!expanded.includes('}}'), `'${q.name}': no }} remnants`).toBe(true);

    let depth = 0;
    let balanced = true;
    for (const ch of expanded) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (depth < 0) { balanced = false; break; }
    }
    expect(balanced && depth === 0, `'${q.name}': balanced parentheses (depth=${depth})`).toBe(true);

    if (/^\s*WITH\s+/i.test(q.sql)) {
      expect(/^\s*WITH\s+/i.test(expanded), `'${q.name}': CTE structure preserved after expansion`).toBe(true);
      expect(/\bSELECT\b/i.test(expanded), `'${q.name}': CTE has final SELECT`).toBe(true);
    }
  }

  const phase1 = config.queries.filter(q => q.phase === 1);
  expect(phase1.length >= 2, `At least 2 Phase 1 queries (got ${phase1.length})`).toBe(true);
  for (const q of phase1) {
    expect(!q.sql.includes('{{SCHEMAS}}'), `YAML Phase 1 query '${q.name}' has no placeholder`).toBe(true);
  }
}

function testPhase2QueryPredicate() {

  const yamlContent = readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8');
  const config = yaml.load(yamlContent) as { queries: Array<{ name: string; sql: string; phase?: number }> };

  const sweep = config.queries.filter(q => isPhase2Query(q as DmvQuery));
  const excluded = config.queries.filter(q => !isPhase2Query(q as DmvQuery)).map(q => q.name);

  expect(!sweep.some(q => q.name === 'platform-info'),
    'platform-info is excluded from the Phase 2 sweep despite running at Phase 2 time').toBe(true);
  expect(!sweep.some(q => q.name === 'schema-preview'),
    'schema-preview is excluded from the Phase 2 sweep').toBe(true);
  expect(excluded.includes('platform-info') && excluded.includes('schema-preview'),
    `Excluded set is exactly the phase-1-tagged queries (got: ${JSON.stringify(excluded)})`).toBe(true);

  for (const name of ['nodes', 'columns', 'dependencies']) {
    expect(sweep.some(q => q.name === name), `Required query '${name}' is in the sweep`).toBe(true);
  }

  expect(isPhase2Query({ name: 'custom', description: '', sql: '' }),
    'Untagged query defaults to Phase 2').toBe(true);
  expect(!isPhase2Query({ name: 'custom', description: '', sql: '', phase: 1 }),
    'phase: 1 query is excluded').toBe(true);

  expect(sweep.length + 1,
    'Progress total = sweep size + 1 platform step').toBe(config.queries.length - excluded.length + 1);
}

function makePlatformInfo(engineEdition: number, majorVersion: number, edition: string): SimpleExecuteResult {
  return makeDmvResult(
    ['engine_edition', 'major_version', 'edition'],
    [[String(engineEdition), String(majorVersion), edition]],
  );
}

function testDbPlatformFromDmv() {

  const emptyNodes = makeDmvResult(dmvColumnNames.nodes, []);
  const emptyCols = makeDmvResult(dmvColumnNames.columns, []);
  const emptyDeps = makeDmvResult(dmvColumnNames.dependencies, []);

  function modelWithPlatform(platformInfo: SimpleExecuteResult) {
    return buildModelFromDmv(PARSE_RULES, { nodes: emptyNodes, columns: emptyCols, dependencies: emptyDeps, platformInfo });
  }

  expect(modelWithPlatform(makePlatformInfo(5,  0, '')).dbPlatform,        'EngineEdition 5 → Azure SQL Database').toBe('Azure SQL Database');
  expect(modelWithPlatform(makePlatformInfo(6,  0, '')).dbPlatform,     'EngineEdition 6 → Synapse Dedicated Pool').toBe('Synapse Dedicated Pool');
  expect(modelWithPlatform(makePlatformInfo(8,  0, '')).dbPlatform, 'EngineEdition 8 → Azure SQL Managed Instance').toBe('Azure SQL Managed Instance');
  expect(modelWithPlatform(makePlatformInfo(9,  0, '')).dbPlatform,              'EngineEdition 9 → Azure SQL Edge').toBe('Azure SQL Edge');
  expect(modelWithPlatform(makePlatformInfo(11, 0, '')).dbPlatform,      'EngineEdition 11 → Fabric Data Warehouse').toBe('Fabric Data Warehouse');
  expect(modelWithPlatform(makePlatformInfo(12, 0, '')).dbPlatform,     'EngineEdition 12 → SQL Database in Fabric').toBe('SQL Database in Fabric');

  const onPremCases: [number, string][] = [
    [17, 'SQL Server 2025'],
    [13, 'SQL Server 2016'],
    [8,  'SQL Server 2000'],
  ];
  for (const [major, expected] of onPremCases) {
    const model = modelWithPlatform(makePlatformInfo(3, major, 'Enterprise Edition'));
    expect(model.dbPlatform, `EngineEdition 3, major ${major} → ${expected}`).toBe(expected);
  }

  const unknownMajor = modelWithPlatform(makePlatformInfo(3, 99, 'Developer Edition'));
  expect(unknownMajor.dbPlatform,
    'Unknown major version → edition string fallback').toBe('Developer Edition');

  const unknownAll = modelWithPlatform(makePlatformInfo(3, 99, ''));
  expect(unknownAll.dbPlatform,
    'Unknown edition + unknown major → explicit unknown platform').toBe('Unknown database platform');

  const noPlatform = buildModelFromDmv(PARSE_RULES, { nodes: emptyNodes, columns: emptyCols, dependencies: emptyDeps });
  expect(noPlatform.dbPlatform, 'No platform metadata → explicit unknown').toBe('Unknown database platform');

  expect(noPlatform.source, 'DMV model without platform metadata: source = database').toBe('database');

  const emptyRows = makeDmvResult(['engine_edition', 'major_version', 'edition'], []);
  const noRows = modelWithPlatform(emptyRows);
  expect(noRows.dbPlatform, 'Empty platformInfo rows → explicit unknown').toBe('Unknown database platform');
}

it('preserves the catalog default expression and omits unavailable defaults', () => {
  const results = buildSyntheticResults();
  const columns = makeDmvResult([...dmvColumnNames.columns, 'default_expression'], [
    ['dbo', 'Customers', '1', 'Status', 'varchar', '10', '0', '0', '0', '0', '0', "('NEW')"],
    ['dbo', 'Customers', '2', 'Name', 'varchar', '10', '0', '0', '0', '0', '0', null],
  ]);
  const model = buildModelFromDmv(PARSE_RULES, { ...results, columns });
  const imported = model.nodes.find(node => node.name === 'Customers')?.columns;
  expect(imported?.map(column => column.defaultExpression)).toEqual(["('NEW')", undefined]);
  // A bound default or an unreadable definition has no text in the catalog view, yet it is one.
  const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: DmvQuery[] };
  expect(config.queries.find(query => query.name === 'columns')?.sql)
    .toContain("COALESCE(dc.definition, CASE WHEN c.default_object_id <> 0 THEN '(definition not available)' END)");
});

function testPkOrdinalFromDmv() {

  const nodesRows = [
    ['dbo', 'OrderDetail', 'U ', null],
    ['dbo', 'Product', 'U ', null],
  ];

  const columnsRows = [
    ['dbo', 'OrderDetail', '1', 'OrderId',
      'int', '4', '10', '0', '0', '0', '0', '1'],
    ['dbo', 'OrderDetail', '2', 'LineId',
      'int', '4', '10', '0', '0', '0', '0', '2'],
    ['dbo', 'OrderDetail', '3', 'Name',
      'nvarchar', '200', '0', '0', '1', '0', '0', null],
    ['dbo', 'Product', '1', 'Id', 'int', '4', '10', '0', '0', '1', '0', '1'],
    ['dbo', 'Product', '2', 'Name', 'nvarchar', '200', '0', '0', '1', '0', '0', null],
  ];

  const emptyDeps = makeDmvResult(dmvColumnNames.dependencies, []);
  const pkColumns = [...dmvColumnNames.columns, 'pk_ordinal'];

  const results: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, nodesRows),
    columns: makeDmvResult(pkColumns, columnsRows),
    dependencies: emptyDeps,
  };

  const model = buildModelFromDmv(PARSE_RULES, results);
  const table = model.nodes.find(n => n.name === 'OrderDetail');
  expect(table !== undefined, 'OrderDetail table found').toBe(true);

  const orderId = table!.columns?.find(c => c.name === 'OrderId');
  expect(orderId !== undefined, 'OrderId column found').toBe(true);
  expect(orderId!.pkOrdinal, 'OrderId: pkOrdinal = 1').toBe(1);

  const lineId = table!.columns?.find(c => c.name === 'LineId');
  expect(lineId !== undefined, 'LineId column found').toBe(true);
  expect(lineId!.pkOrdinal, 'LineId: pkOrdinal = 2').toBe(2);

  const name = table!.columns?.find(c => c.name === 'Name');
  expect(name !== undefined, 'Name column found').toBe(true);
  expect(name!.pkOrdinal === undefined, 'Name: no pkOrdinal (not a PK column)').toBe(true);

  const product = model.nodes.find(n => n.name === 'Product')?.columns;
  expect(product?.map(c => c.pkOrdinal), 'a single-column identity key').toEqual([1, undefined]);

  const noPkRows = [
    ['dbo', 'Legacy', '1', 'Id',
      'int', '4', '10', '0', '0', '1', '0'],
  ];
  const legacyNodeRows = [
    ['dbo', 'Legacy', 'U ', null],
  ];
  const legacyResults: DmvResults = {
    nodes: makeDmvResult(dmvColumnNames.nodes, legacyNodeRows),
    columns: makeDmvResult(dmvColumnNames.columns, noPkRows),
    dependencies: emptyDeps,
  };
  const legacyModel = buildModelFromDmv(PARSE_RULES, legacyResults);
  const legacyId = legacyModel.nodes.find(n => n.name === 'Legacy')?.columns?.find(c => c.name === 'Id');
  expect(legacyId !== undefined, 'Legacy: Id column found').toBe(true);
  expect(legacyId!.pkOrdinal === undefined, 'Legacy (no pk_ordinal col): pkOrdinal absent — no crash').toBe(true);
}

  it('keeps "]" in object, schema, column and dependency names', () => {
    const results: DmvResults = {
      nodes: makeDmvResult(dmvColumnNames.nodes, [
        ['we]ird', 't]x', 'U ', null],
        ['dbo', 'vSrc', 'V ', 'SELECT 1'],
      ]),
      columns: makeDmvResult(dmvColumnNames.columns, [
        ['we]ird', 't]x', '1', 'c]1', 'int', '4', '10', '0', '1', '0', '0'],
      ]),
      dependencies: makeDmvResult(dmvColumnNames.dependencies, [
        ['dbo', 'vSrc', 'we]ird', 't]x'],
      ]),
    };
    const model = buildModelFromDmv(PARSE_RULES, results);
    const table = model.nodes.find(n => n.type === 'table');
    expect(table?.schema).toBe('we]ird');
    expect(table?.name).toBe('t]x');
    expect(table?.id).toBe('[we]]ird].[t]]x]');
    expect(table?.columns?.map(c => c.name)).toEqual(['c]1']);
    expect(model.schemas.map(s => s.name)).toContain('we]ird');
    expect(model.edges.map(e => `${e.source} -> ${e.target}`)).toContain('[we]]ird].[t]]x] -> [dbo].[vsrc]');
  });

  it('requests complete module text in the same batch as the filtered nodes query', () => {
    const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: DmvQuery[] };
    const sql = expandSchemaPlaceholder(config.queries.find(q => q.name === 'nodes')!.sql, ['dbo']);
    expect(sql).toMatch(/^\s*SET TEXTSIZE 2147483647;\s*SELECT\b/i);
    expect(sql).toContain('m.definition AS body_script');
    expect(sql).not.toMatch(/^\s*GO\s*$/im);
  });

  it('preserves a dependency beyond a 4096-byte module text boundary', () => {
    const body = `CREATE PROCEDURE dbo.Reader AS /*${'x'.repeat(4096)}*/ SELECT * FROM dbo.Orders;`;
    const model = buildModelFromDmv(PARSE_RULES, {
      nodes: makeDmvResult(dmvColumnNames.nodes, [
        ['dbo', 'Reader', 'P', body],
        ['dbo', 'Orders', 'U', null],
      ]),
      columns: makeDmvResult([], []),
      dependencies: makeDmvResult([], []),
    });
    expect(model.nodes.find(n => n.type === 'procedure')?.bodyScript).toBe(body);
    expect(model.edges).toMatchObject([{ source: '[dbo].[orders]', target: '[dbo].[reader]' }]);
  });

  it('loads a replication filter procedure (sys.objects type RF) as a procedure, as the package does', () => {
    const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: DmvQuery[] };
    for (const name of ['schema-preview', 'all-objects', 'nodes']) {
      expect(config.queries.find(q => q.name === name)!.sql, name).toMatch(/o\.type IN \([^)]*'RF'/);
    }
    const model = buildModelFromDmv(PARSE_RULES, {
      nodes: makeDmvResult(dmvColumnNames.nodes, [
        ['dbo', 'rf', 'RF', 'CREATE PROCEDURE dbo.rf FOR REPLICATION AS SELECT id FROM dbo.A;'],
        ['dbo', 'A', 'U ', null],
      ]),
      columns: makeDmvResult([], []),
      dependencies: makeDmvResult([], []),
    });
    expect(linksOf(model)).toEqual(['a>rf']);
  });

  it('maps the RF type code to a procedure', () => {
    const preview = makeDmvResult(['schema_name', 'type_code', 'object_count'], [['dbo', 'P ', '1'], ['dbo', 'RF', '2']]);
    expect(buildSchemaPreview(preview).schemas[0].types.procedure).toBe(3);
  });

  it('the columns query names a CLR type through its user type', () => {
    const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: Array<{ name: string; sql: string }> };
    const sql = config.queries.find(q => q.name === 'columns')!.sql;
    expect(sql).toContain('COALESCE(TYPE_NAME(c.system_type_id), TYPE_NAME(c.user_type_id)) AS type_name');
    expect(sql).toMatch(/GROUP BY[^]*COALESCE\(TYPE_NAME\(c\.system_type_id\), TYPE_NAME\(c\.user_type_id\)\)/);
  });

  it('the dependencies query returns object references only, no type or schema-collection rows', () => {
    const config = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: Array<{ name: string; sql: string }> };
    const sql = config.queries.find(q => q.name === 'dependencies')!.sql;
    expect(sql).toMatch(/WHERE[^]*AND d\.referenced_class = 1/);
  });

  it('expands schema placeholders', testExpandSchemaPlaceholder);
  it('encodes control characters in schema names via CHAR(n) so catalogQueryGuard accepts them', async () => {
    const { expandSchemaPlaceholder } = await import('../../../src/utils/sql');
    const { validateCatalogQuerySql } = await import('../../../src/engine/catalogQueryGuard');
    const sql = expandSchemaPlaceholder('SELECT name FROM sys.objects o INNER JOIN sys.schemas s ON o.schema_id = s.schema_id WHERE s.name IN ({{SCHEMAS}})', ['dbo', 'a\x07b']);
    expect(sql).toContain("N'dbo', N'a' + CHAR(7) + N'b'");
    expect(validateCatalogQuerySql('nodes', sql)).toEqual({ ok: true });
  });
  it('keeps placeholders in configured queries and their SQL structure after expansion', testYamlQueriesHavePlaceholder);
  it('classifies phase-two queries', testPhase2QueryPredicate);
  it('maps database platforms from DMV results', testDbPlatformFromDmv);
  it('maps primary-key ordinals from DMV results', testPkOrdinalFromDmv);
});

describe('empty metadata catalog', () => {
  it('the schema preview warning names VIEW DEFINITION, the permission a login needs to see objects', async () => {
    const { buildSchemaPreview } = await import('../../../src/engine/dmvExtractor');
    const empty: SimpleExecuteResult = {
      rowCount: 0,
      columnInfo: ['schema_name', 'type_code', 'object_count'].map((columnName) => ({ columnName }) as IDbColumn),
      rows: [],
    };
    expect(buildSchemaPreview(empty).warnings).toEqual([expect.stringMatching(/No user objects found.*VIEW DEFINITION/)]);
  });
});

it('every catalog query and the package import load the same kinds of objects', () => {
  const { queries } = yaml.load(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')) as { queries: DmvQuery[] };
  for (const name of ['schema-preview', 'all-objects', 'nodes']) {
    const listed = /o\.type IN \(([^)]*)\)/.exec(queries.find(query => query.name === name)!.sql)![1];
    expect(listed.split(',').map(code => code.trim().slice(1, -1)).sort(), name).toEqual(Object.keys(DMV_TYPE_MAP).sort());
  }
  expect(new Set(Object.values(DMV_TYPE_MAP))).toEqual(new Set(OBJECT_TYPES));
  expect(new Set(Object.values(ELEMENT_TYPE_MAP))).toEqual(new Set(OBJECT_TYPES));
});
