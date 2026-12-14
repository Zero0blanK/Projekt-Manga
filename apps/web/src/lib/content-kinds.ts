import { BookOpen, Clapperboard, type LucideIcon } from 'lucide-react';
import { CONTENT_KIND_VALUES, isContentKind, type ContentKind } from '@projekt-manga/types';
import type { ShelfStatus } from '@/lib/app-store';
import { watchHref } from '@/lib/watch';

export type UnitLink = {
  id: string;
  number: number;
  read?: boolean;
  lastPage?: number;
};

export type ResumeAt = { unit?: number; page?: number };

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
  unit: string;
  units: string;
  unitShort: string;
  verb: string;
  verbIng: string;
  pastVerb: string;
  unreadLabel: string;
  markDoneLabel: string;
  markUndoneLabel: string;
  markPreviousDoneLabel: string;
  markPreviousUndoneLabel: string;
  markDoneShort: string;
  markUndoneShort: string;
  shelfLabels: Record<ShelfStatus, string>;
  sortLabels: { latest: string; lastRead: string };
  supportsChapterDownloads: boolean;
  showMangaCredits: boolean;
  progressMode: 'pages' | 'playback';
  durationLabel: string;
  activityTitle: string;
  yearTitle: string;
  audience: string;
  yearIntro: string;
  icon: LucideIcon;
  statusLabels: Record<KnownStatus, string>;
  detailHref: (mangaId: string) => string;
  previewHref: (sourceId: string, slug: string) => string;
  openUnit: (mangaId: string, unit: UnitLink) => string;
  resumeHref: (mangaId: string, at: ResumeAt) => string;
  historyResumeHref: (entry: HistoryResumeTarget) => string;
  resumeLabel: (at: ResumeAt) => string;
  libraryTitle: string;
  discoverHref: string;
  discoverLabel: string;
  findLabel: string;
  discoverInNav: boolean;
  continueHero: boolean;
  hasReadingGoal: boolean;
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

export const kindOf = (title: { kind?: ContentKind | null }): ContentKind => title.kind ?? 'manga';

export const toContentKind = (value: unknown): ContentKind =>
  isContentKind(value) ? value : 'manga';

/** Resolves a source's content kind, treating legacy `anime-engine` sources as anime. */
export const sourceKindOf = (source: { kind?: string; provider?: string }): ContentKind =>
  source.provider === 'anime-engine' ? 'anime' : toContentKind(source.kind);

export const metaOf = (title: { kind?: ContentKind | null }): KindMeta => KIND_META[kindOf(title)];

export const titleHref = (title: { id: string; kind?: ContentKind | null }): string =>
  metaOf(title).detailHref(title.id);

/** "18 chapters and 4 episodes" for a list of titles, naming only the kinds it holds. */
export function unitCounts(items: readonly { kind?: ContentKind | null }[]): string {
  return CONTENT_KIND_VALUES.flatMap((kind) => {
    const n = items.filter((item) => kindOf(item) === kind).length;
    const { unit, units } = KIND_META[kind];
    return n > 0 ? [`${n} ${(n === 1 ? unit : units).toLowerCase()}`] : [];
  }).join(' and ');
}

/** "new chapter(s)", "new episode(s)", or both, by which kinds of title had something new. */
export function newUnitsLabel(
  count: number,
  foundByManga: Record<string, number>,
  kindOf: (mangaId: string) => ContentKind | undefined,
): string {
  const kinds = new Set(
    Object.entries(foundByManga)
      .filter(([, n]) => n > 0)
      .map(([id]) => kindOf(id) ?? 'manga'),
  );
  if (kinds.size > 1) return `${count} new chapters and episodes`;
  const unit = KIND_META[kinds.has('anime') ? 'anime' : 'manga'].unit.toLowerCase();
  return `${count} new ${unit}${count === 1 ? '' : 's'}`;
}
