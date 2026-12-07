import { executeIsolatedRegexSearch } from '../../../src/ai/support/isolatedRegexSearch';
import { describe, expect, it, vi } from 'vitest';
import {
  compileSearchRegex,
  regexRejectHint,
  scanBodyMatches,
  SEARCH_LINE_MAX_CHARS,
  mergeBodyAndColumnHits,
  searchCatalog,
  searchColumns,
  type SearchableNode,
} from '../../../src/utils/modelSearch';
import { SCRIPT_TYPES, type ColumnDef, type ObjectType } from '../../../src/engine/types';
import { escapeRegexLiteral } from '../../../src/utils/sql';

/**
 * Whether this runner's V8 implements ES2025 regexp modifier groups (`(?i:…)`, `(?-i:…)`).
 *
 * @remarks
 * Measured, never assumed: Node gained them mid-life, and the VS Code extension host runs its own
 * Node, so a test that hard-codes one answer pins the runner instead of the code under test.
 */
const MODIFIER_GROUPS_SUPPORTED = (() => {
  try {
    new RegExp('(?i:a)');
    return true;
  } catch {
    return false;
  }
})();

const column = (name: string, type = 'int'): ColumnDef => ({
  name,
  type,
  nullable: 'NOT NULL',
  extra: '',
});

/** Every row of the one body search, with the rows only (grep's contract). */
const bodyRows = (searched: SearchableNode[], regex: RegExp, types?: ReadonlySet<ObjectType>) =>
  scanBodyMatches(searched, regex, types).matches;

/** The rows the Detail Search sidebar shows for a literal term: its shape of the one search. */
const sidebarRows = (searched: SearchableNode[], term: string) =>
  scanBodyMatches(searched, new RegExp(escapeRegexLiteral(term), 'im'), SCRIPT_TYPES,
    { firstPerObject: true, lineCap: 50, limit: 100 }).matches;

const nodes: SearchableNode[] = [
  {
    id: 'sales.orderheader',
    name: 'OrderHeader',
    schema: 'Sales',
    type: 'table',
    columns: [column('OrderID'), column('CustomerID'), column('OrderDate', 'datetime')],
  },
  {
    id: 'sales.orderdetail',
    name: 'OrderDetail',
    schema: 'Sales',
    type: 'table',
    columns: [
      column('OrderDetailID'),
      column('OrderID'),
      column('ProductID'),
      column('Quantity', 'smallint'),
    ],
  },
  {
    id: 'dbo.getorderssummary',
    name: 'GetOrdersSummary',
    schema: 'dbo',
    type: 'procedure',
    bodyScript: [
      'CREATE PROCEDURE dbo.GetOrdersSummary',
      'AS',
      'SELECT o.OrderID, SUM(d.Quantity) AS TotalQuantity',
      'FROM Sales.OrderHeader o',
      'JOIN Sales.OrderDetail d ON o.OrderID = d.OrderID',
    ].join('\n'),
  },
  {
    id: 'dbo.activecustomersview',
    name: 'ActiveCustomersView',
    schema: 'dbo',
    type: 'view',
    bodyScript: "CREATE VIEW dbo.ActiveCustomersView AS\nSELECT CustomerID FROM Customer WHERE Status = 'Active'",
    columns: [column('CustomerID'), column('ViewOnlyStatus', 'nvarchar(20)')],
  },
  {
    id: 'dbo.fn_pendingkeys',
    name: 'fn_PendingKeys',
    schema: 'dbo',
    type: 'function',
    bodyScript: 'CREATE FUNCTION dbo.fn_PendingKeys() RETURNS TABLE AS RETURN SELECT 1 AS PendingKeyId',
    columns: [column('PendingKeyId')],
  },
  {
    id: 'hr.employee',
    name: 'Employee',
    schema: 'HR',
    type: 'table',
    columns: [column('EmployeeID'), column('FirstName', 'nvarchar(50)')],
  },
  {
    id: '__ext__.abc123',
    name: 'ExternalRef',
    schema: '__ext__',
    type: 'external',
    columns: [column('RefID')],
  },
];

