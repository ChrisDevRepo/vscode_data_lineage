import { Fragment, useState, useCallback, useMemo } from 'react';
import type { StatsMode } from '../engine/profilingEngine';
import type { TableStats, ColumnStats } from '../engine/shared/bridgeContract';
import type { TableStatsState } from './TableDetailPanel';
import { Button } from './ui/Button';
import { Tooltip } from './ui/Tooltip';
import { Spinner } from './ui/Spinner';
import { CompletenessBar, UniquenessIndicator, TypeBadge } from './StatsMicroCharts';



function SortArrow({ dir }: { dir: 'asc' | 'desc' }) {
  return <span style={{ fontSize: '0.6rem', marginLeft: 2 }}>{dir === 'asc' ? '▲' : '▼'}</span>;
}


function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg width="8" height="8" viewBox="0 0 10 10" style={{ transition: 'transform 0.15s', transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}>
      <path d="M3 1L7 5L3 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}


/** Format a number with thousands separators and 1 decimal place. */
function formatDecimal(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString();
  return n.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** Significant digits a double holds exactly. */
const EXACT_DOUBLE_DIGITS = 15;

/**
 * Whether a plain decimal string survives `Number()` unchanged, judged on its digits (trailing
 * fraction zeros ignored).
 */
function holdsExactly(raw: string): boolean {
  const match = /^-?(\d+)(?:\.(\d+))?(?:[eE][+-]?\d+)?$/.exec(raw);
  if (!match || !Number.isFinite(Number(raw))) return false;
  const digits = (match[1] + (match[2] ?? '').replace(/0+$/, '')).replace(/^0+/, '');
  return digits.length <= EXACT_DOUBLE_DIGITS;
}

/**
 * Formats a raw min/max string with separators when a double holds it exactly; else the source
 * text, so big-int and decimal(38) values keep every digit.
 */
function formatValue(raw: string | undefined): string {
  if (!raw) return '–';
  return holdsExactly(raw) ? formatDecimal(Number(raw)) : raw;
}

/** Format a count with percentage of total rows. */
function formatCount(count: number, rowCount: number): string {
  const formatted = count.toLocaleString();
  if (rowCount > 0) return `${formatted} (${((count / rowCount) * 100).toFixed(1)}%)`;
  return formatted;
}

/** Color for Null% text — only highlight problematic values. */
function nullQualityColor(pct: number): string {
  if (pct > 20) return 'var(--ln-validation-error-border)';
  if (pct >= 5) return 'var(--ln-warning-fg)';
  return 'var(--ln-fg)';
}


/** Check whether a column has any standard-mode detail to show. */
function hasDetail(col: ColumnStats): boolean {
  return col.min !== undefined || col.minLength !== undefined;
}

/** Labeled key-value grid for expanded column detail. */
function DetailGrid({ col, rowCount }: { col: ColumnStats; rowCount: number }) {
  const pairs: Array<{ label: string; value: string }> = [];

  if (col.min !== undefined && col.mean !== undefined) {
    pairs.push({ label: 'Range', value: `${formatValue(col.min)} – ${formatValue(col.max)}` });
    pairs.push({ label: 'Mean', value: formatDecimal(col.mean) });
    if (col.stdDev !== undefined) pairs.push({ label: 'Std Dev', value: formatDecimal(col.stdDev) });
    if (col.zeroCount !== undefined && col.zeroCount > 0) {
      pairs.push({ label: 'Zeros', value: formatCount(col.zeroCount, rowCount) });
    }
  } else if (col.min !== undefined) {
    pairs.push({ label: 'Earliest', value: col.min });
    pairs.push({ label: 'Latest', value: col.max ?? '' });
  }

  if (col.minLength !== undefined) {
    const lenVal = col.minLength === col.maxLength
      ? `${col.minLength}` : `${col.minLength} – ${col.maxLength}`;
    pairs.push({ label: 'Length', value: lenVal });
    if (col.emptyCount !== undefined && col.emptyCount > 0) {
      pairs.push({ label: 'Empty', value: formatCount(col.emptyCount, rowCount) });
    }
  }

  if (pairs.length === 0) return null;

  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: pairs.length <= 1 ? 'auto 1fr' : 'auto 1fr auto 1fr',
      gap: '1px 10px',
      padding: '2px 0 4px 14px',
    }}>
      {pairs.map((p, i) => (
        <Fragment key={i}>
          <span className="text-xs"
            style={{ color: 'var(--ln-fg-dim)', whiteSpace: 'nowrap' }}>
            {p.label}
          </span>
          <Tooltip content={p.value} asChild>
            <span className="font-mono text-xs" style={{
              color: 'var(--ln-fg)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {p.value}
            </span>
          </Tooltip>
        </Fragment>
      ))}
    </div>
  );
}


type SortKey = 'ordinal' | 'name' | 'null' | 'distinct';

/** Keeps the original position so the ordinal sort can be restored. */
type IndexedCol = ColumnStats & { _idx: number };

function sortColumns(cols: IndexedCol[], key: SortKey, dir: 'asc' | 'desc'): IndexedCol[] {
  if (key === 'ordinal') return dir === 'asc' ? cols : [...cols].reverse();
  const sorted = [...cols];
  const mult = dir === 'asc' ? 1 : -1;
  sorted.sort((a, b) => {
    switch (key) {
      case 'name': return mult * a.name.localeCompare(b.name);
      case 'null': {
        const aN = a.nullPercent ?? -1;
        const bN = b.nullPercent ?? -1;
        return mult * (aN - bN);
      }
      case 'distinct': return mult * (a.distinctCount - b.distinctCount);
      default: return 0;
    }
  });
  return sorted;
}


/** `aria-sort` value for the active sort direction. */
function ariaSortOf(dir: 'asc' | 'desc'): 'ascending' | 'descending' {
  return dir === 'asc' ? 'ascending' : 'descending';
}

const GRID_COLS = 'minmax(60px, 1fr) 38px 46px minmax(70px, auto)';

const cellClip: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};


