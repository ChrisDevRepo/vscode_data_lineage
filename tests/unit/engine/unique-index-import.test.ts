/**
 * The optional `unique-indexes` query adds the unique keys of a table to a live import: its
 * failure never stops the import, Synapse Dedicated Pool and Fabric Data Warehouse never receive
 * it, and its lists replace the UQ rows of `constraints` only when it returned.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { PARSE_RULES, makeDmvResult, rootPath } from '../helpers/testUtils';
import { parseBuiltInDmvConfig, type DmvQuery } from '../../../src/engine/connectionManager';
import { importDatabase } from '../../../src/engine/databaseImport';
import type { DbImportSession } from '../../../src/engine/db/dbSession';
import type { SimpleExecuteResult } from '../../../src/types/database';
import { expandSchemaPlaceholder } from '../../../src/utils/sql';

const BUILT_IN = parseBuiltInDmvConfig(readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8')).queries;
const SCHEMAS = ['dbo'];
const channel = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

const columnsOf = (...cols: string[][]) => cols.flatMap(([table, ...names]) => names.map((name, i) =>
  ['dbo', table, String(i + 1), name, 'int', '4', '10', '0', '0', '0', '0']));
const answers: Record<string, SimpleExecuteResult> = {
  'platform-info': makeDmvResult(['engine_edition', 'major_version', 'edition', 'identifier_case_sensitive'], [['2', '16', 'Developer', '0']]),
  'all-objects': makeDmvResult(['schema_name', 'object_name', 'type_code'], []),
  nodes: makeDmvResult(['schema_name', 'object_name', 'type_code', 'body_script'], [['dbo', 'Customers', 'U ', null], ['dbo', 'Orders', 'U ', null]]),
  columns: makeDmvResult(
    ['schema_name', 'table_name', 'ordinal', 'column_name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable', 'is_identity', 'is_computed'],
    columnsOf(['Customers', 'Id', 'Name', 'Email'], ['Orders', 'OrderId', 'CustomerId', 'Qty']),
  ),
  dependencies: makeDmvResult(['referencing_schema', 'referencing_name', 'referenced_schema', 'referenced_name'], []),
  constraints: makeDmvResult(
    ['schema_name', 'table_name', 'constraint_type', 'constraint_name', 'column_name', 'column_ordinal', 'ref_schema', 'ref_table', 'ref_column', 'on_delete'],
    [
      ['dbo', 'Orders', 'FK', 'FK_Orders_Customers', 'CustomerId', '1', 'dbo', 'Customers', 'Id', 'NO ACTION'],
      ['dbo', 'Customers', 'UQ', 'UQ_Customers_Name', 'Name', '1', null, null, null, null],
      ['dbo', 'Orders', 'CK', 'CK_Orders_Qty', 'Qty', null, null, null, null, null],
    ],
  ),
  'unique-indexes': makeDmvResult(
    ['schema_name', 'table_name', 'index_name', 'column_name', 'column_ordinal'],
    [['dbo', 'Customers', 'UQ_Customers_Name', 'Name', '1'], ['dbo', 'Customers', 'UX_Email', 'Email', '1']],
  ),
};

/** A session answering each built-in query by name; `fail` names the queries that reject. */
function sessionOf(options: { edition?: string; fail?: string[]; queries?: DmvQuery[]; answer?: Record<string, SimpleExecuteResult>; abortOn?: { name: string; controller: AbortController } } = {}) {
  const sent: string[] = [];
  // A warehouse receives the queries without their marked lines.
  const byText = new Map((options.queries ?? BUILT_IN).flatMap(q => [q.sql, q.sql.replace(/^.*-- not sent to warehouses\n/gm, '')]
    .map(sql => [expandSchemaPlaceholder(sql, SCHEMAS), q.name] as const)));
  const session: DbImportSession = {
    connectionInfo: { server: 'srv', database: 'db' },
    executeSimpleQuery: async sql => {
      const name = byText.get(sql)!;
      sent.push(name);
      if (options.abortOn?.name === name) options.abortOn.controller.abort(new Error('stop'));
      if (options.fail?.includes(name)) throw new Error('Invalid column name');
      if (name === 'platform-info' && options.edition) {
        return makeDmvResult(['engine_edition', 'major_version', 'edition', 'identifier_case_sensitive'], [[options.edition, '16', 'Dev', '0']]);
      }
      return options.answer?.[name] ?? answers[name];
    },
  };
  return { session, sent };
}

