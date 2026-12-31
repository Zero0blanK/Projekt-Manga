import {
  buildApiUrl,
  buildImageProxyUrl,
  type MangaListItem,
  type MangaOverride,
  type MangaWithDetails,
  type MangaChapterRecord,
  type SourceSummary,
} from '@projekt-manga/api-client';
import type { ContentKind, MangaDetails as SourceMangaDetails } from '@projekt-manga/types';
import { toContentKind } from './content-kinds';
import { repairSourceName } from './source-language';

export type DisplaySource = SourceSummary & { accent: string };

export function toDisplaySource(source: SourceSummary): DisplaySource {
  return {
    ...source,
    name: repairSourceName(source.name),
    accent: coverGradient(source.id).accent,
  };
}

export type Manga = {
  id: string;
  slug: string;
  title: string;
  authors: string[] | null;
  artists: string[] | null;
  /** Populated only from live source details; library rows do not store manga-level groups. */
  groups: string[] | null;
  source: string;
  chapters: number;
  latestChapter: string;
  latestChapterNum: number;
  updatedAt: string;
  status: 'Ongoing' | 'Completed' | 'Hiatus' | 'Cancelled' | 'Unknown';
  progress?: number;
  currentChapter?: number;
  currentChapterTitle?: string;
  currentPage?: number;
  tags: string[];
  color: string;
  accent: string;
  synopsis: string;
  rating: number | null;
  thumbnailUrl: string | null;
  editable?: {
    title: string;
    author: string;
    description: string;
    status: string;
    override: MangaOverride | null;
  };
  inLibrary: boolean;
  kind?: ContentKind;
};

function proxiedThumbnail(
  url: string | undefined | null,
  source: string,
  mangaId?: string,
  cacheHash?: string | null,
  override?: MangaOverride | null,
): string | null {
  // Version custom uploads so a new cover bypasses the browser cache.
  if (mangaId && override?.has_cover) {
    return buildApiUrl(`/cache/thumbnail/${encodeURIComponent(mangaId)}`, {
      v: `custom-${override.updated_at}`,
    });
  }
  // Proxy SSRF guard rejects non-http(s) URLs.
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (mangaId)
    return buildApiUrl(
      `/cache/thumbnail/${encodeURIComponent(mangaId)}`,
      cacheHash ? { v: cacheHash } : undefined,
    );
  return buildImageProxyUrl(url, source);
}

const COVER_STOPS: Array<[string, string]> = [
  ['oklch(0.55 0.18 25)', 'oklch(0.25 0.10 15)'],
  ['oklch(0.65 0.16 260)', 'oklch(0.20 0.10 280)'],
  ['oklch(0.60 0.15 150)', 'oklch(0.22 0.09 170)'],
  ['oklch(0.68 0.14 55)', 'oklch(0.24 0.10 30)'],
  ['oklch(0.55 0.18 320)', 'oklch(0.22 0.12 300)'],
  ['oklch(0.62 0.16 200)', 'oklch(0.20 0.10 220)'],
  ['oklch(0.60 0.17 15)', 'oklch(0.22 0.12 350)'],
  ['oklch(0.65 0.14 100)', 'oklch(0.24 0.09 120)'],
  ['oklch(0.58 0.16 240)', 'oklch(0.20 0.10 260)'],
  ['oklch(0.66 0.14 80)', 'oklch(0.24 0.10 60)'],
  ['oklch(0.55 0.19 340)', 'oklch(0.22 0.13 320)'],
  ['oklch(0.62 0.15 180)', 'oklch(0.22 0.10 200)'],
];

function hashString(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash;
}

export function coverGradient(id: string): { color: string; accent: string } {
  const [from, to] = COVER_STOPS[hashString(id) % COVER_STOPS.length];
  return { color: `linear-gradient(160deg, ${from}, ${to})`, accent: from };
}

const STATUS_MAP: Record<string, Manga['status']> = {
  ONGOING: 'Ongoing',
  COMPLETED: 'Completed',
  HIATUS: 'Hiatus',
  CANCELLED: 'Cancelled',
  UNKNOWN: 'Unknown',
};

/** What sources put in a credit they don't know yet; shown, they read as a name. */
const PLACEHOLDER_CREDITS = new Set([
  'unknown',
  'updating',
  'n/a',
  'na',
  'none',
  'tba',
  'tbd',
  '-',
]);

