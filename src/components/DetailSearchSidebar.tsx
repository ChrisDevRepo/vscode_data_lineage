import { useState, useMemo, useDeferredValue, useEffect, memo } from 'react';
import { SCRIPT_TYPES, type ObjectType } from '../engine/types';
import { SidePanel } from './SidePanel';
import {
  compileSearchRegex, mergeBodyAndColumnHits, scanBodyMatches, searchColumns,
  type BodyScanShape, type SearchableNode,
} from '../utils/modelSearch';
import { useWebviewDiagnostics } from '../hooks/useWebviewDiagnostics';
import { errorMessage } from '../utils/errorMessage';
import { escapeRegexLiteral } from '../utils/sql';
import { partitionByVisibility } from '../utils/partitionByVisibility';
import { highlightText } from './highlight';

/**
 * Searches SQL bodies in the host's active source for a trimmed literal of at least two characters.
 * Keep the callback stable for that source and replace it when the source changes.
 * Return snippets keyed by exact model node IDs. Reject with a user-facing error on failure.
 */
export type SearchSqlBodies = (
  query: string, signal: AbortSignal,
) => Promise<readonly { nodeId: string; snippet: string }[]>;

/** Detail Search controls and optional host search for SQL bodies. */
export interface DetailSearchSidebarProps {
  onClose: () => void;
  allNodes: SearchableNode[];
  /** Called when a search result is clicked, with the target node ID and the searched term. */
  onResultClick: (nodeId: string, searchTerm: string) => void;
  /** Uses local SQL bodies when omitted. */
  searchSqlBodies?: SearchSqlBodies;
  /**
   * IDs of nodes rendered in the graph after all filters. When provided, results whose node is
   * absent render dimmed under a "Not in Current Filter" separator, as in Quick Jump.
   */
  visibleNodeIds?: Set<string>;
  /**
   * IDs of filter-visible nodes collapsed into a schema cluster; their results stay actionable and
   * expand the schema when selected.
   */
  collapsedSchemaNodeIds?: Set<string>;
}

interface SearchResult {
  node: SearchableNode;
  snippet: string;
}

interface BodySearchRequest {
  query: string;
  nodes: SearchableNode[];
  search: SearchSqlBodies;
}

type BodySearchResult = { request: BodySearchRequest } & (
  | { status: 'ready'; hits: SearchResult[] }
  | { status: 'error'; message: string }
);

interface ResultRowProps {
  result: SearchResult;
  term: string;
  onResultClick: (nodeId: string, searchTerm: string) => void;
  /** When true, renders at reduced opacity with a ⊘ out-of-scope indicator. */
  dimmed?: boolean;
  /** When true, indicates the result is filter-visible but collapsed into a schema cluster. */
  clustered?: boolean;
}

const TYPE_LABELS: Partial<Record<ObjectType, string>> = {
  procedure: 'Procedures',
  view: 'Views',
  function: 'Functions',
  table: 'Tables',
  external: 'External Tables',
};

/**
 * How this panel shapes the shared body search (the engine's `scanBodyMatches`, also behind
 * `lineage_search_ddl`): one row per object, a line windowed to the panel's width, and at most 100
 * rows. These are display choices of this panel, never defaults of the engine.
 */
const BODY_ROW_SHAPE: BodyScanShape = { firstPerObject: true, lineCap: 50, limit: 100 };

/** Groups search results by display label, preserving insertion order. */
function groupByType(items: SearchResult[]): Map<string, SearchResult[]> {
  const map = new Map<string, SearchResult[]>();
  for (const r of items) {
    const label = TYPE_LABELS[r.node.type] ?? r.node.type;
    const arr = map.get(label) ?? [];
    arr.push(r);
    map.set(label, arr);
  }
  return map;
}

/** Wraps every case-insensitive occurrence of `term` in `snippet` with a `<mark>` element. */
function highlightSnippet(snippet: string, term: string): React.ReactNode[] {
  if (!term) return [snippet];
  const parts: React.ReactNode[] = [];
  const lower = snippet.toLowerCase();
  const termLower = term.toLowerCase();
  let lastIdx = 0;
  let idx = lower.indexOf(termLower);
  let key = 0;
  while (idx >= 0) {
    if (idx > lastIdx) parts.push(snippet.slice(lastIdx, idx));
    parts.push(<mark key={key++}>{snippet.slice(idx, idx + term.length)}</mark>);
    lastIdx = idx + term.length;
    idx = lower.indexOf(termLower, lastIdx);
  }
  if (lastIdx < snippet.length) parts.push(snippet.slice(lastIdx));
  return parts;
}

