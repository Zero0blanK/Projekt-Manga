import { BookOpen, Clapperboard, type LucideIcon } from 'lucide-react';
import { isContentKind, type ContentKind } from '@projekt-manga/types';
import type { ShelfStatus } from '@/lib/app-store';
import { watchHref } from '@/lib/watch';

/** One unit of a title (a chapter or an episode), as much as is needed to link to it. */
export type UnitLink = {
  id: string;
  number: number;
  read?: boolean;
  /** The page a chapter was left on; 0 when not started. Episodes ignore it. */
  lastPage?: number;
};

/** Where the viewer is up to in a title. Absent `unit` means not started. */
export type ResumeAt = { unit?: number; page?: number };

/** Subset of a history row needed to build a kind-appropriate resume URL. */
export type HistoryResumeTarget = {
  manga_id?: string;
  in_library?: boolean;
  manga_slug: string;
  source_manga_id?: string;
  source: string;
  chapter_id?: string;
  source_chapter_key?: string;
  chapter_number?: number;
  last_page_read: number;
};

export type KnownStatus = 'ONGOING' | 'COMPLETED' | 'HIATUS' | 'CANCELLED';

export type KindMeta = {
  label: string;
  /** What one unit is called: "Chapter" or "Episode". */
  unit: string;
  units: string;
  /** Compact unit abbreviation: "Ch." or "Ep.". */
  unitShort: string;
  /** "Read" or "Watch". */
  verb: string;
  /** "Reading" or "Watching" — progressive form for "Continue …" and stats. */
  verbIng: string;
  /** "Read" or "Watched" — completed form for badges, filters, and history. */
  pastVerb: string;
  /** "Unread" or "Unwatched" — incomplete form for filters and counters. */
  unreadLabel: string;
  /** "Mark as read" or "Mark as watched". */
  markDoneLabel: string;
  /** "Mark as unread" or "Mark as unwatched". */
  markUndoneLabel: string;
  /** "Mark previous as read" or "Mark previous as watched". */
  markPreviousDoneLabel: string;
  /** "Mark previous as unread" or "Mark previous as unwatched". */
  markPreviousUndoneLabel: string;
  /** Short bulk-action labels ("Mark read" / "Mark watched"). */
  markDoneShort: string;
  markUndoneShort: string;
  /** Shelf status display labels for this kind. */
  shelfLabels: Record<ShelfStatus, string>;
  /** Kind-specific library sort labels. */
  sortLabels: { latest: string; lastRead: string };
  /** Whether per-chapter offline downloads are supported for this kind. */
  supportsChapterDownloads: boolean;
  /** Whether manga-specific Story/Art/Scanlation credits are shown on detail pages. */
  showMangaCredits: boolean;
  /** How partial unit progress is formatted (page count vs playback timestamp). */
  progressMode: 'pages' | 'playback';
  /** Statistics and Year-in-Review copy. */
  durationLabel: string;
  activityTitle: string;
  yearTitle: string;
  /** Who the recap is about: "Reader", "Viewer". */
  audience: string;
  /** The year story's opening line. */
  yearIntro: string;
  icon: LucideIcon;
  /** Status pill labels for this kind (e.g. Ongoing vs Airing). */
  statusLabels: Record<KnownStatus, string>;
  /** The page of a title in the library. */
  detailHref: (mangaId: string) => string;
  /** The preview route for a title from a source before it is in the library. */
  previewHref: (sourceId: string, slug: string) => string;
  /** The page that opens one unit. */
  openUnit: (mangaId: string, unit: UnitLink) => string;
  /** The page that opens the title where the viewer is up to. */
  resumeHref: (mangaId: string, at: ResumeAt) => string;
  /** The page that resumes a specific history entry of this kind. */
  historyResumeHref: (entry: HistoryResumeTarget) => string;
  /** The primary action's label on a title page. */
  resumeLabel: (at: ResumeAt) => string;
  /** The library's heading while each kind has its own library page. */
  libraryTitle: string;
  /** Where to find titles of this kind, and what to call that link. */
  discoverHref: string;
  discoverLabel: string;
  /** The library's call to action when it holds nothing of this kind yet. */
  findLabel: string;
  /** Whether the navigation already leads to this kind's Discover. When it does not, the
   * library links there itself. Goes away once Discover has one page for every kind. */
  discoverInNav: boolean;
  /** Whether the library leads with a "Continue" hero. */
  continueHero: boolean;
  /** Whether the reading goal tracker applies to this kind. */
  hasReadingGoal: boolean;
  /** Header presentation on detail/preview pages: classic open grid or cinematic banner hero. */
  detailHeroStyle: 'open' | 'cinematic';
};

