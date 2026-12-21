import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AiTraceWriter, type TraceChannel, type TraceSink } from '../../../src/ai/observability/aiTraceWriter';
import { fileTraceSink } from '../../../src/ai/observability/fileTraceSink';

/** The writer serializes onto whatever sink the host supplies; only the file sink touches disk. */
function memorySink() {
  const lines: string[] = [];
  const channel: TraceChannel = { path: 'memory://trace', append: async (line) => void lines.push(line), close: vi.fn(async () => undefined) };
  const open = vi.fn(async (_root: string) => channel);
  const sink: TraceSink = { open };
  return { sink, lines, channel, open };
}

const gate = { type: 'gate', requestId: 'r', runFingerprint: 'f', seq: 1, phase: 'p', elapsedMs: 1 } as const;

describe('AiTraceWriter on a host sink', () => {
  it('opens the sink once under the root and writes the open stamp then each record', async () => {
    const { sink, lines, open } = memorySink();
    const writer = new AiTraceWriter(sink);
    expect(writer.isEnabled()).toBe(false);
    await expect(writer.enable('/root', { origin: 'headless-harness' })).resolves.toBe('memory://trace');
    await writer.enable('/root');
    await writer.write(gate);
    expect(open).toHaveBeenCalledExactlyOnceWith('/root');
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { type: 'trace-open', origin: 'headless-harness', verbose: false },
      { type: 'gate', requestId: 'r' },
    ]);
  });

  it('writes nothing before enable and closes the channel once', async () => {
    const { sink, lines, channel } = memorySink();
    const writer = new AiTraceWriter(sink);
    await writer.write(gate);
    await writer.enable('/root');
    await writer.close();
    await writer.close();
    expect(lines).toHaveLength(1);
    expect(channel.close).toHaveBeenCalledOnce();
  });

  it('reports an append failure to the host handler, the first one flagged', async () => {
    const failing: TraceSink = { open: async () => ({ path: 'p', append: async (line) => { if (!line.includes('trace-open')) throw new Error('disk'); }, close: async () => undefined }) };
    const onFailure = vi.fn();
    const writer = new AiTraceWriter(failing, onFailure);
    await writer.enable('/root');
    await expect(writer.write(gate)).rejects.toThrow('disk');
    await expect(writer.write(gate)).rejects.toThrow('disk');
    expect(onFailure.mock.calls.map(([, first]) => first)).toEqual([true, false]);
  });
});

describe('fileTraceSink', () => {
  it('writes an owner-only NDJSON file under lm-trace in a git-ignored folder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trace-sink-'));
    try {
      const writer = new AiTraceWriter(fileTraceSink);
      const path = await writer.enable(root);
      await writer.write(gate);
      await writer.close();
      expect(path.startsWith(join(root, 'lm-trace', 'trace-'))).toBe(true);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).type)).toEqual(['trace-open', 'gate']);
      expect(await readFile(join(root, 'lm-trace', '.gitignore'), 'utf8')).toBe('*\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
