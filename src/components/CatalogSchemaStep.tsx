import { useEffect, useRef, useState, type ReactNode } from 'react';
import { exceedsObjectLimit } from '../engine/modelFilters';
import type { SchemaPreview } from '../engine/types';
import { schemaKey } from '../utils/sql';
import { SchemaSelector } from './SchemaSelector';
import { StatusMessage } from './ui/StatusMessage';

/** Current selection and its validation against the host's object limit. */
export interface CatalogSchemaSelection {
  readonly selectedSchemas: ReadonlySet<string>;
  readonly selectedCount: number;
  readonly overLimit: boolean;
}

/** Inputs for one source's schema selection in a host-owned flow. */
export interface CatalogSchemaStepProps {
  /** Stable identity of the source, or null until one is active. */
  sourceKey: string | null;
  /** Accepted preview for this source, or null while unavailable. Replace it on refresh. */
  preview: SchemaPreview | null;
  /** Seeds a source's first preview on entry. Undefined selects all, an empty set selects none. */
  savedSelection?: ReadonlySet<string>;
  maxNodes: number;
  emptyMessage?: string;
  formatLimitMessage?: (count: number, limit: number) => string;
  /** Reports changes to the selection, count or limit status, including the initial selection. */
  onSelectionChange?: (sourceKey: string, selection: CatalogSchemaSelection) => void;
  /** Optionally places the step's content alongside host controls using the current selection. */
  children?: (selection: CatalogSchemaSelection | null, content: ReactNode) => ReactNode;
}

function selectionFor(preview: SchemaPreview, retained?: ReadonlySet<string>): Set<string> {
  const key = (name: string) => schemaKey(name, preview.identifierCaseSensitive);
  const retainedKeys = retained && new Set([...retained].map(key));
  return new Set(preview.schemas
    .filter(schema => !retainedKeys || retainedKeys.has(key(schema.name)))
    .map(schema => schema.name));
}

/** Selects schemas and validates object counts for a preview supplied by the host. */
export function CatalogSchemaStep({
  sourceKey, preview, savedSelection, maxNodes, emptyMessage = 'No schemas found.',
  formatLimitMessage = (count, limit) =>
    `${count.toLocaleString()} objects selected (limit ${limit.toLocaleString()}). ` +
    'Select fewer schemas.',
  onSelectionChange, children,
}: CatalogSchemaStepProps) {
  const [draft, setDraft] = useState<{
    sourceKey: string;
    preview: SchemaPreview;
    schemas: Set<string>;
  } | null>(null);
  const sameSource = draft?.sourceKey === sourceKey;
  if (sourceKey !== null && preview && (!sameSource || draft.preview !== preview)) {
    const retained = sameSource ? draft.schemas : savedSelection;
    setDraft({ sourceKey, preview, schemas: selectionFor(preview, retained) });
  } else if (draft && draft.sourceKey !== sourceKey) {
    setDraft(null);
  }

  const selection = preview && draft ? describeSelection(preview, draft.schemas, maxNodes) : null;
  const reported = useRef<{ sourceKey: string; selection: CatalogSchemaSelection } | null>(null);
  useEffect(() => {
    if (reported.current?.sourceKey !== sourceKey) reported.current = null;
    if (sourceKey === null || !selection || !onSelectionChange) return;
    const previous = reported.current?.selection;
    if (previous && sameSelection(previous, selection)) return;
    reported.current = { sourceKey, selection };
    onSelectionChange(sourceKey, selection);
  }, [sourceKey, selection, onSelectionChange]);

  function changeSchemas(edit: (schemas: Set<string>) => void) {
    setDraft(current => {
      if (!current) return current;
      const schemas = new Set(current.schemas);
      edit(schemas);
      return { ...current, schemas };
    });
  }

  let content = null;
  if (preview && selection) {
    const { selectedSchemas, selectedCount, overLimit } = selection;
    content = preview.schemas.length === 0 ? (
      <div className="ln-status-warning px-3 py-2 rounded-sm"
        style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }}>{emptyMessage}</div>
    ) : (
      <>
        <SchemaSelector key={sourceKey} schemas={preview.schemas}
          identifierCaseSensitive={preview.identifierCaseSensitive}
          selectedSchemas={selectedSchemas}
          onToggle={name => changeSchemas(schemas => {
            if (!schemas.delete(name)) schemas.add(name);
          })}
          onSelectAll={names => changeSchemas(schemas => {
            for (const name of names) schemas.add(name);
          })}
          onClearAll={names => changeSchemas(schemas => {
            for (const name of names) schemas.delete(name);
          })}
        />
        {overLimit ? (
          <StatusMessage text={formatLimitMessage(selectedCount, maxNodes)} type="error" />
        ) : (
          <div className="px-1" style={{ color: 'var(--ln-wizard-fg-dim)', fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }}>
            {`${selectedCount.toLocaleString()} objects selected`}
          </div>
        )}
      </>
    );
  }
  return children ? children(selection, content) : content;
}

function describeSelection(
  preview: SchemaPreview, selectedSchemas: ReadonlySet<string>, maxNodes: number,
): CatalogSchemaSelection {
  const selectedCount = preview.schemas.reduce((count, schema) =>
    count + (selectedSchemas.has(schema.name) ? schema.nodeCount : 0), 0);
  return { selectedSchemas, selectedCount, overLimit: exceedsObjectLimit(selectedCount, maxNodes) };
}

function sameSelection(a: CatalogSchemaSelection, b: CatalogSchemaSelection): boolean {
  return a.selectedCount === b.selectedCount && a.overLimit === b.overLimit && (
    a.selectedSchemas === b.selectedSchemas || (
      a.selectedSchemas.size === b.selectedSchemas.size &&
      [...a.selectedSchemas].every(name => b.selectedSchemas.has(name))
    )
  );
}