describe('model search', () => {
  it('compiles case-insensitive regexes and names the reason it rejects an invalid one', () => {
    const valid = compileSearchRegex('order');
    expect(valid.ok && valid.regex.test('OrderHeader')).toBe(true);

    const invalid = compileSearchRegex('[invalid(');
    expect(invalid.ok).toBe(false);
    expect(invalid.ok === false && invalid.reason).toBe('syntax');
  });

  it('strips a redundant leading "(?i)" and compiles the remainder', () => {
    const result = compileSearchRegex('(?i)raworderimport');
    expect(result.ok).toBe(true);
    expect(result.ok && result.regex.test('RawOrderImport')).toBe(true);
  });

  it('strips a redundant "(?m)" or "(?im)" too, and still rejects a flag group beyond the grep flags', () => {
    const multiline = compileSearchRegex('(?m)foo');
    expect(multiline.ok && multiline.regex.source).toBe('foo');
    const mixed = compileSearchRegex('(?im)foo');
    expect(mixed.ok && mixed.regex.flags).toBe('im');

    const dotAll = compileSearchRegex('(?s)foo');
    expect(dotAll.ok).toBe(false);
    expect(dotAll.ok === false && dotAll.reason).toBe('syntax');
  });

  it('leaves the scoped "(?i:...)" form untouched — it is a different construct, not a no-op prefix', () => {
    const normalizations: string[] = [];
    const scoped = compileSearchRegex('(?i:foo)', msg => normalizations.push(msg));
    expect(normalizations, 'the scoped form is not a redundant prefix — there is nothing to strip').toEqual([]);

    if (MODIFIER_GROUPS_SUPPORTED) {
      expect(scoped.ok, 'this engine supports modifier groups, so the untouched pattern compiles').toBe(true);
      expect(scoped.ok && scoped.regex.source, 'the pattern reaches the engine byte-for-byte').toBe('(?i:foo)');
    } else {
      expect(scoped.ok, 'this engine has no modifier groups, so the untouched pattern is refused').toBe(false);
      expect(scoped.ok === false && scoped.reason).toBe('syntax');
    }
  });

  it('does not strip a bare "(?i)" pattern down to an empty, match-everything regex', () => {
    const bare = compileSearchRegex('(?i)');
    expect(bare.ok).toBe(false);
    expect(bare.ok === false && bare.reason).toBe('syntax');
  });

  it('reports the normalization through the provided sink instead of rewriting silently', () => {
    const messages: string[] = [];
    compileSearchRegex('(?i)raworderimport', msg => messages.push(msg));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('(?i)');

    const unchanged: string[] = [];
    compileSearchRegex('order', msg => unchanged.push(msg));
    expect(unchanged).toHaveLength(0);
  });

  it('searches and ranks catalog names case-insensitively', () => {
    const results = searchCatalog(nodes, 'ORDER');
    expect(results.map(node => node.id)).toEqual([
      'sales.orderdetail',
      'sales.orderheader',
      'dbo.getorderssummary',
    ]);
    expect(searchCatalog(nodes, '')).toEqual([]);
    expect(searchCatalog(nodes, 'missing')).toEqual([]);
  });

  it('applies catalog type, schema, regex, and result limits', () => {
    expect(
      searchCatalog(nodes, 'Order', new Set(['table'] as const))
        .every(node => node.type === 'table'),
    ).toBe(true);
    expect(
      searchCatalog(nodes, 'Order', undefined, new Set(['Sales']))
        .map(node => node.id),
    ).toEqual(['sales.orderdetail', 'sales.orderheader']);
    expect(
      searchCatalog(nodes, '^Order', undefined, undefined, 20, 'regex')
        .every(node => node.name.startsWith('Order')),
    ).toBe(true);
    expect(searchCatalog(nodes, '[invalid(', undefined, undefined, 20, 'regex'))
      .toEqual([]);
    expect(searchCatalog(nodes, 'e', undefined, undefined, 2)).toHaveLength(2);
  });

  it('searches procedure and view bodies with useful snippets', () => {
    const procedure = sidebarRows(nodes, 'totalquantity');
    expect(procedure).toHaveLength(1);
    expect(procedure[0].node.id).toBe('dbo.getorderssummary');
    expect(procedure[0].snippet).toContain('TotalQuantity');

    const view = sidebarRows(nodes, 'ACTIVE');
    expect(view).toHaveLength(1);
    expect(view[0].node.id).toBe('dbo.activecustomersview');
  });

  it('matches a compiled regex against bodies — the lineage_search_ddl contract', () => {
    for (const pattern of ['(?i)totalquantity', 'total.*quantity', 'TOTALQUANTITY']) {
      const compiled = compileSearchRegex(pattern);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const hits = bodyRows(nodes, compiled.regex);
      expect(hits.map(h => h.node.id)).toEqual(['dbo.getorderssummary']);
      expect(hits[0].snippet).toContain('TotalQuantity');
    }
    const none = compileSearchRegex('no.such.token');
    expect(none.ok && bodyRows(nodes, none.regex)).toEqual([]);
  });

  it('reports every match in a body with its 1-based line and matched line text', () => {
    const compiled = compileSearchRegex('OrderID');
    if (!compiled.ok) throw new Error('OrderID must compile');
    const hits = bodyRows(nodes, compiled.regex, new Set(['procedure'] as const));
    expect(hits.map(h => h.line), 'line 3 once, line 5 twice').toEqual([3, 5, 5]);
    expect(hits[0].text).toBe('SELECT o.OrderID, SUM(d.Quantity) AS TotalQuantity');
    expect(hits[2].text).toBe('JOIN Sales.OrderDetail d ON o.OrderID = d.OrderID');
  });

  it('scans once: a row per match, with the counts', () => {
    const compiled = compileSearchRegex('OrderID|Customer');
    if (!compiled.ok) throw new Error('the pattern must compile');
    const all = scanBodyMatches(nodes, compiled.regex, undefined);
    expect([all.total, all.objects], '3 OrderID hits in the procedure, 3 Customer hits in the view').toEqual([6, 2]);
    expect(all.matches).toHaveLength(6);
  });

  it('anchors ^ and $ per line like grep, and . never crosses a line break', () => {
    const count = (pattern: string): number => {
      const compiled = compileSearchRegex(pattern);
      if (!compiled.ok) throw new Error(`${pattern} must compile`);
      return bodyRows(nodes, compiled.regex, new Set(['procedure'] as const)).length;
    };
    expect(count('^CREATE'), '^ matches the first line start').toBe(1);
    expect(count('^SELECT'), '^ matches a line start inside the body').toBe(1);
    expect(count('d.OrderID$'), '$ matches a line end').toBe(1);
    expect(count('AS.SELECT'), '. never crosses a line break').toBe(0);
    const inline = compileSearchRegex('(?im)^select');
    expect(inline.ok && inline.regex.source, 'a redundant (?im) group is stripped, not rejected').toBe('^select');
  });

  it('does not skip a body whose first match is empty', () => {
    const body: SearchableNode[] = [{
      id: 'dbo.vwx', name: 'vwX', schema: 'dbo', type: 'view',
      bodyScript: 'SELECT ColA\nFROM dbo.xTable',
    }];
    const compiled = compileSearchRegex('x*');
    if (!compiled.ok) throw new Error('x* must compile');
    const hits = bodyRows(body, compiled.regex);
    expect(hits.length, 'the node is scanned, not skipped').toBeGreaterThan(0);
    expect(hits.some(h => h.text.includes('xTable')), 'the real match is reported').toBe(true);
  });

  it('never windows a regex match line, and still windows the sidebar substring line', () => {
    const wide = 'x'.repeat(120);
    const body: SearchableNode[] = [{
      id: 'dbo.vwwide', name: 'vwWide', schema: 'dbo', type: 'view',
      bodyScript: `SELECT ${wide} AS TotalQuantity FROM dbo.T`,
    }];
    const compiled = compileSearchRegex('TotalQuantity');
    if (!compiled.ok) throw new Error('TotalQuantity must compile');
    const [regexHit] = bodyRows(body, compiled.regex);
    expect(regexHit.snippet, 'a tool result is never elided').not.toContain('\u2026');
    expect(regexHit.snippet).toContain(wide);

    const [stringHit] = sidebarRows(body, 'TotalQuantity');
    expect(stringHit.snippet, 'the sidebar still windows to its panel width').toContain('\u2026');
  });

  it('applies body type, context, and result limits', () => {
    const procedures = scanBodyMatches(
      nodes,
      /SELECT/im,
      new Set(['procedure'] as const),
      { contextLines: 1, limit: 1 },
    ).matches;
    expect(procedures).toHaveLength(1);
    expect(procedures[0].node.type).toBe('procedure');
    expect(procedures[0].snippet.split('\n').length).toBeLessThanOrEqual(2);
  });

  it('searches stored columns of every object that has them and skips objects without', () => {
    const results = searchColumns(nodes, 'orderid');
    expect(results.map(result => result.node.id)).toEqual([
      'sales.orderheader',
      'sales.orderdetail',
    ]);
    expect(results[0].snippet).toContain('OrderID');
    expect(results.some(result => result.node.type === 'procedure')).toBe(false);
    expect(searchColumns(nodes, 'I')).toEqual([]);
  });

  it('finds view and table-function columns like table columns (DEF-1242)', () => {
    const view = searchColumns(nodes, 'viewonlystatus');
    expect(view.map(result => result.node.id)).toEqual(['dbo.activecustomersview']);
    expect(view[0].snippet).toBe('ViewOnlyStatus (nvarchar(20))');
    expect(searchColumns(nodes, 'pendingkeyid').map(result => result.node.id))
      .toEqual(['dbo.fn_pendingkeys']);
  });

  it('gives a node matching on body and column one sidebar row that keeps both hits (DEF-1242)', () => {
    const view = nodes.find(n => n.id === 'dbo.activecustomersview')!;
    const bodyHits = sidebarRows(nodes, 'CustomerID');
    const columnHits = searchColumns(nodes, 'CustomerID');
    const bothIds = bodyHits.map(h => h.node.id).filter(id => columnHits.some(c => c.node.id === id));
    expect(bothIds, 'the view matches on body and column').toContain(view.id);

    const rows = mergeBodyAndColumnHits(bodyHits, columnHits);
    const ids = rows.map(r => r.node.id);
    expect(new Set(ids).size, 'one row per node: React keys are node ids').toBe(ids.length);
    const viewRow = rows.find(r => r.node.id === view.id)!;
    expect(viewRow.snippet).toContain('SELECT CustomerID');
    expect(viewRow.snippet).toContain('CustomerID (int)');
    expect(ids, 'a table with only a column hit keeps its row').toContain('sales.orderheader');
  });

  it('includes external columns and enforces result/snippet limits', () => {
    expect(searchColumns(nodes, 'RefID')[0].node.id).toBe('__ext__.abc123');
    expect(searchColumns(nodes, 'ID', 1)).toHaveLength(1);
    const detail = searchColumns(nodes, 'ID', 100)
      .find(result => result.node.id === 'sales.orderdetail');
    expect(detail?.snippet.split(', ')).toHaveLength(3);
  });
});

