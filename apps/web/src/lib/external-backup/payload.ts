import type { TrackerName } from '@projekt-manga/api-client';
import type { PreviewBackupBody } from '@projekt-manga/schemas';
import type { ExternalBackup, ExternalChapter, ExternalManga } from './decode';
import { mapStatus, mapTracking } from './mapping';
import type { FoundTitle } from './search';
import { UNMATCHED_SOURCE_PREFIX } from './stored-names';

/** What `keyFromUrl` made of one backup source's URLs (see `resolveExternalKeys`). */
export interface SourceKeys {
  /** False when the source has no `keyFromUrl`: chapter state is then matched by number. */
  supported: boolean;
  manga: Map<string, string | null>;
  chapters: Map<string, string | null>;
}

export interface ExternalImportOptions {
  /** Backup source id → installed source id, or null when it has none. */
  sources: ReadonlyMap<string, string | null>;
  keys: ReadonlyMap<string, SourceKeys>;
  /** Titles from sources with no installed match: left out, or added to the library
   * without chapters so `/manga/[id]/migrate` can move them later. */
  unmatched: 'skip' | 'import';
  /** Backup manga index → the installed source a title search found it in (see
   * `findTitlesInSources`), for titles whose own source has no match. */
  found?: ReadonlyMap<number, FoundTitle>;
}

/** Read state for a title whose source cannot name its chapters from the backup's URLs. It is
 * applied by chapter number once the title's chapter list has been synced. */
export interface ChapterNumberState {
  source: string;
  slug: string;
  read: number[];
  /** Chapter number → last page read, for unfinished chapters. */
  lastPage: Array<[number, number]>;
}

export interface ExternalImportExtras {
  categories: Array<{ name: string; titles: Array<{ source: string; slug: string }> }>;
  trackers: Array<{ source: string; slug: string; tracker: TrackerName; tracker_media_id: string }>;
  chapterNumbers: ChapterNumberState[];
}

export interface ExternalImportStats {
  libraryTitles: number;
  /** Non-library titles present in the backup (`favorite: false`, e.g. history-only). */
  nonLibraryTitles: number;
  matchedTitles: number;
  /** Titles with no matched source that a title search found in another source. */
  foundBySearch: number;
  unmatchedImported: number;
  unmatchedSkipped: number;
  /** Titles whose slug was guessed from the URL because the source has no `keyFromUrl`. */
  guessedSlugs: number;
  /** Total chapters (read and unread) imported across library titles. */
  totalChapters: number;
  chaptersWithState: number;
  chaptersByNumber: number;
  history: number;
  categories: number;
  trackerLinks: number;
  /** Tracker rows for a tracker this app does not support. */
  skippedTrackers: number;
}

export type ExternalRestorePayload = Omit<PreviewBackupBody, 'mode' | 'expectedUserId'>;

export interface ExternalImport {
  payload: ExternalRestorePayload;
  extras: ExternalImportExtras;
  stats: ExternalImportStats;
}

type RestoreManga = ExternalRestorePayload['manga'][number];
type RestoreChapter = RestoreManga['chapters'][number];
type RestoreHistory = ExternalRestorePayload['history'][number];

/** Shown for titles with no cover; not an http(s) URL, so it is never fetched. */
const NO_COVER = 'none';