function credit(value: string | null | undefined): string[] | null {
  const trimmed = (value ?? '').trim();
  return trimmed && !PLACEHOLDER_CREDITS.has(trimmed.toLowerCase()) ? [trimmed] : null;
}

function splitGenres(genres: string | undefined | null): string[] {
  return (genres ?? '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);
}

/** Returns a new array sorted by `chapter_number` without mutating the input. */
export function sortByChapterNumber<T extends { chapter_number: number }>(
  items: T[],
  direction: 'asc' | 'desc' = 'desc',
): T[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => sign * (a.chapter_number - b.chapter_number));
}

export type ChapterStatusFilter = 'All' | 'Unread' | 'Read';

export function passesChapterStatusFilter(isRead: boolean, status: ChapterStatusFilter): boolean {
  if (status === 'Unread' && isRead) return false;
  if (status === 'Read' && !isRead) return false;
  return true;
}

/** Maps a library listing row (without rating/artist or full chapter numbers) to `Manga`. */
export function fromMangaListItem(item: MangaListItem): Manga {
  const { color, accent } = coverGradient(item.id);
  const readCount = Math.max(0, item.chapter_count - item.unread_count);
  return {
    id: item.id,
    kind: toContentKind(item.kind),
    slug: item.slug,
    title: item.title,
    authors: credit(item.author),
    artists: credit(item.manga_detail?.artist),
    groups: null,
    source: item.source,
    chapters: item.chapter_count,
    latestChapter: item.chapter_count > 0 ? `Chapter ${item.chapter_count}` : 'No chapters yet',
    latestChapterNum: item.chapter_count,
    updatedAt: item.latest_chapter_date ?? item.updated_at,
    status: STATUS_MAP[item.manga_detail?.status ?? 'UNKNOWN'] ?? 'Unknown',
    progress: readCount > 0 && item.chapter_count > 0 ? readCount / item.chapter_count : undefined,
    tags: splitGenres(item.manga_detail?.genres),
    color,
    accent,
    synopsis: item.manga_detail?.description ?? '',
    rating: item.manga_detail?.rating ?? null,
    thumbnailUrl: proxiedThumbnail(
      item.thumbnail_url,
      item.source,
      item.id,
      item.cache?.sha256_url,
      item.override,
    ),
    inLibrary: true,
  };
}

export function fromMangaDetails(item: MangaWithDetails): Manga {
  const { color, accent } = coverGradient(item.id);
  const chapters = item.chapters ?? [];
  const chapterCount = chapters.length;
  const sorted = sortByChapterNumber(chapters);
  const latest = sorted[0];
  const readChapters = chapters.filter((c) => c.is_read);
  const lastRead = sortByChapterNumber(readChapters)[0];
  const { currentChapter, currentChapterTitle, currentPage } = resumePosition(chapters);

  return {
    id: item.id,
    slug: item.slug,
    title: item.title,
    authors: credit(item.author),
    artists: credit(item.artist),
    groups: null,
    source: item.source,
    chapters: chapterCount,
    latestChapter: latest ? `Chapter ${latest.chapter_number}` : 'No chapters yet',
    latestChapterNum: latest?.chapter_number ?? 0,
    updatedAt: latest?.release_date ?? item.updated_at,
    status: STATUS_MAP[item.status] ?? 'Unknown',
    progress: lastRead && chapterCount > 0 ? readChapters.length / chapterCount : undefined,
    currentChapter,
    currentChapterTitle,
    currentPage,
    tags: splitGenres(item.genres),
    color,
    accent,
    synopsis: item.description,
    rating: item.rating,
    thumbnailUrl: proxiedThumbnail(
      item.thumbnail_url,
      item.source,
      item.id,
      item.cache?.sha256_url,
      item.override,
    ),
    inLibrary: item.in_library ?? true,
    kind: toContentKind(item.kind),
    editable: {
      title: item.title,
      author: item.author,
      description: item.description,
      status: item.status,
      override: item.override ?? null,
    },
  };
}

