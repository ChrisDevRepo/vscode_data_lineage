import { type Logger, LOG_TRUNC_LIST, trunc } from '../utils/log';
import { SCRIPT_TYPES, type DatabaseModel } from '../engine/types';
import { populateColumnStore } from '../engine/columnStore';
import { buildBareGraph } from '../ai/support/graphUtils';
import type { AiSession } from '../ai/session/session';
import type { ModelBinding } from '../ports';

/**
 * Installs a model as the session's current one: repopulates the column store, rebuilds the graph
 * and ends the previous model's analysis and chat memory. Imports no Node module, so a browser host
 * can call it directly.
 */
export function bindModelToSession(session: AiSession, model: DatabaseModel, binding: ModelBinding, parseLogger?: Logger): void {
  session.columnStore.clear();
  session.resetExploration(); // a new model invalidates the analysis
  session.clearDiscoveryTranscript(); // and prior-turn chat memory
  populateColumnStore(model, session.columnStore);
  session.model = model;
  session.graph = buildBareGraph(model);
  session.isDbSession = binding.isDb;
  session.modelConnectionInfo = binding.isDb ? binding.connectionInfo : undefined;
  session.currentProjectId = binding.projectId ?? null;
  session.projectName = null;
  session.uiState = null;
  session.renderState = null;
  session.graphMode = 'full';
  session.renderLimitHit = 0;
  session.filter = null;
  session.sourceLabel = binding.sourceLabel;
  recordParseStats(model, session, parseLogger);
}

/**
 * Removes the session's model and what {@link bindModelToSession} set with it, for a host that
 * closes its view.
 */
export function unbindModel(session: AiSession): void {
  session.columnStore.clear();
  session.resetExploration();
  session.clearDiscoveryTranscript();
  session.model = null;
  session.graph = null;
  session.isDbSession = false;
  session.modelConnectionInfo = undefined;
  session.currentProjectId = null;
  session.projectName = null;
  session.uiState = null;
  session.renderState = null;
  session.graphMode = 'full';
  session.renderLimitHit = 0;
  session.filter = null;
  session.sourceLabel = 'N/A';
  session.parseStats = null;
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
  const scriptedCount = model.nodes.filter(node => node.bodyScript && SCRIPT_TYPES.has(node.type)).length;
  logger.info(`Phase 2 Result: Construction Complete — ${model.nodes.length} objects, ${model.edges.length} edges, ${model.schemas.length} schemas`);
  logger.info(`Phase 2 Result: Parsing Complete — ${scriptedCount} objects scripted, ${stats.parsedRefs} refs found, ${stats.resolvedEdges} refs resolved`);
  if (stats.droppedRefs.length > 0) {
    logger.info(`Phase 2 Result: Dropped — ${stats.droppedRefs.length} refs not in the loaded model`);
  }

  if (stats.unreadableDefinitions?.length) {
    logger.warn(`Definition not readable — ${stats.unreadableDefinitions.length} object(s) with incomplete lineage`);
    logger.debug(`Definitions not readable: ${stats.unreadableDefinitions.join(', ')}`);
  }

  for (const [label, names] of Object.entries(stats.unsupported ?? {})) {
    if (!names.length) continue;
    const text = `${label} not fully supported — loaded with the references the parser captures`;
    logger.warn(`${text}: ${names.length} module(s), named in the debug log`);
    logger.debug(`${text}: ${trunc(names, LOG_TRUNC_LIST)}`);
  }

  if (scriptedCount === 0) {
    logger.debug('No scripted objects with readable definitions found for parsing.');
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
