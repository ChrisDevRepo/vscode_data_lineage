/**
 * Shared test utilities for all unit test files; not a test file itself.
 * - testPath() resolves paths relative to tests/fixtures/
 * - rootPath() resolves paths relative to project root
 */

import { expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import * as yaml from 'js-yaml';
import Graph from 'graphology';
import { compileParseRules } from '../../../src/engine/sqlBodyParser';
import type { CompiledParseRules, RawParseRulesConfig } from '../../../src/engine/sqlBodyParser';
import { buildModel } from '../../../src/engine/modelBuilder';
import { extractDacpac } from '../../../src/engine/dacpacExtractor';
import { computeSchemas } from '../../../src/engine/shared/modelSchemas';
import type { DatabaseModel } from '../../../src/engine/types';
import type { SimpleExecuteResult } from '../../../src/types/database';

// ─── Directory resolution ────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..', '..');
const FIXTURES = resolve(ROOT, 'tests', 'fixtures');

/** Resolve a path relative to tests/fixtures/ (dacpacs, baselines, sql files) */
export function testPath(...segments: string[]): string {
  return resolve(FIXTURES, ...segments);
}

/** Resolve a path relative to the project root */
export function rootPath(...segments: string[]): string {
  return resolve(ROOT, ...segments);
}

// ─── End-to-end dacpac helpers ────────────────────────────────────────────────

/**
 * Full end-to-end: dacpac → DatabaseModel (Node.js, no VS Code needed).
 * Uses the AI dacpac (superset of AdventureWorks + [ai] schema).
 */
export async function loadAdventureWorksModel(): Promise<DatabaseModel> {
  const buffer = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  return extractDacpac(PARSE_RULES, buffer);
}

// ─── Parse Rules Loading ────────────────────────────────────────────────────

/** The compiled rules of assets/defaultParseRules.yaml: an empty list, so the built-in reader alone reads a body. */
export const PARSE_RULES = compileParseRules(
  yaml.load(readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8')) as RawParseRulesConfig,
).rules;

export const dmvColumnNames = {
  nodes: ['schema_name', 'object_name', 'type_code', 'body_script'],
  columns: [
    'schema_name', 'table_name', 'ordinal', 'column_name', 'type_name', 'max_length',
    'precision', 'scale', 'is_nullable', 'is_identity', 'is_computed',
  ],
  dependencies: ['referencing_schema', 'referencing_name', 'referenced_schema', 'referenced_name'],
} as const;

/** Build DMV results with explicit SQL NULL cells and literal display values. */
export function makeDmvResult(
  names: readonly string[], values: (string | null)[][],
): SimpleExecuteResult {
  const columnInfo = names.map(columnName => ({ columnName }));
  const rows = values.map(row => row.map(value => ({
    displayValue: value ?? '',
    isNull: value === null,
  })));
  return { rowCount: rows.length, columnInfo, rows };
}

// ─── Links of a body ─────────────────────────────────────────────────────────

/** The links of a model as `from>to`, lower case without `dbo.`, with `:exec` or a delete mark. */
export function linksOf(model: DatabaseModel): string[] {
  const names = new Map(model.nodes.map(n => [n.id, n.externalUrl ?? n.id.replace(/[[\]]/g, '').replace(/^dbo\./i, '')]));
  return model.edges.map(e => {
    const mark = e.truncateOnly ? ':truncate' : e.deleteOnly ? ':delete' : e.type === 'exec' ? ':exec' : '';
    return `${names.get(e.source)}>${names.get(e.target)}${mark}`.toLowerCase();
  }).sort();
}

/** `a.b` as `[a].[b]`. */
export const bracket = (name: string) => name.split('.').map(part => `[${part}]`).join('.');
const CATALOG = ([
  ['table', 'dbo.T1 dbo.T2 dbo.S1 dbo.S2 dbo.S3 dbo.D dbo.N1 dbo.N2 s.b model.Customer'],
  ['function', 'dbo.fn dbo.ag'],
  ['procedure', 'dbo.P1 dbo.uspA'],
] as const).flatMap(([type, names]) => names.split(' ').map(name => ({ fullName: bracket(name), type })));

/** Links of procedure `dbo.p` with this body; `listed` names the package dependencies of `dbo`. */
export function linksOfBody(rules: CompiledParseRules, bodyScript: string, listed = ''): string[] {
  const objects = [{ fullName: '[dbo].[p]', type: 'procedure' as const, bodyScript }, ...CATALOG];
  const deps = listed.split(' ').filter(Boolean)
    .map(name => ({ sourceName: '[dbo].[p]', targetName: bracket(`dbo.${name}`) }));
  return linksOf(buildModel(rules, objects, deps, objects));
}

/** Row check for `it.each`: the built-in reader reads exactly `links`, separated by blanks. */
export const expectLinks = (_shape: string, sql: string, links: string, listed?: string) =>
  expect(linksOfBody(PARSE_RULES, sql, listed)).toEqual(links.split(' ').filter(Boolean).sort());

// ─── Graph Helper ───────────────────────────────────────────────────────────

/** Build a directed graphology graph from nodes + edges (for synthetic test graphs) */
export function makeGraph(
  nodes: Array<{ id: string; schema?: string; name?: string; type?: string }>,
  edges: Array<[string, string]>
): Graph {
  const g = new Graph({ type: 'directed', multi: false });
  for (const n of nodes) {
    g.addNode(n.id, {
      schema: n.schema || 'dbo',
      name: n.name || n.id,
      type: n.type || 'table',
    });
  }
  for (const [s, t] of edges) {
    const key = `${s}→${t}`;
    if (!g.hasEdge(key)) {
      g.addEdgeWithKey(key, s, t, { type: 'body' });
    }
  }
  return g;
}

/** Build a typed `DatabaseModel` from nodes + edges; schemas default to those of the nodes. */
export function modelOf(
  parts: Pick<DatabaseModel, 'nodes' | 'edges'> & Partial<DatabaseModel>,
): DatabaseModel {
  return {
    schemas: computeSchemas(parts.nodes, parts.identifierCaseSensitive),
    catalog: {},
    neighborIndex: {},
    ...parts,
  };
}

// ─── Parser Helpers ─────────────────────────────────────────────────────────

/** Check that a list contains a value (case-insensitive partial match on the last part) */
export function hasName(list: string[], name: string): boolean {
  const lower = name.toLowerCase();
  return list.some(s => {
    const norm = s.replace(/\[|\]/g, '').toLowerCase();
    if (norm === lower) return true;
    const parts = norm.split('.');
    return parts[parts.length - 1] === lower;
  });
}
