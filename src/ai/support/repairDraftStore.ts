/**
 * Lifecycle holder for "hold-and-amend" AI repair drafts. Deliberately domain-neutral: it does not
 * know which fields are safe to preserve or which failures are repairable (tool/domain dispatchers
 * own those policies). A held draft is cleared only on success or turn reset, never by a failed
 * retry.
 */
export class RepairDraftStore<TFull, TAuthorization = undefined> {
  private draft: TFull | null = null;
  private authorization: TAuthorization | null = null;

  /** Stores a full draft after a narrow, repairable validation failure. */
  public hold(draft: TFull, authorization?: TAuthorization): void {
    this.draft = draft;
    this.authorization = authorization ?? null;
  }

  /** Returns the held draft, or `null` when no repairable draft is active. */
  public get(): TFull | null {
    return this.draft;
  }

  /** Returns domain-owned authorization metadata associated with the held draft. */
  public getAuthorization(): TAuthorization | null {
    return this.authorization;
  }

  /** Clears the held draft on success or turn reset. */
  public clear(): void {
    this.draft = null;
    this.authorization = null;
  }

  /**
   * Merges keyed patch entries into held entries: a patch entry overlays the held entry with the
   * same key in place, a new key appends, and `{ remove: true }` drops the held entry (a key not
   * held is a no-op). Every held entry the patch does not name is kept as authored.
   *
   * @param keyOf - Identity of an entry; the caller owns any key normalization.
   */
  public static mergeByKey<T extends object>(
    held: readonly T[],
    patch: ReadonlyArray<Partial<T> & { remove?: boolean }>,
    keyOf: (entry: Partial<T>) => string,
  ): T[] {
    const byKey = new Map(held.map(entry => [keyOf(entry), entry]));
    for (const { remove, ...entry } of patch) {
      const key = keyOf(entry as Partial<T>);
      if (remove) byKey.delete(key);
      else byKey.set(key, { ...byKey.get(key), ...entry } as T);
    }
    return [...byKey.values()];
  }
}
