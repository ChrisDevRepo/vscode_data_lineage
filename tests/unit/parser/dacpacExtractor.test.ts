/**
 * Tests for dacpac extraction, filtering, edge integrity, and error handling.
 */

import { readFileSync } from 'fs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { extractDacpac, extractSchemaPreview, extractDacpacFiltered, parseDspPlatform } from '../../../src/engine/dacpacExtractor';
import { PARSE_RULES, bracket, testPath, loadAdventureWorksModel, linksOf } from '../helpers/testUtils';
import { Logger } from '../../../src/utils/log';

describe('DACPAC Extractor', () => {

function packModelXml(xml: string, databaseName?: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('model.xml', xml);
  if (databaseName) {
    zip.file('DacMetadata.xml', `<?xml version="1.0" encoding="utf-8"?>
      <DacType xmlns="http://schemas.microsoft.com/sqlserver/dac/Serialization/2012/02">
        <Name>${databaseName}</Name><Version>1.0.0.0</Version></DacType>`);
  }
  return zip.generateAsync({ type: 'uint8array' });
}

it.each(['attribute', 'text', 'CDATA'])('uses a complete %s procedure annotation only when DacFx stored the whole script there', async format => {
  const script = '  CREATE PROCEDURE dbo.P AS UPDATE t SET v=42,\ngo=2 FROM dbo.A t  ';
  const header = format === 'attribute'
    ? `<Property Value="${script.replace('\n', '&#xA;')}" Name="HeaderContents"/>`
    : `<Property Name="HeaderContents"><Value>${format === 'CDATA' ? `<![CDATA[${script}]]>` : script}</Value></Property>`;
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<DataSchemaModel><Model>
    <Element Type="SqlTable" Name="[dbo].[A]" />
    <Element Type="SqlProcedure" Name="[dbo].[P]"><Annotation Type="SysCommentsObjectAnnotation">
      ${header}
      <Property Name="Length" Value="${script.length}" />
    </Annotation></Element>
    <Element Type="SqlProcedure" Name="[dbo].[Q]"><Annotation Type="SysCommentsObjectAnnotation">
      <Property Name="Length" Value="90" />
      <Property Name="HeaderContents" Value="CREATE PROCEDURE dbo.Q AS SELECT * FROM dbo.A" />
    </Annotation></Element>
    <Element Type="SqlProcedure" Name="[dbo].[R]">
      <Annotation Type="SysCommentsObjectAnnotation"><Property Name="HeaderContents" Value="  CREATE PROC dbo.R AS  "/></Annotation>
      <Property Name="BodyScript"><Value>  SELECT 1  </Value></Property>
    </Element>
  </Model></DataSchemaModel>`));
  expect(model.nodes.find(n => n.name === 'R')?.bodyScript).toBe('CREATE PROC dbo.R AS\nSELECT 1');
  expect(model.nodes.find(n => n.name === 'P')?.bodyScript).toBe(script);
  expect(model.nodes.find(n => n.name === 'Q')?.bodyScript).toBeUndefined();
  expect(model.edges.some(e => e.source === '[dbo].[p]' && e.target === '[dbo].[a]')).toBe(true);
});

it.each([
  ['SqlView', 'V', 'CREATE VIEW dbo.V AS\r\nSELECT a,\r\ngo\r\nFROM dbo.A'],
  ['SqlInlineTableValuedFunction', 'IFn', 'CREATE FUNCTION dbo.IFn() RETURNS TABLE AS RETURN (\r\nSELECT a,\r\ngo\r\nFROM dbo.A)'],
  ['SqlScalarFunction', 'SFn', 'CREATE FUNCTION dbo.SFn() RETURNS int AS BEGIN DECLARE @x int; SELECT @x =\r\ngo\r\nFROM dbo.A; RETURN @x; END'],
  ['SqlMultiStatementTableValuedFunction', 'MTVF', 'CREATE FUNCTION dbo.MTVF() RETURNS @r TABLE(a int) AS BEGIN INSERT INTO @r SELECT\r\ngo\r\nFROM dbo.A; RETURN; END'],
])('uses a complete HeaderContents annotation when DacFx omits the body of %s', async (xmlType, name, script) => {
  const encoded = script.replaceAll('\r', '&#xD;').replaceAll('\n', '&#xA;');
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<DataSchemaModel><Model>
    <Element Type="SqlTable" Name="[dbo].[A]" />
    <Element Type="${xmlType}" Name="[dbo].[${name}]"><Annotation Type="SysCommentsObjectAnnotation">
      <Property Name="Length" Value="${script.length}" />
      <Property Name="HeaderContents" Value="${encoded}" />
    </Annotation></Element>
    <Element Type="${xmlType}" Name="[dbo].[${name}_Partial]"><Annotation Type="SysCommentsObjectAnnotation">
      <Property Name="Length" Value="${script.length + 20}" />
      <Property Name="HeaderContents" Value="${encoded}" />
    </Annotation></Element>
  </Model></DataSchemaModel>`));
  expect(model.nodes.find(n => n.name === name)?.bodyScript).toBe(script);
  expect(model.nodes.find(n => n.name === `${name}_Partial`)?.bodyScript).toBeUndefined();
  expect(model.edges.some(e => e.source === '[dbo].[a]' && e.target === `[dbo].[${name.toLowerCase()}]`)).toBe(true);
});

/**
 * Builds a minimal in-memory dacpac with a single procedure referencing an external file
 * (OPENROWSET).
 */
