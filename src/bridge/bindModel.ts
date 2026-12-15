import { type Logger, LOG_TRUNC_LIST, trunc } from '../utils/log';
import type { DatabaseModel } from '../engine/types';
import { populateColumnStore } from '../engine/columnStore';
import { buildBareGraph } from '../ai/support/graphUtils';
import type { AiSession } from '../ai/session/session';
import type { StoredConnectionInfo } from '../engine/shared/bridgeContract';

/** What a host knows about the model it binds; the session cannot derive it from the model. */
export interface ModelBinding {
  /** True when the model came from a live database, which enables table statistics. */
  isDb: boolean;
  /** Connection used to build a database model when the host supports reconnecting to it. */
  connectionInfo?: StoredConnectionInfo;
  /** Human-readable origin of the model: a file name or server/database. */
  sourceLabel: string;
  /** Persistent id of the project the model belongs to; absent for a model outside any project. */
  projectId?: string;
}

/**
 * Installs a freshly built model as the session's current one, so every host leaves the session as
 * a bridge-driven load does: column store repopulated, graph rebuilt, prior-turn chat memory
 * cleared and the source labels set. Imports no Node module, so a browser host calls it directly.
 * Deriving the label from a path or connection stays with the host.
 */
export function bindModelToSession(session: AiSession, model: DatabaseModel, binding: ModelBinding, parseLogger?: Logger): void {
  session.columnStore.clear();
  session.clearDiscoveryTranscript(); // a new model invalidates prior-turn chat memory
  populateColumnStore(model, session.columnStore);
  session.model = model;
  session.graph = buildBareGraph(model);
  session.isDbSession = binding.isDb;
  session.modelConnectionInfo = binding.isDb ? binding.connectionInfo : undefined;
  session.currentProjectId = binding.projectId ?? null;
  session.sourceLabel = binding.sourceLabel;
  recordParseStats(model, session, parseLogger);
}

/** Logs a summary of the SQL parsing results and stores it in the session. */
function recordParseStats(model: DatabaseModel, sess: AiSession, logger?: Logger) {
  const stats = model.parseStats;
  sess.parseStats = stats ? {
    resolvedEdges: stats.resolvedEdges,
    parsedRefs: stats.parsedRefs,
    droppedRefs: stats.droppedRefs.length,
  } : null;
  if (!stats || !logger) return;
  const spCount = stats.spDetails.length;
  logger.info(`Phase 2 Result: Construction Complete — ${model.nodes.length} objects, ${model.edges.length} edges, ${model.schemas.length} schemas`);
  logger.info(`Phase 2 Result: Parsing Complete — ${spCount} objects scripted, ${stats.parsedRefs} refs found, ${stats.resolvedEdges} refs resolved`);
  if (stats.droppedRefs.length > 0) {
    logger.info(`Phase 2 Result: Dropped — ${stats.droppedRefs.length} refs unrelated (aliases/built-ins)`);
  }

  if (stats.unreadableDefinitions?.length) {
    logger.warn(`Definition not readable (encrypted or no VIEW DEFINITION permission) — ${stats.unreadableDefinitions.length} object(s) loaded without edges`);
    logger.debug(`Definitions not readable: ${stats.unreadableDefinitions.join(', ')}`);
  }

  for (const [label, names] of Object.entries(stats.unsupported ?? {})) {
    if (!names.length) continue;
    const text = `${label} not fully supported — loaded with the references the parser captures`;
    logger.warn(`${text}: ${names.length} module(s), named in the debug log`);
    logger.debug(`${text}: ${trunc(names, LOG_TRUNC_LIST)}`);
  }

  if (spCount === 0) {
    logger.debug('No scripted objects (procedures/views) with valid definitions found for parsing.');
  }

  for (const sp of stats.spDetails) {
    const inRefs = sp.inRefs?.length ? ` In:[${sp.inRefs.join(', ')}]` : '';
    const outRefs = sp.outRefs?.length ? ` Out:[${sp.outRefs.join(', ')}]` : '';
    logger.debug(`Parsed ${sp.name} — ${sp.inCount + sp.outCount} refs${inRefs}${outRefs}`);
    if (sp.unrelated && sp.unrelated.length > 0) {
      logger.debug(`  Unrelated: ${sp.unrelated.join(', ')}`);
    }
  }
}
