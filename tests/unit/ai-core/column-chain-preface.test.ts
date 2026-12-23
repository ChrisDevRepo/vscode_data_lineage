/**
 * The Column Chain table shows one row per distinct source column and roles within an output
 * column: two writers of the same column with the same source and roles draw one row.
 */
import { describe, expect, it } from 'vitest';
import { buildColumnChainPreface, type ColumnChainEdge } from '../../../src/ai/tools/presentResult';

const edge = (over: Partial<ColumnChainEdge>): ColumnChainEdge => ({
  hop: 1, from_node: '[ct].[src]', from_col: 'Amount', to_node: '[ct].[staging]', to_col: 'Amount', transforms: ['pass_through'], ...over,
});
const rowsOf = (md: string | undefined) => (md ?? '').split('\n').filter(line => line.startsWith('| `') || line.startsWith('|  |'));

describe('buildColumnChainPreface', () => {
  it('shows one row for the same source and roles written by two procedures', () => {
    const rows = rowsOf(buildColumnChainPreface([edge({ hop: 1 }), edge({ hop: 2 })]));
    expect(rows).toEqual(['| `[ct].[staging].Amount` | `[ct].[src].Amount` | `pass_through` |']);
  });

  it('keeps both rows for two different sources and for different roles, in hop order', () => {
    const rows = rowsOf(buildColumnChainPreface([
      edge({ hop: 1 }),
      edge({ hop: 1, from_col: 'Id', transforms: ['compute'] }),
      edge({ hop: 2 }),
      edge({ hop: 2, transforms: ['compute'] }),
    ]));
    expect(rows).toEqual([
      '| `[ct].[staging].Amount` | `[ct].[src].Amount` | `pass_through` |',
      '|  | `[ct].[src].Id` | `compute` |',
      '|  | `[ct].[src].Amount` | `compute` |',
    ]);
  });

  it('names a function without columns alone, and a table function with its column', () => {
    const nodes = new Map([
      ['[dbo].[fnCost]', { fullName: '[dbo].[fnCost]', type: 'function' as const }],
      ['[dbo].[fnRows]', { fullName: '[dbo].[fnRows]', type: 'function' as const, hasColumns: true }],
    ]);
    const rows = rowsOf(buildColumnChainPreface([
      edge({ from_node: '[dbo].[fnCost]', transforms: [] }),
      edge({ from_node: '[dbo].[fnRows]' }),
    ], nodes));
    expect(rows).toEqual([
      '| `[ct].[staging].Amount` | `[dbo].[fnCost]` |  |',
      '|  | `[dbo].[fnRows].Amount` | `pass_through` |',
    ]);
  });

  // The caller's hop records the call; the function's hop records what the function reads.
  const fnNodes = new Map([['[dbo].[fnCost]', { fullName: '[dbo].[fnCost]', type: 'function' as const }]]);
  const call = (col: string) => edge({
    hop_node: '[ct].[staging]', from_node: '[dbo].[fnCost]', from_col: col, to_col: col, transforms: [],
  });
  const read = (col: string) => edge({ hop: 2, hop_node: '[dbo].[fnCost]', from_col: 'Price', to_col: col });

  it('ends a scalar function hop at the function, unless no edge leads from it to the caller', () => {
    // The catalog is case-insensitive: the two hops may spell the caller's column differently.
    for (const col of ['Amount', 'amount']) {
      expect(rowsOf(buildColumnChainPreface([call('Amount'), read(col)], fnNodes))).toEqual([
        '| `[ct].[staging].Amount` | `[dbo].[fnCost]` |  |',
        '| `[dbo].[fnCost]` | `[ct].[src].Price` | `pass_through` |',
      ]);
    }
    expect(rowsOf(buildColumnChainPreface([read('Amount')], fnNodes))).toEqual([
      '| `[ct].[staging].Amount` | `[ct].[src].Price` | `pass_through` |',
    ]);
  });

  it('shows a function that serves two caller columns as one output with each row once', () => {
    const edges = [call('Amount'), call('Total'), read('Amount'), read('Total')];
    expect(rowsOf(buildColumnChainPreface(edges, fnNodes))).toEqual([
      '| `[ct].[staging].Amount` | `[dbo].[fnCost]` |  |',
      '| `[ct].[staging].Total` | `[dbo].[fnCost]` |  |',
      '| `[dbo].[fnCost]` | `[ct].[src].Price` | `pass_through` |',
    ]);
  });
});