/**
 * Single Detail Search result row. `clustered`: in filter scope but collapsed into a schema
 * cluster. `dimmed`: outside the active graph filter.
 */
function ResultRow({ result, term, onResultClick, dimmed = false, clustered = false }: ResultRowProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      className="ln-detail-search-result"
      style={dimmed ? { opacity: 0.5 } : undefined}
      onClick={() => onResultClick(result.node.id, term)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onResultClick(result.node.id, term);
        }
      }}
    >
      <div className="text-xs font-medium" style={{ color: 'var(--ln-fg)' }}>
        {dimmed && (
          <span
            className="text-[10px] ln-text-dim select-none mr-1"
            title="Not in Current Filter"
          >
            {'⊘'}
          </span>
        )}
        {clustered && (
          <span
            className="text-[10px] ln-text-link select-none mr-1"
            title="In Schema Cluster"
          >
            {'⊞'}
          </span>
        )}
        {highlightText(`[${result.node.schema}].${result.node.name}`, term)}
      </div>
      <div className="ln-detail-search-snippet">
        {highlightSnippet(result.snippet, term)}
      </div>
    </div>
  );
}

/** Type-labelled groups of result rows; `clustered` and `dimmed` pass through to each row. */
function ResultGroups({ groups, term, onResultClick, dimmed = false, clustered = false }: {
  groups: Map<string, SearchResult[]>;
  term: string;
  onResultClick: (nodeId: string, searchTerm: string) => void;
  dimmed?: boolean;
  clustered?: boolean;
}) {
  return (
    <>
      {[...groups.entries()].map(([label, items]) => (
        <div key={label} className="mb-2">
          <div
            className="text-[10px] font-semibold uppercase tracking-wide py-1.5 mb-1"
            style={{ color: 'var(--ln-fg-muted)', borderBottom: '1px solid var(--ln-border-light)', opacity: dimmed ? 0.5 : undefined }}
          >
            {label} ({items.length})
          </div>
          {items.map(r => (
            <ResultRow key={r.node.id} result={r} term={term} onResultClick={onResultClick} dimmed={dimmed} clustered={clustered} />
          ))}
        </div>
      ))}
    </>
  );
}

/**
 * Sidebar for full-text search across object definitions and column metadata: stored procedure /
 * view body scripts and column names. With `visibleNodeIds`, results outside the active filter
 * render dimmed under a "Not in Current Filter" separator, as in Quick Jump. `useDeferredValue`
 * keeps the UI responsive during heavy searches.
 */