const run = (session: DbImportSession, queries: DmvQuery[] = BUILT_IN, signal?: AbortSignal) =>
  importDatabase(session, { parseRules: PARSE_RULES, schemas: SCHEMAS, queries, timeoutMs: 1000, externalRefs: true, signal }, channel);
const node = (model: Awaited<ReturnType<typeof run>>, name: string) => model.nodes.find(n => n.name === name)!;

describe('unique-indexes in a live import', () => {
  it('takes the unique keys from its lists alone, after the Phase 2 sweep', async () => {
    const { session, sent } = sessionOf();
    const model = await run(session);
    expect(node(model, 'Customers').uniqueKeys).toEqual([['Name'], ['Email']]);
    expect(sent.at(-1)).toBe('unique-indexes');
    expect(sent.filter(name => name === 'unique-indexes')).toHaveLength(1);
  });

  it('keeps columns, foreign keys and the UQ and CK marks, and falls back to the UQ rows, when it rejects', async () => {
    const { session } = sessionOf({ fail: ['unique-indexes'] });
    const model = await run(session);
    const orders = node(model, 'Orders');
    expect(orders.columns?.map(c => c.name)).toEqual(['OrderId', 'CustomerId', 'Qty']);
    expect(orders.fks?.map(fk => fk.name)).toEqual(['FK_Orders_Customers']);
    expect(orders.columns?.find(c => c.name === 'Qty')?.check).toBe('CK_Orders_Qty');
    expect(node(model, 'Customers').columns?.find(c => c.name === 'Name')?.unique).toBe('UQ_Customers_Name');
    expect(node(model, 'Customers').uniqueKeys).toEqual([['Name']]);
    expect(channel.warn).toHaveBeenCalled();
  });

  it('lists a unique constraint that its query does not return as no key', async () => {
    const columns = answers['unique-indexes'].columnInfo.map(c => c.columnName);
    const { session } = sessionOf({ answer: { 'unique-indexes': makeDmvResult(columns, [['dbo', 'Customers', 'UX_Email', 'Email', '1']]) } });
    const model = await run(session);
    expect(node(model, 'Customers').uniqueKeys, 'UQ_Customers_Name is disabled').toEqual([['Email']]);
    expect(node(model, 'Customers').columns?.find(c => c.name === 'Name')?.unique, 'the column mark is unchanged').toBe('UQ_Customers_Name');
  });

  it.each([['6', 'Synapse Dedicated Pool'], ['11', 'Fabric Data Warehouse']])('does not send it to engine edition %s (%s)', async edition => {
    const { session, sent } = sessionOf({ edition });
    const model = await run(session);
    expect(sent).not.toContain('unique-indexes');
    expect(node(model, 'Customers').uniqueKeys).toEqual([['Name']]);
  });

  it('imports when the query list lacks it', async () => {
    const queries = BUILT_IN.filter(q => q.name !== 'unique-indexes');
    const { session, sent } = sessionOf({ queries });
    const model = await run(session, queries);
    expect(sent).not.toContain('unique-indexes');
    expect(node(model, 'Customers').uniqueKeys).toEqual([['Name']]);
  });

  it('reports each step once, with the query counted in the total', async () => {
    const { session } = sessionOf();
    const steps: Array<[number, number, string]> = [];
    await importDatabase(session, { parseRules: PARSE_RULES, schemas: SCHEMAS, queries: BUILT_IN, timeoutMs: 1000, externalRefs: true }, channel,
      (step, total, label) => steps.push([step, total, label]));
    expect(steps.at(-1)).toEqual([steps.length, steps.length, 'Loading unique keys']);
    expect(new Set(steps.map(([, total]) => total)).size).toBe(1);
  });

  it('aborts when the signal fires while it runs, and does not turn the abort into a warning', async () => {
    const controller = new AbortController();
    const { session } = sessionOf({ fail: ['unique-indexes'], abortOn: { name: 'unique-indexes', controller } });
    await expect(run(session, BUILT_IN, controller.signal)).rejects.toThrow('stop');
  });
});
