import { getSourceMangaDetails, addManga } from '@projekt-manga/api-client';
import type { ContentKind, Mangas, MangaDetails } from '@projekt-manga/types';
import { actions, getAppState, getSetting, SHELF_OPTIONS, type ShelfStatus } from '@/lib/app-store';
import { categoriesForKind } from '@/lib/category-names';
import { visibleShelvesForKind } from '@/lib/category-preferences';
import { kindOf } from '@/lib/content-kinds';
import { libraryActions } from '@/lib/library-store';

/** Settings > Library > Default shelf: Reading unless another shelf was chosen. A stored
 * "none" (from before that option was removed) also means Reading. */
function defaultShelf(): ShelfStatus {
  const value = String(getSetting('defaultShelf', 'reading'));
  return SHELF_OPTIONS.some((o) => o.value === value) ? (value as ShelfStatus) : 'reading';
}

/** Files a newly added title into the user's configured default shelf (when visible),
 * falling back to the first visible shelf or first custom category for its kind. */
export async function fileAddedTitle(mangaId: string, kind: ContentKind): Promise<void> {
  const state = getAppState();
  const visible = visibleShelvesForKind(kind, state.settings);
  const configured = defaultShelf();
  const targetShelf = visible.some((s) => s.value === configured) ? configured : visible[0]?.value;
  if (targetShelf) {
    await libraryActions.setShelf(mangaId, targetShelf);
    return;
  }
  const firstCategory = categoriesForKind(state, kind)[0];
  if (firstCategory) {
    actions.setCategoryMember(firstCategory, mangaId, true, kind);
  }
}

/** Fetches full details for a source catalog item and adds it to the library, returning
 * the new library manga's id (for navigating to its detail page). Pass `known` when the
 * caller already holds the details (the preview page) to skip a redundant scrape. */
export async function addSourceMangaToLibrary(
  sourceId: string,
  item: Mangas,
  known?: MangaDetails,
  /** false creates the row without adding it to the library — used so a preview can
   * download or track chapters (both need a manga_id) without the title showing up as
   * a library entry. */
  inLibrary = true,
): Promise<string> {
  const details = known ?? (await getSourceMangaDetails(sourceId, item.id));
  const created = await addManga({
    in_library: inLibrary,
    source: sourceId,
    title: details.title.trim().slice(0, 1000),
    slug: details.slug,
    author: (details.author ?? []).join(', ') || 'Unknown',
    thumbnail_url: details.thumbnail_url ?? '',
    artist: (details.artist ?? []).join(', ') || undefined,
    description: details.description ?? '',
    genres: details.genres.join(', '),
    status: details.status || 'UNKNOWN',
    chapters: details.chapters,
  });

  // Filing is a library concept, so it only applies to a real library add — not to the
  // shadow rows a preview download/read creates.
  if (inLibrary) {
    // Best-effort: the title is already in the library, so a failed filing shouldn't
    // surface as "couldn't add".
    await fileAddedTitle(created.id, kindOf(created)).catch(() => {});
  }

  return created.id;
}
