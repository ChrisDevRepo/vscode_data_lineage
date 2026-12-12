import { INTERRUPT, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { PendingGateSchema } from '../session/sessionPhase';

const id = z.string().min(1);
const versions = z.record(z.string(), z.union([z.number(), z.string()]));
const pausedTuple = z.object({
  config: z.object({ configurable: z.object({
    thread_id: id, checkpoint_ns: z.literal(''), checkpoint_id: id,
  }) }),
  checkpoint: z.object({
    v: z.literal(4), id, ts: z.iso.datetime(), channel_versions: versions,
    versions_seen: z.record(z.string(), versions),
    channel_values: z.looseObject({
      handoff: z.looseObject({ kind: z.enum(['gate', 'hop']), binding: id }),
    }),
  }),
  metadata: z.looseObject({
    source: z.literal('loop'), step: z.int().nonnegative(), parents: z.record(z.string(), id),
  }),
  pendingWrites: z.array(z.tuple([id, id, z.unknown()])),
});
const envelope = z.object({ version: z.literal(1), tuple: pausedTuple });
const hopPause = z.object({ completed: z.int().nonnegative() });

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

/** Export only the latest root pause. The host must protect these sensitive bytes at rest. */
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
 * Restore a trusted host's authenticated export. Authenticate before calling because the native
 * serializer revives message classes. The host still authorizes and claims the revision on resume.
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
