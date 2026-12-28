import { Logger } from '../../utils/log';
import { requireCapability, type HandlerState, type DetailPanel, type PortsFor } from '../host';
import { dispatch, type MessageHandlers } from '../dispatch';
import { DEFAULT_CONFIG, type LineageNode } from '../../engine/types';
import { disposeSession, type DbSession } from '../../engine/db/dbSession';
import { sameDatabaseEndpoint } from '../../engine/db/connectionSettings';
import { profileTable } from '../../engine/profilingEngine';
import { projectObject } from '../../engine/shared/objectDetail';
import { quoteIdentifier } from '../../utils/sql';
import { answerTableStats, type TableStatsRequest } from '../tableStats';
import {
  DetailToHostMsgSchema,
  type DetailToHostMsg,
  type UiToHostMsg,
} from '../../engine/shared/bridgeContract';

type DetailMessage = 'show-detail' | 'update-detail';

/** The messages the detail panel hands back to the main panel's handlers. */
type Forwarded = Pick<MessageHandlers<UiToHostMsg>, 'log' | 'error' | 'show-warning'>;

/** A connect the user cancelled; the reply carries its text and no error line. */
const CONNECT_CANCELLED = new Error('Connection cancelled.');

/**
 * The handlers of the detail panel: showing a node, and the panel's own messages.
 *
 * @param forward - The main panel's log, error and warning handlers; the detail panel's frames of
 *   those types run through them.
 */
