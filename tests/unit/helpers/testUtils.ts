/**
 * Shared test utilities for all unit test files; not a test file itself.
 * - testPath() resolves paths relative to tests/fixtures/
 * - rootPath() resolves paths relative to project root
 */

import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import * as yaml from 'js-yaml';
import Graph from 'graphology';
import { loadRules } from '../../../src/engine/sqlBodyParser';
import type { RawParseRulesConfig } from '../../../src/engine/sqlBodyParser';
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
  loadParseRules();
  const buffer = readFileSync(testPath('AdventureWorks2025_AI.dacpac'));
  return extractDacpac(buffer);
}

// ─── Parse Rules Loading ────────────────────────────────────────────────────

/** Load parse rules from assets/defaultParseRules.yaml (single source of truth) */
export function loadParseRules() {
  const rulesYaml = readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8');
  loadRules(yaml.load(rulesYaml) as RawParseRulesConfig);
}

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
  const columnInfo = names.map(columnName => ({ columnName, dataType: 'string', dataTypeName: 'varchar' }));
  const rows = values.map(row => row.map(value => ({
    displayValue: value ?? '',
    isNull: value === null,
  })));
  return { rowCount: rows.length, columnInfo, rows };
}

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
