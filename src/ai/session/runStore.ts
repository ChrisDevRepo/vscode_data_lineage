/**
 * Persisted AI-run checkpoints keyed by the bookmark that presented them. A bookmark saved from an
 * AI-authored view records the run that produced it, so a later turn can answer "what did this view
 * come from" without replaying the exploration. One record per saved view, and the view owns its
 * lifetime: `delete-view` and `delete-project` (`src/bridge/handlers/projects.ts`) clear their
 * records; a new route that removes a saved view must clear its record too.
 */
import { sha256 } from '../support/sha256';
import { z } from 'zod';
import { LegacyRunSnapshotSchema, NavigationSnapshotSchema } from '../sm/navigationSnapshotSchema';
import type { SmState } from '../sm/navigationSnapshotSchema';
import { sanitizeForLog, trunc, type Logger } from '../../utils/log';
import type { FilterProfile } from '../../engine/shared/bridgeContract';
import type { KeyValueStore } from '../../ports';
import type { PresentationArtifact } from './types';

/** Committed report section header persisted with an AI run: label and linked node ids, no body. */
interface StoredAiRunSection {
  readonly label: string;
  readonly node_ids: readonly string[];
}

interface StoredAiRunMetadata {
  /** Identifier of the run that authored the presented view. */
  readonly runId: string;
  /** ISO timestamp of the save that produced this record. */
  readonly savedAt: string;
  /** Resolved origin node id of the run, or `null` when the run recorded none. */
  readonly origin: string | null;
  /** DDL content hashes of the scope nodes at save time, keyed by node id. */
  readonly ddlHashes: Readonly<Record<string, string>>;
  /** Committed report section labels and linked node ids (no bodies), absent on older records. */
  readonly sections?: readonly StoredAiRunSection[];
}

type CurrentStoredAiRun = StoredAiRunMetadata & { readonly schemaVersion: 2; readonly snapshot: SmState };

/** One presented AI run loaded for bookmark recall. */
export type StoredAiRun = CurrentStoredAiRun | (StoredAiRunMetadata & {
  readonly schemaVersion: 1;
  readonly snapshot: z.output<typeof LegacyRunSnapshotSchema>;
});

/** Resolves the stored run for one saved bookmark id, or `undefined` when none was persisted. */
export type StoredRunReader = (bookmarkId: string) => StoredAiRun | undefined;

/** Global-state key prefix under which one {@link StoredAiRun} is persisted per bookmark. */
const AI_RUN_KEY_PREFIX = 'dataLineageViz.aiRun.';

/** Builds the global-state key holding the {@link StoredAiRun} for one bookmark. @internal */
export function aiRunStorageKey(bookmarkId: string): string {
  return `${AI_RUN_KEY_PREFIX}${bookmarkId}`;
}

/** Stored hash for a scope node whose DDL was unavailable at save time; never counts as stale. */
export const UNKNOWN_DDL_HASH = 'unknown';

const StoredAiRunSectionSchema = z.object({
  label: z.string(),
  node_ids: z.array(z.string()),
}).strict();

/** Keep recall available when origin or staleness metadata is unreadable. */
const StoredAiRunMetadataSchema = z.object({
  runId: z.string().min(1),
  savedAt: z.string(),
  origin: z.string().nullable().catch(null),
  ddlHashes: z.record(z.string(), z.string()).catch(() => ({})),
  sections: z.array(StoredAiRunSectionSchema).optional(),
}).passthrough();

const StoredAiRunSchema = z.discriminatedUnion('schemaVersion', [
  StoredAiRunMetadataSchema.extend({ schemaVersion: z.literal(1), snapshot: LegacyRunSnapshotSchema }),
  StoredAiRunMetadataSchema.extend({ schemaVersion: z.literal(2), snapshot: NavigationSnapshotSchema }),
]);

/**
 * Reads the versioned run record filed under one bookmark key for recall.
 *
 * @param log - Optional logger; a rejected record is reported once at debug.
 * @returns The stored run, or `undefined` when none is persisted or the record fails validation.
 */
