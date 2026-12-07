import type {
  Mangas,
  MangaDetails,
  MangaFilter,
  Pagination,
  FilterValue,
  Page,
  ChapterPagesResult,
  SourceCataloguePage,
  SourcePageRequest,
  SourceCapabilities,
  SourceBrowserSessionStatus,
  EpisodeStreams,
} from '@projekt-manga/types';
import type { SourceBrowserSessionBody } from '@projekt-manga/schemas';
import { request, buildApiUrl } from './client.js';
import type {
  SourceSummary,
  SourceOperationHealth,
  SourceHealth,
  FetchMangaUpdatesResult,
  CheckLibraryUpdatesResult,
  SourceUrlKeys,
} from '@projekt-manga/types';
export type {
  SourceSummary,
  SourceOperationHealth,
  SourceHealth,
  FetchMangaUpdatesResult,
  CheckLibraryUpdatesResult,
  SourceUrlKeys,
} from '@projekt-manga/types';

const encode = (value: string) => encodeURIComponent(value);

/**
 * How long a call to one source waits. Extension-engine sources ("suwayomi-…" and
 * "aniyomi-…") run real scrapers/Cloudflare checks whose server-side deadlines exceed the
 * default 45s client timeout (up to 120–150s), so give them room to finish.
 */
const ENGINE_SOURCE_TIMEOUT_MS = 180_000;
const sourceTimeout = (sourceId: string) =>
  sourceId.startsWith('suwayomi-') || sourceId.startsWith('aniyomi-')
    ? ENGINE_SOURCE_TIMEOUT_MS
    : undefined;

function filtersQuery(filters?: Record<string, FilterValue>): string | undefined {
  return filters && Object.keys(filters).length > 0 ? JSON.stringify(filters) : undefined;
}

export const getSources = (signal?: AbortSignal) =>
  request<SourceSummary[]>('/source/sources', { signal });

export const getSourceHealth = (signal?: AbortSignal) =>
  request<SourceHealth[]>('/source/health', { signal });

/** Every source's capabilities at once; a source that failed is missing from the result. */
export const getAllSourceCapabilities = (signal?: AbortSignal) =>
  request<Record<string, SourceCapabilities>>('/source/capabilities', { signal });

export const getSourceCapabilities = (sourceId: string, signal?: AbortSignal) =>
  request<SourceCapabilities>(`/source/${encode(sourceId)}/capabilities`, { signal });

