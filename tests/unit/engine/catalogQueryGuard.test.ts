/**
 * Security and contract tests for catalog (DMV) query validation and resolution.
 *
 * Verifies:
 * - The bundled `assets/dmvQueries.yaml` passes strict catalog validation.
 * - Supported catalog edits resolve cleanly against the trusted catalog.
 * - Non-catalog reads (`SELECT * FROM dbo.Customers`), writes (`DELETE FROM dbo.Customers`),
 *   and T-SQL bypass vectors are rejected across parser, resolver, config loader, query runners,
 *   and bridge load handlers with zero database connection attempts.
 * - Rejection reasons and thrown errors omit draft YAML and SQL text.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as yaml from 'js-yaml';
import { rootPath } from '../helpers/testUtils';
import {
  CATALOG_QUERY_PHASES,
  resolveCatalogQueries,
  validateCatalogQuerySql,
} from '../../../src/engine/catalogQueryGuard';
import {
  executeDmvQueries,
  executeDmvQueriesFiltered,
  parseBuiltInDmvConfig,
  type DmvQuery,
} from '../../../src/engine/connectionManager';
import { createConfigLoader } from '../../../src/configLoader';
import { createLoadHandlers } from '../../../src/bridge/handlers/load';
import type { BridgeHost, HandlerPorts, HandlerState } from '../../../src/bridge/host';
import { Logger, type LogChannel } from '../../../src/utils/log';

const BUNDLED_YAML = readFileSync(rootPath('assets/dmvQueries.yaml'), 'utf-8');

const BUSINESS_READ_DRAFT = [
  'version: 1',
  'queries:',
  '  - name: schema-preview',
  '    sql: SELECT * FROM dbo.Customers',
].join('\n');

const WRITE_DRAFT = [
  'version: 1',
  'queries:',
  '  - name: schema-preview',
  '    sql: DELETE FROM dbo.Customers',
].join('\n');

function makeChannel(): LogChannel {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe('catalogQueryGuard — bundled catalog and supported edits', () => {
  it('accepts every query in assets/dmvQueries.yaml', () => {
    const config = parseBuiltInDmvConfig(BUNDLED_YAML);
    expect(config.version).toBe(1);
    expect(config.queries.map((q) => q.name).sort()).toEqual(Object.keys(CATALOG_QUERY_PHASES).sort());
    for (const q of config.queries) {
      expect(validateCatalogQuerySql(q.name, q.sql)).toEqual({ ok: true });
    }
  });

  it('matches hidden-module dependencies with NULL referenced_id and omitted schema in bundled nodes query', () => {
    const config = parseBuiltInDmvConfig(BUNDLED_YAML);
    const nodesQuery = config.queries.find((q) => q.name === 'nodes');
    expect(nodesQuery).toBeDefined();
    expect(validateCatalogQuerySql('nodes', nodesQuery!.sql)).toEqual({ ok: true });
    expect(nodesQuery!.sql).toMatch(/d\.referenced_id\s+IS\s+NULL/i);
    expect(nodesQuery!.sql).toMatch(/COALESCE\(\s*d\.referenced_schema_name\s*,\s*N''\s*\)\s*=\s*N''/i);
    expect(nodesQuery!.sql).toMatch(/target\.name\s*=\s*d\.referenced_entity_name/i);
  });

  it('resolves a supported WHERE filter edit against the trusted catalog', () => {
    const edited = BUNDLED_YAML.replace(
      "s.name NOT IN ('sys','INFORMATION_SCHEMA')",
      "s.name NOT IN ('sys','INFORMATION_SCHEMA', N'Audit')",
    );
    const resolved = resolveCatalogQueries(edited, BUNDLED_YAML);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.version).toBe(1);
    expect(resolved.overridden).toHaveLength(9);
    const preview = resolved.queries.find((q) => q.name === 'schema-preview');
    expect(preview?.sql).toContain("N'Audit'");
  });

  it('resolves a partial override onto the trusted catalog and keeps untouched queries', () => {
    const partial = [
      'version: 1',
      'queries:',
      '  - name: schema-preview',
      '    sql: |',
      '      -- Custom schema preview filter',
      '      SELECT [s].[name] AS [schema_name], RTRIM(o.type) AS type_code, COUNT(*) AS object_count',
      '      FROM [sys].[objects] o',
      '      INNER JOIN "sys"."schemas" s ON o.schema_id = s.schema_id',
      '      LEFT JOIN sys.views v ON o.object_id = v.object_id',
      "      WHERE s.name NOT IN ('sys', 'INFORMATION_SCHEMA', N'Audit')",
      '      GROUP BY [s].[name], RTRIM(o.type)',
    ].join('\n');
    const resolved = resolveCatalogQueries(partial, BUNDLED_YAML);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.overridden).toEqual(['schema-preview']);
    expect(resolved.queries).toHaveLength(9);
    expect(resolved.queries.find((q) => q.name === 'schema-preview')?.sql).toContain("N'Audit'");
    expect(resolved.queries.find((q) => q.name === 'nodes')?.sql).toContain('SET TEXTSIZE 2147483647;');
  });

  it('permits derived tables, CTEs with column lists, nested block comments, and catalog subqueries', () => {
    const sql = [
      '/* outer /* nested */ comment */',
      'WITH scoped (schema_name, object_id) AS (',
      '  SELECT s.name, o.object_id',
      '  FROM sys.objects o',
      '  INNER JOIN sys.schemas s ON o.schema_id = s.schema_id',
      '  WHERE EXISTS (SELECT 1 FROM sys.tables t WHERE t.object_id = o.object_id)',
      ')',
      'SELECT sub.schema_name',
      'FROM (SELECT schema_name FROM scoped) sub',
      'WHERE sub.schema_name IN ({{SCHEMAS}})',
    ].join('\n');
    expect(validateCatalogQuerySql('nodes', sql)).toEqual({ ok: true });
  });
});

