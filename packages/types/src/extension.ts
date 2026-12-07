import type { ContentKind } from './enums.js';

export interface Mangas {
  /** The *source's own* identifier for this title — pass it back into that same source's
   * `fetchMangaDetails`/`fetchChapters`, not into an endpoint expecting a database id. This
   * is a different value space from api-client's `Manga.id` (the internal database id)
   * until `AddMangaPayload` persists the title and a real database row exists. */
  id: string;
  slug: string;
  title: string;
  source: string;
  thumbnail_url: string;
}

export interface MangaDetails extends Mangas {
  /** The title's page on the source site (absolute, or relative to the source's `base_url`).
   * Optional: the app can't derive it, since series URL layouts differ per source. */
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
  /** Always `[]` as returned from `fetchChapters`/`fetchManga*` — real page URLs only
   * come from a separate `fetchChapterPages` call. */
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
/** A tri-state filter's selections — e.g. "include this genre" vs "exclude it"
 * (apps/extensions/sources/mangadex/index.ts's `mergeTagFilters` reads this shape). */
export type TriStateFilterValue = { include?: string[]; exclude?: string[] };
export type FilterValue = string | number | boolean | string[] | TriStateFilterValue;
export type Option = { label: string; value: string };

export interface MangaFilter {
  label: string;
  value: string;
  type: 'input' | 'select' | 'checkbox' | 'radio' | 'multi' | 'tri-state';
  options?: Option[];
}

/** What a source serves. Titles, chapters (episodes, for anime) and library state are shared
 * across kinds; only how one unit's content is fetched differs, so each kind has its own
 * contract below. A light-novel kind would add a third. `ContentKind` lives in enums.ts. */

/** Separate audio track for demuxed HLS/video streams (e.g. Aniyomi `Video.audioTracks`). */
export interface EpisodeAudioTrack {
  url: string;
  lang: string;
  /** Headers required by the audio host (e.g. Referer/Origin); sent by the media proxy. */
  headers?: Record<string, string>;
}

/** One playable rendition of an episode. `headers` are what the source's host requires
 * (usually Referer); the server's media proxy sends them, never the browser. */
export interface EpisodeStream {
  url: string;
  type: 'hls' | 'mp4';
  /** Display label such as "1080p"; absent for a single rendition. */
  quality?: string;
  headers?: Record<string, string>;
  /** Separate audio renditions paired with a video-only playlist. */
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

/**
 * What every source has in common, whatever it serves: identity, browse/search, title
 * details and the list of units (chapters or episodes). Implemented by
 * apps/extensions/sources/*, consumed by apps/server.
 */
export interface SourceBase {
  id: string;
  name: string;
  lang: string;
  base_url: string;
  isNSFW: boolean;
  /** Absent means `'manga'`: every source written before anime existed is one. */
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

  /**
   * Turns a URL from an external backup for this source (usually site-relative, as stored there)
   * into this source's own key: the title's `slug` for `'manga'`, or a chapter's `id` (its
   * `source_chapter_key`) for `'chapter'`. Used to import external backups. Must be pure — no
   * network — and return null for a URL it does not recognise. Optional: without it, an
   * import matches read state by chapter number after the title's first chapter sync.
   */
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

  /**
   * Returns the source's current chapter list for the given manga so the caller can diff
   * against what's already stored. Extensions must not persist anything themselves.
   */
  fetchMangaUpdates(manga_slug: string): Promise<Chapters[]>;
}

/** A source of manga: a chapter's content is its page images. */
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

/** A source of anime: an episode's content is one or more video streams. */
export interface AnimeSource extends SourceBase {
  kind: 'anime';
  fetchEpisodeStreams(
    episode_id: string,
    manga_slug?: string,
    options?: EpisodeStreamFetchOptions,
  ): Promise<EpisodeStreams>;
}

/** Any installed source. Narrow on `kind` (`source.kind === 'anime'`) before fetching content. */
export type Source = MangaSource | AnimeSource;

/** The kind a source serves, reading absent as manga. */
export const sourceKind = (source: Pick<SourceBase, 'kind'>): ContentKind =>
  source.kind === 'anime' ? 'anime' : 'manga';

/**
 * Classifies why a source call failed, so the server (and ultimately the end user) can
 * see "this source is blocking us" instead of a bare empty result. Sources throw a
 * `SourceError` (apps/extensions/sourceError.ts) carrying one of these codes;
 * apps/server's source.service.ts maps each code onto an HTTP status + user-facing
 * message. Kept here (type-only) so both sides agree on the same set of codes without
 * either depending on the other's runtime code.
 */
export type SourceErrorCode =
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'BLOCKED'
  /** A Cloudflare (or similar) browser challenge that only a real browser can pass. On
   * the desktop app the user can open the source in a window to pass it; the cookies it
   * earns are then sent with the source's requests. */
  | 'CHALLENGE_REQUIRED'
  | 'RATE_LIMITED'
  | 'PARSE_ERROR'
  | 'UPSTREAM_ERROR';

/** What the server holds for a source's browser session — never the cookies themselves. */
export interface SourceBrowserSessionStatus {
  sourceId: string;
  /** Cookie domains with stored cookies; empty when there is no session. */
  hosts: string[];
  updatedAt: string | null;
  /** The User-Agent the cookies were earned with; null when there is no session. */
  userAgent: string | null;
  /** What is stored, never the values. `expires` is in Unix seconds; null for a cookie
   * that lasts the browser session. */
  cookies: Array<{ name: string; domain: string; expires: number | null }>;
}
