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

// Extension-engine sources (suwayomi-/aniyomi-) can take 120–150s server-side.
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

/** Returns capabilities for all sources; sources that failed to respond are omitted. */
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

/** Fetches anime episode streams and subtitles, resolving signed proxy paths to API URLs. */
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

export const checkLibraryUpdates = () =>
  request<{ started: boolean }>('/source/library/check-updates', { method: 'POST' });

export const getLibraryUpdateStatus = (signal?: AbortSignal) =>
  request<{ running: boolean; last: (CheckLibraryUpdatesResult & { finished_at: string }) | null }>(
    '/source/library/check-updates',
    { signal },
  );

/** Builds a direct image-proxy URL for `<img src>`. */
export const buildImageProxyUrl = (targetUrl: string, sourceId?: string) =>
  buildApiUrl('/source/image-proxy', { url: targetUrl, source_id: sourceId });

/** Returns stored browser session metadata (redacts cookie values). Admin-only. */
export const getSourceBrowserSession = (sourceId: string, signal?: AbortSignal) =>
  request<SourceBrowserSessionStatus>(`/source/${encode(sourceId)}/browser-session`, { signal });

/** Replaces the source's stored browser session cookies. Admin-only. */
export const saveSourceBrowserSession = (sourceId: string, body: SourceBrowserSessionBody) =>
  request<SourceBrowserSessionStatus>(`/source/${encode(sourceId)}/browser-session`, {
    method: 'PUT',
    body,
  });

/** Clears stored browser session cookies for this source. Admin-only. */
export const clearSourceBrowserSession = (sourceId: string) =>
  request<null>(`/source/${encode(sourceId)}/browser-session`, { method: 'DELETE' });

/** Maps external backup URLs to this source's slugs and chapter keys (capped at `SOURCE_URL_KEYS_LIMIT`). */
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
