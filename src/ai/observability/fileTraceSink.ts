/** The Node file system as a {@link TraceSink}: one owner-only NDJSON file per session. */
import { open, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { markGitIgnored } from '../../utils/gitIgnoredDir';
import type { TraceSink } from './aiTraceWriter';

/** Opens `<root>/lm-trace/trace-<time>.ndjson` with mode 0600, git-ignored. */
export const fileTraceSink: TraceSink = {
  async open(root) {
    const directory = join(root, 'lm-trace');
    await mkdir(directory, { recursive: true });
    await markGitIgnored(directory);
    const iso = new Date().toISOString().replace(/[:.]/g, '-');
    const path = join(directory, `trace-${iso}.ndjson`);
    const handle = await open(path, 'a', 0o600);
    try {
      await handle.chmod(0o600);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return {
      path,
      async append(line) {
        await handle.appendFile(line, { encoding: 'utf8' });
        await handle.sync();
      },
      close: () => handle.close(),
    };
  },
};
