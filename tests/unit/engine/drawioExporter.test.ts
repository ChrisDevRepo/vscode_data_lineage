import { describe, expect, it } from 'vitest';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Node as FlowNode, Edge as FlowEdge } from '@xyflow/react';
import { exportToDrawio, type DrawioNode } from '../../../src/export/drawioExporter';
import { externalSubtitle, type CustomNodeData, type ExternalKind, type SchemaNodeData } from '../../../src/engine/types';

const table = (id: string, fullName: string, inDegree: number, outDegree: number, x: number): FlowNode<CustomNodeData> => ({
  id, type: 'lineageNode', position: { x, y: 0 },
  data: { label: id, schema: 'dbo', fullName, objectType: 'table', inDegree, outDegree },
});
const cluster: FlowNode<SchemaNodeData> = {
  id: 'schema:sales', type: 'schemaNode', position: { x: 400, y: 0 },
  data: { schemaName: 'sales', objectCount: 7, typeBreakdown: { table: 7 }, color: '#000000' },
};
const nodes: DrawioNode[] = [table('a', '[dbo].[A & Co]', 0, 2, 0), table('b', '[dbo].[B]', 3, 8, 200), cluster];
const edges: FlowEdge[] = [{ id: 'a->b', source: 'a', target: 'b' }, { id: 'b->x', source: 'b', target: 'missing' }];

type Xml = Record<string, unknown>;
function parse(xml: string) {
  expect(XMLValidator.validate(xml)).toBe(true);
  const model = (new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', htmlEntities: true, isArray: n => n === 'object' || n === 'mxCell' })
    .parse(xml) as { mxfile: { diagram: { mxGraphModel: Xml } } }).mxfile.diagram.mxGraphModel;
  return { model, root: model.root as { object: Xml[]; mxCell: Xml[] } };
}

describe('exportToDrawio card metadata', () => {
  const xml = exportToDrawio(nodes, edges, ['dbo', 'sales']);
  const { model, root } = parse(xml);
  const byName = (name: string) => root.object.find(o => o['@_fullName'] === name) as Xml;

  it('enables tooltips on the model', () => {
    expect(model['@_tooltips']).toBe('1');
  });

  it('wraps each object card in an <object> with id, label, fullName and counts', () => {
    const card = byName('[dbo].[B]');
    expect(card).toMatchObject({ '@_id': 'node:b', '@_inputCount': '3', '@_outputCount': '8' });
    expect(String(card['@_label'])).toContain('<b>');
    expect(card.mxCell).toMatchObject([{ '@_vertex': '1', '@_parent': '1' }]);
    expect(root.object.map(o => o['@_id'])).toEqual(['node:a', 'node:b', 'node:schema:sales']);
  });

  it('writes the object tooltip with the type and degrees on separate lines', () => {
    expect(xml).toContain('tooltip="[dbo].[B]&#10;Type: table&#10;In: 3&#10;Out: 8"');
    expect(byName('[dbo].[B]')['@_tooltip']).toBe('[dbo].[B]\nType: table\nIn: 3\nOut: 8');
  });

  it('writes the cluster tooltip with the schema name and object count', () => {
    expect(byName('sales')).toMatchObject({
      '@_id': 'node:schema:sales', '@_tooltip': 'sales\nObjects: 7', '@_inputCount': '0', '@_outputCount': '0',
    });
  });

  it('escapes markup in attribute values', () => {
    expect(xml).toContain('fullName="[dbo].[A &amp; Co]"');
    expect(byName('[dbo].[A & Co]')).toBeDefined();
  });

  it('points edges at object ids, drops edges to missing cards and keeps the legend as plain cells', () => {
    const ids = new Set(root.object.map(o => o['@_id']));
    const drawn = root.mxCell.filter(c => c['@_edge'] === '1');
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ '@_source': 'node:a', '@_target': 'node:b' });
    expect(ids.has(drawn[0]['@_source'])).toBe(true);
    expect(root.mxCell.filter(c => String(c['@_id']).startsWith('legend:'))).toHaveLength(2);
  });
});

describe('externalSubtitle across every external kind', () => {
  it('shares one subtitle rule between cards and Draw.io export while keeping unverified schema', () => {
    const cases: Array<[ExternalKind | undefined, string, string | undefined, string, string]> = [
      [undefined, 'dbo', undefined, 'dbo', 'DBO'],
      ['et', 'ext', undefined, 'ext', 'EXT'],
      ['file', '', undefined, 'File Source', 'FILE SOURCE'],
      ['db', 'ext', 'ArchiveDb', '↗ ArchiveDb', '↗ ArchiveDb'],
      ['db', 'ext', undefined, '↗ Cross-DB', '↗ Cross-DB'],
      ['unverified', 'stg', undefined, 'stg · not verified', 'STG · NOT VERIFIED'],
    ];
    for (const [externalType, schema, externalDatabase, cardText, drawioText] of cases) {
      expect(externalSubtitle({ schema, externalType, externalDatabase })).toBe(cardText);
      const item: FlowNode<CustomNodeData> = {
        id: 'x', type: 'lineageNode', position: { x: 0, y: 0 },
        data: { label: 'x', schema, fullName: `[${schema}].[x]`, objectType: externalType ? 'external' : 'table', externalType, externalDatabase, inDegree: 0, outDegree: 0 },
      };
      const { root } = parse(exportToDrawio([item], [], [schema || 'dbo']));
      expect(String(root.object[0]['@_label'])).toContain(drawioText);
    }
  });
});
