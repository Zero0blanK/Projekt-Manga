'use client';

import type { ContentKind } from '@projekt-manga/types';
import { EMPTY_IDS, parseIdList, useProfilePreference } from '@/lib/profile-preferences';

/** Profile preference key holding the ordered source IDs included in global search for a media kind. */
export function globalSearchSourcesKey(kind: ContentKind): string {
  return `globalSearchSources:${kind}`;
}

/**
 * Selects and ranks the sources to query in global search.
 *
 * - An empty selection means "search every visible installed source" (default).
 * - A non-empty selection queries only those sources, in the user's exact rank order.
 * - If every previously saved ID has since been uninstalled or hidden, falls back to all
 *   visible sources so global search never silently becomes empty.
 */
export function selectGlobalSearchSources<T extends { id: string }>(
  visible: readonly T[],
  selectedIds: readonly string[],
): { sources: T[]; isCustom: boolean } {
  if (selectedIds.length === 0) {
    return { sources: [...visible], isCustom: false };
  }
  const byId = new Map(visible.map((source) => [source.id, source]));
  const seen = new Set<string>();
  const picked: T[] = [];
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    const match = byId.get(id);
    if (!match) continue;
    seen.add(id);
    picked.push(match);
  }
  if (picked.length === 0) {
    return { sources: [...visible], isCustom: false };
  }
  return { sources: picked, isCustom: true };
}

/** Reads and updates the ordered list of source IDs used for global search of `kind`. */
export function useGlobalSearchSources(kind: ContentKind) {
  return useProfilePreference(globalSearchSourcesKey(kind), parseIdList, EMPTY_IDS);
}