const iso = (ms: number) => {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** For sources without `keyFromUrl`: most sources' title URLs end in their id or slug. */
export function guessSlug(url: string): string | null {
  const path = url.split(/[?#]/)[0];
  const segments = path.split('/').filter(Boolean);
  const last = segments[segments.length - 1];
  return last && last.length <= 512 ? decodeURIComponentSafe(last) : null;
}

function decodeURIComponentSafe(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const hasState = (chapter: ExternalChapter) =>
  chapter.read || chapter.bookmark || chapter.lastPageRead > 0;

/** A backup source's name from the backup, or its id when the backup has none. */
export function unmatchedSourceName(backup: ExternalBackup, id: string) {
  return backup.sources.find((source) => source.id === id)?.name || id;
}

/**
 * Builds the version-2 restore payload, plus what it cannot carry (categories, tracker
 * links, read state by chapter number), from a decoded external backup.
 *
 * Every chapter (both read and unread) is preserved when its source can resolve chapter
 * keys, so imported library titles immediately carry their full chapter lists and reading
 * state without skipping chapters or truncating history.
 */
export function buildExternalImport(
  backup: ExternalBackup,
  options: ExternalImportOptions,
): ExternalImport {
  const stats: ExternalImportStats = {
    libraryTitles: 0,
    nonLibraryTitles: 0,
    matchedTitles: 0,
    foundBySearch: 0,
    unmatchedImported: 0,
    unmatchedSkipped: 0,
    guessedSlugs: 0,
    totalChapters: 0,
    chaptersWithState: 0,
    chaptersByNumber: 0,
    history: 0,
    categories: 0,
    trackerLinks: 0,
    skippedTrackers: 0,
  };
  const categoryNames = new Map(backup.categories.map((category) => [category.order, category]));
  const manga = new Map<string, RestoreManga>();
  const history = new Map<string, RestoreHistory>();
  const categories = new Map<string, Array<{ source: string; slug: string }>>();
  const trackers = new Map<string, ExternalImportExtras['trackers'][number]>();
  const byNumber = new Map<string, ChapterNumberState>();

  const addTitleExtras = (title: ExternalManga, source: string, slug: string) => {
    for (const order of new Set(title.categories)) {
      const name = categoryNames.get(order)?.name.trim();
      if (!name) continue;
      const members = categories.get(name) ?? [];
      if (!members.some((m) => m.source === source && m.slug === slug))
        members.push({ source, slug });
      categories.set(name, members);
    }
    for (const row of title.tracking) {
      const link = mapTracking(row);
      if (!link) {
        stats.skippedTrackers += 1;
        continue;
      }
      trackers.set(`${source}\0${slug}\0${link.tracker}`, { source, slug, ...link });
    }
  };

  const baseEntry = (title: ExternalManga, id: string, source: string, slug: string) => ({
    id,
    source,
    slug,
    title: (title.title.trim() || slug).slice(0, 255),
    author: (title.author?.trim() || 'Unknown').slice(0, 255),
    artist: title.artist?.trim() || null,
    thumbnail_url: title.thumbnailUrl?.trim() || NO_COVER,
    description: title.description ?? '',
    genres: title.genres
      .map((genre) => genre.trim())
      .filter(Boolean)
      .join(', '),
    status: mapStatus(title.status),
    rating: null,
  });

  for (const [index, title] of backup.manga.entries()) {
    if (!title.favorite) stats.nonLibraryTitles += 1;
    const directSource = options.sources.get(title.source) ?? null;
    const directKeys = directSource ? options.keys.get(title.source) : undefined;
    const directResolvedSlug = directKeys?.supported
      ? (directKeys.manga.get(title.url) ?? null)
      : null;
    // Legacy Suwayomi sources only accept server-local integer IDs; never fabricate a broken
    // `guessSlug` string under `suwayomi-*` when `keys-from-urls` did not resolve an ID.
    const requiresLiveSuwayomiId =
      Boolean(directSource?.startsWith('suwayomi-')) && !directResolvedSlug;
    const found = !directSource || requiresLiveSuwayomiId ? options.found?.get(index) : undefined;
    const sourceId = requiresLiveSuwayomiId
      ? (found?.sourceId ?? null)
      : (directSource ?? found?.sourceId ?? null);
    if (!sourceId) {
      if (!title.favorite) continue;
      if (options.unmatched === 'skip' || !title.url) {
        stats.unmatchedSkipped += 1;
        continue;
      }
      // Kept under a source of its own: nothing can sync it, but migrate can move it.
      const source = `${UNMATCHED_SOURCE_PREFIX}${unmatchedSourceName(backup, title.source)}`;
      const slug = title.url.slice(0, 512);
      if (manga.has(`${source}\0${slug}`)) continue;
      manga.set(`${source}\0${slug}`, {
        ...baseEntry(title, `import-${index}`, source, slug),
        chapters: [],
      });
      addTitleExtras(title, source, slug);
      stats.unmatchedImported += 1;
      continue;
    }

    // A title found by search is on another site: the backup's URLs mean nothing there, so its
    // chapter state goes by number.
    const keys = found ? undefined : options.keys.get(title.source);
    let slug = found?.slug ?? keys?.manga.get(title.url) ?? null;
    if (!slug) {
      slug = guessSlug(title.url);
      if (!slug) {
        if (title.favorite) stats.unmatchedSkipped += 1;
        continue;
      }
      if (title.favorite) stats.guessedSlugs += 1;
    }
    const titleKey = `${sourceId}\0${slug}`;
    const chapterKey = (url: string) => (keys?.supported ? (keys.chapters.get(url) ?? null) : null);
    const chaptersByUrl = new Map(title.chapters.map((chapter) => [chapter.url, chapter]));

    if (title.favorite) {
      let entry = manga.get(titleKey);
      if (!entry) {
        entry = { ...baseEntry(title, `import-${index}`, sourceId, slug), chapters: [] };
        // The old site's cover may not load from here; the new source's will.
        if (found?.thumbnailUrl) entry.thumbnail_url = found.thumbnailUrl;
        manga.set(titleKey, entry);
        stats.matchedTitles += 1;
        if (found) stats.foundBySearch += 1;
      }
      const keyed = new Map<string, RestoreChapter>(
        entry.chapters.map((chapter) => [chapter.id, chapter]),
      );
      const numbered = byNumber.get(titleKey) ?? { source: sourceId, slug, read: [], lastPage: [] };
      for (const chapter of title.chapters) {
        const key = chapterKey(chapter.url);
        if (!key) {
          if (!hasState(chapter)) continue;
          // The backup uses -1 for "no number"; such a chapter cannot be matched later.
          if (chapter.chapterNumber < 0) continue;
          if (chapter.read) numbered.read.push(chapter.chapterNumber);
          else if (chapter.lastPageRead > 0)
            numbered.lastPage.push([chapter.chapterNumber, chapter.lastPageRead]);
          else continue;
          stats.chaptersByNumber += 1;
          continue;
        }
        const previous = keyed.get(key);
        keyed.set(key, {
          source_chapter_key: key,
          id: key,
          url: chapter.url,
          name: chapter.name || null,
          scanlator: chapter.scanlator,
          chapter_number: Number.isFinite(chapter.chapterNumber) ? chapter.chapterNumber : 0,
          last_page_read: Math.max(chapter.lastPageRead, previous?.last_page_read ?? 0),
          is_read: chapter.read || (previous?.is_read ?? false),
          is_bookmark: chapter.bookmark || (previous?.is_bookmark ?? false),
          release_date: iso(chapter.dateUpload) ?? previous?.release_date ?? null,
          page_count: null,
        });
      }
      entry.chapters = [...keyed.values()];
      if (numbered.read.length > 0 || numbered.lastPage.length > 0)
        byNumber.set(titleKey, numbered);
      addTitleExtras(title, sourceId, slug);
    }

    const entryId = manga.get(titleKey)?.id ?? null;
    for (const row of title.history) {
      const readAt = iso(row.lastRead);
      if (!readAt) continue;
      const chapter = chaptersByUrl.get(row.url);
      const key = chapterKey(row.url);
      // Unkeyed rows would all share one history slot per title; keep the latest.
      const historyKey = `${titleKey}\0${key ?? ''}`;
      const previous = history.get(historyKey);
      if (previous && previous.last_read >= readAt) continue;
      history.set(historyKey, {
        source: sourceId,
        manga_slug: slug,
        manga_id: entryId,
        source_chapter_key: key,
        title: (title.title.trim() || slug).slice(0, 255),
        ...(found?.thumbnailUrl || title.thumbnailUrl
          ? { thumbnail_url: found?.thumbnailUrl || title.thumbnailUrl }
          : {}),
        read_at: readAt,
        last_read: readAt,
        last_page_read: chapter?.lastPageRead ?? 0,
        is_read: chapter?.read ?? false,
        chapter_number: chapter && chapter.chapterNumber >= 0 ? chapter.chapterNumber : null,
        page_count: null,
        pages_read: 1,
      });
    }
  }

  const mangaList = [...manga.values()];
  stats.libraryTitles = mangaList.length;
  stats.totalChapters = mangaList.reduce((total, entry) => total + entry.chapters.length, 0);
  stats.chaptersWithState = mangaList.reduce(
    (total, entry) =>
      total +
      entry.chapters.filter((ch) => ch.is_read || ch.is_bookmark || ch.last_page_read > 0).length,
    0,
  );
  const historyList = [...history.values()].sort((a, b) => b.last_read.localeCompare(a.last_read));
  stats.history = historyList.length;
  stats.categories = categories.size;
  stats.trackerLinks = trackers.size;

  return {
    payload: { version: 2, manga: mangaList, library: [], history: historyList },
    extras: {
      categories: [...categories.entries()].map(([name, titles]) => ({ name, titles })),
      trackers: [...trackers.values()],
      chapterNumbers: [...byNumber.values()],
    },
    stats,
  };
}