/**
 * A match inside a SQL comment is marked.
 *
 * The reported context is a 3-line window, so a match deep inside a block comment is otherwise
 * indistinguishable from live code. The marker is additive: `commented` is set only when true and
 * never filters a hit, because a correct fact can come from inside a comment.
 */
describe('model search — commented matches', () => {
  /** Runs `pattern` over one body and returns `[line, commented]` for every hit, in order. */
  function hits(bodyScript: string, pattern: string): [number, boolean][] {
    const compiled = compileSearchRegex(pattern);
    if (!compiled.ok) throw new Error(`${pattern} must compile`);
    const body: SearchableNode[] = [{
      id: 'dbo.p', name: 'p', schema: 'dbo', type: 'procedure', bodyScript,
    }];
    return bodyRows(body, compiled.regex).map(h => [h.line, h.commented === true]);
  }

  it('marks a hit inside a block comment and leaves a live hit unmarked', () => {
    const hit = hits([
      'SELECT SUM(RawAmount) FROM #RawBatch',   // 1 — live
      '/* RECONCILIATION QUERY',                // 2
      '   deferred, kept for reference',        // 3
      '   more prose',                          // 4
      '   and more prose',                      // 5
      '   still more prose',                    // 6
      '   SELECT SUM(RawAmount) FROM ai.Raw',   // 7 — 5 lines below the opener
      '*/',                                     // 8
    ].join('\n'), 'SUM\\(RawAmount\\)');
    expect(hit, 'the live hit is unmarked, the one inside the block is marked')
      .toEqual([[1, false], [7, true]]);
  });

  it('marks a hit the 3-line context window cannot explain', () => {
    const compiled = compileSearchRegex('DELETE');
    if (!compiled.ok) throw new Error('DELETE must compile');
    const lines = ['/* OLD DEDUP APPROACH (pre v2.0)', 'a', 'b', 'c', 'd', 'e', 'DELETE d1', 'f', '*/'];
    const [match] = bodyRows(
      [{ id: 'dbo.p', name: 'p', schema: 'dbo', type: 'procedure', bodyScript: lines.join('\n') }],
      compiled.regex,
    );
    expect(match.snippet, 'no delimiter is visible in the reported context').not.toContain('/*');
    expect(match.commented, 'and the marker says so anyway').toBe(true);
  });

  it('tracks nested block comments and clears the marker after the outer close', () => {
    expect(hits([
      'SELECT 1 AS Target',            // 1 — live, before
      '/* outer',                      // 2
      '  /* inner Target */',          // 3 — inner close does not end the outer block
      '  Target inside outer',         // 4
      '*/',                            // 5
      'SELECT 2 AS Target',            // 6 — live again
    ].join('\n'), 'Target'))
      .toEqual([[1, false], [3, true], [4, true], [6, false]]);
  });

  it('marks a line comment to end of line only, leaving live code on that line unmarked', () => {
    expect(hits([
      'SELECT Target FROM t -- Target was renamed',  // 1 — live match, then commented match
      '-- Target',                                   // 2
      'SELECT Target',                               // 3 — the line comment does not carry over
    ].join('\n'), 'Target'))
      .toEqual([[1, false], [1, true], [2, true], [3, false]]);
  });

  it('is not fooled by a comment delimiter inside a string literal or a bracketed identifier', () => {
    expect(hits([
      "SELECT 'no /* Target here' AS a",   // 1 — the literal opens no block
      'SELECT Target FROM t',              // 2 — so this is live
      "SELECT '-- Target' AS b",           // 3 — nor does the literal start a line comment
      'SELECT Target FROM u',              // 4
      'SELECT [Target -- col] FROM v',     // 5 — a bracketed identifier hides "--" too
      'SELECT Target FROM w',              // 6
    ].join('\n'), 'Target'))
      .toEqual([[1, false], [2, false], [3, false], [4, false], [5, false], [6, false]]);
  });

  it("closes a literal on a doubled '' escape without swallowing the rest of the body", () => {
    expect(hits([
      "SELECT 'it''s fine' AS a",   // 1 — '' is a close and a reopen, net state unchanged
      '/* Target */',               // 2 — so this block is still seen
      'SELECT Target',              // 3
    ].join('\n'), 'Target'))
      .toEqual([[2, true], [3, false]]);
  });

  it('reads a double-quoted identifier the way the parser does', () => {
    expect(hits([
      'SELECT "odd /* name" AS a',   // 1 — the quoted identifier opens no block
      'SELECT Target FROM t',        // 2 — so this is live
      'SELECT "x -- y", Target',     // 3 — nor does it start a line comment
    ].join('\n'), 'Target'))
      .toEqual([[2, false], [3, false]]);
  });

  it('leaves a live match byte-identical to the shape before the marker existed', () => {
    const compiled = compileSearchRegex('Target');
    if (!compiled.ok) throw new Error('Target must compile');
    const [live] = bodyRows(
      [{ id: 'dbo.p', name: 'p', schema: 'dbo', type: 'procedure', bodyScript: 'SELECT Target' }],
      compiled.regex,
    );
    expect(Object.keys(live), 'no key is added to a live hit').toEqual(['node', 'line', 'text', 'snippet']);
    expect('commented' in live, 'the field is omitted, not false').toBe(false);
  });
});