export function createDetailHandlers(
  state: Pick<HandlerState, 'detailPanel' | 'lastDetailNode' | 'lastDetailFindQuery' | 'getSession'>,
  ports: PortsFor<'channel' | 'lifetime' | 'db' | 'settingName' | 'detail', 'getConfiguration' | 'postMessage'>,
  forward: Forwarded,
): Pick<MessageHandlers<UiToHostMsg>, DetailMessage> {
  const { host, channel } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  let detailAbort: AbortController | undefined;
  let statsAbort: AbortController | undefined;
  let statsRequestId = 0;

  function getDetailConfig() {
    const cfg = host.getConfiguration();
    const sess = getSession();
    return {
      isDbMode: sess.isDbSession,
      statsEnabled: cfg.get<boolean>('tableStatistics.enabled', DEFAULT_CONFIG.tableStatistics.enabled),
      excludeExternalTables: cfg.get<boolean>('tableStatistics.excludeExternalTables', DEFAULT_CONFIG.tableStatistics.excludeExternalTables),
      standardModeEnabled: cfg.get<boolean>('tableStatistics.standardModeEnabled', DEFAULT_CONFIG.tableStatistics.standardModeEnabled),
    };
  }

  function enrichNodeForDetail(node: LineageNode): LineageNode {
    const { columns, ddl } = projectObject(node, getSession().columnStore);
    return { ...node, ...(columns && { columns }), ...(ddl && { bodyScript: ddl }) };
  }

  /** Shows `node` in the open detail panel, or clears the panel when there is none. */
  function showNode(panel: DetailPanel, node: LineageNode | undefined, findQuery: string | undefined) {
    if (node) {
      panel.setTitle(`Detail: ${node.name}`);
      void panel.post({
        type: 'detail-update',
        node: enrichNodeForDetail(node),
        findQuery,
        config: getDetailConfig()
      }, bridgeLogger);
    } else {
      panel.setTitle('Detail');
      void panel.post({ type: 'detail-clear' }, bridgeLogger);
    }
  }

  /** Answers one request on a fresh connection of the built-in host, which it closes afterwards. */
  async function handleTableStatsRequest(panel: DetailPanel, request: TableStatsRequest): Promise<void> {
    const logger = Logger.create(channel, 'Stats');
    const { model, columnStore, modelConnectionInfo: connectionInfo } = getSession();
    statsAbort?.abort();
    const reqAbort = new AbortController();
    statsAbort = reqAbort;
    const reqId = ++statsRequestId;
    const signals = [reqAbort.signal, detailAbort?.signal, ports.lifetime].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    let session: DbSession | undefined;
    try {
      const reply = await answerTableStats(request, { model, columnStore }, async (target, limits) => {
        // Taken after the setting gate: a host without the group answers `table-stats-error`.
        const db = requireCapability(ports.db, 'database access');
        if (!connectionInfo) throw new Error('The loaded database has no connection information.');
        session = await db.connect(connectionInfo, signal);
        if (!session || signal?.aborted) throw CONNECT_CANCELLED;
        if (!sameDatabaseEndpoint(connectionInfo, session.connectionInfo)) {
          throw new Error('The connection does not match the database that supplied the displayed graph.');
        }
        return profileTable(session, target, limits, channel, signal);
      }, {
        settings: () => host.getConfiguration(),
        settingName: ports.settingName,
        failure: (err, objectRef) => {
          if (err === CONNECT_CANCELLED) return CONNECT_CANCELLED.message;
          if (signal?.aborted && err === signal.reason) return 'Table profiling was cancelled.';
          return ports.db?.report?.(err, session, logger, {
            grant: `SELECT ON ${quoteIdentifier(objectRef.schema)}.${quoteIdentifier(objectRef.objectName)}`,
            queryOperation: session ? 'Table profiling' : undefined,
          })?.message;
        },
        logger,
      });
      if (reqId === statsRequestId && state.detailPanel === panel && getSession().model === model) void panel.post(reply, logger);
    } finally {
      if (statsAbort === reqAbort) statsAbort = undefined;
      await disposeSession(session, logger);
    }
  }

  async function handleDetailMessage(m: DetailToHostMsg) {
    const panel = state.detailPanel;
    if (m.type === 'detail-ready') {
      if (state.lastDetailNode && panel) {
        void panel.post({
          type: 'detail-update',
          node: enrichNodeForDetail(state.lastDetailNode),
          findQuery: m.findQuery || state.lastDetailFindQuery,
          config: getDetailConfig()
        }, bridgeLogger);
      } else if (panel) {
        void panel.post({ type: 'detail-clear' }, bridgeLogger);
      }
    } else if (m.type === 'table-stats-request') {
      if (panel && !getSession().isDbSession) {
        void panel.post({ type: 'table-stats-error', objectRef: { schema: m.schema, objectName: m.objectName }, message: 'Table statistics need a database project.' }, bridgeLogger);
      } else if (panel) {
        await handleTableStatsRequest(panel, m);
      }
    } else if (m.type === 'close-detail') {
      panel?.dispose();
    } else if (m.type === 'log') {
      forward.log(m);
    } else if (m.type === 'error') {
      await forward.error({ ...m, context: { ...m.context, surface: 'detail-panel' } });
    } else if (m.type === 'show-warning') {
      await forward['show-warning'](m);
    }
  }

  return {
    'show-detail': (msg) => {
      const detail = requireCapability(ports.detail, 'a detail panel');
      bridgeLogger.debug(`Node detail opened — ${msg.node?.id || '(no node)'}`);
      state.lastDetailNode = msg.node ?? null;
      state.lastDetailFindQuery = msg.findQuery;

      if (!state.detailPanel) {
        const abort = new AbortController();
        detailAbort = abort;
        const panel = detail.open(
          msg.node ? `Detail: ${msg.node.name}` : 'Detail',
          (raw) => dispatch(
            DetailToHostMsgSchema, 'detail-panel', raw, bridgeLogger,
            (m) => handleDetailMessage(m),
            (err) => bridgeLogger.error('Detail panel handler threw unexpectedly', err),
          ),
          () => {
            statsAbort?.abort();
            statsAbort = undefined;
            abort.abort();
            if (detailAbort === abort) detailAbort = undefined;
            state.detailPanel = undefined;
            state.lastDetailFindQuery = undefined;
            host.postMessage({ type: 'detail-closed' });
          },
        );
        state.detailPanel = panel;
      } else {
        state.detailPanel.reveal();
        showNode(state.detailPanel, msg.node, msg.findQuery);
      }
    },
    'update-detail': (msg) => {
      requireCapability(ports.detail, 'a detail panel');
      state.lastDetailNode = msg.node ?? null;
      state.lastDetailFindQuery = msg.findQuery;
      if (state.detailPanel) showNode(state.detailPanel, msg.node, msg.findQuery);
    },
  };
}
