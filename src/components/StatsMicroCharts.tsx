import { Tooltip } from './ui/Tooltip';
import { extractBaseType } from '../utils/sql';

/** Short UI labels for base SQL types. */
const TYPE_BADGE_LABELS: Record<string, string> = {
  int: 'INT', bigint: 'INT', smallint: 'INT', tinyint: 'INT',
  decimal: 'DEC', numeric: 'DEC', float: 'DEC', real: 'DEC',
  money: 'DEC', smallmoney: 'DEC',
  varchar: 'STR', nvarchar: 'STR', char: 'STR', nchar: 'STR',
  date: 'DATE', datetime: 'DATE', datetime2: 'DATE',
  smalldatetime: 'DATE', datetimeoffset: 'DATE', time: 'TIME',
  bit: 'BIT',
  uniqueidentifier: 'UUID',
  binary: 'BIN', varbinary: 'BIN', image: 'BIN',
  text: 'TXT', ntext: 'TXT',
  xml: 'XML',
  geography: 'GEO', geometry: 'GEO', hierarchyid: 'HIER',
  sql_variant: 'VAR', timestamp: 'TS', rowversion: 'TS', sysname: 'STR',
};

/**
 * 3-4 letter badge label for a SQL type: its base type's known label, else its first 4 letters.
 * @internal
 */
export function typeBadgeLabel(typeStr: string): string {
  const base = extractBaseType(typeStr);
  return TYPE_BADGE_LABELS[base] ?? base.toUpperCase().slice(0, 4);
}

/** Theme-aware color per {@link TypeBadge} label. */
const BADGE_COLORS: Record<string, string> = {
  INT: 'var(--ln-analysis-icon)',      // blue
  DEC: 'var(--ln-analysis-icon)',      // blue
  STR: 'var(--ln-ai-gn)',             // green (themed)
  DATE: 'var(--ln-chart-purple)', // purple (themed)
  TIME: 'var(--ln-chart-purple)', // purple (themed)
  BIT: 'var(--ln-fg-muted)',           // gray
  UUID: 'var(--ln-chart-green)',   // teal (themed)
  XML: 'var(--ln-fg-dim)',             // dim
  BIN: 'var(--ln-fg-dim)',             // dim
  TXT: 'var(--ln-fg-dim)',             // dim
};

/** Renders the compact {@link typeBadgeLabel} with the full SQL type in a tooltip. */
export function TypeBadge({ typeStr }: { typeStr: string }) {
  const label = typeBadgeLabel(typeStr);
  const color = BADGE_COLORS[label] ?? 'var(--ln-fg-muted)';
  return (
    <Tooltip content={typeStr}>
      <span
        className="font-mono text-xs"
        style={{
          color,
          fontWeight: 600,
          fontSize: '0.65rem',
          letterSpacing: '0.03em',
        }}
      >
        {label}
      </span>
    </Tooltip>
  );
}

/**
 * Semantic color for a quality/completeness ratio between 0 and 1, as a CSS color variable string.
 */
function qualityColor(value: number): string {
  if (value >= 0.95) return 'var(--ln-analysis-icon)';
  if (value >= 0.80) return 'var(--ln-warning-fg)';
  return 'var(--ln-validation-error-border)';
}

/** Renders a color-coded completeness ratio as an SVG progress bar. */
export function CompletenessBar({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  return (
    <svg width="100%" height="4" style={{ display: 'block' }}>
      <rect x="0" y="0" width="100%" height="4" rx="2" fill="var(--ln-border-light)" />
      <rect x="0" y="0" width={`${pct}%`} height="4" rx="2" fill={qualityColor(value)} />
    </svg>
  );
}

/** Labels distinct non-null values and classifies uniqueness for multiple values. */
export function UniquenessIndicator({ value, distinctCount, allNull }: { value: number; distinctCount: number; allNull: boolean }) {
  let label: string;
  let color: string;

  if (distinctCount === 0) {
    if (!allNull) return null;
    label = 'All null';
    color = 'var(--ln-fg-muted)';
  } else if (distinctCount === 1) {
    label = 'distinct value';
    color = 'var(--ln-validation-error-border)';
  } else if (value > 0.9) {
    label = 'High';
    color = 'var(--ln-analysis-icon)';
  } else if (value >= 0.1) {
    label = 'Med';
    color = 'var(--ln-fg-muted)';
  } else {
    label = 'Low';
    color = 'var(--ln-warning-fg)';
  }

  return (
    <span className="text-xs" style={{ color, fontWeight: 500 }}>
      {' '}{label}
    </span>
  );
}