const readerHref = (mangaId: string, unit: UnitLink) => {
  const page = !unit.read && unit.lastPage && unit.lastPage > 0 ? `&page=${unit.lastPage}` : '';
  return `/reader/${mangaId}?ch=${unit.number}${page}&chapterId=${encodeURIComponent(unit.id)}`;
};

const mangaPreviewHref = (sourceId: string, slug: string) =>
  `/discover/preview/${encodeURIComponent(sourceId)}/${encodeURIComponent(slug)}`;

const mangaHistoryResumeHref = (entry: HistoryResumeTarget) => {
  const page = entry.last_page_read > 0 ? `&page=${entry.last_page_read}` : '';
  if (entry.manga_id && entry.in_library !== false) {
    const chapter = entry.chapter_number;
    if (entry.chapter_id) {
      return `/reader/${encodeURIComponent(entry.manga_id)}?${chapter !== undefined ? `ch=${chapter}&` : ''}chapterId=${encodeURIComponent(entry.chapter_id)}${page}`;
    }
    return `/reader/${encodeURIComponent(entry.manga_id)}${chapter !== undefined ? `?ch=${chapter}${page}` : ''}`;
  }
  const base = `${mangaPreviewHref(entry.source, entry.source_manga_id || entry.manga_slug)}/read`;
  if (entry.source_chapter_key) {
    return `${base}?chapterId=${encodeURIComponent(entry.source_chapter_key)}${page}`;
  }
  if (entry.chapter_number !== undefined) return `${base}?ch=${entry.chapter_number}${page}`;
  return base;
};

const animePreviewRoute = (sourceId: string, slug: string) =>
  `/anime/discover/${encodeURIComponent(sourceId)}/${encodeURIComponent(slug)}`;

const animeHistoryResumeHref = (entry: HistoryResumeTarget) => {
  if (entry.manga_id) {
    if (entry.chapter_id) return watchHref(entry.manga_id, entry.chapter_id);
    if (entry.source_chapter_key) {
      return `/watch/${encodeURIComponent(entry.manga_id)}?key=${encodeURIComponent(entry.source_chapter_key)}`;
    }
    return watchHref(entry.manga_id);
  }
  return animePreviewRoute(entry.source, entry.source_manga_id || entry.manga_slug);
};

