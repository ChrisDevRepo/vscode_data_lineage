/**
 * One set of objects loaded three ways: handed to the model builder, packed into a `.dacpac`, and
 * answered as the rows of a live database import. Not a test file itself.
 */

import JSZip from 'jszip';
import { buildModel } from '../../../src/engine/modelBuilder';
import { extractDacpacFiltered, extractSchemaPreview } from '../../../src/engine/dacpacExtractor';
import { buildModelFromDmv } from '../../../src/engine/dmvExtractor';
import type { DatabaseModel } from '../../../src/engine/types';
import type { SqlCatalog } from '../../../src/engine/shared/sqlReader';
import { PARSE_RULES, dmvColumnNames, makeDmvResult } from './testUtils';

type ObjectKind = 'table' | 'view' | 'procedure' | 'function' | 'external';
/** `schema.object`, each part bare or in brackets; a module has the SQL behind its header. */
/** A column is `name`, an `int`, `name:type` or, left out by `*`, `name:type:hidden`. */
export interface SourceObject { name: string; type?: ObjectKind; sql?: string; columns?: string[] }
const columnOf = (column: string) => {
  const [name, type = 'int', mark] = column.split(':');
  return { name, type, ...(mark && { hidden: true }) };
};

/** A catalog for `readSql` that knows only the columns of tables. */
export const catalogOf = (columns: (parts: readonly string[]) => readonly string[] | undefined): SqlCatalog => ({
  resolveFile: (_, path) => path, localType: () => undefined, query: () => undefined, object: parts => (parts.length > 1 ? parts : ['dbo', ...parts]).join('.').toLowerCase(), columns: parts => columns(parts)?.map(columnOf),
});

export interface Source {
  objects: SourceObject[];
  /** Objects of the database whose schema is not part of the load. */
  unloaded?: SourceObject[];
  /** Declared in a package but absent from the live object catalog. */
  synonyms?: string[];
  /** Name of the loaded database, where the load knows one. */
  database?: string;
  externalRefsEnabled?: boolean;
  caseSensitive?: boolean;
  /** Dependencies the package or the server lists. */
  listed?: Listed[];
}

/** `[referencing, referenced, database?, server?]` of one listed dependency. */
export type Listed = [string, string, string?, string?];

export const LOADS = ['model', 'dacpac', 'live'] as const;
export type Load = typeof LOADS[number];

/** A table per name of a blank-separated list. */
export const tables = (names: string): SourceObject[] => names.split(' ').map(name => ({ name }));

function parts(name: string): [string, string] {
  const found = [...name.matchAll(/\[((?:\]\]|[^\]])*)\]|([^.[\]]+)/g)].map(m => m[1]?.replace(/\]\]/g, ']') ?? m[2]);
  return [found[0], found[1]];
}
const quote = (part: string) => `[${part.replace(/\]/g, ']]')}]`;
const fullNameOf = (name: string) => parts(name).map(quote).join('.');
const targetOf = ([, to, database, server]: Listed) => {
  const prefix = server ? [server, database] : database ? [database] : [];
  return prefix.map(part => `${part ? quote(part) : ''}.`).join('') + fullNameOf(to);
};
const HEADER = { view: ['VIEW', 'AS'], procedure: ['PROCEDURE', 'AS'], function: ['FUNCTION', '()'] } as const;
const moduleText = ({ name, type, sql }: SourceObject) => {
  if (sql === undefined || !type || !(type in HEADER)) return;
  const [keyword, behind] = HEADER[type as keyof typeof HEADER];
  return `CREATE ${keyword} ${fullNameOf(name)}\n${behind}\n${sql}`;
};