function makeExternalRefDacpac(): Promise<Uint8Array> {
  return packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlProcedure" Name="[dbo].[LoadExternal]">
          <Property Name="BodyScript" Value="SELECT * FROM OPENROWSET(BULK 'https://storage.example/orders.csv', FORMAT='CSV') AS rows" />
        </Element>
      </Model>
    </DataSchemaModel>`);
}

  it('resolves relative files before deduplication, including root aliases and absolute references', async () => {
    const zip = await packModelXml(`<DataSchemaModel><Model>
      <Element Type="SqlExternalDataSource" Name="[A]"><Property Name="Location" Value="https://store/east" /></Element>
      <Element Type="SqlExternalDataSource" Name="[B]"><Property Name="Location" Value="https://store/west/" /></Element>
      <Element Type="SqlExternalDataSource" Name="[Alias]"><Property Name="Location" Value="https://store/east/" /></Element>
      <Element Type="SqlProcedure" Name="[dbo].[Load]"><Property Name="BodyScript"><Value><![CDATA[
        SELECT * FROM OPENROWSET(BULK 'Orders.csv', DATA_SOURCE='A', FORMAT='CSV') AS r;
        SELECT * FROM OPENROWSET(BULK 'Orders.csv', FORMAT='CSV', DATA_SOURCE/*source*/='B') AS r;
        SELECT * FROM OPENROWSET(BULK '/Orders.csv', DATA_SOURCE='Alias', FORMAT='CSV') AS r;
        SELECT * FROM OPENROWSET(BULK 'https://store/east/Orders.csv', FORMAT='CSV') AS r;
      ]]></Value></Property></Element>
    </Model></DataSchemaModel>`);
    const model = await extractDacpac(PARSE_RULES, zip);
    expect(model.nodes.filter(n => n.externalType === 'file').map(n => n.externalUrl).sort()).toEqual([
      'https://store/east/Orders.csv', 'https://store/west/Orders.csv',
    ]);
    expect(linksOf(model)).toEqual(['https://store/east/orders.csv>load', 'https://store/west/orders.csv>load']);
  });

/** A DACPAC foreign key keeps its ON DELETE action; a view column keeps a dotted bracketed name. */
async function testFkDeleteActionAndDottedColumns() {
  const model = await loadAdventureWorksModel();
  const detail = model.nodes.find(n => n.id === '[sales].[salesorderdetail]');
  const fk = detail?.fks?.find(f => f.name === 'FK_SalesOrderDetail_SalesOrderHeader_SalesOrderID');
  expect(fk?.onDelete, 'OnDeleteAction=1 maps to CASCADE').toBe('CASCADE');
  const noAction = model.nodes.flatMap(n => n.fks ?? []).find(f => f.name === 'FK_SalesOrderDetail_SpecialOfferProduct_SpecialOfferIDProductID');
  expect(noAction?.onDelete, 'no OnDeleteAction property stays NO ACTION').toBe('NO ACTION');

  const candidate = model.nodes.find(n => n.id === '[humanresources].[vjobcandidate]');
  const names = candidate?.columns?.map(c => c.name) ?? [];
  expect(names, 'dotted column name is kept whole').toContain('Name.Prefix');
  expect(names, 'dotted column name is not cut at the dot').not.toContain('Prefix');
}

async function testExtraction() {
  const model = await loadAdventureWorksModel();

  expect(model.nodes.length > 0, `Extracted ${model.nodes.length} nodes`).toBe(true);
  expect(model.edges.length > 0, `Extracted ${model.edges.length} edges`).toBe(true);
  expect(model.schemas.length > 0, `Found ${model.schemas.length} schemas`).toBe(true);

  expect(model.edges.length, 'Edge count fell below the AdventureWorks floor').toBeGreaterThanOrEqual(169);

  for (const type of ['table', 'view', 'procedure', 'function'] as const) {
    expect(model.nodes.some(n => n.type === type), `Has ${type} nodes`).toBe(true);
  }

  expect(Object.keys(model.catalog).length >= model.nodes.length, 'Catalog populated').toBe(true);
  expect(Object.keys(model.neighborIndex).length > 0, 'NeighborIndex populated').toBe(true);
}

/**
 * Pins the exact edge set the SQL-body parser derives for two AdventureWorks procedures.
 *
 * @remarks
 * `testExtraction` only proves the model has *some* edges. These two procedures were chosen
 * because between them they exercise every extraction category on real dacpac bodies: reads
 * (`FROM`/`JOIN`), writes (`INSERT`/`UPDATE`), a table that is both read and written in the same
 * body, and `EXEC` calls. A regression in any parse rule changes one of these sets.
 */
async function testNamedProcedureEdges() {
  const model = await loadAdventureWorksModel();

  const edgesFor = (procId: string): string[] =>
    model.edges
      .filter(e => e.source === procId || e.target === procId)
      .map(e => `${e.source}|${e.type}|${e.target}`)
      .sort();

  expect(edgesFor('[ai].[spcleanorders]')).toEqual([
    '[ai].[cleanedorders]|body|[ai].[spcleanorders]',
    '[ai].[customermaster]|body|[ai].[spcleanorders]',
    '[ai].[raworderimport]|body|[ai].[spcleanorders]',
    '[ai].[spcleanorders]|body|[ai].[cleanedorders]',
    '[ai].[spcleanorders]|body|[ai].[errorlog]',
    '[ai].[spcleanorders]|exec|[ai].[splogaudit]',
  ]);

  expect(edgesFor('[humanresources].[uspupdateemployeehireinfo]')).toEqual([
    '[humanresources].[uspupdateemployeehireinfo]|body|[humanresources].[employee]',
    '[humanresources].[uspupdateemployeehireinfo]|body|[humanresources].[employeepayhistory]',
    '[humanresources].[uspupdateemployeehireinfo]|exec|[dbo].[usplogerror]',
  ]);
}

async function testEdgeIntegrity() {
  const model = await loadAdventureWorksModel();

  const nodeIds = new Set(model.nodes.map(n => n.id));

  const danglingEdges = model.edges.filter(e => !nodeIds.has(e.source) || !nodeIds.has(e.target));
  expect(danglingEdges.length === 0, `No dangling edges (found ${danglingEdges.length})`).toBe(true);

  const selfLoops = model.edges.filter(e => e.source === e.target);
  expect(selfLoops.length === 0, `No self-loops (found ${selfLoops.length})`).toBe(true);

  const edgeKeys = model.edges.map(e => `${e.source}→${e.target}`);
  const uniqueEdges = new Set(edgeKeys);
  expect(uniqueEdges.size === edgeKeys.length, `No duplicate edges (${edgeKeys.length} total, ${uniqueEdges.size} unique)`).toBe(true);
}

async function testFabricDacpac() {
  const fabricPath = testPath('AdventureWorks_sdk-style.dacpac');
  const buffer = readFileSync(fabricPath);
  const model = await extractDacpac(PARSE_RULES, buffer);

  const views = model.nodes.filter(n => n.type === 'view');
  const tables = model.nodes.filter(n => n.type === 'table');
  const procs = model.nodes.filter(n => n.type === 'procedure');
  const funcs = model.nodes.filter(n => n.type === 'function');

  expect(views.length > 0, `Found ${views.length} views`).toBe(true);
  expect(tables.length > 0, `Found ${tables.length} tables`).toBe(true);
  expect(procs.length > 0, `Found ${procs.length} procedures`).toBe(true);
  expect(funcs.length > 0, `Found ${funcs.length} functions`).toBe(true);

  const viewIds = new Set(views.map(n => n.id));
  const viewEdges = model.edges.filter(e => viewIds.has(e.target));
  expect(viewEdges.length > 0, `Views have ${viewEdges.length} incoming edges (QueryDependencies works)`).toBe(true);

  const viewsWithEdges = new Set(viewEdges.map(e => e.target));
  const noTableViews = new Set(['[legacy].[vw_deprecated_report]']);
  const viewsMissing = views.filter(v => !viewsWithEdges.has(v.id) && !noTableViews.has(v.fullName));
  expect(viewsMissing.length === 0, viewsMissing.length === 0
    ? 'All views with table refs are connected'
    : `Disconnected views: ${viewsMissing.map(v => v.fullName).join(', ')}`).toBe(true);

  const procIds = new Set(procs.map(n => n.id));
  const procEdges = model.edges.filter(e => procIds.has(e.target));
  expect(procEdges.length > 0, `Procedures have ${procEdges.length} incoming edges (BodyDependencies works)`).toBe(true);

  const nodeIds = new Set(model.nodes.map(n => n.id));
  const dangling = model.edges.filter(e => !nodeIds.has(e.source) || !nodeIds.has(e.target));
  expect(dangling.length === 0, `No dangling edges (found ${dangling.length})`).toBe(true);
}

async function testImportErrorHandling() {
  try {
    await extractDacpac(PARSE_RULES, new TextEncoder().encode('this is not a zip file'));
    expect(false, 'Non-ZIP should throw').toBe(true);
  } catch (err: unknown) {
    const msg = (err as Error).message;
    expect(msg.includes('Not a valid .dacpac file'), `Non-ZIP error is user-friendly: "${msg}"`).toBe(true);
    expect(!msg.includes('https://'), 'No raw URL in error message').toBe(true);
  }

  try {
    await extractDacpac(PARSE_RULES, new ArrayBuffer(0));
    expect(false, 'Empty file should throw').toBe(true);
  } catch (err: unknown) {
    const msg = (err as Error).message;
    expect(msg.includes('corrupted or truncated') || msg.includes('Not a valid'), `Empty file error is user-friendly: "${msg}"`).toBe(true);
  }

  const zip = new JSZip();
  zip.file('other.xml', '<root/>');
  const noModelBuf = await zip.generateAsync({ type: 'arraybuffer' });
  try {
    await extractDacpac(PARSE_RULES, noModelBuf);
    expect(false, 'ZIP without model.xml should throw').toBe(true);
  } catch (err: unknown) {
    const msg = (err as Error).message;
    expect(msg.includes('model.xml not found'), `Missing model.xml error: "${msg}"`).toBe(true);
  }

  const nul = await packModelXml('<DataSchemaModel><Model><Element Type="SqlTable" Name="[dbo].[x\0y]"/></Model></DataSchemaModel>');
  await expect(extractDacpac(PARSE_RULES, nul)).rejects.toThrow('Failed to parse model.xml');

  const emptyZip = new JSZip();
  emptyZip.file('model.xml', `<?xml version="1.0"?>
    <DataSchemaModel>
      <Model>
        <Element Type="SqlDatabaseOptions" Name="Options"/>
      </Model>
    </DataSchemaModel>`);
  const emptyBuf = await emptyZip.generateAsync({ type: 'arraybuffer' });
  const emptyModel = await extractDacpac(PARSE_RULES, emptyBuf);
  expect(emptyModel.nodes.length === 0, 'Empty dacpac has 0 nodes').toBe(true);
  expect(emptyModel.warnings !== undefined && emptyModel.warnings.length > 0, 'Empty dacpac has warnings').toBe(true);
  expect(emptyModel.warnings![0].includes('No tables, views, or stored procedures'), `Warning explains why: "${emptyModel.warnings![0]}"`).toBe(true);

  const model = await loadAdventureWorksModel();
  expect(model.warnings === undefined, 'Successful extraction has no warnings').toBe(true);
}

async function testConstraints() {
  const model = await loadAdventureWorksModel();

  const employee = model.nodes.find(n => n.schema === 'HumanResources' && n.name === 'Employee');
  expect(!!employee, 'HumanResources.Employee node found').toBe(true);
  expect((employee?.fks?.length ?? 0) > 0, 'Employee has FK constraints').toBe(true);
  expect(employee!.fks!.some(fk => fk.name === 'FK_Employee_Person_BusinessEntityID'), 'Employee has FK_Employee_Person_BusinessEntityID').toBe(true);
  expect(employee!.fks!.some(fk => fk.refTable === 'Person'), 'FK references Person table').toBe(true);
  expect(employee!.columns!.some(c => c.check !== undefined && c.check !== ''), 'Employee has CK flag on a column').toBe(true);

  const document = model.nodes.find(n => n.schema === 'Production' && n.name === 'Document');
  expect(!!document, 'Production.Document node found').toBe(true);
  expect(document!.columns!.some(c => c.unique !== undefined && c.unique !== ''), 'Document has UQ flag on a column').toBe(true);
  expect(document!.uniqueKeys, 'Document keeps its unique constraint, then its unique index').toEqual([['rowguid'], ['DocumentLevel', 'DocumentNode']]);

  const noFkTable = model.nodes.find(n => n.type === 'table' && n.fks !== undefined && n.fks.length === 0);
  expect(!!noFkTable, 'Table with no FKs has empty fks array').toBe(true);

  const buffer2 = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  const { elements } = await extractSchemaPreview(buffer2);
  const filteredModel = extractDacpacFiltered(PARSE_RULES, elements, new Set(['HumanResources', 'Person']));
  const empFiltered = filteredModel.nodes.find(n => n.schema === 'HumanResources' && n.name === 'Employee');
  expect(!!empFiltered, 'Phase 2: HumanResources.Employee found after schema filter').toBe(true);
  expect((empFiltered?.fks?.length ?? 0) > 0, 'Phase 2: Employee has FK constraints (not dropped by filter)').toBe(true);
  const addrFiltered = filteredModel.nodes.find(n => n.schema === 'Person' && n.name === 'Address');
  expect(!!addrFiltered, 'Phase 2: Person.Address found after schema filter').toBe(true);
  expect((addrFiltered?.fks?.length ?? 0) > 0, 'Phase 2: Person.Address has FK constraints (not dropped by filter)').toBe(true);

  const fabricPath = testPath('AdventureWorks_sdk-style.dacpac');
  const fabricBuf = readFileSync(fabricPath);
  const fabricModel = await extractDacpac(PARSE_RULES, fabricBuf);
  const fabricTable = fabricModel.nodes.find(n => n.type === 'table');
  expect(!!fabricTable, 'SDK-style dacpac has at least one table').toBe(true);
  expect(fabricTable?.columns !== undefined, 'SDK-style table has columns').toBe(true);
}

function testParseDspPlatform() {

  expect(parseDspPlatform(''), 'Empty string returns empty').toBe('');

  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlDwUnifiedDatabaseSchemaProvider'), 'SqlDwUnified → Fabric Data Warehouse').toBe('Fabric Data Warehouse');
  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlDbFabricDatabaseSchemaProvider'), 'SqlDbFabric → SQL Database in Fabric').toBe('SQL Database in Fabric');
  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlDwDatabaseSchemaProvider'), 'SqlDwDatabase → Synapse Dedicated Pool').toBe('Synapse Dedicated Pool');
  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlManagedInstanceDatabaseSchemaProvider'), 'SqlManagedInstance → Azure SQL Managed Instance').toBe('Azure SQL Managed Instance');
  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlHyperscaleDatabaseSchemaProvider'), 'SqlHyperscale → Azure SQL Hyperscale').toBe('Azure SQL Hyperscale');
  expect(parseDspPlatform('Microsoft.Data.Tools.Schema.Sql.SqlAzureV12DatabaseSchemaProvider'), 'SqlAzureV12 → Azure SQL Database').toBe('Azure SQL Database');

  const onPremCases: [string, string][] = [
    ['Microsoft.Data.Tools.Schema.Sql.Sql170DatabaseSchemaProvider', 'SQL Server 2025'],
    ['Microsoft.Data.Tools.Schema.Sql.Sql130DatabaseSchemaProvider', 'SQL Server 2016'],
    ['Microsoft.Data.Tools.Schema.Sql.Sql80DatabaseSchemaProvider',  'SQL Server 2000'],
  ];
  for (const [dsp, expected] of onPremCases) {
    expect(parseDspPlatform(dsp), `${dsp.split('.').pop()} → ${expected}`).toBe(expected);
  }

  expect(parseDspPlatform('SqlAzureV12DatabaseSchemaProvider'), 'Bare SqlAzureV12 still matches').toBe('Azure SQL Database');

  expect(parseDspPlatform('Vendor.MyTool.Schema.SqlFutureDatabaseSchemaProvider'), 'Unknown provider: extract readable part before DatabaseSchemaProvider').toBe('SqlFuture');

  expect(parseDspPlatform('some-unknown-provider'), 'Completely unknown: return raw string').toBe('some-unknown-provider');
}

async function testDbPlatformInModel() {

  const awModel = await loadAdventureWorksModel();
  expect(awModel.dbPlatform, 'AdventureWorks dacpac: dbPlatform = SQL Server 2025').toBe('SQL Server 2025');

  const fabricBuf = readFileSync(testPath('AdventureWorks_sdk-style.dacpac'));
  const fabricModel = await extractDacpac(PARSE_RULES, fabricBuf);
  expect(fabricModel.dbPlatform, 'SDK-style dacpac: dbPlatform = Fabric Data Warehouse').toBe('Fabric Data Warehouse');

  const awBuf = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  const { elements, dspName } = await extractSchemaPreview(awBuf);
  expect(dspName.includes('Sql170'), `Phase 1 dspName contains Sql170 (got: "${dspName}")`).toBe(true);
  const filteredModel = extractDacpacFiltered(PARSE_RULES, elements, new Set(['HumanResources', 'Person']), dspName);
  expect(filteredModel.dbPlatform, 'Phase 2 filtered model: dbPlatform preserved from dspName').toBe('SQL Server 2025');

  const filteredNoPlat = extractDacpacFiltered(PARSE_RULES, elements, new Set(['HumanResources']));
  expect(filteredNoPlat.dbPlatform === undefined || filteredNoPlat.dbPlatform === '',
    'Phase 2 without dspName: dbPlatform absent').toBe(true);

  expect(awModel.source, 'Full dacpac extract: source = dacpac').toBe('dacpac');
  expect(fabricModel.source, 'SDK-style dacpac: source = dacpac').toBe('dacpac');
  expect(filteredModel.source, 'Phase 2 filtered dacpac: source = dacpac').toBe('dacpac');
  expect(filteredNoPlat.source,
    'Phase 2 dacpac without platform: source still dacpac, not inferred from dbPlatform').toBe('dacpac');
}

async function testPkOrdinalInModel() {
  const model = await loadAdventureWorksModel();

  const employee = model.nodes.find(n => n.schema === 'HumanResources' && n.name === 'Employee');
  expect(employee !== undefined, 'HumanResources.Employee found').toBe(true);
  const beid = employee!.columns?.find(c => c.name === 'BusinessEntityID');
  expect(beid !== undefined, 'BusinessEntityID column found').toBe(true);
  expect(beid!.pkOrdinal, 'BusinessEntityID: pkOrdinal = 1 (single PK)').toBe(1);

  const natId = employee!.columns?.find(c => c.name === 'NationalIDNumber');
  expect(natId !== undefined, 'NationalIDNumber column found').toBe(true);
  expect(natId!.pkOrdinal === undefined, 'NationalIDNumber: no pkOrdinal (not a PK column)').toBe(true);

  const compositePkTable = model.nodes.find(n =>
    n.type === 'table' &&
    n.columns !== undefined &&
    n.columns.filter(c => c.pkOrdinal !== undefined).length >= 2,
  );
  expect(compositePkTable !== undefined, 'At least one table with composite PK found').toBe(true);
  const pkCols = compositePkTable!.columns!.filter(c => c.pkOrdinal !== undefined);
  const ordinals = pkCols.map(c => c.pkOrdinal!).sort((a, b) => a - b);
  expect(ordinals[0], `Composite PK: first ordinal is 1 (table: ${compositePkTable!.name})`).toBe(1);
  expect(ordinals[1], `Composite PK: second ordinal is 2 (table: ${compositePkTable!.name})`).toBe(2);
  expect(ordinals.every((v, i) => v === i + 1), 'Composite PK: ordinals are 1-based and sequential').toBe(true);

  const anyView = model.nodes.find(n => n.type === 'view' && n.columns !== undefined);
  if (anyView) {
    const viewPkCols = anyView.columns!.filter(c => c.pkOrdinal !== undefined);
    expect(viewPkCols.length, `View ${anyView.name}: no pkOrdinal columns (views have no PK)`).toBe(0);
  }

  const anyProc = model.nodes.find(n => n.type === 'procedure');
  expect(anyProc !== undefined, 'At least one procedure found').toBe(true);
  const procPkCols = anyProc!.columns?.filter(c => c.pkOrdinal !== undefined) ?? [];
  expect(procPkCols.length, 'Procedure: no pkOrdinal columns').toBe(0);
}

async function testPhase1Phase2Bridge() {

  const buf = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  const { preview, elements, dspName } = await extractSchemaPreview(buf);

  expect(preview.schemas.length > 0, 'Phase 1: schemas list populated').toBe(true);
  expect(preview.totalObjects > 0, 'Phase 1: totalObjects > 0').toBe(true);
  expect(typeof dspName === 'string' && dspName.length > 0, 'Phase 1: dspName is non-empty string').toBe(true);

  expect(Array.isArray(elements) && elements.length > 0, 'Phase 1: elements array non-empty (bridge cache)').toBe(true);

  const allSchemas = new Set(preview.schemas.map(s => s.name));
  const phase2Model = extractDacpacFiltered(PARSE_RULES, elements, allSchemas, dspName);
  const fullModel = await loadAdventureWorksModel();

  expect(phase2Model.nodes.length,
    `Phase 2 with all schemas: same node count as full extract (${fullModel.nodes.length})`).toBe(fullModel.nodes.length);
  expect(phase2Model.edges.length,
    `Phase 2 with all schemas: same edge count as full extract (${fullModel.edges.length})`).toBe(fullModel.edges.length);
  expect(phase2Model.dbPlatform,
    'Phase 2: dbPlatform matches full extract').toBe(fullModel.dbPlatform);

  const hrOnly = extractDacpacFiltered(PARSE_RULES, elements, new Set(['HumanResources']), dspName);
  expect(hrOnly.nodes.length < fullModel.nodes.length,
    'Phase 2 schema subset: fewer nodes than full model').toBe(true);
  expect(hrOnly.nodes.every(n => n.schema === 'HumanResources' || n.externalType !== undefined),
    'Phase 2 schema subset: only HumanResources nodes (+ virtual externals)').toBe(true);
  expect(hrOnly.dbPlatform,
    'Phase 2 schema subset: dbPlatform still set from dspName').toBe('SQL Server 2025');

  const emptyModel = extractDacpacFiltered(PARSE_RULES, elements, new Set(), dspName);
  expect(emptyModel.nodes.length, 'Phase 2 empty schema set: 0 nodes (no crash)').toBe(0);
}

/**
 * Builds an in-memory dacpac whose single table exercises entity-encoded names, `IsMax` types and a
 * `sys`-qualified CLR type.
 */
function makeNameAndTypeDacpac(): Promise<Uint8Array> {
  const column = (name: string, type: string, props = '') => `
        <Entry><Element Type="SqlSimpleColumn" Name="[my schema].[r&amp;d &lt;t&gt;].[${name}]">
          <Relationship Name="TypeSpecifier"><Entry><Element Type="SqlTypeSpecifier">${props}
            <Relationship Name="Type"><Entry><References ExternalSource="BuiltIns" Name="${type}" /></Entry></Relationship>
          </Element></Entry></Relationship>
        </Element></Entry>`;
  return packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="[my schema].[r&amp;d &lt;t&gt;]">
          <Relationship Name="Columns">${column('say &quot;hi&quot;', '[int]')}${column('vc', '[varchar]', '<Property Name="IsMax" Value="True" />')}${column('nv', '[nvarchar]', '<Property Name="IsMax" Value="True" />')}${column('vb', '[varbinary]', '<Property Name="IsMax" Value="True" />')}${column('n50', '[nvarchar]', '<Property Name="Length" Value="50" />')}${column('g', '[sys].[geography]')}${column('bad&#0;x&#xD800;y&#9999999;&#xFFFFFF;&#65;', '[int]')}
          </Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`);
}

