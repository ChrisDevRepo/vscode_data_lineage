/**
 * A webview frame is rejected before its `type` is validated, so the sender controls that text. The
 * error-level line carries issue paths and codes only; the type appears at debug.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { logRejectedFrame } from '../../../src/bridge/host';
import { Logger } from '../../../src/utils/log';

const HOSTILE = 'evil\nERROR forged line password=hunter2';

/** A logger over a channel that records each line's level and text. */
function recorder(lines: Array<{ level: string; text: string }>): Logger {
  const record = (level: string) => (text: string) => { lines.push({ level, text }); };
  return Logger.create({ info: record('info'), debug: record('debug'), warn: record('warn'), error: record('error'), show: () => undefined }, 'Bridge');
}

describe('logRejectedFrame', () => {
  const schema = z.object({ type: z.literal('ok'), count: z.number() });

  it.each(['webview', 'detail-panel'] as const)('%s: no unvalidated text reaches the error level', (surface) => {
    const result = schema.safeParse({ type: HOSTILE, count: 'x' });
    if (result.success) throw new Error('fixture must be rejected');
    const lines: Array<{ level: string; text: string }> = [];
    logRejectedFrame(recorder(lines), surface, { type: HOSTILE, count: 'x' }, result.error);

    const errors = lines.filter(l => l.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].text).not.toContain('hunter2');
    expect(errors[0].text).not.toContain('forged');
    expect(errors[0].text).toContain('issues=type:invalid_value, count:invalid_type');
    expect(lines.filter(l => l.level === 'debug')).toHaveLength(1);
  });

  it('a non-string or absent type is logged as ? and null input does not throw', () => {
    const result = schema.safeParse(null);
    if (result.success) throw new Error('fixture must be rejected');
    const lines: Array<{ level: string; text: string }> = [];
    logRejectedFrame(recorder(lines), 'webview', null, result.error);
    expect(lines[1].text).toBe('[Bridge] Rejected webview message type=?');
  });
});
