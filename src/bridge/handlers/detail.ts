import { Logger } from '../../utils/log';
import { requireCapability, type HandlerPorts, type HandlerState, type DetailPanel } from '../host';
import { dispatch, type MessageHandlers } from '../dispatch';
import { DEFAULT_CONFIG, type LineageNode } from '../../engine/types';
import type { DbSession } from '../../engine/db/dbSession';
import { sameDatabaseEndpoint } from '../../engine/db/connectionSettings';
import { profileTable } from '../../engine/profilingEngine';
import { projectObject } from '../../engine/shared/objectDetail';
import { quoteIdentifier } from '../../utils/sql';
import { errorMessage } from '../../utils/errorMessage';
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
  state: HandlerState,
  ports: HandlerPorts,
  forward: Forwarded,
): Pick<MessageHandlers<UiToHostMsg>, DetailMessage> {
  const { host, channel } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');

  async function getDetailConfig() {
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
  async function showNode(panel: DetailPanel, node: LineageNode | undefined, findQuery: string | undefined) {
    if (node) {
      panel.setTitle(`Detail: ${node.name}`);
      void panel.post({
        type: 'detail-update',
        node: enrichNodeForDetail(node),
        findQuery,
        config: await getDetailConfig()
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
    let session: DbSession | undefined;
    try {
      const reply = await answerTableStats(request, { model, columnStore }, async (target, limits) => {
        // Taken after the setting gate: a host without the group answers `table-stats-error`.
        const db = requireCapability(ports.db, 'database access');
        if (!connectionInfo) throw new Error('The loaded database has no connection information.');
        session = await db.connect(connectionInfo);
        if (!session) throw CONNECT_CANCELLED;
        if (!sameDatabaseEndpoint(connectionInfo, session.connectionInfo)) {
          throw new Error('The connection does not match the database that supplied the displayed graph.');
        }
        return profileTable(session, target, limits, channel);
      }, {
        settings: () => host.getConfiguration(),
        settingName: ports.settingName,
        failure: (err, objectRef) => {
          if (err === CONNECT_CANCELLED) return CONNECT_CANCELLED.message;
          const { db } = ports;
          const failure = db?.failure(err, session);
          return db && failure ? db.report(failure, logger, {
            grant: `SELECT ON ${quoteIdentifier(objectRef.schema)}.${quoteIdentifier(objectRef.objectName)}`,
            queryOperation: session ? 'Table profiling' : undefined,
          }).message : undefined;
        },
        logger,
      });
      if (state.detailPanel === panel && getSession().model === model) void panel.post(reply, logger);
    } finally {
      if (session) {
        await session.dispose().catch((err: unknown) => {
          logger.warn('Disconnect failed');
          logger.debug(`Disconnect failed: ${errorMessage(err)}`);
        });
      }
    }
  }

  /** Runs one validated message of the detail panel. */
  async function handleDetailMessage(m: DetailToHostMsg, initialFindQuery: string | undefined) {
    const panel = state.detailPanel;
    if (m.type === 'detail-ready') {
      if (state.lastDetailNode && panel) {
        void panel.post({
          type: 'detail-update',
          node: enrichNodeForDetail(state.lastDetailNode),
          findQuery: m.findQuery || initialFindQuery,
          config: await getDetailConfig()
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
      await forward.error(m);
    } else if (m.type === 'show-warning') {
      await forward['show-warning'](m);
    }
  }

  return {
    'show-detail': async (msg) => {
      bridgeLogger.debug(`Node detail opened — ${msg.node?.id || '(no node)'}`);
      state.lastDetailNode = msg.node ?? null;

      if (!state.detailPanel) {
        const panel = requireCapability(ports.detail, 'a detail panel').open(
          msg.node ? `Detail: ${msg.node.name}` : 'Detail',
          (raw) => dispatch(
            DetailToHostMsgSchema, 'detail-panel', raw, bridgeLogger,
            (m) => handleDetailMessage(m, msg.findQuery),
            (err) => bridgeLogger.error('Detail panel handler threw unexpectedly', err),
          ),
          () => {
            state.detailPanel = undefined;
            host.postMessage({ type: 'detail-closed' });
          },
        );
        state.detailPanel = panel;
      } else {
        state.detailPanel.reveal();
        await showNode(state.detailPanel, msg.node, msg.findQuery);
      }
    },
    'update-detail': async (msg) => {
      state.lastDetailNode = msg.node ?? null;
      if (state.detailPanel) await showNode(state.detailPanel, msg.node, msg.findQuery);
    },
  };
}