it('keeps the key columns of enforced unique constraints and unique indexes, each list once', async () => {
  const spec = (owner: string, name?: string) => `<Entry><Element Type="SqlIndexedColumnSpecification">${name ? `
    <Relationship Name="Column"><Entry><References Name="${owner}.[${name}]" /></Entry></Relationship>` : ''}</Element></Entry>`;
  const unique = (names: (string | undefined)[], extra = '') => `<Element Type="SqlUniqueConstraint">${extra}
    <Relationship Name="ColumnSpecifications">${names.map(n => spec('[dbo].[T]', n)).join('')}</Relationship>
    <Relationship Name="DefiningTable"><Entry><References Name="[dbo].[T]" /></Entry></Relationship></Element>`;
  const index = (name: string, on: string, columns: (string | undefined)[], extra = '', included = '') => `
    <Element Type="SqlIndex" Name="${on}.[${name}]">${extra}
      <Relationship Name="ColumnSpecifications">${columns.map(n => spec(on, n)).join('')}</Relationship>${included}
      <Relationship Name="IndexedObject"><Entry><References Name="${on}" /></Entry></Relationship></Element>`;
  const isUnique = '<Property Name="IsUnique" Value="True" />';
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider"><Model>
      <Element Type="SqlTable" Name="[dbo].[T]"><Relationship Name="Columns">${['A', 'B', 'C', 'D', 'E'].map(c => simpleColumnXml('[dbo].[T]', c, '[int]')).join('')}</Relationship></Element>
      <Element Type="SqlView" Name="[dbo].[V]"><Relationship Name="Columns">${simpleColumnXml('[dbo].[V]', 'A', '[int]')}</Relationship></Element>
      ${index('IX_unique_key_order', '[dbo].[T]', ['E', 'A'], isUnique, '<Relationship Name="IncludedColumns"><Entry><References Name="[dbo].[T].[B]" /></Entry></Relationship>')}
      ${index('IX_same_as_constraint', '[dbo].[T]', ['B', 'A'], isUnique)}
      ${index('IX_filtered', '[dbo].[T]', ['D'], `${isUnique}<Property Name="FilterPredicate"><Value><![CDATA[D IS NOT NULL]]></Value></Property>`)}
      ${index('IX_disabled', '[dbo].[T]', ['B', 'C'], `${isUnique}<Property Name="IsDisabled" Value="True" />`)}
      ${index('IX_not_unique', '[dbo].[T]', ['D'])}
      ${index('IX_unreadable', '[dbo].[T]', ['D', undefined], isUnique)}
      ${index('IX_on_view', '[dbo].[V]', ['A'], isUnique)}
      ${unique(['A', 'B'])}${unique(['A', 'D'])}${unique(['B', undefined])}${unique(['C', 'D'], '<Property Name="IsDisabled" Value="True" />')}
    </Model></DataSchemaModel>`));
  expect(model.nodes.find(n => n.name === 'T')?.uniqueKeys).toEqual([['A', 'B'], ['A', 'D'], ['E', 'A'], ['D', 'WHERE D IS NOT NULL']]);
  expect(model.nodes.find(n => n.name === 'V')?.uniqueKeys).toBeUndefined();
  const unmarked = model.nodes.find(n => n.name === 'T')?.columns?.filter(c => c.unique === '').map(c => c.name);
  expect(unmarked, 'an index marks no column; a disabled constraint keeps its mark').toEqual(['E']);
});

async function testNamesAndTypesRoundTrip() {
  const model = await extractDacpac(PARSE_RULES, await makeNameAndTypeDacpac());
  const table = model.nodes.find(n => n.type === 'table');
  expect(table?.name, 'XML entities in an object name are decoded').toBe('r&d <t>');
  expect(table?.schema).toBe('my schema');
  const byName = new Map((table?.columns ?? []).map(c => [c.name, c.type]));
  expect([...byName.keys()], 'XML entities in a column name are decoded').toContain('say "hi"');
  expect(byName.get('vc'), 'IsMax keeps (max) on varchar').toBe('varchar(max)');
  expect(byName.get('nv'), 'IsMax keeps (max) on nvarchar').toBe('nvarchar(max)');
  expect(byName.get('vb'), 'IsMax keeps (max) on varbinary').toBe('varbinary(max)');
  expect(byName.get('n50'), 'a declared length is untouched').toBe('nvarchar(50)');
  expect(byName.get('g'), 'a sys-qualified CLR type reads as its bare name').toBe('geography');
  expect([...byName.keys()], 'a reference to a code point XML forbids or out of range decodes to U+FFFD').toContain('bad\uFFFDx\uFFFDy\uFFFD\uFFFDA');
}

async function testDacpacExtractionOptions() {
  const buffer = await makeExternalRefDacpac();

  const enabled = await extractDacpac(PARSE_RULES, buffer, undefined, { externalRefsEnabled: true });
  expect(enabled.nodes.some(n => n.type === 'external' && n.externalType === 'file'),
    'Full extract: externalRefsEnabled=true creates virtual file node').toBe(true);

  const disabled = await extractDacpac(PARSE_RULES, buffer, undefined, { externalRefsEnabled: false });
  expect(!disabled.nodes.some(n => n.type === 'external' && n.externalType === 'file'),
    'Full extract: externalRefsEnabled=false suppresses virtual file node').toBe(true);

  const { elements, dspName } = await extractSchemaPreview(buffer);
  const filteredEnabled = extractDacpacFiltered(PARSE_RULES, elements, new Set(['dbo']), dspName, undefined, {
    externalRefsEnabled: true,
  });
  expect(filteredEnabled.nodes.some(n => n.type === 'external' && n.externalType === 'file'),
    'Filtered extract: externalRefsEnabled=true creates virtual file node').toBe(true);

  const filteredDisabled = extractDacpacFiltered(PARSE_RULES, elements, new Set(['dbo']), dspName, undefined, {
    externalRefsEnabled: false,
  });
  expect(!filteredDisabled.nodes.some(n => n.type === 'external' && n.externalType === 'file'),
    'Filtered extract: externalRefsEnabled=false suppresses virtual file node').toBe(true);
}

/**
 * Covers the `allObjects`-defined branch of `buildModel` — `buildCatalog(allObjects ?? objects)`
 * and `buildFullCatalog(allObjects)`.
 *
 * The DMV lane does not supply `allObjects`, so the DACPAC lane is the only producer of a catalog
 * wider than the rendered node set — this is the sole coverage for that branch. Asserts that an
 * object outside the selected schemas is still resolvable for display and still reachable
 * through `neighborIndex`, without being rendered as a node.
 */
async function testCrossSchemaCatalogUnderFilter() {

  const buf = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  const { elements } = await extractSchemaPreview(buf);
  const model = extractDacpacFiltered(PARSE_RULES, elements, new Set(['HumanResources']));

  expect(model.nodes.length > 0, 'Filtered model has nodes').toBe(true);
  expect(model.nodes.every(n => n.schema === 'HumanResources'),
    'Only HumanResources nodes rendered').toBe(true);

  const renderedIds = new Set(model.nodes.map(n => n.id));
  const outOfFilter = Object.entries(model.catalog).filter(([id]) => !renderedIds.has(id));
  expect(outOfFilter.length > 0,
    `Catalog retains objects outside the filter (got ${outOfFilter.length})`).toBe(true);

  const [, sampleEntry] = outOfFilter[0];
  expect(typeof sampleEntry.schema === 'string' && sampleEntry.schema.length > 0,
    `Out-of-filter catalog entry has a schema (got: ${JSON.stringify(sampleEntry.schema)})`).toBe(true);
  expect(typeof sampleEntry.name === 'string' && sampleEntry.name.length > 0,
    `Out-of-filter catalog entry has a name (got: ${JSON.stringify(sampleEntry.name)})`).toBe(true);
  expect(['table', 'view', 'procedure', 'function', 'external'].includes(sampleEntry.type),
    `Out-of-filter catalog entry has a valid type (got: ${sampleEntry.type})`).toBe(true);
  expect(outOfFilter.some(([, e]) => e.schema !== e.schema.toLowerCase()),
    'At least one out-of-filter entry preserves mixed-case schema/name from the catalog').toBe(true);

  const crossRefs = Object.entries(model.neighborIndex)
    .filter(([id]) => renderedIds.has(id))
    .flatMap(([id, nb]) => nb.out.filter(t => !renderedIds.has(t)).map(t => [id, t] as const));
  expect(crossRefs.length > 0,
    `Rendered nodes keep out-edges to out-of-filter objects (got ${crossRefs.length})`).toBe(true);

  const [sourceId, targetId] = crossRefs[0];
  expect(model.catalog[targetId] !== undefined,
    `Out-of-filter neighbor ${targetId} is resolvable in the catalog`).toBe(true);
  expect(model.neighborIndex[targetId]?.in.includes(sourceId),
    `Reverse neighbor entry: ${targetId}.in includes ${sourceId}`).toBe(true);
}

/**
 * Builds a dacpac whose property values carry the five predefined XML entities, a numeric
 * character reference, and a double-escaped `&amp;lt;`, plus a CDATA body whose literal
 * entity-like text must be served verbatim.
 */
function makeEntityDacpac(): Promise<Uint8Array> {
  return packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlProcedure" Name="[dbo].[spHeader]">
          <Property Name="BodyScript">
            <Value><![CDATA[BEGIN\r\nSELECT '&lt;kept&gt; &#x41;' AS Raw END]]></Value>
          </Property>
          <Annotation Type="SysCommentsObjectAnnotation">
            <Property Name="HeaderContents" Value="-- age &lt; 7 days &amp;&amp; qty &gt; 0, &quot;q&quot; &apos;a&apos;&#xD;&#xA;-- literal &amp;lt;tag&amp;gt; &#65; &#38;lt;" />
          </Annotation>
        </Element>
        <Element Type="SqlView" Name="[dbo].[vText]">
          <Property Name="QueryScript">
            <Value>SELECT 1 AS a\r\nWHERE 2 &gt; 1 AND 'x' &lt;&gt; 'y'</Value>
          </Property>
        </Element>
      </Model>
    </DataSchemaModel>`);
}