export function readStoredRun(
  store: Pick<KeyValueStore, 'get'>,
  bookmarkId: string,
  log?: Pick<Logger, 'debug'>,
): StoredAiRun | undefined {
  const record = store.get(aiRunStorageKey(bookmarkId));
  if (record === undefined || record === null) return undefined;
  const parsed = StoredAiRunSchema.safeParse(record);
  if (parsed.success) return parsed.data;
  const paths = Array.from(new Set(parsed.error.issues.map(issue => issue.path.join('.') || '(root)')));
  log?.debug(`[RunStore] discarded unreadable run record bookmark=${sanitizeForLog(bookmarkId)} paths=${trunc(paths, 3)}`);
  return undefined;
}

/** Hashes an object's DDL for staleness checks: sha256 hex, or {@link UNKNOWN_DDL_HASH} if none. */
export function hashDdl(ddl: string | undefined): string {
  return typeof ddl === 'string' && ddl.length > 0
    ? sha256(ddl)
    : UNKNOWN_DDL_HASH;
}

function toStoredRun(
  runId: string,
  checkpoint: SmState,
  ddlHashes: Record<string, string>,
  sections: PresentationArtifact['sections'],
): CurrentStoredAiRun {
  return {
    schemaVersion: 2,
    runId,
    savedAt: new Date().toISOString(),
    origin: checkpoint.engineInternals?.initSnapshot?.origin ?? null,
    ddlHashes,
    snapshot: checkpoint,
    ...(sections ? { sections } : {}),
  };
}

/**
 * Builds the run record for a bookmark saved from an AI-authored view.
 *
 * @param artifact - The session's last committed presentation, or `null` when none exists.
 * @param getDdl - Resolver for an object's current DDL text.
 * @returns The record to persist, or `null` when the profile does not belong to a captured run.
 */
export function buildStoredRun(
  profile: FilterProfile,
  artifact: PresentationArtifact | null,
  getDdl: (id: string) => string | undefined,
): CurrentStoredAiRun | null {
  if (profile.source !== 'ai') return null;
  const runId = profile.aiMetadata?.runId;
  if (typeof runId !== 'string' || !artifact || runId !== artifact.runId) return null;
  const checkpoint = artifact.checkpoint;
  if (!checkpoint) return null;
  const scopeNodeIds = checkpoint.scopeNodeIds ?? profile.filter.allowlistNodeIds ?? [];
  const ddlHashes: Record<string, string> = Object.fromEntries(scopeNodeIds.map(id => [id, hashDdl(getDdl(id))]));
  return toStoredRun(runId, checkpoint, ddlHashes, artifact.sections);
}

/**
 * Wraps the session's presented run as an unsaved record for recall: a completed run on screen has
 * the same checkpoint a bookmark save would persist. The DDL cannot have moved within the session,
 * so no hashes are recorded and no object reads as stale. `undefined` when the presentation carries
 * no run or checkpoint.
 */
export function buildLiveRun(artifact: PresentationArtifact | null): CurrentStoredAiRun | undefined {
  const checkpoint = artifact?.checkpoint;
  if (!artifact?.runId || !checkpoint) return undefined;
  return toStoredRun(artifact.runId, checkpoint, {}, artifact.sections);
}

/**
 * Persists one run record under its bookmark key. Never skipped or truncated for size: a bookmark
 * carries its whole run or none, the exploration node cap already bounds a record, and the
 * SQLite-backed store makes a multi-megabyte value an ordinary write.
 */
export async function writeStoredRun(
  store: Pick<KeyValueStore, 'update'>,
  bookmarkId: string,
  run: CurrentStoredAiRun,
): Promise<void> {
  await store.update(aiRunStorageKey(bookmarkId), run);
}

/** Clears the run record filed under one bookmark key. */
export async function clearStoredRun(
  store: Pick<KeyValueStore, 'update'>,
  bookmarkId: string,
): Promise<void> {
  await store.update(aiRunStorageKey(bookmarkId), undefined);
}