export const DetailSearchSidebar = memo(function DetailSearchSidebar({
  onClose,
  allNodes,
  onResultClick,
  visibleNodeIds,
  collapsedSchemaNodeIds,
  searchSqlBodies,
}: DetailSearchSidebarProps) {
  const { webLog } = useWebviewDiagnostics();
  const [input, setInput] = useState('');
  const deferredInput = useDeferredValue(input);
  const term = (searchSqlBodies ? input : deferredInput).trim();
  const request = useMemo<BodySearchRequest | null>(() => (
    searchSqlBodies && term.length >= 2
      ? { query: term, nodes: allNodes, search: searchSqlBodies }
      : null
  ), [searchSqlBodies, term, allNodes]);
  const [hostResult, setHostResult] = useState<BodySearchResult | null>(null);
  const currentResult = hostResult?.request === request ? hostResult : null;
  const pending = request !== null && currentResult === null;
  const showEmpty = !pending && currentResult?.status !== 'error';

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function run(pendingRequest: BodySearchRequest) {
      try {
        const matches = await pendingRequest.search(pendingRequest.query, signal);
        if (signal.aborted) return;
        const nodesById = new Map(pendingRequest.nodes.map(node => [node.id, node]));
        const dropped: string[] = [];
        const hits = matches.flatMap(({ nodeId, snippet }) => {
          const node = nodesById.get(nodeId);
          if (!node) dropped.push(nodeId);
          return node ? [{ node, snippet }] : [];
        });
        if (dropped.length > 0) webLog('Detail', 'debug', `Search dropped ${dropped.length} hit(s) not in the model: ${dropped.join(', ')}`);
        setHostResult({ request: pendingRequest, status: 'ready', hits });
      } catch (error) {
        if (!signal.aborted) {
          setHostResult({ request: pendingRequest, status: 'error', message: errorMessage(error) });
        }
      }
    }

    void run(request);
    return () => controller.abort();
  }, [request, webLog]);

  const columnResults = useMemo(() => searchColumns(allNodes, term), [allNodes, term]);
  const results = useMemo<SearchResult[]>(() => {
    if (searchSqlBodies) {
      const hits = currentResult?.status === 'ready' ? currentResult.hits : [];
      return mergeBodyAndColumnHits(hits, columnResults);
    }
    const literal = term.length >= 2 ? compileSearchRegex(escapeRegexLiteral(term)) : null;
    const bodyResults = literal?.ok
      ? scanBodyMatches(allNodes, literal.regex, SCRIPT_TYPES, BODY_ROW_SHAPE).matches : [];
    return mergeBodyAndColumnHits(bodyResults, columnResults);
  }, [term, allNodes, searchSqlBodies, currentResult, columnResults]);

  const { visible, clustered, other: outOfScope } = useMemo(
    () => visibleNodeIds
      ? partitionByVisibility(results, r => r.node.id, visibleNodeIds, collapsedSchemaNodeIds)
      : { visible: results, clustered: [] as SearchResult[], other: [] as SearchResult[] },
    [results, visibleNodeIds, collapsedSchemaNodeIds],
  );

  const groupedVisible  = useMemo(() => groupByType(visible),    [visible]);
  const groupedClustered = useMemo(() => groupByType(clustered), [clustered]);
  const groupedOutScope = useMemo(() => groupByType(outOfScope), [outOfScope]);

  return (
    <SidePanel title="Detail Search" onClose={onClose}>
      <div className="px-3 py-2">
        <input
          type="text"
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder="Search SQL bodies..."
          autoFocus
          className="w-full h-7 px-2 text-xs rounded-sm ln-input"
        />
      </div>

      {pending && (
        <div role="status" className="px-3 py-2 text-xs ln-text-muted">Searching SQL bodies…</div>
      )}
      {currentResult?.status === 'error' && (
        <div role="alert" className="px-3 py-2 text-xs ln-status-error">
          SQL body search failed. {currentResult.message}
        </div>
      )}
      {term.length >= 2 && (results.length > 0 || showEmpty) && (
        <>
          {results.length === 0 ? (
            <div className="px-3 py-4 text-xs text-center" style={{ color: 'var(--ln-fg-muted)' }}>
              No results found. Ensure a graph is loaded.
            </div>
          ) : (
            <>
              <div className="px-3 pb-1">
                {visible.length > 0 && (clustered.length > 0 || outOfScope.length > 0) && (
                  <div className="px-2 py-1 text-[10px] uppercase tracking-wide ln-text-muted">
                    Visible
                  </div>
                )}
                <ResultGroups groups={groupedVisible} term={term} onResultClick={onResultClick} />

                {clustered.length > 0 && (
                  <>
                    <div
                      className="px-2 py-1 text-[10px] uppercase tracking-wide border-t ln-text-muted ln-border"
                      style={{ marginTop: groupedVisible.size > 0 ? '4px' : undefined }}
                    >
                      In Schema Cluster {'⊞'}
                    </div>
                    <ResultGroups groups={groupedClustered} term={term} onResultClick={onResultClick} clustered />
                  </>
                )}

                {outOfScope.length > 0 && (
                  <>
                    <div
                      className="px-2 py-1 text-[10px] uppercase tracking-wide border-t ln-text-muted ln-border"
                      style={{ marginTop: (groupedVisible.size > 0 || groupedClustered.size > 0) ? '4px' : undefined }}
                    >
                      Not in Current Filter {'⊘'}
                    </div>
                    <ResultGroups groups={groupedOutScope} term={term} onResultClick={onResultClick} dimmed />
                  </>
                )}
              </div>

              <div
                className="px-3 py-2 text-[11px] border-t"
                style={{ color: 'var(--ln-fg-muted)', borderColor: 'var(--ln-border-light)' }}
              >
                {results.length} result{results.length !== 1 ? 's' : ''}
              </div>
            </>
          )}
        </>
      )}
    </SidePanel>
  );
});