/**
 * The innermost `IF`/`WHILE` predicate governing a hit is reported.
 *
 * The reported context is a 3-line window, so a hit's controlling condition sits outside it
 * whenever it is more than a line or two away — the normal case in T-SQL. The marker is additive,
 * the same shape as `commented`: present only when a governing condition exists.
 */
describe('model search — enclosing predicate', () => {
  /** Runs `pattern` over one body and returns `[line, enclosingPredicate]` for every hit, in order. */
  function hits(bodyScript: string, pattern: string): [number, string | undefined][] {
    const compiled = compileSearchRegex(pattern);
    if (!compiled.ok) throw new Error(`${pattern} must compile`);
    const body: SearchableNode[] = [{
      id: 'dbo.p', name: 'p', schema: 'dbo', type: 'procedure', bodyScript,
    }];
    return bodyRows(body, compiled.regex).map(h => [h.line, h.enclosingPredicate]);
  }

  it('ignores block keywords inside string literals', () => {
    const hit = hits([
      'CREATE PROCEDURE dbo.p',                    // 1
      'AS',                                        // 2
      'IF @Debug = 1',                             // 3
      'BEGIN',                                     // 4
      "    PRINT 'Begin step'",                    // 5
      'END',                                       // 6
      'DELETE FROM dbo.Target',                    // 7
    ].join('\n'), 'DELETE FROM');
    expect(hit).toEqual([[7, undefined]]);
  });

  it('reports the IF predicate for a hit several lines inside its BEGIN…END block', () => {
    const hit = hits([
      'CREATE PROCEDURE dbo.p',                    // 1
      'AS',                                        // 2
      'BEGIN',                                     // 3
      '    IF @ForceReimport = 0',                 // 4
      '    BEGIN',                                 // 5
      '        -- dedup pass',                     // 6
      '        DELETE rb FROM #RawBatch rb',       // 7
      '        INNER JOIN Target t',                // 8
      '            ON t.OrderDate = rb.OrderDate',  // 9 — 5 lines below the opener
      '    END',                                   // 10
      'END',                                       // 11
    ].join('\n'), 'ON t\\.OrderDate');
    expect(hit).toEqual([[9, 'IF @ForceReimport = 0']]);
  });

  it('does not open a frame for BEGIN TRAN, so the IF block closes on its own END', () => {
    const hit = hits([
      'BEGIN',                                     // 1
      '    IF @Apply = 1',                         // 2
      '    BEGIN',                                 // 3
      '        BEGIN TRANSACTION',                 // 4
      '        UPDATE Target SET x = 1',           // 5
      '        COMMIT',                            // 6
      '    END',                                   // 7
      '    DELETE FROM Target',                    // 8 — after the IF block
      'END',                                       // 9
    ].join('\n'), 'Target');
    expect(hit).toEqual([[5, 'IF @Apply = 1'], [8, undefined]]);
  });

  it('reports the innermost predicate when IF blocks nest', () => {
    const hit = hits([
      'BEGIN',                                     // 1
      '    IF @Outer = 1',                         // 2
      '    BEGIN',                                 // 3
      '        IF @Inner = 1',                     // 4
      '        BEGIN',                             // 5
      '            SELECT Target',                 // 6
      '        END',                               // 7
      '    END',                                   // 8
      'END',                                       // 9
    ].join('\n'), 'Target');
    expect(hit).toEqual([[6, 'IF @Inner = 1']]);
  });

  it('reports nothing for a hit outside any IF/WHILE block', () => {
    const hit = hits([
      'CREATE PROCEDURE dbo.p',    // 1
      'AS',                        // 2
      'BEGIN',                     // 3
      '    SELECT Target',         // 4
      'END',                       // 5
    ].join('\n'), 'Target');
    expect(hit).toEqual([[4, undefined]]);
  });

  it('leaves a hit before the governing IF unmarked — a statement that precedes its condition', () => {
    const hit = hits([
      'BEGIN',                                          // 1
      '    SELECT @VerifyCount = COUNT(*)',              // 2
      '    FROM Target',                                 // 3
      '    IF @VerifyCount <> @ProcessedRows AND @DryRun = 0', // 4
      '    BEGIN',                                       // 5
      '        PRINT ' + "'mismatch'",                   // 6
      '    END',                                         // 7
      'END',                                              // 8
    ].join('\n'), 'FROM Target');
    expect(hit).toEqual([[3, undefined]]);
  });

  it('governs exactly the next live line for an IF written without BEGIN…END', () => {
    const hit = hits([
      'BEGIN',                    // 1
      '    IF @Flag = 1',         // 2
      '        SELECT Target',    // 3 — single statement, no BEGIN
      '    SELECT Target',        // 4 — back outside the IF
      'END',                      // 5
    ].join('\n'), 'Target');
    expect(hit).toEqual([[3, 'IF @Flag = 1'], [4, undefined]]);
  });

  it('reports WHILE the same as IF', () => {
    const hit = hits([
      'BEGIN',                       // 1
      '    WHILE @i < 10',           // 2
      '    BEGIN',                   // 3
      '        SELECT Target',       // 4
      '    END',                     // 5
      'END',                         // 6
    ].join('\n'), 'Target');
    expect(hit).toEqual([[4, 'WHILE @i < 10']]);
  });

  it('does not mistake a CASE…END expression for closing an outer BEGIN', () => {
    const hit = hits([
      'BEGIN',                                           // 1
      '    IF @Flag = 1',                                 // 2
      '    BEGIN',                                        // 3
      "        SELECT CASE WHEN x = 1 THEN 'a' ELSE 'b' END AS Col", // 4 — CASE...END on one line
      '        SELECT Target',                            // 5 — still inside the IF block
      '    END',                                          // 6
      'END',                                               // 7
    ].join('\n'), 'Target');
    expect(hit).toEqual([[5, 'IF @Flag = 1']]);
  });

  it('leaves a hit with no governing block byte-identical to the shape before the field existed', () => {
    const compiled = compileSearchRegex('Target');
    if (!compiled.ok) throw new Error('Target must compile');
    const [live] = bodyRows(
      [{ id: 'dbo.p', name: 'p', schema: 'dbo', type: 'procedure', bodyScript: 'SELECT Target' }],
      compiled.regex,
    );
    expect('enclosingPredicate' in live, 'the field is omitted, not undefined-but-present').toBe(false);
  });
});

