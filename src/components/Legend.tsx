import { memo, useEffect, useState } from 'react';
import { createSchemaColorMap, getSchemaColorFromMap, type SchemaColorMap } from '../utils/schemaColors';
import { schemaKey } from '../utils/sql';
import { getThemeKind, onThemeKindChange } from '../utils/themeKind';
import { TRACE_NAVIGATOR_WIDTH } from './TraceTreePanel';

interface LegendProps {
  schemas: string[];
  /** Color assignments from the current loaded schema set. */
  schemaColorMap?: SchemaColorMap;
  /** Checked source catalog comparison policy; absent/false retains CI schema identity. */
  identifierCaseSensitive?: boolean;
  /** True when object nodes and collapsed schema clusters are shown together. */
  isExpandedSchemaViewActive?: boolean;
  /** Schemas currently expanded into object nodes in Expanded Schema View. */
  expandedSchemas?: ReadonlySet<string>;
  /** Explains the look of the objects that only join or filter in the column view. */
  indirectObjects?: boolean;
  /** Left-edge occupant the legend sits beside: open sidebar, trace navigator, or reopen rail. */
  inset?: 'sidebar' | 'navigator' | 'rail';
}

/** Left offset per inset: clear of an open sidebar or navigator card or the 28px reopen rail. */
const INSET_LEFT: Record<'none' | 'sidebar' | 'navigator' | 'rail', number | string> = {
  none: 16,
  sidebar: 'min(380px, calc(100vw - 120px))',
  navigator: TRACE_NAVIGATOR_WIDTH + 24,
  rail: 52,
};

/** The maximum number of schemas to display before showing an "expand" button. */
const SCHEMA_DISPLAY_LIMIT = 10;

/**
 * Height cap of the expanded schema list: it scrolls inside the canvas rather than past its bottom
 * edge, with the toggle pinned below.
 */
const LEGEND_LIST_MAX_HEIGHT = 'min(60vh, calc(100vh - 160px))';

/** Maps rendered schemas to colors with collapsible overflow and theme-aware contrast. */
export const Legend = memo(function Legend({
  schemas,
  schemaColorMap,
  identifierCaseSensitive = false,
  isExpandedSchemaViewActive = false,
  expandedSchemas,
  indirectObjects,
  inset,
}: LegendProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [, setThemeKind] = useState(getThemeKind);

  useEffect(() => onThemeKindChange(() => setThemeKind(getThemeKind())), []);

  const colors = schemaColorMap ?? createSchemaColorMap(schemas, undefined, identifierCaseSensitive);
  const expandedSchemaKeys = new Set(Array.from(expandedSchemas ?? [], name => schemaKey(name, identifierCaseSensitive)));

  return (
    <div
      className="absolute top-4 ln-legend rounded-md overflow-hidden z-10 transition-all duration-200"
      style={{ left: INSET_LEFT[inset ?? 'none'] }}
    >
      <button
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        aria-label="Toggle legend"
        className="w-full flex items-center justify-between px-3 py-2 transition-colors text-left ln-legend-header"
      >
        <span className="text-[10px] font-normal uppercase tracking-wider">LEGEND</span>
        <span className="text-[10px] opacity-70 ml-1.5">{collapsed ? '▼' : '▲'}</span>
      </button>

      {!collapsed && (
        <div className="px-3 py-2.5">
          <div
            className={expanded ? 'nowheel overflow-y-auto overscroll-contain pr-1' : undefined}
            style={expanded ? { maxHeight: LEGEND_LIST_MAX_HEIGHT } : undefined}
            data-testid="legend-schema-list"
          >
            <div className="space-y-1.5">
              {(expanded ? schemas : schemas.slice(0, SCHEMA_DISPLAY_LIMIT))
                .filter(s => !!s && s.trim().length > 0)
                .map((schema) => {
                  const color = getSchemaColorFromMap(schema, colors, identifierCaseSensitive);
                  const isCollapsedSchemaCluster = isExpandedSchemaViewActive && !expandedSchemaKeys.has(schemaKey(schema, identifierCaseSensitive));
                  const schemaStateLabel = isCollapsedSchemaCluster ? 'Collapsed schema cluster' : 'Expanded schema';
                  return (
                    <div key={schema} className="flex items-center gap-2">
                      <div
                        className="w-4 h-4 rounded-sm shrink-0"
                        style={{ backgroundColor: color }}
                      />
                      <span
                        className="text-[11px] ln-text"
                        style={isCollapsedSchemaCluster ? { opacity: 0.4 } : undefined}
                        title={isExpandedSchemaViewActive ? schemaStateLabel : undefined}
                        data-schema-state={isExpandedSchemaViewActive ? (isCollapsedSchemaCluster ? 'collapsed' : 'expanded') : undefined}
                      >
                        {schema}
                      </span>
                    </div>
                  );
                })}
            </div>
          </div>

          {schemas.length > SCHEMA_DISPLAY_LIMIT && (
            <button
              onClick={() => setExpanded(!expanded)}
              aria-expanded={expanded}
              className="text-[11px] ln-text-link mt-2 hover:underline cursor-pointer bg-transparent border-none p-0"
            >
              {expanded ? 'Show less' : `+${schemas.length - SCHEMA_DISPLAY_LIMIT} more…`}
            </button>
          )}
          {indirectObjects && (
            <div className="flex items-center gap-2 mt-2">
              <div className="w-4 h-4 rounded-sm shrink-0 ln-indirect-swatch" />
              <span className="text-[11px] ln-text">Only joins or filters</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
