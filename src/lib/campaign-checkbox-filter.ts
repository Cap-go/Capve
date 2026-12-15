/** Shared helpers for Campaigns list checkbox filters (brand, traffic source). */

/** Storage key for one account. Falls back to the base key when accountId is missing. */
export function accountScopedStorageKey(baseKey: string, accountId: string | null | undefined): string {
  const id = accountId?.trim();
  return id ? `${baseKey}:${id}` : baseKey;
}

/**
 * Empty array means All (no filter). Unknown / non-string values are dropped.
 */
export function idListFromStorage(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
  } catch {
    return [];
  }
}

export function idListFilterPayload(selected: string[]): string {
  return JSON.stringify(selected);
}

/**
 * Keep the none-sentinel and ids that exist for this account. Drops deleted / other-account ids
 * so the filter button never shows a raw id and the list does not hide every campaign.
 */
export function sanitizeIdListFilter(
  selected: string[],
  knownIds: Iterable<string>,
  noneSentinel: string,
): string[] {
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds);
  return selected.filter((id) => id === noneSentinel || known.has(id));
}

/** True when the entity matches the active id-list filter (empty = All). */
export function matchesIdListFilter(
  entityId: string | null | undefined,
  selected: string[],
  noneSentinel: string,
): boolean {
  if (selected.length === 0) return true;
  if (!entityId) return selected.includes(noneSentinel);
  return selected.includes(entityId);
}

/** Button label: allLabel, single option name, or "N plural". */
export function idListFilterLabel(
  selected: string[],
  options: ReadonlyArray<{ id: string; name: string }>,
  noneSentinel: string,
  labels: { all: string; none: string; plural: string },
): string {
  if (selected.length === 0) return labels.all;
  const names = selected.map((id) =>
    id === noneSentinel ? labels.none : options.find((option) => option.id === id)?.name ?? id,
  );
  if (names.length === 1) return names[0]!;
  return `${names.length} ${labels.plural}`;
}
