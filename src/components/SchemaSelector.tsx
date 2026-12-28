import { memo, useMemo, useState } from 'react';
import type { SchemaInfo } from '../engine/types';
import { createSchemaColorMap, getSchemaDisplayColor, isExternalOnlyTypeBreakdown } from '../utils/schemaColors';

interface SchemaSelectorProps {
  schemas: SchemaInfo[];
  /** Source identifier case rule, used for palette identity. */
  identifierCaseSensitive?: boolean;
  selectedSchemas: ReadonlySet<string>;
  onToggle: (name: string) => void;
  /** Receives the names in the current filtered list. */
  onSelectAll: (names: string[]) => void;
  /** Receives the names in the current filtered list. */
  onClearAll: (names: string[]) => void;
}

/** Provides searchable schema selection with counts, colors, and bulk actions. */
export const SchemaSelector = memo(function SchemaSelector({
  schemas,
  identifierCaseSensitive = false,
  selectedSchemas,
  onToggle,
  onSelectAll,
  onClearAll,
}: SchemaSelectorProps) {
  const [searchTerm, setSearchTerm] = useState('');

  const filteredSchemas = searchTerm
    ? schemas.filter((s) => s.name.toLowerCase().includes(searchTerm.toLowerCase()))
    : schemas;
  const schemaColorMap = useMemo(
    () => createSchemaColorMap(schemas.filter(s => !isExternalOnlyTypeBreakdown(s.types)).map(s => s.name), undefined, identifierCaseSensitive),
    [schemas, identifierCaseSensitive]
  );

  return (
    <div className="ln-schema-selector">
      <div className="flex items-center justify-between mb-1.5">
        <label className="font-medium ln-text" style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }}>Schemas</label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="hover:underline ln-text-link"
            style={{ fontSize: 'var(--ln-font-size-xs, 10px)' }}
            onClick={() => onSelectAll(filteredSchemas.map(s => s.name))}
          >
            All
          </button>
          <span className="ln-text-muted" style={{ fontSize: 'var(--ln-font-size-xs, 10px)' }}>|</span>
          <button
            type="button"
            className="hover:underline ln-text-link"
            style={{ fontSize: 'var(--ln-font-size-xs, 10px)' }}
            onClick={() => onClearAll(filteredSchemas.map(s => s.name))}
          >
            None
          </button>
        </div>
      </div>
      {schemas.length > 5 && (
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder="Search schemas..."
          className="w-full h-7 px-2 rounded-sm ln-input mb-1"
          style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }}
        />
      )}
      <div style={{ height: 'var(--ln-schema-list-height, 13rem)' }}
        className="space-y-0.5 overflow-y-auto p-1.5 rounded-sm ln-schema-list">
        {filteredSchemas.map((schema) => {
          const color = getSchemaDisplayColor(schema.name, schemaColorMap, schema.types, identifierCaseSensitive);
          return (
            <label
              key={schema.name}
              className="flex items-center gap-2 cursor-pointer px-2 py-1 rounded-sm transition-colors ln-list-item"
            >
              <input
                type="checkbox"
                checked={selectedSchemas.has(schema.name)}
                onChange={() => onToggle(schema.name)}
                className="rounded-sm ln-checkbox"
              />
              <span
                className="inline-block rounded-full shrink-0"
                style={{ width: 8, height: 8, backgroundColor: color }}
              />
              <span className="flex-1 truncate" style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }} title={schema.name}>{schema.name}</span>
              <span className="tabular-nums ln-text-muted" style={{ fontSize: 'var(--ln-font-size-xs, 10px)' }}>{schema.nodeCount}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
});
