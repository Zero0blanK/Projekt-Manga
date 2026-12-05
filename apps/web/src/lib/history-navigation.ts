import type { HistoryEntry } from '@projekt-manga/api-client';
import { isContentKind, type ContentKind } from '@projekt-manga/types';
import { KIND_META, toContentKind } from '@/lib/content-kinds';

type HistoryLocation = Pick<
  HistoryEntry,
  | 'manga_id'
  | 'in_library'
  | 'manga_slug'
  | 'source_manga_id'
  | 'source'
  | 'chapter_id'
  | 'source_chapter_key'
  | 'chapter_number'
  | 'last_page_read'
> & {
  kind?: unknown;
};

/**
 * Resolves the content kind of a history entry from its explicit `kind` field, falling back
 * to a caller-supplied kind (e.g. from the library or installed sources) and finally manga.
 */
export function historyEntryKind(
  entry: { kind?: unknown; source?: string; manga_id?: string },
  fallbackKind?: ContentKind,
): ContentKind {
  if (isContentKind(entry.kind)) return entry.kind;
  if (fallbackKind) return fallbackKind;
  return toContentKind(entry.kind);
}

export function historyTitleHref(entry: HistoryLocation, fallbackKind?: ContentKind): string {
  if (entry.manga_id && entry.in_library !== false) {
    return KIND_META[historyEntryKind(entry, fallbackKind)].detailHref(entry.manga_id);
  }
  const kind = historyEntryKind(entry, fallbackKind);
  return KIND_META[kind].previewHref(entry.source, entry.source_manga_id || entry.manga_slug);
}

export function historyResumeHref(entry: HistoryLocation, fallbackKind?: ContentKind): string {
  const kind = historyEntryKind(entry, fallbackKind);
  return KIND_META[kind].historyResumeHref(entry);
}