describe('catalogQueryGuard — rejects non-catalog reads and writes safely', () => {
  it.each([
    ['business-table read', BUSINESS_READ_DRAFT, 'disallowed-source'],
    ['write statement', WRITE_DRAFT, 'disallowed-statement'],
  ] as const)('parseBuiltInDmvConfig and resolveCatalogQueries reject %s and omit draft/SQL text', (_label, draft, expectedCode) => {
    let caught: Error | undefined;
    try {
      parseBuiltInDmvConfig(draft);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    const result = resolveCatalogQueries(draft, BUNDLED_YAML);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(expectedCode);
    expect(result.queryName).toBe('schema-preview');
    for (const message of [caught!.message, result.reason]) {
      expect(message).not.toContain('dbo.Customers');
      expect(message).not.toContain('DELETE');
      expect(message).not.toContain('SELECT *');
    }
  });

  it.each([
    ['business-table read', BUSINESS_READ_DRAFT],
    ['write statement', WRITE_DRAFT],
  ])('createConfigLoader rejects %s, warns safely without SQL text, and leaves trusted catalog active', async (_label, draft) => {
    const channel = makeChannel();
    const warnings: string[] = [];
    const loader = createConfigLoader(
      {
        bundled: () => ({ path: 'assets/dmvQueries.yaml', read: async () => BUNDLED_YAML }),
        custom: () => ({
          path: 'custom/dmvQueries.yaml',
          name: 'dmvQueries.yaml',
          file: { path: 'custom/dmvQueries.yaml', read: async () => draft },
        }),
      },
      Logger.create(channel, 'Config'),
      {
        warning: (msg) => { warnings.push(msg); },
        error: () => undefined,
        info: () => undefined,
      },
    );

    const trusted = parseBuiltInDmvConfig(BUNDLED_YAML).queries;
    const loaded = await loader.loadDmvQueries();
    expect(loaded).toEqual(trusted);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Generate a new DMV queries file and adjust it.');
    expect(warnings[0]).not.toContain('dbo.Customers');
    expect(warnings[0]).not.toContain('DELETE');
    expect(warnings[0]).not.toContain('SELECT *');
  });

  it.each([
    ['business-table read', 'SELECT * FROM dbo.Customers'],
    ['write statement', 'DELETE FROM dbo.Customers'],
  ])('load handler rejects %s before opening a source session (zero connection attempts)', async (_label, sql) => {
    const connect = vi.fn();
    const posted: Array<{ type: string; message?: string }> = [];
    const channel = makeChannel();
    const host = {
      postMessage: vi.fn(async (msg: { type: string; message?: string }) => {
        posted.push(msg);
        return true;
      }),
      getConfiguration: () => ({ get: <T,>(_k: string, fallback: T) => fallback }),
      withProgress: (_title: string, task: (signal: AbortSignal) => PromiseLike<void>) =>
        task(new AbortController().signal),
    } as unknown as BridgeHost;

    const state = {
      getSession: () => ({}),
    } as unknown as HandlerState;

    const ports = {
      host,
      channel,
      store: { load: () => ({ version: 1, projects: [] }), save: async () => undefined },
      db: {
        connect,
        loadQueries: async () => [{ name: 'schema-preview', sql, phase: 1 }],
      },
    } as unknown as HandlerPorts;

    const handlers = createLoadHandlers(state, ports);
    await handlers['db-connect']({ type: 'db-connect' });

    expect(connect).not.toHaveBeenCalled();
    const errorMsg = posted.find((m) => m.type === 'load-error');
    expect(errorMsg).toBeDefined();
    expect(errorMsg?.message).not.toContain('dbo.Customers');
    expect(errorMsg?.message).not.toContain('DELETE');
    expect(errorMsg?.message).not.toContain('SELECT *');
  });

  it('executeDmvQueries and executeDmvQueriesFiltered reject unsafe SQL with zero session calls', async () => {
    const executeSimpleQuery = vi.fn();
    const session = { executeSimpleQuery };
    const channel = makeChannel();
    const badQueries: DmvQuery[] = [
      { name: 'schema-preview', sql: 'SELECT * FROM dbo.Customers', phase: 1 },
      { name: 'nodes', sql: 'DELETE FROM dbo.Customers', phase: 2 },
    ];

    expect(() => executeDmvQueries(session, [badQueries[0]], channel)).toThrow();
    expect(() => executeDmvQueriesFiltered(session, [badQueries[1]], ['dbo'], channel)).toThrow();
    expect(executeSimpleQuery).not.toHaveBeenCalled();
  });
});

describe('catalogQueryGuard — adversarial bypass matrix', () => {
  it.each([
    ['multi-statement injection', 'nodes', 'SELECT name FROM sys.objects; DELETE FROM dbo.Customers'],
    ['GO batch separator', 'nodes', 'SELECT name FROM sys.objects\nGO\nDELETE FROM dbo.Customers'],
    ['comma join business table', 'schema-preview', 'SELECT o.name FROM sys.objects o, dbo.Customers c'],
    ['CROSS JOIN business table', 'schema-preview', 'SELECT o.name FROM sys.objects o CROSS JOIN dbo.Customers c'],
    ['LEFT OUTER JOIN business table', 'schema-preview', 'SELECT o.name FROM sys.objects o LEFT OUTER JOIN dbo.Customers c ON 1=1'],
    ['OUTER APPLY subquery', 'schema-preview', 'SELECT o.name FROM sys.objects o OUTER APPLY (SELECT 1 AS x FROM dbo.Customers) a'],
    ['WHERE EXISTS business subquery', 'schema-preview', 'SELECT o.name FROM sys.objects o WHERE EXISTS (SELECT 1 FROM dbo.Customers)'],
    ['double-paren business subquery', 'schema-preview', 'SELECT o.name FROM sys.objects o WHERE EXISTS ((SELECT 1 FROM dbo.Customers))'],
    ['scalar subquery in SELECT', 'schema-preview', 'SELECT (SELECT TOP 1 name FROM dbo.Customers) AS c FROM sys.objects'],
    ['HAVING business subquery', 'schema-preview', 'SELECT s.name FROM sys.schemas s GROUP BY s.name HAVING EXISTS (SELECT 1 FROM dbo.Customers)'],
    ['ORDER BY business subquery', 'schema-preview', 'SELECT s.name FROM sys.schemas s ORDER BY (SELECT TOP 1 id FROM dbo.Customers)'],
    ['derived table business read', 'schema-preview', 'SELECT x.id FROM (SELECT id FROM dbo.Customers) x INNER JOIN sys.objects o ON 1=1'],
    ['parenthesized business source', 'schema-preview', 'SELECT * FROM ((dbo.Customers))'],
    ['CTE business read', 'constraints', 'WITH c AS (SELECT * FROM dbo.Customers) SELECT * FROM c INNER JOIN sys.objects o ON 1=1'],
    ['recursive CTE DoS', 'constraints', 'WITH r AS (SELECT 1 AS n FROM sys.schemas UNION ALL SELECT n + 1 FROM r) SELECT * FROM r'],
    ['UNION business read', 'schema-preview', 'SELECT name FROM sys.schemas UNION ALL SELECT name FROM dbo.Customers'],
    ['parenthesized UNION business read', 'schema-preview', 'SELECT name FROM sys.schemas UNION ALL (SELECT name FROM dbo.Customers)'],
    ['cross-database 3-part name', 'schema-preview', 'SELECT name FROM master.sys.objects'],
    ['linked-server 4-part name', 'schema-preview', 'SELECT name FROM srv.master.sys.objects'],
    ['sensitive sys.sql_logins', 'schema-preview', 'SELECT name FROM sys.sql_logins'],
    ['sensitive sys.credentials', 'schema-preview', 'SELECT name FROM sys.credentials'],
    ['sensitive sys.dm_exec_sql_text TVF', 'schema-preview', 'SELECT * FROM sys.dm_exec_sql_text(0x01)'],
    ['bracketed business table', 'schema-preview', 'SELECT * FROM [dbo].[Customers]'],
    ['double-quoted business table', 'schema-preview', 'SELECT * FROM "dbo"."Customers"'],
    ['nested block comment smuggling', 'schema-preview', '/* /* */ DELETE FROM dbo.Customers /* */ SELECT name FROM sys.objects'],
    ['unterminated nested block comment', 'nodes', 'SELECT 1 FROM sys.objects /* /* unclosed */'],
    ['unterminated block comment', 'schema-preview', 'SELECT name FROM sys.objects /* unterminated'],
    ['disallowed unqualified OBJECT_NAME', 'nodes', 'SELECT OBJECT_NAME(1, 5) FROM sys.objects'],
    ['disallowed unqualified IDENT_CURRENT', 'nodes', "SELECT IDENT_CURRENT(N'dbo.Customers') FROM sys.objects"],
    ['disallowed unqualified HAS_PERMS_BY_NAME', 'nodes', "SELECT HAS_PERMS_BY_NAME(N'dbo.Customers', 'OBJECT', 'SELECT') FROM sys.objects"],
    ['bracketed aggregate function call', 'nodes', 'SELECT [COUNT](*) FROM sys.objects'],
    ['unterminated string literal', 'schema-preview', "SELECT name FROM sys.objects WHERE name = 'unterminated"],
    ['schema-qualified UDF', 'schema-preview', 'SELECT dbo.EvilFunc(object_id) FROM sys.objects'],
    ['DROP TABLE statement', 'schema-preview', 'DROP TABLE dbo.Customers'],
    ['INSERT statement', 'schema-preview', 'INSERT INTO dbo.Customers VALUES (1)'],
    ['UPDATE statement', 'schema-preview', 'UPDATE dbo.Customers SET name = \'x\''],
    ['SELECT INTO write', 'schema-preview', 'SELECT name INTO dbo.Dump FROM sys.objects'],
    ['OPENROWSET', 'schema-preview', "SELECT * FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')"],
    ['EXEC statement', 'schema-preview', "EXEC sp_executesql N'SELECT 1'"],
    ['FOR XML clause', 'schema-preview', "SELECT name FROM sys.objects FOR XML PATH('')"],
    ['table hint WITH (XLOCK)', 'schema-preview', 'SELECT name FROM sys.objects WITH (XLOCK)'],
    ['T-SQL variable @x', 'schema-preview', 'SELECT @secret FROM sys.objects'],
    ['T-SQL line continuation backslash', 'schema-preview', 'SELECT name FROM sys.objects WHERE 1=1 \\'],
    ['static CLR :: call', 'schema-preview', 'SELECT geography::Point(0, 0, 4326) FROM sys.objects'],
    ['SET TEXTSIZE on non-nodes query', 'schema-preview', 'SET TEXTSIZE 2147483647; SELECT name FROM sys.objects'],
    ['SET ROWCOUNT on nodes query', 'nodes', 'SET ROWCOUNT 1; SELECT name FROM sys.objects'],
    ['placeholder as FROM source', 'nodes', 'SELECT * FROM {{SCHEMAS}}'],
    ['no catalog FROM source', 'platform-info', 'SELECT 1'],
    ['write glued to a float literal', 'nodes', 'SELECT name FROM sys.objects WHERE 1=1e0DELETE dbo.T'],
    ['EXEC glued to a float literal', 'nodes', "SELECT name FROM sys.objects WHERE 1=1e0EXEC xp_cmdshell 'whoami'"],
    ['write glued to a binary literal', 'nodes', 'SELECT name FROM sys.objects WHERE 1=0x0TRUNCATE TABLE dbo.T'],
    ['business FROM glued to a float literal', 'nodes', 'SELECT name, (SELECT TOP 1 1e0FROM dbo.secret) FROM sys.objects'],
    ['EXEC glued to a float literal after a bare point', 'nodes', "SELECT name FROM sys.objects WHERE 1=1.e0EXEC xp_cmdshell 'whoami'"],
    ['business table behind an alias named offset', 'nodes', 'SELECT s.Name FROM sys.objects AS offset, dbo.Salaries AS s'],
    ['deeply nested FROM parentheses', 'nodes', `SELECT 1 FROM ${'('.repeat(15_000)}sys.objects`],
    ['RENAME OBJECT second statement', 'nodes', 'SELECT 1 FROM sys.objects WHERE 1 = 1 RENAME OBJECT dbo.FactSales TO FactSales_old'],
    ['ADD SIGNATURE second statement', 'nodes', 'SELECT 1 FROM sys.objects WHERE 1 = 1 ADD SIGNATURE TO dbo.p BY CERTIFICATE c'],
    ['END CONVERSATION second statement', 'nodes', "SELECT 1 FROM sys.objects WHERE 1 = 1 END CONVERSATION '00000000-0000-0000-0000-000000000000'"],
    ['MOVE CONVERSATION second statement', 'nodes', "SELECT 1 FROM sys.objects WHERE 1 = 1 MOVE CONVERSATION '00000000-0000-0000-0000-000000000000' TO '00000000-0000-0000-0000-000000000001'"],
    ['SEND ON CONVERSATION second statement', 'nodes', "SELECT 1 FROM sys.objects WHERE 1 = 1 SEND ON CONVERSATION '00000000-0000-0000-0000-000000000000'"],
    ['RECEIVE second statement', 'nodes', 'SELECT 1 FROM sys.objects WHERE 1 = 1 RECEIVE * FROM dbo.q'],
    ['LINENO second statement', 'nodes', 'SELECT 1 FROM sys.objects WHERE 1 = 1 LINENO 1'],
    ['second SELECT behind valid query', 'nodes', 'SELECT 1 FROM sys.objects WHERE 1 = 1 SELECT 2 FROM sys.objects'],
    ['second SELECT behind CTE query', 'nodes', 'WITH c AS (SELECT 1 AS x FROM sys.objects) SELECT x FROM c SELECT 2 FROM sys.objects'],
  ])('rejects %s', (_label, queryName, sql) => {
    const res = validateCatalogQuerySql(queryName, sql);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).not.toContain('dbo.Customers');
      expect(res.reason).not.toContain('EvilFunc');
      expect(res.reason).not.toContain('PWDCOMPARE');
    }
  });

  it('permits UNION, UNION ALL, INTERSECT, EXCEPT, and CASE END in valid catalog queries', () => {
    const sql = [
      'SELECT CASE WHEN o.type = \'U\' THEN 1 ELSE 0 END AS kind FROM sys.objects o',
      'UNION SELECT 2 FROM sys.tables',
      'UNION ALL SELECT 3 FROM sys.views',
      'INTERSECT SELECT 3 FROM sys.views',
      'EXCEPT SELECT 4 FROM sys.procedures',
    ].join('\n');
    expect(validateCatalogQuerySql('schema-preview', sql)).toEqual({ ok: true });
  });

  it('rejects unknown query names, duplicate names, phase changes, version mismatches, and malformed YAML safely', () => {
    const unknownName = 'version: 1\nqueries:\n  - name: secret-evil-probe\n    sql: SELECT name FROM sys.objects\n';
    const r1 = resolveCatalogQueries(unknownName, BUNDLED_YAML);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.code).toBe('unknown-query');
      expect(r1.queryName).toBeUndefined();
      expect(r1.reason).not.toContain('secret-evil-probe');
    }

    const dup = yaml.dump({
      version: 1,
      queries: [
        { name: 'schema-preview', sql: 'SELECT name FROM sys.schemas' },
        { name: 'schema-preview', sql: 'SELECT name FROM sys.objects' },
      ],
    });
    const r2 = resolveCatalogQueries(dup, BUNDLED_YAML);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('duplicate-query');

    const badPhase = 'version: 1\nqueries:\n  - name: schema-preview\n    phase: 2\n    sql: SELECT name FROM sys.schemas\n';
    const r3 = resolveCatalogQueries(badPhase, BUNDLED_YAML);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.code).toBe('invalid-phase');

    const badVer = 'version: 99\nqueries:\n  - name: schema-preview\n    sql: SELECT name FROM sys.schemas\n';
    const r4 = resolveCatalogQueries(badVer, BUNDLED_YAML);
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.code).toBe('invalid-version');

    const badYaml = 'version: 1\nqueries: [unclosed: DELETE FROM dbo.Customers\n';
    const r5 = resolveCatalogQueries(badYaml, BUNDLED_YAML);
    expect(r5.ok).toBe(false);
    if (!r5.ok) {
      expect(r5.code).toBe('invalid-yaml');
      expect(r5.reason).not.toContain('dbo.Customers');
      expect(r5.reason).not.toContain('DELETE');
    }
  });
});
