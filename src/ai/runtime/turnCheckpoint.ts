import { INTERRUPT, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { SerializedFilterStateSchema } from '../../engine/shared/bridgeContract';
import { ClassificationSchema } from '../session/classification';
import { InitSnapshotSchema, NavigationCheckpointSchema } from '../sm/navigationSnapshotSchema';
import type { ScopeSummary } from '../sm/smTypes';
import { PendingGateSchema } from '../session/sessionPhase';
import type { AiSession } from '../session/session';

const id = z.string().min(1);
const count = z.int().nonnegative();
const strings = z.array(z.string());
const filters = {
  excludeTypes: strings, excludeSchemas: strings, excludeNodeIds: strings, scopeNotes: strings,
  // Earlier versions saved this removed start field; read and ignored.
  passNodeIds: strings.optional(),
};
const [bb, ct] = InitSnapshotSchema.options;
const totals = { hops: count, scope: count };
const leaf = z.strictObject({ ...totals, nodeNames: strings, omitted: count });
const exclusion = z.strictObject({
  count, byType: z.record(z.string(), z.array(z.strictObject({ schema: z.string(), name: z.string() }))),
});
const summary = z.strictObject({
  origin: id, scopeCount: count, hopCount: count, identifierCaseSensitive: z.boolean().optional(),
  originLabel: z.string().optional(), missionBrief: z.string().optional(), depth: count.nullable(),
  depthIntent: bb.shape.depthIntent, direction: bb.shape.direction, analysisMode: z.enum(['bb', 'ct']),
  columnAspectActive: z.boolean(), targetColumns: strings.optional(), estimatedDdlChars: count,
  bySchema: z.record(z.string(), z.strictObject({ ...totals, byType: z.record(z.string(), leaf) })),
  ambiguousObjectNames: z.record(z.string(), strings).optional(),
  activeFilters: z.strictObject({ schemas: strings, types: strings, nodeIds: strings, passNodeIds: strings.optional() }),
  selectedSchemas: strings.optional(), nodeIds: strings.optional(),
  exclusions: z.strictObject({
    rules: z.array(exclusion.extend({ pattern: z.string() })), named: exclusion,
  }).optional(),
  scopeNotes: strings, classification: ClassificationSchema.optional(),
}) satisfies z.ZodType<ScopeSummary>;
const proposal = z.strictObject({
  revision: z.int().positive(), classification: ClassificationSchema,
  init: z.discriminatedUnion('analysisMode', [
    bb.extend({ ...filters, targetColumns: z.undefined().optional() }), ct.extend(filters),
  ]),
  activeFilter: SerializedFilterStateSchema.nullable(), discoverySummary: z.string().optional(),
  summary,
});
const common = {
  binding: id, id, round: count, explorationCounter: count,
  transcript: z.array(z.tuple([
    z.strictObject({ role: z.literal('user'), content: z.string() }),
    z.strictObject({ role: z.literal('assistant'), content: z.string() }),
  ])),
  evidence: z.array(z.strictObject({ toolName: id, result: z.union([z.looseObject({}), z.array(z.unknown())]) })),
  notices: z.array(z.tuple([z.string(), z.string()])),
};
/** Detached progress excludes discovery history and the authority to resume a paused graph. */
export const CommittedHopSchema = z.object({
  binding: id, id, kind: z.literal('hop'), engine: NavigationCheckpointSchema,
  classification: ClassificationSchema, runId: id,
});

/** Replace protected progress only while the same turn is authorized and the revision is newer. */
export type SaveCommittedHop = (
  progress: Readonly<{ completed: number; checkpoint: z.infer<typeof CommittedHopSchema> }>,
  signal?: AbortSignal,
) => Promise<void>;

const handoff = z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('gate'), proposal, ctOrigin: id.optional() }),
  z.strictObject({ ...common, ...CommittedHopSchema.shape }),
]) satisfies z.ZodType<ReturnType<AiSession['turnCheckpoint']>>;
const versions = z.record(z.string(), z.union([z.number(), z.string()]));
const pausedTuple = z.object({
  config: z.object({ configurable: z.object({
    thread_id: id, checkpoint_ns: z.literal(''), checkpoint_id: id,
  }) }),
  checkpoint: z.object({
    v: z.literal(4), id, ts: z.iso.datetime(), channel_versions: versions,
    versions_seen: z.record(z.string(), versions),
    channel_values: z.looseObject({ handoff }),
  }),
  metadata: z.looseObject({
    source: z.literal('loop'), step: count, parents: z.record(z.string(), id),
  }),
  pendingWrites: z.array(z.tuple([id, id, z.unknown()])),
});
const envelope = z.object({ version: z.literal(1), tuple: pausedTuple });
const hopPause = z.object({ completed: count });

function readPause(value: unknown, threadId: string) {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw new Error('Invalid turn checkpoint.');
  const { tuple } = parsed.data;
  const { configurable } = tuple.config;
  const interrupts = tuple.pendingWrites.filter(([, channel]) => channel === INTERRUPT);
  const payload = tuple.checkpoint.channel_values.handoff.kind === 'gate' ? PendingGateSchema : hopPause;
  if (configurable.thread_id !== threadId || configurable.checkpoint_id !== tuple.checkpoint.id
    || interrupts.length !== 1 || !z.tuple([z.object({ value: payload })]).safeParse(interrupts[0][2]).success) {
    throw new Error('Invalid turn interrupt.');
  }
  return tuple;
}

/**
 * Export only the latest root pause. The host must protect these sensitive bytes at rest.
 * @public Host API (docs/DEVELOPER_GUIDE.md); the repo's own callers are tests.
 */
export async function exportPausedCheckpoint(
  saver: MemorySaver, threadId: string, checkpointId: string,
): Promise<Uint8Array> {
  const latest = await saver.getTuple({ configurable: { thread_id: threadId } });
  const tuple = readPause({ version: 1, tuple: latest }, threadId);
  if (tuple.checkpoint.id !== checkpointId) throw new Error('Stale turn checkpoint.');
  const [type, bytes] = await saver.serde.dumpsTyped({ version: 1, tuple });
  if (type !== 'json') throw new Error('Unsupported turn checkpoint format.');
  return bytes;
}

/**
 * Restores a trusted host's authenticated export. Authenticate first: the native serializer revives
 * message classes. The host still authorizes and claims the revision on resume.
 * @public Host API (docs/DEVELOPER_GUIDE.md); the repo's own callers are tests.
 */
export async function importPausedCheckpoint(
  bytes: Uint8Array, threadId: string,
): Promise<{ checkpointer: MemorySaver; checkpointId: string }> {
  const checkpointer = new MemorySaver();
  const { checkpoint, metadata, pendingWrites } = readPause(
    await checkpointer.serde.loadsTyped('json', bytes), threadId,
  );
  const config = await checkpointer.put({ configurable: { thread_id: threadId } }, checkpoint, metadata);
  // A task's write indices restart at zero on each putWrites call.
  const tasks = new Map<string, [string, unknown][]>();
  for (const [task, channel, value] of pendingWrites) {
    const writes = tasks.get(task) ?? [];
    writes.push([channel, value]);
    tasks.set(task, writes);
  }
  for (const [task, writes] of tasks) await checkpointer.putWrites(config, writes, task);
  return { checkpointer, checkpointId: checkpoint.id };
}
