import { hash } from 'fast-sha256';

const utf8 = new TextEncoder();

/** Synchronous digest for the same checkpoint and schema keys as the Node runtime. */
export function sha256(value: string): string {
  return Array.from(hash(utf8.encode(value)), byte => byte.toString(16).padStart(2, '0')).join('');
}