function StatsResults({ stats, mode }: {
  stats: TableStats;
  mode: StatsMode;
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'ordinal', dir: 'asc' });
  const [expandedAll, setExpandedAll] = useState(false);
  const [expandedCols, setExpandedCols] = useState<Set<string>>(new Set());

  const toggleSort = useCallback((key: SortKey) => {
    setSort(prev => prev.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: (key === 'name' || key === 'ordinal') ? 'asc' : 'desc' }
    );
  }, []);

  const toggleCol = useCallback((name: string) => {
    setExpandedCols(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    const next = !expandedAll;
    setExpandedAll(next);
    if (next) setExpandedCols(new Set());
  }, [expandedAll]);

  const { profiled, skipped } = useMemo(() => {
    const p: IndexedCol[] = [];
    const s: ColumnStats[] = [];
    stats.columns.forEach((col, i) => {
      if (col.skipped) s.push(col);
      else p.push({ ...col, _idx: i });
    });
    return { profiled: p, skipped: s };
  }, [stats.columns]);

  const sortedProfiled = useMemo(() => sortColumns(profiled, sort.key, sort.dir), [profiled, sort]);
  const isStandard = mode === 'standard';
  const hdrStyle: React.CSSProperties = { color: 'var(--ln-fg-muted)', userSelect: 'none' };
  const hdrButtonStyle: React.CSSProperties = { background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', textAlign: 'inherit', cursor: 'pointer' };

  const isDetailVisible = (colName: string) => {
    if (expandedAll) return !expandedCols.has(colName);
    return expandedCols.has(colName);
  };

  return (
    <div className="text-xs" style={{ color: 'var(--ln-fg)' }}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 mb-2" style={{ color: 'var(--ln-fg-muted)' }}>
        <span className="font-mono" style={{ color: 'var(--ln-fg)', fontWeight: 600, fontSize: '0.8rem' }}>
          {stats.rowCount.toLocaleString()} rows read
        </span>
        <span>·</span>
        <span>{profiled.length} of {stats.columns.length} profiled</span>
        <span>·</span>
        {stats.sampled ? (
          <span style={{ color: 'var(--ln-warning-fg)', fontWeight: 500 }}>
            {stats.sampleLimit !== undefined
              ? `Sample limit ${stats.sampleLimit.toLocaleString()} rows · Total unknown`
              : `Sample target ${stats.samplePercent}% · Estimated total: ${stats.estimatedRowCount.toLocaleString()} rows`}
          </span>
        ) : (
          <span>Full scan</span>
        )}
        {isStandard && stats.rowCount > 0 && (
          <>
            <span>·</span>
            <span
              style={{ color: 'var(--ln-text-link)', cursor: 'pointer', userSelect: 'none' }}
              onClick={toggleAll}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleAll(); } }}
            >
              {expandedAll ? 'Collapse all' : 'Expand all'}
            </span>
          </>
        )}
      </div>

      {stats.rowCount > 0 && <table role="table" className="font-medium" style={{ display: 'block' }}>
        <thead style={{ display: 'block', borderBottom: '1px solid var(--ln-border)', paddingBottom: 4 }}>
          <tr role="row" style={{ display: 'grid', gridTemplateColumns: GRID_COLS, gap: '0 6px' }}>
            <th
              role="columnheader"
              scope="col"
              aria-sort={sort.key === 'name' ? ariaSortOf(sort.dir) : 'none'}
              style={{ ...hdrStyle, fontWeight: 'inherit', textAlign: 'left' }}
            >
              <button type="button" style={hdrButtonStyle} onClick={() => toggleSort(sort.key === 'ordinal' ? 'name' : 'ordinal')}>
                Column{sort.key === 'name' && <SortArrow dir={sort.dir} />}
                {sort.key === 'ordinal' && <span style={{ fontSize: '0.55rem', marginLeft: 2, opacity: 0.7 }}>#</span>}
              </button>
            </th>
            <th role="columnheader" scope="col" style={{ color: 'var(--ln-fg-muted)', fontWeight: 'inherit', textAlign: 'left' }}>Type</th>
            <th
              role="columnheader"
              scope="col"
              aria-sort={sort.key === 'null' ? ariaSortOf(sort.dir) : 'none'}
              style={{ ...hdrStyle, fontWeight: 'inherit', textAlign: 'right' }}
            >
              <button type="button" style={hdrButtonStyle} onClick={() => toggleSort('null')}>
                Null%{sort.key === 'null' && <SortArrow dir={sort.dir} />}
              </button>
            </th>
            <th
              role="columnheader"
              scope="col"
              aria-sort={sort.key === 'distinct' ? ariaSortOf(sort.dir) : 'none'}
              style={{ ...hdrStyle, fontWeight: 'inherit', textAlign: 'right' }}
            >
              <button type="button" style={hdrButtonStyle} onClick={() => toggleSort('distinct')}>
                Distinct{sort.key === 'distinct' && <SortArrow dir={sort.dir} />}
              </button>
            </th>
          </tr>
        </thead>

        {sortedProfiled.map(col => {
          const showDetail = isStandard && hasDetail(col) && isDetailVisible(col.name);
          const canExpand = isStandard && hasDetail(col);
          return (
            <tbody key={col.name} style={{ display: 'block', borderBottom: '1px solid var(--ln-border-light)' }}>
              <tr
                role="row"
                className="py-1"
                style={{
                  display: 'grid',
                  gridTemplateColumns: GRID_COLS,
                  gap: '0 6px',
                  alignItems: 'center',
                  cursor: canExpand ? 'pointer' : 'default',
                }}
                onClick={canExpand ? () => toggleCol(col.name) : undefined}
              >
                <td role="cell" style={{ minWidth: 0 }}>
                  <Tooltip content={col.name} asChild>
                    {canExpand ? (
                      <button
                        type="button"
                        aria-expanded={showDetail}
                        className="font-mono flex items-center gap-1"
                        style={{ ...hdrButtonStyle, ...cellClip, minWidth: 0, maxWidth: '100%', cursor: 'pointer' }}
                      >
                        <span style={{ flexShrink: 0, color: 'var(--ln-fg-dim)' }}>
                          <ChevronIcon expanded={showDetail} />
                        </span>
                        <span style={cellClip}>{col.name}</span>
                      </button>
                    ) : (
                      <div className="font-mono flex items-center gap-1" style={{ ...cellClip, minWidth: 0 }}>
                        <span style={{ flexShrink: 0, visibility: 'hidden' }}>
                          <ChevronIcon expanded={false} />
                        </span>
                        <span style={cellClip}>{col.name}</span>
                      </div>
                    )}
                  </Tooltip>
                </td>
                <td role="cell" style={{ textAlign: 'center' }}><TypeBadge typeStr={col.type} /></td>
                <td role="cell" className="font-mono" style={{
                  ...cellClip,
                  textAlign: 'right',
                  color: col.nullPercent !== null ? nullQualityColor(col.nullPercent) : 'var(--ln-fg-dim)',
                  fontSize: col.nullPercent === null ? '0.65rem' : undefined,
                }}>
                  {col.nullPercent === null ? 'NN' : `${col.nullPercent.toFixed(1)}%`}
                </td>
                <td role="cell" className="font-mono" style={{ ...cellClip, textAlign: 'right' }}>
                  {col.distinctCount.toLocaleString()}
                  <UniquenessIndicator value={col.uniqueness} distinctCount={col.distinctCount} allNull={col.nullCount === stats.rowCount} />
                </td>
              </tr>

              {/* Collapsible detail grid, standard mode only */}
              {showDetail && (
                <tr role="row" style={{ display: 'block' }}>
                  <td role="cell" colSpan={4} style={{ display: 'block' }}><DetailGrid col={col} rowCount={stats.rowCount} /></td>
                </tr>
              )}

              {/* Shown only when the column has nulls */}
              {col.completeness < 1.0 && (
                <tr role="row" style={{ display: 'block' }}>
                  <td role="cell" colSpan={4} className="flex items-center" style={{ paddingBottom: 3 }}>
                    <Tooltip content={`${Math.round(col.completeness * 100)}% of rows have a non-null value`} asChild>
                      <div style={{ flex: 1 }}>
                        <CompletenessBar value={col.completeness} />
                      </div>
                    </Tooltip>
                    <span className="font-mono" style={{ width: 42, textAlign: 'right', fontSize: '0.6rem', color: 'var(--ln-fg-dim)', flexShrink: 0 }}>
                      {Math.round(col.completeness * 100)}% fill
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
          );
        })}
      </table>}

      {stats.rowCount > 0 && skipped.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div className="text-xs" style={{
            color: 'var(--ln-fg-dim)',
            borderBottom: '1px solid var(--ln-border-light)',
            paddingBottom: 2,
            marginBottom: 4,
            letterSpacing: '0.05em',
          }}>
            Not profiled ({skipped.length})
          </div>
          {skipped.map(col => (
            <div key={col.name} className="flex items-center gap-2 py-0.5" style={{ color: 'var(--ln-fg-dim)' }}>
              <Tooltip content={col.name} asChild>
                <span className="font-mono truncate" style={{ flex: 1, minWidth: 0 }}>
                  {col.name}
                </span>
              </Tooltip>
              <TypeBadge typeStr={col.type} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}


interface StatsSectionProps {
  statsState: TableStatsState;
  onRequestStats: (mode: StatsMode) => void;
  /** Whether standard-mode profiling (deeper scan) is enabled for the current connection. */
  standardModeEnabled: boolean;
}

/** Requests and displays quick or standard column-level profiling metrics. */
export function StatsSection({ statsState, onRequestStats, standardModeEnabled }: StatsSectionProps) {
  const isLoading = statsState.phase === 'loading';

  return (
    <div style={{ borderTop: '1px solid var(--ln-border)', paddingTop: 10 }}>
      <div className="flex items-center justify-between mb-2">
        <div className="ln-section-label flex items-center gap-2">
          <span>STATISTICS</span>
          {isLoading && <Spinner className="h-4 w-4 inline-block" style={{ color: 'var(--ln-fg-muted)' }} />}
        </div>
        <div className="flex gap-1">
          <Button
            variant={statsState.phase === 'result' && statsState.mode === 'quick' ? 'primary' : 'ghost'}
            className="text-xs px-2 py-0.5"
            disabled={isLoading}
            onClick={() => onRequestStats('quick')}
          >
            Quick
          </Button>
          {standardModeEnabled && (
            <Button
              variant={statsState.phase === 'result' && statsState.mode === 'standard' ? 'primary' : 'ghost'}
              className="text-xs px-2 py-0.5"
              disabled={isLoading}
              onClick={() => onRequestStats('standard')}
            >
              Standard
            </Button>
          )}
        </div>
      </div>

      {statsState.phase === 'loading' && (
        <div className="text-xs" style={{ color: 'var(--ln-fg-muted)' }}>
          Running {statsState.mode} profiling…
        </div>
      )}
      {statsState.phase === 'error' && (
        <div className="text-xs px-2 py-1.5 rounded-sm"
          style={{
            background: 'var(--ln-validation-error-bg)',
            border: '1px solid var(--ln-validation-error-border)',
            color: 'var(--ln-fg)',
          }}>
          {statsState.message}
        </div>
      )}
      {statsState.phase === 'result' && (
        <StatsResults stats={statsState.stats} mode={statsState.mode} />
      )}
    </div>
  );
}
