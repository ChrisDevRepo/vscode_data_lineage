/**
 * Lifecycle holder for hold-and-amend AI repair drafts. Domain-neutral: the tool or domain
 * dispatchers decide which fields are preserved. A held draft clears only on success or turn
 * reset, never on a failed retry.
 */
export class RepairDraftStore<TFull, TAuthorization = undefined> {
  private draft: TFull | null = null;
  private authorization: TAuthorization | null = null;
  private owedFlag = false;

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

  /** Whether the domain owes something on the accepted call; kept until {@link clear}. */
  public get owed(): boolean {
    return this.owedFlag;
  }

  /** Records the obligation of {@link owed}. */
  public markOwed(): void {
    this.owedFlag = true;
  }

  /** Clears the held draft and the obligation on success or turn reset. */
  public clear(): void {
    this.draft = null;
    this.authorization = null;
    this.owedFlag = false;
  }

  /**
   * Overlays keyed patch entries on held entries in place; a new key appends. Unnamed held entries
   * are kept as authored.
   *
   * @param keyOf - Identity of an entry; the caller owns any key normalization.
   */
  public static mergeByKey<T extends object>(
    held: readonly T[],
    patch: ReadonlyArray<Partial<T>>,
    keyOf: (entry: Partial<T>) => string,
  ): T[] {
    const byKey = new Map(held.map(entry => [keyOf(entry), entry]));
    for (const entry of patch) {
      const key = keyOf(entry);
      byKey.set(key, { ...byKey.get(key), ...entry } as T);
    }
    return [...byKey.values()];
  }
}
