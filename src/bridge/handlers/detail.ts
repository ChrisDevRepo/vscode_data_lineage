import { Logger } from '../../utils/log';
import type { HandlerPorts, HandlerState, DetailPanel } from '../host';
import { dispatch, type MessageHandlers } from '../dispatch';
import { DEFAULT_CONFIG, type LineageNode } from '../../engine/types';
import { redactSecrets } from '../../utils/redact';
import { sqlErrorNumber } from '../../engine/db/dbSession';
import { profileTable } from '../../engine/profilingEngine';
import { projectObject } from '../../engine/shared/objectDetail';
import { quoteIdentifier } from '../../utils/sql';
import { readDeclaredNumericSetting } from '../../configCore';
import {
  DetailPanelToExtensionMsgSchema,
  type DetailPanelToExtensionMsg,
  type MainPanelToExtensionMsg,
} from '../../engine/shared/bridgeContract';

type DetailMessage = 'show-detail' | 'update-detail';

/** The messages the detail panel hands back to the main panel's handlers. */
type Forwarded = Pick<MessageHandlers<MainPanelToExtensionMsg>, 'log' | 'error' | 'show-warning'>;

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
): Pick<MessageHandlers<MainPanelToExtensionMsg>, DetailMessage> {
  const { host, channel, db } = ports;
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

  async function handleTableStatsRequestHost(
    panel: DetailPanel,
    { schema, objectName, mode, columns }: Extract<DetailPanelToExtensionMsg, { type: 'table-stats-request' }>,
  ): Promise<void> {
    const model = getSession().model;
    const logger = Logger.create(channel, 'Stats');
    const objectRef = { schema, objectName };
    const cfg = host.getConfiguration();
    const defaults = DEFAULT_CONFIG.tableStatistics;
    const objectType = model?.nodes.find(n => n.schema === schema && n.name === objectName)?.type;
    const isExternalTable = objectType === 'external';
    const refusedBy = !cfg.get('tableStatistics.enabled', defaults.enabled) ? 'enabled'
      : mode === 'standard' && !cfg.get('tableStatistics.standardModeEnabled', defaults.standardModeEnabled) ? 'standardModeEnabled'
      : isExternalTable && cfg.get('tableStatistics.excludeExternalTables', defaults.excludeExternalTables) ? 'excludeExternalTables'
      : undefined;
    if (refusedBy) {
      logger.info(`Profiling refused by tableStatistics.${refusedBy} — request rejected`);
      logger.debug(`Rejected profiling target: ${schema}.${objectName}`);
      void panel.post({
        type: 'table-stats-error',
        objectRef,
        message: `Table profiling is disabled by dataLineageViz.tableStatistics.${refusedBy}.`,
      }, logger);
      return;
    }
    const num = (key: 'sampleThreshold' | 'sampleSize' | 'maxColumns' | 'queryTimeout') =>
      readDeclaredNumericSetting(cfg, `tableStatistics.${key}`, defaults[key]);
    const limits = {
      sampleThreshold: num('sampleThreshold'),
      sampleSize: num('sampleSize'),
      useApproxDistinct: cfg.get('tableStatistics.useApproxDistinct', defaults.useApproxDistinct),
      maxColumns: num('maxColumns'),
      queryTimeout: num('queryTimeout'),
    };
    const t0 = Date.now();

    logger.debug(`Profiling started (mode=${mode}, columns=${columns.length})`);
    logger.debug(`Profiling target: ${schema}.${objectName}`);
    let session: Awaited<ReturnType<typeof db.connect>>;
    try {
      session = await db.connect(state.lastConnectionInfo);
      if (!session) {
        void panel.post({ type: 'table-stats-error', objectRef, message: 'Connection cancelled.' }, logger);
        return;
      }
      const stats = await profileTable(
        session,
        { schema, objectName, objectType, columns, mode },
        limits,
        channel,
      );
      if (!stats) {
        logger.info('No profileable columns — nothing to query');
        void panel.post({
          type: 'table-stats-error',
          objectRef,
          message: `No profileable columns in ${schema}.${objectName} — the column types are not supported by statistics, or dataLineageViz.tableStatistics.maxColumns excludes them all.`,
        }, logger);
        return;
      }
      const sampling = !stats.sampled ? '' : stats.sampleLimit !== undefined
        ? ` (sample limit ${stats.sampleLimit})` : ` (sampled ${stats.samplePercent}%)`;
      logger.info(`Table statistics ready — rows=${stats.rowCount}${sampling} (${((Date.now() - t0) / 1000).toFixed(2)}s)`);
      void panel.post({ type: 'table-stats-result', objectRef, stats, mode }, logger);
    } catch (err) {
      const failure = db.failure(err, session);
      if (failure) {
        const reported = db.report(failure, logger, {
          grant: `SELECT ON ${quoteIdentifier(schema)}.${quoteIdentifier(objectName)}`,
          queryOperation: session ? 'Table profiling' : undefined,
        });
        void panel.post({ type: 'table-stats-error', objectRef, message: reported.message }, logger);
        return;
      }
      const number = sqlErrorNumber(err);
      if (number !== undefined) {
        logger.error('Table profiling failed', { code: 'SQL', number });
        void panel.post({ type: 'table-stats-error', objectRef, message: `Table profiling failed (SQL error ${number}).` }, logger);
        return;
      }
      logger.error('Profiling failed', { code: err instanceof Error ? err.name : typeof err });
      logger.debug(`Profiling failed — ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
      void panel.post({ type: 'table-stats-error', objectRef, message: redactSecrets(err instanceof Error ? err.message : String(err)) }, logger);
    } finally {
      if (session) {
        await session.dispose().catch((err: unknown) =>
          logger.warn(`Disconnect failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }

  /** Runs one validated message of the detail panel. */
  async function handleDetailMessage(m: DetailPanelToExtensionMsg, initialFindQuery: string | undefined) {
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
        await handleTableStatsRequestHost(panel, m);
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
        const panel = ports.openDetail(
          msg.node ? `Detail: ${msg.node.name}` : 'Detail',
          (raw) => dispatch(
            DetailPanelToExtensionMsgSchema, 'detail-panel', raw, bridgeLogger,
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
