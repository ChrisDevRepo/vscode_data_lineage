import XMLBuilder from 'fast-xml-builder';
import type { Node as FlowNode, Edge as FlowEdge } from '@xyflow/react';
import { externalSubtitle, type CustomNodeData, type SchemaNodeData } from '../engine/types';
import {
  TYPE_COLORS, SHORT_TYPE_LABELS, createSchemaColorMap, getSchemaColorFromMap, getExternalNodeColor, isExternalOnlyTypeBreakdown,
} from '../utils/schemaColors';
import { graphObjectLabel } from '../engine/shared/graphNodeAttributes';
import { escHtml, schemaKey } from '../utils/sql';

/** An object card or a collapsed schema cluster, as the graph renders them. */
export type DrawioNode = FlowNode<CustomNodeData> | FlowNode<SchemaNodeData>;

/** Top-left corner of the graph; the schema legend sits left of it. */
const ORIGIN = { x: 300, y: 20 };
const LEGEND_WIDTH = 244; // 200px for the label, plus the swatch and side padding.
const CARD_STYLE = 'rounded=1;arcSize=8;whiteSpace=wrap;html=1;overflow=hidden;fillColor=#FFFFFF;strokeWidth=2;fontColor=#172A3A;fontSize=13;align=left;verticalAlign=middle;spacingLeft=8;spacingRight=6;';
const EDGE_STYLE = 'edgeStyle=orthogonalEdgeStyle;curved=1;rounded=1;html=1;exitX=1;exitY=0.5;entryX=0;entryY=0.5;'
  + 'strokeColor=#999999;endArrow=classic;';
const CAPTION = '<span style="font-size:10px;color:#516173;">';

const isCluster = (node: DrawioNode): node is FlowNode<SchemaNodeData> => node.type === 'schemaNode';
const schemaOf = (node: DrawioNode) => (isCluster(node) ? node.data.schemaName : node.data.schema);
const isExternal = (node: DrawioNode) => (isCluster(node)
  ? !!node.data.isExternalOnly || isExternalOnlyTypeBreakdown(node.data.typeBreakdown)
  : node.data.objectType === 'external');

const attrs = (record: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [`@_${key}`, value]));

/** An mxCell in the XML builder's `@_` notation; no geometry means a relative edge geometry. */
function cell(values: Record<string, string | number>, geometry?: { x: number; y: number; width: number; height: number }) {
  return { ...attrs(values), mxGeometry: attrs({ ...(geometry ?? { relative: 1 }), as: 'geometry' }) };
}

/** Wrap identifiers on character boundaries so an unbroken SQL name cannot run into the graph.
 * The key uses a 12px monospace font. Reserve two columns for non-ASCII glyphs.
 */
function legendLines(schema: string): string[] {
  return schema.split(/\r\n|[\r\n\u2028\u2029]/u).flatMap(line => {
    const lines: string[] = [];
    let text = '';
    let columns = 0;
    // Prefer breaks between words of SQL identifiers. A long word still wraps.
    const words = line.match(/[A-Z]?[a-z]{1,24}|[A-Z]{1,25}(?![a-z])|./gu) ?? [];
    for (const word of words) {
      // Each token is an ASCII word of at most 25 characters or one other glyph.
      const width = word.charCodeAt(0) < 128 ? word.length : 2;
      if (columns + width > 25) {
        lines.push(text);
        text = '';
        columns = 0;
      }
      text += word;
      columns += width;
    }
    return [...lines, text];
  });
}

/** One movable schema key. Swatches and labels have separate bounds inside each row. */
function schemaLegend(schemas: readonly string[], colorOf: (schema: string) => string) {
  let y = 36;
  const entries = schemas.flatMap(schema => {
    const lines = legendLines(schema);
    const height = 8 + 16 * lines.length;
    const row = cell({
      id: `legend:${schema}`, parent: 'schema-key', vertex: 1, value: lines.join('\n'),
      style: 'text;html=0;align=left;verticalAlign=middle;spacing=0;overflow=hidden;fontFamily=monospace;fontSize=12;fontColor=#334155;',
    }, { x: 32, y, width: LEGEND_WIDTH - 44, height });
    const color = colorOf(schema);
    const swatch = cell({ id: `swatch:${schema}`, parent: 'schema-key', vertex: 1,
      style: `ellipse;fillColor=${color};strokeColor=${color};`,
    }, { x: 14, y: y + (height - 10) / 2, width: 10, height: 10 });
    y += height;
    return [row, swatch];
  });
  const panel = cell({ id: 'schema-key', parent: 1, vertex: 1, value: 'Schemas',
    style: 'rounded=1;arcSize=5;fillColor=#F8FAFC;strokeColor=#CBD5E1;align=left;verticalAlign=top;spacingTop=8;spacingLeft=10;fontColor=#334155;fontStyle=1;fontSize=13;',
  }, { x: 16, y: ORIGIN.y, width: LEGEND_WIDTH, height: y + 8 });
  return entries.length ? [panel, ...entries] : [];
}

/** Limit title and caption height to leave room for the card metadata. */
const twoLines = (html: string, lineHeight: number) =>
  `<div style="line-height:${lineHeight}px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;">${html}</div>`;