/** Computes the chapter and page to resume reading from. */
export function resumePosition(
  chapters: MangaChapterRecord[],
): Pick<Manga, 'currentChapter' | 'currentChapterTitle' | 'currentPage'> {
  // An episode carries how far it played rather than a page.
  const touched = chapters.filter(
    (c) => c.is_read || c.last_page_read > 0 || (c.last_position_sec ?? 0) > 0,
  );
  const lastTouched = sortByChapterNumber(touched)[0];
  const finished = lastTouched
    ? lastTouched.is_read ||
      (lastTouched.page_count ? lastTouched.last_page_read >= lastTouched.page_count : false)
    : false;
  const ascending = sortByChapterNumber(chapters, 'asc');
  const nextAfterTouched = lastTouched
    ? ascending.find((c) => c.chapter_number > lastTouched.chapter_number)
    : undefined;
  const continueChapter = lastTouched
    ? finished
      ? (nextAfterTouched?.chapter_number ?? lastTouched.chapter_number)
      : lastTouched.chapter_number
    : undefined;
  const continuePage =
    lastTouched && !finished ? Math.max(1, lastTouched.last_page_read) : undefined;
  const continueTitle = finished ? nextAfterTouched?.name : lastTouched?.name;

  return {
    currentChapter: continueChapter,
    currentChapterTitle: continueTitle ?? undefined,
    currentPage: continuePage,
  };
}

/** Maps a live source detail payload to `Manga` (without library progress). */
export function fromSourceDetails(item: SourceMangaDetails, sourceId: string): Manga {
  const { color, accent } = coverGradient(item.id);
  const chapters = item.chapters ?? [];
  const latest = sortByChapterNumber(chapters)[0];

  return {
    id: item.id,
    slug: item.slug,
    title: item.title,
    authors: item.author?.length ? item.author : null,
    artists: item.artist?.length ? item.artist : null,
    groups: item.groups?.length ? item.groups : null,
    source: sourceId,
    chapters: chapters.length,
    latestChapter: latest ? `Chapter ${latest.chapter_number}` : 'No chapters yet',
    latestChapterNum: latest?.chapter_number ?? 0,
    updatedAt: latest?.release_date || new Date().toISOString(),
    status: STATUS_MAP[(item.status ?? '').toUpperCase()] ?? 'Unknown',
    tags: item.genres ?? [],
    color,
    accent,
    synopsis: item.description ?? '',
    rating: null,
    thumbnailUrl: proxiedThumbnail(item.thumbnail_url, sourceId),
    inLibrary: false,
    // A live source preview doesn't say; the caller that knows the source's kind sets it.
    kind: 'manga',
  };
}

export function knownGroup(scanlator: string | null | undefined): string {
  const name = scanlator?.trim() ?? '';
  return name.toLowerCase() === 'unknown' ? '' : name;
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  if (!trimmed) return '';
  // Accept both ISO-8601 strings and stringified epoch timestamps (e.g. Suwayomi).
  // Pure numeric strings like "0" must never fall through to `Date.parse("0")` (Jan 1, 2000 in V8).
  let parsed: number;
  if (/^-?\d+$/.test(trimmed)) {
    if (trimmed.length < 9 || trimmed.length > 16 || trimmed.startsWith('-')) return '';
    const num = Number(trimmed);
    parsed = trimmed.length <= 10 ? num * 1000 : num;
  } else {
    parsed = Date.parse(trimmed);
  }
  if (!Number.isFinite(parsed) || parsed <= 0) return '';
  const diff = Date.now() - parsed;
  if (diff <= 0) return 'just now';
  const h = diff / 3600_000;
  if (h < 1) return `${Math.max(1, Math.round(diff / 60_000))}m ago`;
  if (h < 24) return `${Math.round(h)}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.round(d / 30);
  return `${mo}mo ago`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  const days = Math.floor(hours / 24);
  if (days === 0) return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  const remainingHours = hours % 24;
  return remainingHours === 0 ? `${days}d` : `${days}d ${remainingHours}h`;
}

function creditLine(list: string[] | null | undefined, fallback: string): string {
  const names = (list ?? []).filter((n) => n.trim().length > 0);
  return names.length > 0 ? names.join(', ') : fallback;
}

export function authorLine(manga: Manga): string {
  return creditLine(manga.authors, 'Unknown author');
}

export function artistLine(manga: Manga): string {
  return creditLine(manga.artists, 'Unknown artist');
}

export function groupLine(manga: Manga): string {
  return creditLine(manga.groups, '');
}