async function testPredefinedEntityDecoding() {
  const model = await extractDacpac(PARSE_RULES, await makeEntityDacpac());
  const proc = model.nodes.find(n => n.name === 'spHeader');
  const view = model.nodes.find(n => n.name === 'vText');
  expect(proc?.bodyScript).toBeDefined();
  expect(proc!.bodyScript!.startsWith(
    `-- age < 7 days && qty > 0, "q" 'a'\r\n-- literal &lt;tag&gt; A &lt;\nBEGIN`,
  ), 'HeaderContents attribute value is XML-decoded once').toBe(true);
  expect(proc!.bodyScript!.includes(`BEGIN\nSELECT '&lt;kept&gt; &#x41;' AS Raw`),
    'CDATA body is served verbatim, never entity-decoded').toBe(true);
  expect(view?.bodyScript?.includes(`SELECT 1 AS a\nWHERE 2 > 1 AND 'x' <> 'y'`),
    'Element text value is XML-decoded').toBe(true);
}

/** A declared-type column element for the computed-column fixture. */
function simpleColumnXml(owner: string, name: string, type: string): string {
  return `<Entry><Element Type="SqlSimpleColumn" Name="${owner}.[${name}]">
    <Relationship Name="TypeSpecifier"><Entry><Element Type="SqlTypeSpecifier">
      <Relationship Name="Type"><Entry><References ExternalSource="BuiltIns" Name="[${type}]" /></Entry></Relationship>
    </Element></Entry></Relationship>
  </Element></Entry>`;
}