describe('search regex compilation and worker deadline', () => {
  it('does not charge scheduler delay to a benign pattern', () => {
    const wallClock = vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(60_000)
      .mockReturnValueOnce(0)
      .mockReturnValue(60_000);
    try {
      expect(compileSearchRegex('SELECT|HeadToken').ok).toBe(true);
    } finally {
      wallClock.mockRestore();
    }
  });

  it('terminates exponential patterns on actual input without hanging the host', async () => {
    for (const pattern of ['(a+)+x', '(\\d+)+x', '(\\s+)+x']) {
      const start = performance.now();
      const unit = pattern.includes('d+') ? '1' : pattern.includes('s+') ? ' ' : 'a';
      await expect(executeIsolatedRegexSearch({ kind: 'catalog', pattern, nodes: [{ id: 'x', name: unit.repeat(50_000), schema: 'dbo', type: 'table' }], limit: 20 })).rejects.toMatchObject({ reason: 'deadline' });
      expect(performance.now() - start, `${pattern} is terminated promptly`).toBeLessThan(2_000);
    }
  });

  it('terminates exponential patterns over comment-banner characters', async () => {
    for (const pattern of ['(-+)+x', '(=+)+x', '(\\*+)+x', '(_+)+x']) {
      const unit = pattern.includes('-') ? '-' : pattern.includes('=') ? '=' : pattern.includes('*') ? '*' : '_';
      await expect(executeIsolatedRegexSearch({ kind: 'catalog', pattern, nodes: [{ id: 'x', name: unit.repeat(50_000), schema: 'dbo', type: 'table' }], limit: 20 })).rejects.toMatchObject({ reason: 'deadline' });
    }
  });

  it('accepts ordinary search patterns', () => {
    for (const pattern of ['total.*quantity', 'ON t\\.OrderDate', '\\bINSERT\\s+INTO\\b', '\\d{4}-\\d{2}']) {
      expect(compileSearchRegex(pattern).ok, pattern).toBe(true);
    }
  });
});

