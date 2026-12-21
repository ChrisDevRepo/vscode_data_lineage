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
});
