/**
 * Lazily creates a process-global singleton. Held on `globalThis`, not a module local, so it
 * survives module duplication across bundles (webpack chunk, test harness, extension host).
 * Reserve it for genuinely process-wide state.
 *
 * @param key - Unique, namespaced key; a collision silently shares state.
 * @param create - Factory invoked once, the first time the key is requested.
 */
export function getGlobalSingleton<T>(key: string, create: () => T): T {
  const store = globalThis as typeof globalThis & Record<string, T | undefined>;
  return (store[key] ??= create());
}
