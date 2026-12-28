/**
 * Splits items by graph visibility: absent from `visibleIds` is `other`, in `collapsedIds` is
 * `clustered` (filter-visible but collapsed into a schema cluster), everything else is `visible`.
 */
export function partitionByVisibility<T>(
  items: readonly T[],
  getId: (item: T) => string,
  visibleIds: ReadonlySet<string>,
  collapsedIds?: ReadonlySet<string>,
): { visible: T[]; clustered: T[]; other: T[] } {
  const visible: T[] = [];
  const clustered: T[] = [];
  const other: T[] = [];
  for (const item of items) {
    const id = getId(item);
    if (!visibleIds.has(id)) other.push(item);
    else if (collapsedIds?.has(id)) clustered.push(item);
    else visible.push(item);
  }
  return { visible, clustered, other };
}
