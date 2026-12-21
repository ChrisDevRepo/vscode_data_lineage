/** File-backed output channel for ignored headless diagnostic artifacts. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogChannel } from '../../src/utils/log';

/** Appends timestamped messages to the run log using the core logging port. */
export function createHeadlessLogger(name: string, logFilePath: string): LogChannel {
  mkdirSync(dirname(logFilePath), { recursive: true });
  const write = (level: string, message: string): void => {
    appendFileSync(logFilePath, `${new Date().toISOString()} ${level.padEnd(5)} [${name}] ${message}\n`, 'utf8');
  };
  return {
    debug: (message) => write('debug', message),
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  };
}
