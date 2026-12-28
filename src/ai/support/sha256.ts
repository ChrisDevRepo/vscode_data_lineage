import { createHash } from 'node:crypto';

/** SHA-256 of UTF-8 text, as lowercase hex for persisted fingerprints. */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
