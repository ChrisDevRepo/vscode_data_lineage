import { describe, expect, it } from 'vitest';
import {
  buildColumnThreadIndex,
  buildColumnTraceView,
  columnRowKey,
  columnThread,
  type ColumnTraceRelation,
} from '../../../src/engine/columnTraceView';
import type { ColumnTransformClass } from '../../../src/engine/shared/bridgeContract';
import { DEFAULT_CONFIG } from '../../../src/engine/types';

const relation = (
  hopNode: string,
  from: [string, string],
  to: [string, string],
  ...transforms: ColumnTransformClass[]
): ColumnTraceRelation => ({
  hopNode, fromNode: from[0], fromCol: from[1], toNode: to[0], toCol: to[1], transforms,
});

const objects = new Map([
  ['price', 'table'], ['currency', 'table'], ['master', 'table'], ['load', 'procedure'], ['list', 'view'], ['archive', 'procedure'],
].map(([id, objectType]) => [id, { id, label: id, schema: 'dbo', objectType }]));

const view = buildColumnTraceView({
  config: DEFAULT_CONFIG,
  objects,
  relations: [
    relation('load', ['price', 'Cost'], ['master', 'Price'], 'compute'),
    relation('load', ['price', 'Currency'], ['master', 'Price'], 'combine'),
    relation('load', ['currency', 'Code'], ['master', 'Price'], 'combine'),
    relation('load', ['currency', 'IsBase'], ['master', 'Price'], 'filter'),
    relation('list', ['master', 'Price'], ['list', 'UnitPrice'], 'pass_through'),
    relation('list', ['master', 'ValidTo'], ['list', 'UnitPrice'], 'filter'),
    relation('archive', ['master', 'ValidTo'], ['archive', ''], 'filter'),
  ],
});
const index = buildColumnThreadIndex(view);
const keys = (...rows: Array<[string, string]>) => new Set(rows.map(([node, column]) => columnRowKey(node, column)));

describe('column thread over direct and indirect columns', () => {
  const directPath = keys(
    ['price', 'Cost'], ['load', 'Cost'], ['load', 'Price'], ['master', 'Price'], ['list', 'UnitPrice'],
  );

  it.each([['list', 'UnitPrice'], ['master', 'Price'], ['price', 'Cost']])(
    'follows the direct path of %s.%s to both ends and no indirect column',
    (node, column) => expect(columnThread(index, columnRowKey(node, column))).toEqual(directPath),
  );

  it.each([['currency', 'Code'], ['price', 'Currency'], ['master', 'ValidTo']])(
    'keeps the indirect column %s.%s to itself',
    (node, column) => expect(columnThread(index, columnRowKey(node, column))).toEqual(keys([node, column])),
  );
});

describe('objects outside the direct lineage', () => {
  it.each([
    ['only indirect columns', 'currency', true],
    ['direct and indirect columns', 'master', undefined],
    ['only direct columns', 'list', undefined],
    ['no columns', 'archive', undefined],
  ])('marks an object with %s', (_case, id, expected) => {
    const node = view.nodes.find(entry => entry.id === id)!;
    expect(node.indirectOnly).toBe(expected);
    if (id === 'archive') expect(node.rows).toEqual([]);
  });
});
