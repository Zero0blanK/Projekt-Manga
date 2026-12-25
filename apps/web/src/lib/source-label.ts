import { sourceNameOfUnmatched } from '@/lib/external-backup/stored-names';

const ANIYOMI_NUMERIC_ID = /^aniyomi--?\d+$/i;
const SUWAYOMI_NUMERIC_ID = /^suwayomi--?\d+$/i;

/** True for numeric engine source IDs (`aniyomi-2081771513481539599`, `suwayomi-12345`) that are unreadable on their own. */
export function isOpaqueSourceId(sourceId: string): boolean {
  return ANIYOMI_NUMERIC_ID.test(sourceId) || SUWAYOMI_NUMERIC_ID.test(sourceId);
}

/**
 * Resolves a human-readable display label for a source ID, avoiding opaque numeric engine IDs
 * when an Aniyomi or Mihon/Suwayomi extension is not installed or while sources are still loading.
 */
export function formatSourceLabel(
  sourceId: string,
  sources?: ReadonlyArray<{ id: string; name?: string | null }>,
  options?: { loading?: boolean; backupSuffix?: boolean },
): string {
  const matched = sources?.find((source) => source.id === sourceId)?.name?.trim();
  if (matched) return matched;

  const unmatched = sourceNameOfUnmatched(sourceId);
  if (unmatched !== null) {
    return options?.backupSuffix ? `${unmatched} (from a Tachiyomi/Mihon backup)` : unmatched;
  }

  if (ANIYOMI_NUMERIC_ID.test(sourceId)) {
    return options?.loading ? 'Aniyomi source' : 'Aniyomi (not installed)';
  }
  if (SUWAYOMI_NUMERIC_ID.test(sourceId)) {
    return options?.loading ? 'Mihon source' : 'Mihon (not installed)';
  }

  return sourceId;
}
