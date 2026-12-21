/** Read and rewrite a list setting as the user's settings.json holds it, one rewrite at a time. */

import * as vscode from 'vscode';

/** A copy of the raw list value of `section.key`; empty when the setting holds no array. */
export function readRawList(section: string, key: string): unknown[] {
  const raw = vscode.workspace.getConfiguration(section).get<unknown>(key);
  return Array.isArray(raw) ? [...raw] : [];
}

/** The `id` of a raw list entry, whatever else it holds; `undefined` for a non-object entry. */
export function rawId(entry: unknown): unknown {
  return entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
}

/** Tail of the rewrites per setting; each read-modify-write starts after the last one settles. */
const rewriteTails = new Map<string, Promise<unknown>>();

/**
 * Rewrites `section.key` in user (global) settings, one rewrite at a time per setting. The setting
 * is application-scoped, so a workspace cannot hold or override it. `change` reads the list only
 * after earlier rewrites land, so concurrent saves keep each other's entries; a failed rewrite
 * rejects only its own caller.
 */
export function withRawListWrite<T>(
  section: string,
  key: string,
  change: (entries: unknown[], write: (entries: unknown[]) => Thenable<void>) => Promise<T>,
): Promise<T> {
  const run = () => change(readRawList(section, key), (entries) =>
    vscode.workspace.getConfiguration(section).update(key, entries, vscode.ConfigurationTarget.Global));
  const name = `${section}.${key}`;
  const result = (rewriteTails.get(name) ?? Promise.resolve()).then(run, run);
  rewriteTails.set(name, result.catch(() => undefined));
  return result;
}

/** Applies a synchronous list transformation and writes it through the per-setting queue. */
export function rewriteRawList(section: string, key: string, change: (entries: unknown[]) => unknown[]): Promise<void> {
  return withRawListWrite(section, key, async (entries, write) => write(change(entries)));
}
