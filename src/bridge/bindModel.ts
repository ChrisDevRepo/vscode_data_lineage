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
export function bindModelToSession(session: AiSession, model: DatabaseModel, binding: ModelBinding): void {
  session.columnStore.clear();
  session.clearDiscoveryTranscript(); // a new model invalidates prior-turn chat memory
  populateColumnStore(model, session.columnStore);
  session.model = model;
  session.graph = buildBareGraph(model);
  session.isDbSession = binding.isDb;
  session.modelConnectionInfo = binding.isDb ? binding.connectionInfo : undefined;
  session.currentProjectId = binding.projectId ?? null;
  session.sourceLabel = binding.sourceLabel;
}
