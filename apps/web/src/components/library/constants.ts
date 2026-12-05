import { CONTENT_KIND_VALUES, type ContentKind } from '@projekt-manga/types';
import type { ShelfStatus } from '@/lib/app-store';
import { KIND_META } from '@/lib/content-kinds';
import type { Manga } from '@/lib/manga-data';

const DEFAULT_KIND: ContentKind = CONTENT_KIND_VALUES[0];

const SHELF_ORDER: readonly ShelfStatus[] = ['reading', 'completed', 'on-hold', 'plan', 'dropped'];

export type LibraryFilterOption = { label: string; value: 'all' | ShelfStatus };

export function filtersForKind(kind: ContentKind = DEFAULT_KIND): LibraryFilterOption[] {
  const labels = KIND_META[kind].shelfLabels;
  return [
    { label: 'All', value: 'all' },
    ...SHELF_ORDER.map((value) => ({ label: labels[value], value })),
  ];
}

export type LibrarySortValue = 'latest' | 'title' | 'rating' | 'progress' | 'lastRead';
export type LibrarySortOption = { value: LibrarySortValue; label: string };

export function sortsForKind(kind: ContentKind = DEFAULT_KIND): LibrarySortOption[] {
  const { latest, lastRead } = KIND_META[kind].sortLabels;
  return [
    { value: 'latest', label: latest },
    { value: 'title', label: 'Title' },
    { value: 'rating', label: 'Rating' },
    { value: 'progress', label: 'Progress' },
    { value: 'lastRead', label: lastRead },
  ];
}

export const filters: LibraryFilterOption[] = filtersForKind(DEFAULT_KIND);

export const sorts: readonly LibrarySortOption[] = sortsForKind(DEFAULT_KIND);

/**
 * A title's shelf, or null when it hasn't been put on one. Library membership and shelf
 * are separate: everything added shows under "All", and a shelf is an explicit extra
 * choice. Nothing is inferred, so untouched titles never appear under a shelf the user
 * didn't pick.
 */
export function shelfOf(m: Manga, shelf: Partial<Record<string, ShelfStatus>>): ShelfStatus | null {
  return shelf[m.id] ?? null;
}
