import { runInNewContext } from 'vm';

/** The result of `read`; a reader that never ends throws instead of stopping the test run. */
export function within<T>(milliseconds: number, read: () => T): T {
  return runInNewContext('read()', { read }, { timeout: milliseconds }) as T;
}