/** A computed column element with an optional ExpressionScript and its ExpressionDependencies. */
function computedColumnXml(owner: string, name: string, script: string | undefined, deps: string[]): string {
  const scriptXml = script === undefined ? '' : `<Property Name="ExpressionScript"><Value><![CDATA[${script}]]></Value></Property>`;
  const depsXml = deps.length === 0 ? '' : `<Relationship Name="ExpressionDependencies">${
    deps.map(d => `<Entry><References Name="${d}" /></Entry>`).join('')}</Relationship>`;
  return `<Entry><Element Type="SqlComputedColumn" Name="${owner}.[${name}]">${scriptXml}${depsXml}</Element></Entry>`;
}

it('keeps a hidden table as the consumer of a scalar function used by a computed expression', async () => {
  const table = '[etl].[Source]';
  const fn = '[dbo].[DoubleId]';
  const packageBytes = await packModelXml(`<DataSchemaModel><Model>
    <Element Type="SqlScalarFunction" Name="${fn}"/>
    <Element Type="SqlScalarFunction" Name="[isolated].[Unrelated]"/>
    <Element Type="SqlTable" Name="${table}"><Relationship Name="Columns">
      ${computedColumnXml(table, 'derived', 'dbo.DoubleId(id)', [fn, table + '.[id]'])}
    </Relationship></Element>
  </Model></DataSchemaModel>`);
  const preview = await extractSchemaPreview(packageBytes);
  const selected = extractDacpacFiltered(PARSE_RULES, preview.elements, new Set(['dbo']));
  expect(selected.edges).toEqual([]);
  expect(selected.neighborIndex['[dbo].[doubleid]']).toEqual({ in: [], out: ['[etl].[source]'] });
  const unrelated = extractDacpacFiltered(PARSE_RULES, preview.elements, new Set(['isolated']));
  expect(unrelated.nodes.map(node => node.id)).toEqual(['[isolated].[unrelated]']);
  expect(unrelated.edges).toEqual([]);
  expect(unrelated.neighborIndex).toEqual({});
});

