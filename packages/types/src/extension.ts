import type { ContentKind } from './enums.js';

export interface Mangas {
  /** Source-specific identifier (not the internal database `Manga.id`). */
  id: string;
  slug: string;
  title: string;
  source: string;
  thumbnail_url: string;
}

export interface MangaDetails extends Mangas {
  /** Title's page on the source site (absolute, or relative to `base_url`). */
  url?: string;
  author?: string[];
  artist?: string[];
  groups?: string[];
  description: string;
  genres: string[];
  status: string;
  chapters: Chapters[];
}

export interface Chapters {
  id: string;
  name: string;
  url: string;
  chapter_number: number;
  scanlator?: string;
  is_read?: boolean;
  is_bookmark?: boolean;
  last_page_read: number;
  fetched_at?: string;
  release_date: string;
  page_count?: number;
  language?: string;
  /** Always `[]` from `fetchChapters`/`fetchManga*`; page URLs come from `fetchChapterPages`. */
  pages: Page[];
}

export interface Page {
  index: number;
  image_url: string | undefined;
}

export interface ChapterPagesResult<T> {
  items: T[];
  total: number;
}

export type Pagination = { limit: number; offset: number };
export interface SourcePageRequest {
  cursor?: string;
  limit?: number;
}

export interface SourceCataloguePage {
  items: Mangas[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface SourceCapabilities {
  latest: boolean;
  search: boolean;
  filters: boolean;
  languageFilter: boolean;
  urlSearch: boolean;
  nativePagination: boolean;
}
export type TriStateFilterValue = { include?: string[]; exclude?: string[] };
export type FilterValue = string | number | boolean | string[] | TriStateFilterValue;
export type Option = { label: string; value: string };

export interface MangaFilter {
  label: string;
  value: string;
  type: 'input' | 'select' | 'checkbox' | 'radio' | 'multi' | 'tri-state';
  options?: Option[];
}

export interface EpisodeAudioTrack {
  url: string;
  lang: string;
  /** Headers required by the audio host (e.g. Referer/Origin); sent by the media proxy. */
  headers?: Record<string, string>;
}

export interface EpisodeStream {
  url: string;
  type: 'hls' | 'mp4';
  /** Display label such as "1080p"; absent for a single rendition. */
  quality?: string;
  /** Headers required by the stream host (e.g. Referer); sent by the media proxy, never the browser. */
  headers?: Record<string, string>;
  audioTracks?: EpisodeAudioTrack[];
}

export interface EpisodeSubtitle {
  url: string;
  lang: string;
  format: 'vtt' | 'srt';
  /** Headers required by the subtitle host (e.g. Referer/Origin); sent by the media proxy. */
  headers?: Record<string, string>;
}

export interface EpisodeStreams {
  streams: EpisodeStream[];
  subtitles?: EpisodeSubtitle[];
}

export interface SourceBase {
  id: string;
  name: string;
  lang: string;
  base_url: string;
  isNSFW: boolean;
  /** Absent means `'manga'`. */
  kind?: ContentKind;

  getCapabilities?(): Promise<SourceCapabilities>;
  fetchMangaPage?(
    category?: string,
    pagination?: SourcePageRequest,
    filters?: Record<string, FilterValue>,
  ): Promise<SourceCataloguePage>;
  searchMangaPage?(
    query?: string,
    pagination?: SourcePageRequest,
    filters?: Record<string, FilterValue>,
  ): Promise<SourceCataloguePage>;
  resolveMangaUrl?(url: string): Promise<Mangas | null>;

  /** Pure (no network) mapper from an external backup URL to this source's `slug` or `source_chapter_key`; returns null if unrecognised. */
  keyFromUrl?(url: string, kind: 'manga' | 'chapter'): string | null;

  fetchManga(
    category?: string,
    pagination?: Pagination,
    filters?: Record<string, FilterValue>,
  ): Promise<Mangas[]>;

  searchManga(
    query?: string,
    pagination?: Pagination,
    filters?: Record<string, FilterValue>,
  ): Promise<Mangas[]>;

  fetchMangaDetails(manga_id: string): Promise<MangaDetails>;

  fetchMangaThumbnail?(manga_id: string): Promise<string>;

  /** Chapters, or episodes for an anime source (`chapter_number` is the episode number). */
  fetchChapters(manga_id: string): Promise<Chapters[]>;

  getFilters(): Promise<MangaFilter[]>;

  /** Returns the source's current chapter list for diffing; extensions must not persist anything. */
  fetchMangaUpdates(manga_slug: string): Promise<Chapters[]>;
}

export interface MangaSource extends SourceBase {
  kind?: 'manga';
  fetchChapterPages(
    chapter_id: string,
    manga_slug?: string,
    pagination?: Pagination,
  ): Promise<ChapterPagesResult<Page>>;
}

export interface EpisodeStreamFetchOptions {
  /** Return as soon as the first playable hoster/server responds instead of waiting for all. */
  firstOnly?: boolean;
}

export interface AnimeSource extends SourceBase {
  kind: 'anime';
  fetchEpisodeStreams(
    episode_id: string,
    manga_slug?: string,
    options?: EpisodeStreamFetchOptions,
  ): Promise<EpisodeStreams>;
}

export type Source = MangaSource | AnimeSource;

/** Returns the source's content kind, defaulting absent to `'manga'`. */
export const sourceKind = (source: Pick<SourceBase, 'kind'>): ContentKind =>
  source.kind === 'anime' ? 'anime' : 'manga';

export const SOURCE_ERROR_CODES = [
  'NETWORK_ERROR',
  'TIMEOUT',
  'NOT_FOUND',
  'BLOCKED',
  /** Cloudflare or similar browser challenge requiring user interaction in desktop. */
  'CHALLENGE_REQUIRED',
  'RATE_LIMITED',
  'PARSE_ERROR',
  'UPSTREAM_ERROR',
] as const;

export type SourceErrorCode = (typeof SOURCE_ERROR_CODES)[number];

/** Stored browser session metadata for a source (never exposes cookie values). */
export interface SourceBrowserSessionStatus {
  sourceId: string;
  hosts: string[];
  updatedAt: string | null;
  userAgent: string | null;
  /** `expires` is in Unix seconds; null for session cookies. */
  cookies: Array<{ name: string; domain: string; expires: number | null }>;
}
