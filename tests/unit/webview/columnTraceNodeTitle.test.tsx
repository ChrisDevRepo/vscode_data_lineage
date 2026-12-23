import { ReactFlowProvider } from '@xyflow/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ColumnTraceNode } from '../../../src/components/ColumnTraceNode';

function renderCard(schema: string, label: string): string {
  const view = {
    id: 'source', label, schema, objectType: 'external', isTransformNode: false,
    rows: [{ name: 'Amount' }], width: 0, height: 0, position: { x: 0, y: 0 },
  };
  return renderToStaticMarkup(
    <ReactFlowProvider>
      <ColumnTraceNode id={view.id} data={{ view, schemaColor: 'gray' }} />
    </ReactFlowProvider>,
  );
}

describe('column trace card title', () => {
  it.each([
    ['', 'cost.csv', 'cost.csv'],
    ['dbo', 'Cost', 'dbo.Cost'],
  ])('titles schema "%s" and name "%s" as "%s"', (schema, label, title) => {
    const html = renderCard(schema, label);
    expect(html).toContain(`>${title}</span>`);
    expect(html).toContain(`aria-label="${title} column Amount"`);
  });
});