function objectLabel(d: CustomNodeData, identifierCaseSensitive: boolean): string {
  const sub = externalSubtitle(d);
  const schema = identifierCaseSensitive || d.externalType === 'db' ? sub : sub.toUpperCase();
  return twoLines(`<b>${escHtml(graphObjectLabel(d))}</b>`, 14)
    + twoLines(`${CAPTION}${escHtml(schema)}</span>`, 12)
    + `<div style="line-height:12px;">${CAPTION}${TYPE_COLORS[d.objectType]?.icon ?? '■'} ${SHORT_TYPE_LABELS[d.objectType]} &nbsp; ${d.inDegree}↓ ${d.outDegree}↑</span></div>`;
}

const clusterMeta = (d: SchemaNodeData) => ({
  label: `<div style="width:132px;overflow-wrap:anywhere;">${twoLines(`<b>${escHtml(d.schemaName)}</b>`, 14)}${CAPTION}${d.objectCount} ${d.objectCount === 1 ? 'OBJECT' : 'OBJECTS'}</span></div>`,
  tooltip: `${d.schemaName}\nObjects: ${d.objectCount}`,
  fullName: d.schemaName,
  inputCount: 0,
  outputCount: 0,
});

const objectMeta = (d: CustomNodeData, identifierCaseSensitive: boolean) => ({
  label: `<div style="width:152px;overflow-wrap:anywhere;">${objectLabel(d, identifierCaseSensitive)}</div>`,
  tooltip: `${d.fullName}\nType: ${d.objectType}\nIn: ${d.inDegree}\nOut: ${d.outDegree}`,
  fullName: d.fullName,
  inputCount: d.inDegree,
  outputCount: d.outDegree,
});

/**
 * Writes the graph as a Draw.io file: a schema legend, one card per object or collapsed schema at
 * its graph position, bordered in its schema color, and one edge per edge between exported cards.
 * Colors come from the light palette whatever the editor theme.
 */
export function exportToDrawio(
  nodes: readonly DrawioNode[],
  edges: readonly FlowEdge[],
  schemas: readonly string[],
  identifierCaseSensitive = false,
): string {
  const visibleNodes = nodes.filter(node => !node.hidden);
  if (visibleNodes.length === 0) return '';
  const realSchemas = new Set(visibleNodes.filter(node => !isExternal(node)).map(node => schemaKey(schemaOf(node), identifierCaseSensitive)));
  const externalOnly = new Set(visibleNodes.filter(isExternal).map(node => schemaKey(schemaOf(node), identifierCaseSensitive)).filter(key => !realSchemas.has(key)));
  const legend = [...new Set([...schemas, ...visibleNodes.map(schemaOf)])].filter(schema => schema.trim()).sort();
  const colorMap = createSchemaColorMap(legend.filter(schema => !externalOnly.has(schemaKey(schema, identifierCaseSensitive))), true, identifierCaseSensitive);
  const externalColor = getExternalNodeColor(true);
  const colorOf = (schema: string, external: boolean) =>
    (external ? externalColor : getSchemaColorFromMap(schema, colorMap, identifierCaseSensitive));

  const legendCells = schemaLegend(legend, schema => colorOf(schema, externalOnly.has(schemaKey(schema, identifierCaseSensitive))));
  const minX = Math.min(0, ...visibleNodes.map(node => node.position.x));
  const minY = Math.min(0, ...visibleNodes.map(node => node.position.y));
  const cards = visibleNodes.map(node => {
    const [meta, width, height] = isCluster(node) ? [clusterMeta(node.data), 160, 56] : [objectMeta(node.data, identifierCaseSensitive), 180, 70];
    // The object wrapper carries the hover and tool metadata; its id is the card's edge endpoint.
    return {
      ...attrs({ id: `node:${node.id}`, ...meta }),
      mxCell: cell(
        { style: `${CARD_STYLE}strokeColor=${colorOf(schemaOf(node), isExternal(node))};`, vertex: 1, parent: 1 },
        { x: Math.round(node.position.x - minX + ORIGIN.x), y: Math.round(node.position.y - minY + ORIGIN.y), width, height },
      ),
    };
  });
  const ids = new Set(visibleNodes.map(node => node.id));
  const edgeCells = edges.filter(edge => !edge.hidden && ids.has(edge.source) && ids.has(edge.target)).map((edge, i) => {
    const bidirectional = Boolean(edge.markerStart);
    return cell({
      id: `edge:${i}`,
      ...(bidirectional ? { value: '⇄' } : {}),
      style: bidirectional ? `${EDGE_STYLE}startArrow=classic;labelBackgroundColor=#FFFFFF;` : EDGE_STYLE,
      edge: 1, source: `node:${edge.source}`, target: `node:${edge.target}`, parent: 1,
    });
  });

  const root = { mxCell: [{ '@_id': 0 }, { '@_id': 1, '@_parent': 0 }, ...legendCells, ...edgeCells], object: cards };
  const file = { mxfile: { diagram: { '@_name': 'Data Lineage', '@_id': 'lineage', mxGraphModel: { '@_tooltips': 1, root } } } };
  // Line breaks become &#10;: a raw newline in an attribute reads back as a space.
  const builder = new XMLBuilder({
    ignoreAttributes: false, format: true, suppressEmptyNode: true, processEntities: false, suppressBooleanAttributes: false,
    attributeValueProcessor: (_name, value) => escHtml(String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')).replace(/\n/g, '&#10;'),
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(file)}`;
}
