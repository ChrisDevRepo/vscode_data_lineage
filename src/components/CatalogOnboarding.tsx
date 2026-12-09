import { useState, type ReactNode } from 'react';
import { exceedsObjectLimit } from '../engine/modelFilters';
import type { SchemaPreview } from '../engine/types';
import { schemaKey } from '../utils/sql';
import { SchemaSelector } from './SchemaSelector';
import { Button } from './ui/Button';
import { StatusMessage, type StatusMessageProps } from './ui/StatusMessage';
import { WizardPanel } from './ui/WizardPanel';

export interface CatalogOnboardingProps<Source> {
  /** Stable identity of the source whose preview is being requested or displayed. */
  sourceKey: string | null;
  /** The accepted preview for this source. Hosts discard results from superseded requests. */
  preview: SchemaPreview | null;
  /** Last submitted selection when returning to an interrupted load. */
  initialSelectedSchemas?: ReadonlySet<string>;
  sourcePicker: (previewSource: (source: Source) => void) => ReactNode;
  details?: (selectedSchemas: ReadonlySet<string>) => ReactNode;
  busy?: boolean;
  status?: StatusMessageProps | null;
  notice?: string | null;
  logoUri?: string;
  maxNodes: number;
  loadLabel?: string;
  emptyMessage?: string;
  formatLimitMessage?: (count: number, limit: number) => string;
  onPreviewSource: (source: Source) => void;
  onLoadSchemas: (schemas: Set<string>) => void;
  onBack: () => void;
  onCancel: () => void;
}

function selectionFor(preview: SchemaPreview | null, retained?: ReadonlySet<string>): Set<string> {
  if (!preview) return new Set();
  const key = (name: string) => schemaKey(name, preview.identifierCaseSensitive);
  const retainedKeys = retained && new Set([...retained].map(key));
  return new Set(preview.schemas.filter(schema => !retainedKeys || retainedKeys.has(key(schema.name)))
    .map(schema => schema.name));
}

/** Selects catalog schemas using a host's preview and source controls. */
export function CatalogOnboarding<Source>({
  sourceKey, preview, initialSelectedSchemas, sourcePicker, details, busy = false, status, notice,
  logoUri, maxNodes, loadLabel = 'Load schemas', emptyMessage = 'No schemas found.',
  formatLimitMessage = (count, limit) =>
    `${count.toLocaleString()} objects selected (limit ${limit.toLocaleString()}). Select fewer schemas.`,
  onPreviewSource, onLoadSchemas, onBack, onCancel,
}: CatalogOnboardingProps<Source>) {
  const [selection, setSelection] = useState(() => ({
    sourceKey, preview, schemas: selectionFor(preview, initialSelectedSchemas),
  }));
  if (selection.sourceKey !== sourceKey || (preview && selection.preview !== preview)) {
    // A refresh retains the intersection, including a deliberate empty selection.
    const retained = selection.sourceKey === sourceKey && selection.preview ? selection.schemas : undefined;
    setSelection({ sourceKey, preview, schemas: selectionFor(preview, retained) });
  }

  const selected = selection.schemas;
  const selectedCount = preview?.schemas.reduce((count, schema) =>
    count + (selected.has(schema.name) ? schema.nodeCount : 0), 0) ?? 0;
  const overLimit = exceedsObjectLimit(selectedCount, maxNodes);
  const changeSchemas = (edit: (schemas: Set<string>) => void) => setSelection(current => {
    const schemas = new Set(current.schemas);
    edit(schemas);
    return { ...current, schemas };
  });
  const footer = preview ? (
    <Button variant="primary" className="w-full"
      disabled={busy || selected.size === 0 || overLimit || status?.type === 'error'}
      onClick={() => onLoadSchemas(new Set(selected))}>
      {loadLabel}
    </Button>
  ) : undefined;

  return (
    <WizardPanel logoUri={logoUri} footer={footer}>
      <div className="flex items-center justify-between">
        <button type="button" className="flex items-center gap-1 text-xs hover:underline ln-text-link" onClick={onBack}>
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2}
            stroke="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18" />
          </svg>
          Back
        </button>
        {busy && <button type="button" className="text-xs hover:underline ln-text-link" onClick={onCancel}>Cancel</button>}
      </div>
      {notice && <StatusMessage text={notice} type="info" />}
      {sourcePicker(onPreviewSource)}
      {status && <StatusMessage {...status} />}
      {preview && details?.(selected)}
      {preview && (preview.schemas.length === 0 ? (
        <div className="ln-status-warning text-xs px-3 py-2 rounded-sm">{emptyMessage}</div>
      ) : (
        <>
          <SchemaSelector key={sourceKey} schemas={preview.schemas}
            identifierCaseSensitive={preview.identifierCaseSensitive}
            selectedSchemas={selected}
            onToggle={name => changeSchemas(schemas => {
              if (!schemas.delete(name)) schemas.add(name);
            })}
            onSelectAll={names => changeSchemas(schemas => { for (const name of names) schemas.add(name); })}
            onClearAll={names => changeSchemas(schemas => { for (const name of names) schemas.delete(name); })}
          />
          {overLimit ? (
            <StatusMessage text={formatLimitMessage(selectedCount, maxNodes)} type="error" />
          ) : (
            <div className="text-xs px-1" style={{ color: 'var(--ln-wizard-fg-dim)' }}>
              {`${selectedCount.toLocaleString()} objects selected`}
            </div>
          )}
        </>
      ))}
    </WizardPanel>
  );
}