describe('model search — per-line matching', () => {
  /** Compiles `pattern`, failing the test when it is refused. */
  function regexFor(pattern: string): RegExp {
    const compiled = compileSearchRegex(pattern);
    if (!compiled.ok) throw new Error(`${pattern} must compile`);
    return compiled.regex;
  }

  it('never lets a pattern match across a line break', () => {
    const procedure = new Set(['procedure'] as const);
    expect(bodyRows(nodes, regexFor('AS\\s+SELECT'), procedure), '\\s never consumes a newline').toEqual([]);
    expect(scanBodyMatches(nodes, regexFor('AS[^x]*SELECT'), procedure).total, 'a negated class never spans lines').toBe(0);
  });

  it('locates a matching over-long line instead of serving a cut excerpt', () => {
    const longLine = `SELECT ${'c,'.repeat(SEARCH_LINE_MAX_CHARS)} TailToken FROM dbo.T`;
    const body: SearchableNode = {
      id: 'dbo.vwlong', name: 'vwLong', schema: 'dbo', type: 'view',
      bodyScript: ['CREATE VIEW dbo.vwLong AS', longLine, 'WHERE HeadToken = 1'].join('\n'),
    };
    const head = scanBodyMatches([body], regexFor('SELECT|HeadToken'), undefined);
    expect(head.matches.map(m => m.line), 'ordinary lines keep their rows; the long line adds none').toEqual([3]);
    expect(head.oversized, 'the long line is located with its length and match offset').toEqual([
      { node: body, lines: [{ line: 2, length: longLine.length, match_offset: 0 }] },
    ]);

    const tail = scanBodyMatches([body], regexFor('TailToken'), undefined);
    expect(tail.total, 'the match past the old cap is found on the full line').toBe(0);
    expect(tail.oversized, 'and located at its real offset').toEqual([
      { node: body, lines: [{ line: 2, length: longLine.length, match_offset: longLine.indexOf('TailToken') }] },
    ]);
  });

  it('reports no locator when no matching line is over the limit', () => {
    const body: SearchableNode = {
      id: 'dbo.vwwide', name: 'vwWide', schema: 'dbo', type: 'view',
      bodyScript: 'a '.repeat(3_000),
    };
    expect(scanBodyMatches([body], /zzz/im, undefined).oversized).toEqual([]);
  });

  it('leaves ordinary results unchanged and reports no truncation', () => {
    const scanned = scanBodyMatches(nodes, regexFor('OrderID|Customer'), undefined);
    expect(scanned.matches.map(m => [m.node.id, m.line]), 'every ordinary hit keeps its object and line').toEqual([
      ['dbo.getorderssummary', 3],
      ['dbo.getorderssummary', 5],
      ['dbo.getorderssummary', 5],
      ['dbo.activecustomersview', 1],
      ['dbo.activecustomersview', 2],
      ['dbo.activecustomersview', 2],
    ]);
    expect(scanned.oversized, 'no line reaches the limit').toEqual([]);
  });
});

