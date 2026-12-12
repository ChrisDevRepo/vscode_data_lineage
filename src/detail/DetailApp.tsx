import { useEffect, useRef, useState } from 'react';
import { useHost } from '../contexts/HostContext';
import type { LineageNode } from '../engine/types';
import type { TableStatsState } from '../components/TableDetailPanel';
import type { StatsMode } from '../engine/profilingEngine';
import { TableDetailPanel } from '../components/TableDetailPanel';
import { MonacoSqlView } from './MonacoSqlView';
import { BRIDGE_PROTOCOL_VERSION, ExtensionToDetailMsgSchema, parseRejectionLogs, validateBridgeFrame, type DetailConfig } from '../engine/shared/bridgeContract';

/** Represents the complete state of the detail panel for a specific node. */
interface DetailState {
  /** The lineage node being inspected. */
  node: LineageNode;
  /** An optional search query used for highlighting text within DDL or column lists. */
  findQuery?: string;
  /** The current configuration for the detail view. */
  config: DetailConfig;
}

/**
 * Coordinates detail messages, DDL, columns and profiling. Enable window error reporting only
 * when this panel owns the window. An embedded panel shares its host's error handling.
 */
export function DetailApp({ captureWindowErrors = false }: { captureWindowErrors?: boolean }) {
  const host = useHost();
  useEffect(() => {
    if (!captureWindowErrors) return;
    const onError = () => host.post({ type: 'error', source: 'window-error', error: '[Detail] Uncaught error' });
    const onRejection = () => host.post({ type: 'error', source: 'unhandled-rejection', error: '[Detail] Unhandled rejection' });
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [captureWindowErrors, host]);

  const nodeRef    = useRef<DetailState['node'] | undefined>(undefined);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [statsState, setStatsState] = useState<TableStatsState>({ phase: 'idle' });
  const [detailMode, setDetailMode] = useState<'columns' | 'ddl'>('ddl');

  nodeRef.current = detail?.node;

  useEffect(() => {
    function handler(data: unknown) {
      const frame = validateBridgeFrame(ExtensionToDetailMsgSchema, data);
      if (!frame.ok) {
        if (frame.reason === 'version') {
          host.post({
            type: 'error',
            error: `[Detail] Bridge protocol mismatch on "${frame.msgType}": host sent v${String(frame.version)}, webview expects v${BRIDGE_PROTOCOL_VERSION}. Reload the window.`,
          });
        } else {
          for (const line of parseRejectionLogs('Detail', frame)) host.post(line);
        }
        return;
      }
      const msg = frame.data;

      if (msg.type === 'detail-update') {
        setStatsState(prev => nodeRef.current?.id !== msg.node?.id ? { phase: 'idle' } : prev);
        setDetail({
          node:      msg.node,
          findQuery: msg.findQuery,
          config:    msg.config,
        });
      } else if (msg.type === 'detail-clear') {
        setStatsState({ phase: 'idle' });
        setDetail(null);
      } else if (msg.type === 'table-stats-result' || msg.type === 'table-stats-error') {
        const { schema, objectName } = msg.objectRef;
        if (schema !== nodeRef.current?.schema || objectName !== nodeRef.current?.name) return;
        setStatsState(msg.type === 'table-stats-result'
          ? { phase: 'result', stats: msg.stats, mode: msg.mode }
          : { phase: 'error', message: msg.message });
      }
    }
    const unsubscribe = host.subscribe(handler);
    host.post({ type: 'detail-ready' });
    return unsubscribe;
  }, [host]);

  useEffect(() => { setDetailMode('ddl'); }, [detail?.node?.id]);

  if (!detail) {
    return (
      <div
        style={{
          padding: 20,
          color: 'var(--ln-fg)',
          fontSize: 13,
        }}
      >
        Select an object to view DDL / SQL source.
      </div>
    );
  }

  const { node, findQuery, config } = detail;
  const isTable = node.type === 'table' || node.type === 'external';
  const hasColumnsAndDdl = !!(node.columns?.length && node.bodyScript);

  function handleRequestStats(mode: StatsMode) {
    host.post({
      type: 'table-stats-request',
      schema: node.schema,
      objectName: node.name,
      mode,
      columns: node.columns ?? [],
    });
    setStatsState({ phase: 'loading', mode });
  }

  function handleClose() {
    host.post({ type: 'close-detail' });
  }

  if (isTable) {
    return (
      <TableDetailPanel
        schema={node.schema}
        objectName={node.name}
        objectType={node.type as 'table' | 'external'}
        externalType={node.externalType}
        columns={node.columns ?? []}
        fks={node.fks ?? []}
        statsState={statsState}
        onClose={handleClose}
        onRequestStats={handleRequestStats}
        isDbMode={config.isDbMode}
        statsEnabled={config.statsEnabled}
        excludeExternalTables={config.excludeExternalTables}
        standardModeEnabled={config.standardModeEnabled}
        findQuery={findQuery}
      />
    );
  }

  if (hasColumnsAndDdl) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div className="ln-detail-tab-bar">
          <button
            onClick={() => setDetailMode('ddl')}
            className={`ln-detail-tab-button${detailMode === 'ddl' ? ' active' : ''}`}
          >DDL</button>
          <button
            onClick={() => setDetailMode('columns')}
            className={`ln-detail-tab-button${detailMode === 'columns' ? ' active' : ''}`}
          >Columns</button>
        </div>
        <div style={{ flex: 1, overflow: 'hidden' }}>
          {detailMode === 'columns' ? (
            <TableDetailPanel
              schema={node.schema}
              objectName={node.name}
              objectType={node.type as 'view' | 'function'}
              columns={node.columns ?? []}
              fks={[]}
              statsState={{ phase: 'idle' }}
              onClose={handleClose}
              onRequestStats={() => {}}
              isDbMode={false}
              statsEnabled={false}
              excludeExternalTables={false}
              standardModeEnabled={false}
                    findQuery={findQuery}
              compactColumns
            />
          ) : (
            <MonacoSqlView node={node} findQuery={findQuery} />
          )}
        </div>
      </div>
    );
  }

  return <MonacoSqlView node={node} findQuery={findQuery} />;
}