export const getSourceMangaPage = (
  sourceId: string,
  params: SourcePageRequest & { category?: string; filters?: Record<string, FilterValue> } = {},
  signal?: AbortSignal,
) =>
  request<SourceCataloguePage>(`/source/${encode(sourceId)}/catalogue`, {
    query: {
      category: params.category,
      cursor: params.cursor,
      limit: params.limit,
      filters: filtersQuery(params.filters),
    },
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const searchSourceMangaPage = (
  sourceId: string,
  params: SourcePageRequest & { query?: string; filters?: Record<string, FilterValue> } = {},
  signal?: AbortSignal,
) =>
  request<SourceCataloguePage>(`/source/${encode(sourceId)}/search-page`, {
    query: {
      query: params.query,
      cursor: params.cursor,
      limit: params.limit,
      filters: filtersQuery(params.filters),
    },
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const getSourceManga = (
  sourceId: string,
  params: {
    category?: string;
    pagination?: Pagination;
    filters?: Record<string, FilterValue>;
  } = {},
  signal?: AbortSignal,
) =>
  request<Mangas[]>(`/source/${encode(sourceId)}/manga`, {
    query: {
      category: params.category,
      limit: params.pagination?.limit,
      offset: params.pagination?.offset,
      filters: filtersQuery(params.filters),
    },
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const searchSourceManga = (
  sourceId: string,
  params: { query?: string; pagination?: Pagination; filters?: Record<string, FilterValue> } = {},
  signal?: AbortSignal,
) =>
  request<Mangas[]>(`/source/${encode(sourceId)}/search`, {
    query: {
      query: params.query,
      limit: params.pagination?.limit,
      offset: params.pagination?.offset,
      filters: filtersQuery(params.filters),
    },
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const getSourceMangaDetails = (sourceId: string, mangaId: string, signal?: AbortSignal) =>
  request<MangaDetails>(`/source/${encode(sourceId)}/manga/${encode(mangaId)}`, {
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const getSourceMangaThumbnail = (sourceId: string, mangaId: string, signal?: AbortSignal) =>
  request<{ thumbnail_url: string }>(
    `/source/${encode(sourceId)}/manga/${encode(mangaId)}/thumbnail`,
    { signal, timeoutMs: sourceTimeout(sourceId) },
  );

/**
 * An anime episode's streams and subtitles. The server hands back signed media-proxy paths;
 * they are turned into absolute URLs here so <video> and hls.js can load them directly.
 */
export const getEpisodeStreams = async (
  sourceId: string,
  episodeId: string,
  mangaSlug?: string,
  signal?: AbortSignal,
  options?: { firstOnly?: boolean },
): Promise<EpisodeStreams> => {
  const result = await request<EpisodeStreams>(
    `/source/${encode(sourceId)}/episode/${encode(episodeId)}/streams`,
    {
      query: {
        manga_slug: mangaSlug,
        ...(options?.firstOnly ? { first: '1' } : {}),
      },
      signal,
      timeoutMs: sourceTimeout(sourceId),
    },
  );
  const absolute = (path: string) => {
    if (path.startsWith('/api/torrents/stream/')) {
      const parsed = new URL(path, 'http://ticket.invalid');
      const query: Record<string, string> = {};
      parsed.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      return buildApiUrl(parsed.pathname.slice('/api'.length), query);
    }
    return buildApiUrl('/source/media-proxy', {
      t: new URL(path, 'http://ticket.invalid').searchParams.get('t') ?? '',
    });
  };
  return {
    streams: result.streams.map((stream) => ({ ...stream, url: absolute(stream.url) })),
    subtitles: (result.subtitles ?? []).map((track) => ({ ...track, url: absolute(track.url) })),
  };
};

export const getSourceChapterPages = (
  sourceId: string,
  chapterId: string,
  params: { mangaSlug?: string; pagination?: Pagination } = {},
  signal?: AbortSignal,
) =>
  request<ChapterPagesResult<Page>>(
    `/source/${encode(sourceId)}/chapter/${encode(chapterId)}/pages`,
    {
      query: {
        manga_slug: params.mangaSlug,
        limit: params.pagination?.limit,
        offset: params.pagination?.offset,
      },
      signal,
      timeoutMs: sourceTimeout(sourceId),
    },
  );

export const getSourceFilters = (sourceId: string, signal?: AbortSignal) =>
  request<MangaFilter[]>(`/source/${encode(sourceId)}/filters`, {
    signal,
    timeoutMs: sourceTimeout(sourceId),
  });

export const fetchSourceMangaUpdates = (
  sourceId: string,
  mangaSlug: string,
  mangaId?: string,
  signal?: AbortSignal,
) =>
  request<FetchMangaUpdatesResult>(
    `/source/${encode(sourceId)}/manga/${encode(mangaSlug)}/updates`,
    {
      method: 'POST',
      body: { manga_id: mangaId },
      signal,
      timeoutMs: sourceTimeout(sourceId),
    },
  );

/** Checks every manga currently in the library against its source for new chapters. */
export const checkLibraryUpdates = () =>
  request<{ started: boolean }>('/source/library/check-updates', { method: 'POST' });

/** Whether a check is running, and how the last one went. */
export const getLibraryUpdateStatus = (signal?: AbortSignal) =>
  request<{ running: boolean; last: (CheckLibraryUpdatesResult & { finished_at: string }) | null }>(
    '/source/library/check-updates',
    { signal },
  );

/** URL for an <img src> — not fetched through request(), the response body is the image
 * itself, not a JSON envelope. */
export const buildImageProxyUrl = (targetUrl: string, sourceId?: string) =>
  buildApiUrl('/source/image-proxy', { url: targetUrl, source_id: sourceId });

/** What the server holds for a source's browser session (never the cookies). Admin-only. */
export const getSourceBrowserSession = (sourceId: string, signal?: AbortSignal) =>
  request<SourceBrowserSessionStatus>(`/source/${encode(sourceId)}/browser-session`, { signal });

/** Replaces the source's browser session with cookies the reader copied from their own
 * browser. Admin-only. The desktop window saves from its main process instead, so its
 * cookies never pass through a page. */
export const saveSourceBrowserSession = (sourceId: string, body: SourceBrowserSessionBody) =>
  request<SourceBrowserSessionStatus>(`/source/${encode(sourceId)}/browser-session`, {
    method: 'PUT',
    body,
  });

/** Forgets the cookies saved for this source. Admin-only. */
export const clearSourceBrowserSession = (sourceId: string) =>
  request<null>(`/source/${encode(sourceId)}/browser-session`, { method: 'DELETE' });

/** Converts an external backup's URLs into this source's slugs and chapter keys. At most
 * `SOURCE_URL_KEYS_LIMIT` URLs per call. */
export const getSourceKeysFromUrls = (
  sourceId: string,
  urls: { manga: string[]; chapters: string[] },
  signal?: AbortSignal,
) =>
  request<SourceUrlKeys>(`/source/${encode(sourceId)}/keys-from-urls`, {
    method: 'POST',
    body: urls,
    signal,
  });