/**
 * Builds a dacpac with a table whose computed columns are bare references or expressions, and a
 * view whose columns (no ExpressionScript, as DacFx emits them) each read one table column.
 */
function makeComputedColumnDacpac(): Promise<Uint8Array> {
  const t = '[dbo].[OrderLine]';
  const v = '[dbo].[vOrderLine]';
  return packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="${t}">
          <Relationship Name="Columns">
            ${simpleColumnXml(t, 'Qty', 'int')}
            ${simpleColumnXml(t, 'Price', 'money')}
            ${simpleColumnXml(t, 'Menge_ä', 'money')}
            ${computedColumnXml(t, 'QtyBracketed', '([Qty])', [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'QtyBare', 'Qty', [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'QtyNested', '(( [Price] ))', [`${t}.[Price]`])}
            ${computedColumnXml(t, 'UnicodeBare', '(Menge_ä)', [`${t}.[Menge_ä]`])}
            ${computedColumnXml(t, 'UnicodeQuoted', '("Menge_ä")', [`${t}.[Menge_ä]`])}
            ${computedColumnXml(t, 'AsciiQuoted', '("Qty")', [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'QtyLiteral', "('Qty')", [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'QtyDoubled', '([Qty]*(2))', [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'QtyText', '(CONVERT([varchar](10),[Qty]))', [`${t}.[Qty]`])}
            ${computedColumnXml(t, 'LineTotal', '([Qty]*[Price])', [`${t}.[Qty]`, `${t}.[Price]`])}
          </Relationship>
        </Element>
        <Element Type="SqlView" Name="${v}">
          <Property Name="QueryScript"><Value><![CDATA[SELECT Qty, CAST(Price AS varchar(20)) AS PriceText FROM dbo.OrderLine]]></Value></Property>
          <Relationship Name="Columns">
            ${computedColumnXml(v, 'Qty', undefined, [`${t}.[Qty]`])}
            ${computedColumnXml(v, 'PriceText', undefined, [`${t}.[Price]`])}
          </Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`);
}

/** A procedure that alters a constraint and takes a type; a function with a computed column. */
function makeConstraintAndFunctionDacpac(): Promise<Uint8Array> {
  const k = '[dbo].[K]', f = '[dbo].[MF]';
  return packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="${k}">
          <Relationship Name="Columns">${simpleColumnXml(k, 'id', 'int')}</Relationship>
        </Element>
        <Element Type="SqlPrimaryKeyConstraint" Name="[dbo].[PK_K]" />
        <Element Type="SqlTableType" Name="[dbo].[TT]" />
        <Element Type="SqlProcedure" Name="[dbo].[p]">
          <Property Name="BodyScript"><Value><![CDATA[ALTER TABLE dbo.K DROP CONSTRAINT PK_K]]></Value></Property>
          <Relationship Name="BodyDependencies">
            <Entry><References Name="${k}" /></Entry><Entry><References Name="[dbo].[PK_K]" /></Entry>
            <Entry><References Name="[dbo].[TT]" /></Entry>
          </Relationship>
        </Element>
        <Element Type="SqlMultiStatementTableValuedFunction" Name="${f}">
          <Relationship Name="Columns">
            ${simpleColumnXml(f, 'a', 'int')}
            ${computedColumnXml(f, 'c', '([a]+(1))', [`${f}.[a]`])}
          </Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`);
}

async function testConstraintIsNoObject() {
  const pkg = await makeConstraintAndFunctionDacpac();
  const preview = await extractSchemaPreview(pkg);
  const selected = extractDacpacFiltered(PARSE_RULES, preview.elements, new Set(['dbo']), preview.dspName, undefined, preview);
  for (const model of [await extractDacpac(PARSE_RULES, pkg), selected]) {
    expect(model.nodes.find(n => n.name === 'p')?.notLoaded).toBeUndefined();
    expect(model.parseStats?.droppedRefs).toEqual([]);
  }
}

async function testObjectNamedLikeType() {
  const item = '[dbo].[Item]';
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="${item}">
          <Relationship Name="Columns">${simpleColumnXml(item, 'id', 'int')}</Relationship>
        </Element>
        <Element Type="SqlTableType" Name="${item}" />
        <Element Type="SqlProcedure" Name="[dbo].[p]">
          <Property Name="BodyScript"><Value><![CDATA[SELECT * FROM Item]]></Value></Property>
          <Relationship Name="BodyDependencies"><Entry><References Name="${item}" /></Entry></Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`));
  expect(model.edges.map(edge => `${edge.source}>${edge.target}`)).toEqual(['[dbo].[item]>[dbo].[p]']);
}

async function testTypeNamedLikeTable() {
  const element = (type: string, name: string, mark = '') => `<Element Type="${type}" Name="[dbo].[${name}]" ${mark} />`;
  const procedure = (name: string, ...refs: string[]) => `<Element Type="SqlProcedure" Name="[dbo].[${name}]">
    <Property Name="BodyScript"><Value><![CDATA[SELECT 1 AS x]]></Value></Property>
    <Relationship Name="BodyDependencies">${refs.map(ref => `<Entry><References ${ref} /></Entry>`).join('')}</Relationship>
  </Element>`;
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<DataSchemaModel><Model>
    ${element('SqlTable', 'Item', 'Disambiguator="4"')}${element('SqlTableType', 'Item')}
    ${element('SqlTable', 'Xs', 'Disambiguator="2"')}${element('SqlXmlSchemaCollection', 'Xs')}
    ${element('SqlTable', 'Code')}${element('SqlUserDefinedDataType', 'Code', 'Disambiguator="6"')}
    ${procedure('declares', 'Name="[dbo].[Item]"', 'Name="[dbo].[Xs]"', 'Name="[dbo].[Code]" Disambiguator="6"')}
    ${procedure('reads', 'Name="[dbo].[Item]" Disambiguator="4"', 'Name="[dbo].[Xs]" Disambiguator="2"', 'Name="[dbo].[Code]"')}
  </Model></DataSchemaModel>`));
  expect(model.edges.map(edge => `${edge.source}>${edge.target}`).sort())
    .toEqual(['code', 'item', 'xs'].map(name => `[dbo].[${name}]>[dbo].[reads]`));
}

async function testTableComputedColumnWithoutFormula() {
  const t = '[dbo].[T]';
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="${t}">
          <Relationship Name="Columns">${computedColumnXml(t, 'Hidden', undefined, [])}</Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`));
  expect(model.nodes[0].columns).toMatchObject([{ name: 'Hidden', extra: 'COMPUTED' }]);
}

async function testPersistedNullability() {
  const t = '[dbo].[C]';
  const persisted = (name: string, nullable: string) => `<Entry><Element Type="SqlComputedColumn" Name="${t}.[${name}]">
    <Property Name="ExpressionScript"><Value><![CDATA[([a]+(1))]]></Value></Property>
    <Property Name="IsPersisted" Value="True" /><Property Name="IsPersistedNullable" Value="${nullable}" /></Element></Entry>`;
  const model = await extractDacpac(PARSE_RULES, await packModelXml(`<?xml version="1.0"?>
    <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider">
      <Model>
        <Element Type="SqlTable" Name="${t}">
          <Relationship Name="Columns">${persisted('p1', 'True')}${persisted('p2', 'False')}</Relationship>
        </Element>
      </Model>
    </DataSchemaModel>`));
  expect(model.nodes[0].columns?.map(column => column.nullable)).toEqual(['NULL', 'NOT NULL']);
}

async function testFunctionComputedColumn() {
  const model = await extractDacpac(PARSE_RULES, await makeConstraintAndFunctionDacpac());
  const column = model.nodes.find(n => n.name === 'MF')?.columns?.find(c => c.name === 'c');
  expect(column).toMatchObject({ extra: 'COMPUTED', computedExpression: '([a]+(1))' });
}

async function testUndescribedColumns() {
  const model = await extractDacpac(PARSE_RULES, await makeComputedColumnDacpac());
  const column = (node: string, name: string) => model.nodes.find(n => n.name === node)?.columns?.find(c => c.name === name);
  // SQL Server computes no view column, and the package states no nullability for either
  expect(column('vOrderLine', 'Qty')).toMatchObject({ extra: '', nullable: '' });
  expect(column('OrderLine', 'QtyDoubled')).toMatchObject({ extra: 'COMPUTED', nullable: '' });
}

async function testComputedColumnTypeBorrowing() {
  const model = await extractDacpac(PARSE_RULES, await makeComputedColumnDacpac());
  const typeOf = (node: string, column: string) =>
    model.nodes.find(n => n.name === node)?.columns?.find(c => c.name === column)?.type;
  expect(typeOf('OrderLine', 'QtyBracketed'), 'bracketed bare reference borrows').toBe('int');
  expect(typeOf('OrderLine', 'QtyBare'), 'unbracketed bare reference borrows').toBe('int');
  expect(typeOf('OrderLine', 'QtyNested'), 'bare reference under nested parentheses borrows').toBe('money');
  expect([
    typeOf('OrderLine', 'UnicodeBare'),
    typeOf('OrderLine', 'UnicodeQuoted'),
    typeOf('OrderLine', 'AsciiQuoted'),
    typeOf('OrderLine', 'QtyLiteral'),
  ]).toEqual(['money', 'money', 'int', '—']);
  expect(typeOf('OrderLine', 'QtyDoubled'), 'arithmetic on one column does not borrow').toBe('—');
  expect(typeOf('OrderLine', 'QtyText'), 'CONVERT of one column does not borrow').toBe('—');
  expect(typeOf('OrderLine', 'LineTotal'), 'expression over two columns does not borrow').toBe('—');
  expect(typeOf('vOrderLine', 'Qty'), 'view column with no ExpressionScript does not borrow').toBe('—');
  expect(typeOf('vOrderLine', 'PriceText'), 'view expression column does not borrow').toBe('—');
}

  it('extracts the AdventureWorks model', testExtraction);
  it('gives a computed column a type only when its expression is a bare column reference', testComputedColumnTypeBorrowing);
  it('lists no constraint and no type as a missing object', testConstraintIsNoObject);
  it('marks the computed column of a table function', testFunctionComputedColumn);
  it('states the nullability the package holds for a persisted computed column', testPersistedNullability);
  it('marks a computed table column whose formula the package does not hold', testTableComputedColumnWithoutFormula);
  it('keeps the listed table that shares its name with a table type', testObjectNamedLikeType);
  it('reads no table for a type or XML schema collection of its name', testTypeNamedLikeTable);
  it('claims no nullability the package does not state, and no computed view column', testUndescribedColumns);
  it('derives the expected edges for named AdventureWorks procedures', testNamedProcedureEdges);
  it('preserves edge integrity', testEdgeIntegrity);
  it('extracts Fabric DACPACs', testFabricDacpac);
  it('decodes predefined XML entities in served text, never inside CDATA', testPredefinedEntityDecoding);
  it('reports import errors', testImportErrorHandling);
  it('extracts constraints', testConstraints);
  it('keeps the FK delete action and dotted column names', testFkDeleteActionAndDottedColumns);
  it('maps DSP platforms', testParseDspPlatform);
  it('records database platforms in the model', testDbPlatformInModel);
  it('records primary-key ordinals', testPkOrdinalInModel);
  it('bridges phase-one and phase-two extraction', testPhase1Phase2Bridge);
  it('retains the cross-schema catalog under filtering', testCrossSchemaCatalogUnderFilter);
  it('honors DACPAC extraction options', testDacpacExtractionOptions);
  it('decodes entity-encoded names and keeps (max) and CLR type names', testNamesAndTypesRoundTrip);

  it('extracts from a byte view at a nonzero offset', async () => {
    const file = readFileSync(testPath('AdventureWorks_sdk-style.dacpac'));
    const padded = new Uint8Array(64 * 1024);
    padded.set(file, 104);
    const model = await extractDacpac(PARSE_RULES, padded.subarray(104, 104 + file.length));
    expect(model.nodes.length > 0, `Offset view extracts ${model.nodes.length} nodes`).toBe(true);
  });

  /** Package of database `Warehouse`: these tables, and `proc` with this body and dependencies. */
  function makeDatabaseDacpac(body: string, tables = 'dbo.Foo', listed = '', proc = 'dbo.p') {
    const deps = listed.split(' ').filter(Boolean)
      .map(name => `<Entry><References Name="${bracket(name)}" /></Entry>`).join('');
    return packModelXml(`<?xml version="1.0"?>
      <DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider"><Model>
        ${tables.split(' ').map(name => `<Element Type="SqlTable" Name="${bracket(name)}" />`).join('')}
        <Element Type="SqlProcedure" Name="${bracket(proc)}">
          <Property Name="BodyScript" Value="${body}" />
          <Relationship Name="BodyDependencies">${deps}</Relationship>
        </Element>
      </Model></DataSchemaModel>`, 'Warehouse');
  }

  it.each([
    ['CR alone', '\r', false],
    ['CR beside LF', '\r', true],
    ['LF beside CR', '\n', true],
    ['CRLF beside LF', '\r\n', true],
  ] as const)('preserves %s inside a delimited target in SQL CDATA', async (_, eol, both) => {
    const target = 'x' + eol + 'y';
    const encoded = target.replaceAll('\r', '&#xD;').replaceAll('\n', '&#xA;');
    const body = 'INSERT dbo.[' + target + ']\r\nSELECT * FROM dbo.Audit';
    const zip = await packModelXml(`<DataSchemaModel><Model>
      <Element Type="SqlTable" Name="[dbo].[Audit]" />
      <Element Type="SqlTable" Name="[dbo].[${encoded}]" />
      ${both ? `<Element Type="SqlTable" Name="[dbo].[x${eol === '\n' ? '&#xD;' : '&#xA;'}y]" />` : ''}
      <Element Type="SqlProcedure" Name="[dbo].[p]">
        <Property Name="BodyScript"><Value><![CDATA[${body}]]></Value></Property>
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[${encoded}]" /></Entry></Relationship>
      </Element>
    </Model></DataSchemaModel>`);
    const model = await extractDacpac(PARSE_RULES, zip);
    expect(model.nodes.find(n => n.name === 'p')?.bodyScript).toContain(body);
    expect(model.edges.map(e => [e.source, e.target]).sort()).toEqual([
      ['[dbo].[audit]', '[dbo].[p]'], ['[dbo].[p]', `[dbo].[${target}]`],
    ]);
  });

  // [case, body, links, tables, package dependencies, procedure]
  type OwnName = [string, string, string, string?, string?, string?];
  const expectLinks = async (
    _case: string, body: string, links: string, tables?: string, listed?: string, proc?: string,
  ) => {
    const model = await extractDacpac(PARSE_RULES, await makeDatabaseDacpac(body, tables, listed, proc));
    expect(linksOf(model)).toEqual(links.split(' ').filter(Boolean).sort());
  };

  it.each<OwnName>([
    ['the delete and the insert are one write','TRUNCATE TABLE dbo.Foo; INSERT INTO warehouse.dbo.Foo (a) VALUES (1)', 'p>foo', 'dbo.Foo', 'dbo.Foo'],
    ['a name that is no object of the package stays external', 'SELECT * FROM WAREHOUSE.dbo.Gone', 'warehouse.dbo.gone>p'],
    ['$(DatabaseName) is the own database', 'SELECT * FROM [$(DatabaseName)].dbo.Foo JOIN [$(DatabaseName)].dbo.Gone g ON 1 = 1',
      'foo>p $(databasename).dbo.gone>p'],
    ['$(DatabaseName) write after a truncate', 'TRUNCATE TABLE dbo.Foo; INSERT INTO [$(DatabaseName)].dbo.Foo (a) VALUES (1)', 'p>foo', 'dbo.Foo', 'dbo.Foo'],
    ['an equal table name of another database', 'SELECT * FROM Source_Ods.dbo.treatment', 'source_ods.dbo.treatment>p', 'dbo.treatment'],
    ['archive then purge keeps both tables apart', 'INSERT INTO Archive.dbo.Foo (a) SELECT a FROM dbo.Foo; TRUNCATE TABLE dbo.Foo', 'foo>p p>archive.dbo.foo p>foo:truncate', 'dbo.Foo', 'dbo.Foo'],
  ])('own database: %s', expectLinks);

  it.each<OwnName>([
    ['two tables of that name', 'SELECT * FROM Warehouse..Foo', '', 'sch1.Foo dbo.Foo', '', 'sch1.p'],
    ['the only table of that name, in dbo', 'SELECT * FROM Warehouse..Foo', 'foo>sch1.p', 'dbo.Foo', '', 'sch1.p'],
    ['another database', 'SELECT * FROM Other..Foo', '', 'sch1.Foo', '', 'sch1.p'],
  ])('omitted schema: %s', expectLinks);

  it('logs an unresolved bare TVF when a Sql160 project can bind differently on 2022 and 2025', async () => {
    const name = 'fn_xcs_get_file_rowcount';
    const zip = await packModelXml(`<DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql160DatabaseSchemaProvider"><Model>
      <Element Type="SqlInlineTableValuedFunction" Name="[dbo].[${name}]" />
      <Element Type="SqlProcedure" Name="[dbo].[p]">
        <Property Name="BodyScript" Value="SELECT * FROM ${name}(NULL,NULL,NULL,NULL,NULL,NULL,NULL)" />
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[${name}]" /></Entry></Relationship>
      </Element></Model></DataSchemaModel>`, 'Warehouse');
    const debug: string[] = [];
    const logger = Logger.create({
      debug: line => debug.push(line), info: () => undefined, warn: () => undefined, error: () => undefined,
    }, 'Dacpac');
    const model = await extractDacpac(PARSE_RULES, zip, logger);
    expect(model.edges).toEqual([]);
    expect(debug.filter(line => line.includes('Cannot resolve bare function ' + name))).toHaveLength(1);
  });

  it.each([
    'Sql130DatabaseSchemaProvider',
    'Sql140DatabaseSchemaProvider',
    'Sql150DatabaseSchemaProvider',
    'SqlAzureV12DatabaseSchemaProvider',
    'Sql160DatabaseSchemaProvider',
    'Sql170DatabaseSchemaProvider',
  ])('omits bare system-alias TVF reads on %s while keeping schema-qualified reads', async provider => {
    const isSql170 = provider === 'Sql170DatabaseSchemaProvider';
    const zip = await packModelXml(`<DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.${provider}"><Model>
      <Element Type="SqlInlineTableValuedFunction" Name="[dbo].[fn_my_permissions]" />
      <Element Type="SqlInlineTableValuedFunction" Name="[dbo].[fn_xcs_get_file_rowcount]" />
      <Element Type="SqlProcedure" Name="[dbo].[bare_perm]">
        <Property Name="BodyScript" Value="SELECT * FROM fn_my_permissions(NULL, 'DATABASE')" />
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[fn_my_permissions]" /></Entry></Relationship>
      </Element>
      <Element Type="SqlProcedure" Name="[dbo].[explicit_perm]">
        <Property Name="BodyScript" Value="SELECT * FROM dbo.fn_my_permissions(NULL, 'DATABASE')" />
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[fn_my_permissions]" /></Entry></Relationship>
      </Element>
      <Element Type="SqlProcedure" Name="[dbo].[bare_xcs]">
        <Property Name="BodyScript" Value="SELECT * FROM fn_xcs_get_file_rowcount(NULL,NULL,NULL,NULL,NULL,NULL,NULL)" />
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[fn_xcs_get_file_rowcount]" /></Entry></Relationship>
      </Element>
      <Element Type="SqlProcedure" Name="[dbo].[explicit_xcs]">
        <Property Name="BodyScript" Value="SELECT * FROM dbo.fn_xcs_get_file_rowcount(NULL,NULL,NULL,NULL,NULL,NULL,NULL)" />
        <Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[fn_xcs_get_file_rowcount]" /></Entry></Relationship>
      </Element>
    </Model></DataSchemaModel>`, 'Warehouse');
    const model = await extractDacpac(PARSE_RULES, zip);
    expect(linksOf(model)).toEqual([
      'fn_my_permissions>explicit_perm',
      ...(isSql170 ? ['fn_xcs_get_file_rowcount>bare_xcs'] : []),
      'fn_xcs_get_file_rowcount>explicit_xcs',
    ].sort());
  });

  /** Extracts a package of `Any.dbo.Foo` with this `DacMetadata.xml` and keeps what is logged. */
  async function readWith(metadata?: string) {
    const zip = await JSZip.loadAsync(await makeDatabaseDacpac('SELECT * FROM [Any].dbo.Foo'));
    if (metadata === undefined) zip.remove('DacMetadata.xml');
    else zip.file('DacMetadata.xml', metadata);
    const debug: string[] = [], warn: string[] = [];
    const logger = Logger.create({
      debug: line => debug.push(line), info: () => undefined, warn: line => warn.push(line), error: () => undefined,
    }, 'Dacpac');
    const model = await extractDacpac(PARSE_RULES, await zip.generateAsync({ type: 'uint8array' }), logger);
    return { links: linksOf(model), named: debug.filter(line => line.includes('database name')), warn };
  }

  it('logs the database name of the package once', async () => {
    const { links, named, warn } = await readWith('<DacType><Name>Warehouse</Name></DacType>');
    expect(links).toEqual(['any.dbo.foo>p']);
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('Warehouse');
    expect(warn).toEqual([]);
  });

  it.each([
    ['is missing', undefined],
    ['is cut off', '<DacType><Name>Warehouse</Name'],
    ['holds no name', '<DacType><Name></Name></DacType>'],
  ])('loads with one warning when the metadata %s, and reads names as before', async (_case, metadata) => {
    const { links, warn } = await readWith(metadata);
    expect(links).toEqual(['foo>p']);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('database name');
  });

  it('gives the package name to the schema-filtered load too', async () => {
    const preview = await extractSchemaPreview(
      await makeDatabaseDacpac('SELECT * FROM Warehouse.dbo.Gone JOIN Other.dbo.Foo f ON 1 = 1'));
    const model = extractDacpacFiltered(PARSE_RULES, preview.elements, new Set(['dbo']), preview.dspName, undefined, preview);
    expect(linksOf(model)).toEqual(['other.dbo.foo>p', 'warehouse.dbo.gone>p']);
  });

  it('collects dependencies iteratively across nested Relationship elements', async () => {
    const depth = 30;
    const nested = '<Relationship Name="BodyDependencies"><Entry><Element Type="SqlSimpleColumn">'
      .repeat(depth)
      + '<Relationship Name="BodyDependencies"><Entry><References Name="[dbo].[Leaf]" /></Entry></Relationship>'
      + '</Element></Entry></Relationship>'.repeat(depth);
    const xml = `<?xml version="1.0"?><DataSchemaModel><Model>`
      + `<Element Type="SqlTable" Name="[dbo].[Leaf]" />`
      + `<Element Type="SqlView" Name="[dbo].[Deep]">${nested}</Element>`
      + `</Model></DataSchemaModel>`;
    const model = await extractDacpac(PARSE_RULES, await packModelXml(xml));
    expect(linksOf(model)).toContain('leaf>deep');
  });

  it('merges numbered procedures into their parent procedure when selected or hidden', async () => {
    const xml = `<DataSchemaModel><Model>
      <Element Type="SqlTable" Name="[dbo].[A]" />
      <Element Type="SqlTable" Name="[dbo].[B]" />
      <Element Type="SqlTable" Name="[app].[B]" />
      <Element Type="SqlTable" Name="[app].[T]" />
      <Element Type="SqlProcedure" Name="[dbo].[p]">
        <Property Name="BodyScript" Value="SELECT * FROM dbo.A -- trailing comment" />
      </Element>
      <Element Type="SqlProcedure" Name="[dbo].[p].[2]">
        <Property Name="BodyScript" Value="INSERT INTO B SELECT * FROM app.T" />
        <Relationship Name="ParentProc"><Entry><References Name="[dbo].[p]" /></Entry></Relationship>
        <Relationship Name="BodyDependencies">
          <Entry><References Name="[dbo].[B]" /></Entry>
          <Entry><References Name="[app].[T]" /></Entry>
        </Relationship>
      </Element>
      <Element Type="SqlProcedure" Name="[dbo].[p].[3]">
        <Annotation Type="SysCommentsObjectAnnotation">
          <Property Name="HeaderContents" Value="CREATE PROCEDURE dbo.p;3 @n int AS" />
        </Annotation>
        <Property Name="BodyScript" Value="DELETE FROM app.B" />
        <Relationship Name="ParentProc"><Entry><References Name="[dbo].[p]" /></Entry></Relationship>
      </Element>
    </Model></DataSchemaModel>`;
    const zip = await packModelXml(xml);

    const preview = await extractSchemaPreview(zip);
    expect(preview.preview.schemas.find(s => s.name === 'dbo')?.types.procedure).toBe(1);

    const full = await extractDacpac(PARSE_RULES, zip);
    expect(full.nodes.filter(n => n.type === 'procedure').map(n => n.id)).toEqual(['[dbo].[p]']);
    expect(full.nodes.find(n => n.id === '[dbo].[p]')?.bodyScript).not.toContain('[].[]');
    expect(linksOf(full)).toEqual(['a>p', 'app.t>p', 'p>app.b:delete', 'p>b']);

    const filtered = extractDacpacFiltered(PARSE_RULES, preview.elements, new Set(['app']), preview.dspName, undefined, preview);
    expect(filtered.nodes.map(n => n.id).sort()).toEqual(['[app].[b]', '[app].[t]']);
    expect(filtered.neighborIndex['[app].[t]']).toEqual({ in: [], out: ['[dbo].[p]'] });
    expect(filtered.neighborIndex['[app].[b]']).toEqual({ in: ['[dbo].[p]'], out: [] });
  });
});