function viaModel({ objects, unloaded = [], database, externalRefsEnabled, caseSensitive, listed = [] }: Source): DatabaseModel {
  const extracted = (object: SourceObject) => ({
    fullName: fullNameOf(object.name), type: object.type ?? 'table', bodyScript: moduleText(object),
    ...(object.type === 'external' && { externalType: 'et' as const }),
    ...(object.columns && { columns: object.columns.map(column => ({ ...columnOf(column), nullable: 'NULL', extra: '' })) }),
  });
  const loaded = objects.map(extracted);
  const deps = listed.map(entry => ({ sourceName: fullNameOf(entry[0]), targetName: targetOf(entry) }));
  return buildModel(PARSE_RULES, loaded, deps, [...loaded, ...unloaded.map(extracted)], database, externalRefsEnabled, undefined, caseSensitive);
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isTableFunction = (object: SourceObject) => object.type === 'function' && object.columns !== undefined;
const DACPAC_TYPE = {
  table: 'SqlTable', view: 'SqlView', procedure: 'SqlProcedure', function: 'SqlScalarFunction', external: 'SqlExternalTable',
} as const;

async function viaDacpac({ objects, unloaded = [], synonyms = [], database, externalRefsEnabled, caseSensitive, listed = [] }: Source): Promise<DatabaseModel> {
  const element = (object: SourceObject) => {
    const full = fullNameOf(object.name);
    const body = object.sql === undefined ? ''
      : `<Property Name="BodyScript"><Value><![CDATA[${object.sql.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></Value></Property>`;
    const deps = listed.filter(([from]) => fullNameOf(from) === full)
      .map(entry => `<Entry><References Name="${xml(targetOf(entry))}"/></Entry>`).join('');
    const relation = deps && `<Relationship Name="BodyDependencies">${deps}</Relationship>`;
    const columns = object.columns && `<Relationship Name="Columns">${object.columns.map(columnOf).map(({ name, type, hidden }) =>
      `<Entry><Element Type="SqlSimpleColumn" Name="${xml(`${full}.${quote(name)}`)}">${hidden ? '<Property Name="IsHidden" Value="True"/>' : ''}<Relationship Name="TypeSpecifier"><Entry><Element Type="SqlTypeSpecifier">`
      + `<Relationship Name="Type"><Entry><References ExternalSource="BuiltIns" Name="[${type}]"/></Entry></Relationship></Element></Entry></Relationship></Element></Entry>`).join('')}</Relationship>`;
    const type = isTableFunction(object) ? 'SqlInlineTableValuedFunction' : DACPAC_TYPE[object.type ?? 'table'];
    return `<Element Type="${type}" Name="${xml(full)}">${body}${columns ?? ''}${relation}</Element>`;
  };
  const zip = new JSZip();
  const declarations = synonyms.map(name => `<Element Type="SqlSynonym" Name="${xml(fullNameOf(name))}"/>`).join('');
  zip.file('model.xml', `<DataSchemaModel DspName="Microsoft.Data.Tools.Schema.Sql.Sql170DatabaseSchemaProvider"`
    + ` CollationCaseSensitive="${caseSensitive ? 'True' : 'False'}"><Model>${declarations}${[...objects, ...unloaded].map(element).join('')}</Model></DataSchemaModel>`);
  if (database) zip.file('DacMetadata.xml', `<DacType><Name>${xml(database)}</Name><Version>1.0.0.0</Version></DacType>`);
  const preview = await extractSchemaPreview(await zip.generateAsync({ type: 'uint8array' }));
  const selected = new Set(objects.map(object => parts(object.name)[0]));
  return extractDacpacFiltered(PARSE_RULES, preview.elements, selected, preview.dspName, undefined, { ...preview, externalRefsEnabled });
}

const TYPE_CODE = { table: 'U', view: 'V', procedure: 'P', function: 'FN', external: 'ET' } as const;

function viaLiveImport({ objects, unloaded = [], database, externalRefsEnabled, caseSensitive, listed = [] }: Source): DatabaseModel {
  const catalog = [...objects, ...unloaded];
  return buildModelFromDmv(PARSE_RULES, {
    platformInfo: makeDmvResult(['identifier_collation', 'identifier_comparison_style'],
      [[caseSensitive ? 'Latin1_General_100_CS_AS' : 'Latin1_General_100_CI_AS', caseSensitive ? '196608' : '196609']]),
    nodes: makeDmvResult([...dmvColumnNames.nodes, 'neighbor_only'], [
      ...objects.map(object => [...parts(object.name), isTableFunction(object) ? 'IF' : TYPE_CODE[object.type ?? 'table'], moduleText(object) ?? null, '0']),
      ...unloaded.filter(o => o.sql && listed.some(([from, , db, server]) => from === o.name && !server && (!db || db === database)))
        .map(object => [...parts(object.name), isTableFunction(object) ? 'IF' : TYPE_CODE[object.type ?? 'table'], moduleText(object)!, '1']),
    ]),
    allObjects: makeDmvResult(['schema_name', 'object_name', 'type_code'], catalog.map(object =>
      [...parts(object.name), isTableFunction(object) ? 'IF' : TYPE_CODE[object.type ?? 'table']])),
    columns: makeDmvResult([...dmvColumnNames.columns, 'is_hidden'], objects.flatMap(({ name, columns = [] }) => columns.map(columnOf).map((column, at) =>
      [...parts(name), String(at + 1), column.name, column.type, '4', '10', '0', '1', '0', '0', column.hidden ? '1' : '0']))),
    dependencies: makeDmvResult([...dmvColumnNames.dependencies, 'referenced_database', 'referenced_server'],
      listed.map(([from, to, referencedDatabase, server]) => [...parts(from), ...parts(to), referencedDatabase ?? null, server ?? null])),
  }, database, externalRefsEnabled);
}

export async function load(path: Load, source: Source): Promise<DatabaseModel> {
  if (path === 'model') return viaModel(source);
  return path === 'dacpac' ? viaDacpac(source) : viaLiveImport(source);
}

/**
 * Everything the model says about its links, sorted: `from>to` for a link, with `:exec`, `:delete`
 * or `:truncate`; `from>to~` for a link to an object that is not loaded; `?name` for a name that is
 * listed as not in the database. Names are the model's ids without brackets and without a leading
 * `dbo.`, so a case-sensitive model keeps its spelling; a file is its URL.
 */
export function lineageOf(model: DatabaseModel): string[] {
  const plain = (id: string) => id.replace(/[[\]]/g, '').replace(/^dbo\./i, '');
  const names = new Map(model.nodes.map(node => [node.id, node.externalUrl ?? plain(node.id)]));
  const links = model.edges.map(edge => {
    const mark = edge.truncateOnly ? ':truncate' : edge.deleteOnly ? ':delete' : edge.type === 'exec' ? ':exec' : '';
    return `${names.get(edge.source)}>${names.get(edge.target)}${mark}`;
  });
  const outside = Object.entries(model.neighborIndex).flatMap(([id, near]) => [
    ...near.in.filter(from => !names.has(from)).map(from => `${plain(from)}>${plain(id)}~`),
    ...near.out.filter(to => !names.has(to)).map(to => `${plain(id)}>${plain(to)}~`),
  ]);
  const unknown = (model.parseStats?.droppedRefs ?? [])
    .map(entry => `?${plain(entry.slice(entry.indexOf('→') + 1).trim()).replace(' (exec)', ':exec')}`);
  return [...links, ...new Set([...outside, ...unknown])].sort();
}

/** The expectation of a row, `a>b, c>d`, in the order of {@link lineageOf}. */
export const expected = (text: string) => (text ? text.split(', ').sort() : []);