describe('regexRejectHint', () => {
  /** Compiles `pattern`, asserts it was refused, and returns the hint derived from that refusal. */
  function hintFor(pattern: string): string {
    const compiled = compileSearchRegex(pattern);
    if (compiled.ok) throw new Error(`expected ${pattern} to be rejected`);
    return regexRejectHint(pattern, compiled);
  }

  // Each refusal class is repaired by one edit: the hint carries the quoted token that edit adds,
  // removes or spells.
  it.each([
    ['an inline flag', '(?s)order', '"(?s)"'],
    ['a Python-style named group', '(?P<name>foo)', '"(?<name>...)"'],
    ['an inline comment group', '(?#comment)foo', '"(?#...)"'],
    ['an unbalanced open group', 'foo(bar', '")"'],
    ['an unmatched close', 'foo)bar', '")"'],
    ['an unterminated character class', 'foo[bar', '"]"'],
    ['a lone repeat operator', 'foo**', '{}'],
    ['an out-of-order character range', 'foo[z-a]', '"[a-z]"'],
    ['a duplicate named group', '(?<n>a)(?<n>b)', '"(?<name>...)"'],
    ['out-of-order quantifier bounds', 'a{2,1}', '"{1,2}"'],
    ['a trailing backslash', 'foo\\', '"\\"'],
  ])('%s: the hint carries the repair token', (_name, pattern, token) => {
    expect(hintFor(pattern)).toContain(token);
  });
});