export const KIND_META = {
  manga: {
    label: 'Manga',
    unit: 'Chapter',
    units: 'Chapters',
    unitShort: 'Ch.',
    verb: 'Read',
    verbIng: 'Reading',
    pastVerb: 'Read',
    unreadLabel: 'Unread',
    markDoneLabel: 'Mark as read',
    markUndoneLabel: 'Mark as unread',
    markPreviousDoneLabel: 'Mark previous as read',
    markPreviousUndoneLabel: 'Mark previous as unread',
    markDoneShort: 'Mark read',
    markUndoneShort: 'Mark unread',
    shelfLabels: {
      reading: 'Reading',
      completed: 'Completed',
      'on-hold': 'On Hold',
      plan: 'Plan to Read',
      dropped: 'Dropped',
    },
    sortLabels: {
      latest: 'Latest Chapter',
      lastRead: 'Last Read',
    },
    supportsChapterDownloads: true,
    showMangaCredits: true,
    progressMode: 'pages',
    durationLabel: 'Read duration',
    activityTitle: 'Reading activity',
    yearTitle: 'Your year in manga',
    audience: 'Reader',
    yearIntro: 'Every chapter you turned, every late night.',
    icon: BookOpen,
    statusLabels: {
      ONGOING: 'Ongoing',
      COMPLETED: 'Completed',
      HIATUS: 'On hiatus',
      CANCELLED: 'Cancelled',
    },
    detailHref: (mangaId) => `/manga/${encodeURIComponent(mangaId)}`,
    previewHref: mangaPreviewHref,
    openUnit: readerHref,
    resumeHref: (mangaId, { unit, page }) =>
      `/reader/${mangaId}?ch=${unit ?? 1}${page ? `&page=${page}` : ''}`,
    historyResumeHref: mangaHistoryResumeHref,
    resumeLabel: ({ unit }) => (unit === undefined ? 'Start Reading' : `Continue Ch. ${unit}`),
    libraryTitle: 'Library',
    discoverHref: '/discover?kind=manga',
    discoverLabel: 'Discover',
    findLabel: 'Find manga',
    discoverInNav: true,
    continueHero: true,
    hasReadingGoal: true,
    detailHeroStyle: 'open',
  },
  anime: {
    label: 'Anime',
    unit: 'Episode',
    units: 'Episodes',
    unitShort: 'Ep.',
    verb: 'Watch',
    verbIng: 'Watching',
    pastVerb: 'Watched',
    unreadLabel: 'Unwatched',
    markDoneLabel: 'Mark as watched',
    markUndoneLabel: 'Mark as unwatched',
    markPreviousDoneLabel: 'Mark previous as watched',
    markPreviousUndoneLabel: 'Mark previous as unwatched',
    markDoneShort: 'Mark watched',
    markUndoneShort: 'Mark unwatched',
    shelfLabels: {
      reading: 'Watching',
      completed: 'Completed',
      'on-hold': 'On Hold',
      plan: 'Plan to Watch',
      dropped: 'Dropped',
    },
    sortLabels: {
      latest: 'Latest Episode',
      lastRead: 'Last Watched',
    },
    supportsChapterDownloads: true,
    showMangaCredits: false,
    progressMode: 'playback',
    durationLabel: 'Watch duration',
    activityTitle: 'Watching activity',
    yearTitle: 'Your year in anime',
    audience: 'Viewer',
    yearIntro: 'Every episode you pressed play on, every late night.',
    icon: Clapperboard,
    statusLabels: {
      ONGOING: 'Airing',
      COMPLETED: 'Finished',
      HIATUS: 'On hiatus',
      CANCELLED: 'Cancelled',
    },
    detailHref: (mangaId) => `/anime/${encodeURIComponent(mangaId)}`,
    previewHref: animePreviewRoute,
    openUnit: (mangaId, unit) => watchHref(mangaId, unit.id),
    // The watch page picks the episode the viewer is up to by itself.
    resumeHref: (mangaId) => watchHref(mangaId),
    historyResumeHref: animeHistoryResumeHref,
    resumeLabel: ({ unit }) => (unit === undefined ? 'Start Watching' : `Continue Ep. ${unit}`),
    libraryTitle: 'Anime',
    discoverHref: '/discover?kind=anime',
    discoverLabel: 'Discover anime',
    findLabel: 'Discover anime',
    discoverInNav: true,
    continueHero: true,
    hasReadingGoal: false,
    detailHeroStyle: 'cinematic',
  },
} satisfies Record<ContentKind, KindMeta>;

/** A title's kind. Rows from before kinds existed have none, and those are manga. */
export const kindOf = (title: { kind?: ContentKind | null }): ContentKind => title.kind ?? 'manga';

/** A kind read back from untrusted data (an API row, storage): anything unknown is manga. */
export const toContentKind = (value: unknown): ContentKind =>
  isContentKind(value) ? value : 'manga';

/** What a source serves. Anime engine sources predate `kind` on the source summary, so the
 * provider decides for them. */
export const sourceKindOf = (source: { kind?: string; provider?: string }): ContentKind =>
  source.provider === 'anime-engine' ? 'anime' : toContentKind(source.kind);

/** The metadata for a title's kind. */
export const metaOf = (title: { kind?: ContentKind | null }): KindMeta => KIND_META[kindOf(title)];

/** A library title's own page: `/manga/<id>` or `/anime/<id>`. */
export const titleHref = (title: { id: string; kind?: ContentKind | null }): string =>
  metaOf(title).detailHref(title.id);
