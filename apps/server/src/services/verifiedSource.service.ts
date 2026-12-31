import type {
  Mangas,
  MangaDetails,
  MangaFilter,
  Pagination,
  FilterValue,
  Page,
  Chapters,
  ChapterPagesResult,
  Source,
  SourceErrorCode,
  SourceCapabilities,
  SourceCataloguePage,
  SourcePageRequest,
  EpisodeStreamFetchOptions,
  EpisodeStreams,
} from '@projekt-manga/types';
import { sourceKind, type ContentKind } from '@projekt-manga/types';
import { z } from 'zod';
import {
  sourceMangaListSchema,
  sourceMangaDetailsSchema,
  sourceChapterListSchema,
  sourceChapterPagesSchema,
  sourceMangaFilterListSchema,
  sourceCapabilitiesSchema,
  sourceCataloguePageSchema,
  sourceEpisodeStreamsSchema,
} from '@projekt-manga/schemas';
import type { SandboxedSource, UrlKeysResult } from '@projekt-manga/extensions/sandbox';
import type { SourceUrlKeysBody } from '@projekt-manga/schemas';
import { resolveSource } from './sourceResolver.service.js';
import { recordSourceAttempt, recordSourceOperation } from './sourceHealth.service.js';
import {
  ServiceUnavailableError,
  ChallengeRequiredError,
  TimeoutError,
  NotFoundError,
  RateLimitedError,
  UpstreamError,
  ValidationError,
} from '../utils/customErrors.js';

// Validate untrusted source return values at runtime; generic over S so Zod output types apply.
function parseSourceOutput<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
  sourceId: string,
  method: string,
): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new UpstreamError(
      `Source "${sourceId}" returned data this app could not read from ${method}: ${result.error.message}`,
    );
  }
  return result.data;
}

interface SourceErrorLike {
  code: SourceErrorCode;
  message: string;
  reason?: unknown;
}

export function isSourceErrorLike(error: unknown): error is SourceErrorLike {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}

export function sourceHealthFailure(error: unknown): {
  success: false;
  code: SourceErrorCode | 'UNCLASSIFIED';
  retryAfterMs?: number;
} {
  if (!isSourceErrorLike(error)) return { success: false, code: 'UNCLASSIFIED' };
  const reasonValue = (error as unknown as { reason?: unknown }).reason;
  const reason = typeof reasonValue === 'string' ? reasonValue : '';
  const retryAfterSeconds = /retry after (\d+(?:\.\d+)?)s/i.exec(reason)?.[1];
  const retryAfterMs = retryAfterSeconds ? Number(retryAfterSeconds) * 1000 : undefined;
  return {
    success: false,
    code: error.code,
    ...(retryAfterMs && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
  };
}

function translateSourceError(error: unknown): never {
  if (isSourceErrorLike(error)) {
    switch (error.code) {
      case 'NETWORK_ERROR':
        throw new ServiceUnavailableError(error.message);
      case 'TIMEOUT':
        throw new TimeoutError(error.message);
      case 'NOT_FOUND':
        throw new NotFoundError(error.message);
      case 'RATE_LIMITED':
        throw new RateLimitedError(error.message);
      case 'BLOCKED':
        throw new ServiceUnavailableError(error.message);
      case 'CHALLENGE_REQUIRED':
        throw new ChallengeRequiredError(error.message);
      case 'PARSE_ERROR':
        if (error.reason === 'INVALID_CURSOR' || error.reason === 'INVALID_PAGINATION') {
          throw new ValidationError('Invalid catalogue pagination. Restart the search or browse.');
        }
        throw new UpstreamError(error.message);
      case 'UPSTREAM_ERROR':
        throw new UpstreamError(error.message);
    }
  }
  throw error;
}

export interface SourceInfo {
  id: string;
  base_url: string;
}

const installedSource = async (sourceId: string): Promise<Source> => {
  const source = await resolveSource(sourceId);
  if (!source) {
    throw new ServiceUnavailableError(`Source not found: ${sourceId}`);
  }
  return source;
};

const requireSource = async (sourceId: string): Promise<SourceInfo> => {
  const source = await installedSource(sourceId);
  return { id: sourceId, base_url: source.base_url };
};

const kindOf = async (sourceId: string): Promise<ContentKind> => {
  const source = await resolveSource(sourceId).catch(() => undefined);
  return source ? sourceKind(source) : 'manga';
};

const isInstalled = async (sourceId: string): Promise<boolean> =>
  Boolean(await resolveSource(sourceId));

type Parse = <S extends z.ZodTypeAny>(schema: S, value: unknown, method: string) => z.infer<S>;

async function call<T>(
  sourceId: string,
  operation: 'browse' | null,
  run: (source: Source, parse: Parse) => Promise<T>,
): Promise<T> {
  const source = await installedSource(sourceId);
  if (operation) recordSourceAttempt(sourceId, operation);
  try {
    const result = await run(source, (schema, value, method) =>
      parseSourceOutput(schema, value, sourceId, method),
    );
    if (operation) recordSourceOperation(sourceId, operation, { success: true });
    return result;
  } catch (error) {
    if (operation) recordSourceOperation(sourceId, operation, sourceHealthFailure(error));
    translateSourceError(error);
  }
}

const getManga = (params: {
  sourceId: string;
  category: string;
  pagination: Pagination;
  filters?: Record<string, FilterValue>;
}): Promise<Mangas[]> =>
  call(params.sourceId, 'browse', async (source, parse) =>
    parse(
      sourceMangaListSchema,
      await source.fetchManga(params.category, params.pagination, params.filters || {}),
      'fetchManga',
    ),
  );

const searchManga = (params: {
  sourceId: string;
  query: string;
  pagination: Pagination;
  filters?: Record<string, FilterValue>;
}): Promise<Mangas[]> =>
  call(params.sourceId, 'browse', async (source, parse) =>
    parse(
      sourceMangaListSchema,
      await source.searchManga(params.query, params.pagination, params.filters || {}),
      'searchManga',
    ),
  );

const getCapabilities = (sourceId: string): Promise<SourceCapabilities> =>
  call(sourceId, null, async (source, parse) => {
    if (!source.getCapabilities) throw new UpstreamError('Source catalogue runtime is unavailable');
    return parse(sourceCapabilitiesSchema, await source.getCapabilities(), 'getCapabilities');
  });

const getCataloguePage = (
  params: {
    sourceId: string;
    category?: string;
    query?: string;
    pagination: SourcePageRequest;
    filters?: Record<string, FilterValue>;
  },
  search = false,
): Promise<SourceCataloguePage> =>
  call(params.sourceId, 'browse', async (source, parse) => {
    const method = search ? source.searchMangaPage : source.fetchMangaPage;
    if (!method) throw new UpstreamError('Source catalogue runtime is unavailable');
    const result = await method.call(
      source,
      search ? params.query : params.category,
      params.pagination,
      params.filters || {},
    );
    const parsed = parse(
      sourceCataloguePageSchema,
      result,
      search ? 'searchMangaPage' : 'fetchMangaPage',
    );
    if (parsed.hasMore && parsed.nextCursor === params.pagination.cursor) {
      throw new UpstreamError('Source returned a catalogue cursor that did not advance');
    }
    return parsed;
  });

const getMangaDetails = (source_id: string, manga_id: string): Promise<MangaDetails> =>
  call(source_id, 'browse', async (source, parse) =>
    parse(sourceMangaDetailsSchema, await source.fetchMangaDetails(manga_id), 'fetchMangaDetails'),
  );

const getMangaThumbnail = (source_id: string, manga_id: string): Promise<string> =>
  call(source_id, 'browse', async (source, parse) => {
    if (typeof source.fetchMangaThumbnail === 'function') {
      const url: unknown = await source.fetchMangaThumbnail(manga_id);
      return typeof url === 'string' ? url : '';
    }
    const details = parse(
      sourceMangaDetailsSchema,
      await source.fetchMangaDetails(manga_id),
      'fetchMangaDetails',
    );
    return details.thumbnail_url || '';
  });

const getChapterPages = (
  source_id: string,
  chapter_id: string,
  manga_slug?: string,
  pagination?: Pagination,
): Promise<ChapterPagesResult<Page>> =>
  call(source_id, 'browse', async (source, parse) => {
    if (source.kind === 'anime') {
      throw new ValidationError('This source serves anime episodes, not chapter pages.');
    }
    return parse(
      sourceChapterPagesSchema,
      await source.fetchChapterPages(chapter_id, manga_slug, pagination),
      'fetchChapterPages',
    );
  });

/** Returns validated unproxied playable streams for an anime episode. */
const getEpisodeStreams = (
  source_id: string,
  episode_id: string,
  manga_slug?: string,
  options?: EpisodeStreamFetchOptions,
): Promise<EpisodeStreams> =>
  call(source_id, 'browse', async (source, parse) => {
    if (source.kind !== 'anime') {
      throw new ValidationError('This source serves manga chapters, not episode streams.');
    }
    const raw = await source.fetchEpisodeStreams(episode_id, manga_slug, options);
    if (raw && typeof raw === 'object' && Array.isArray(raw.streams) && raw.streams.length === 0) {
      // Treat 0 streams as a clean 404 rather than a Zod schema error.
      throw Object.assign(
        new NotFoundError(
          'No playable streams were found for this episode. Try another source or retry later.',
        ),
        { code: 'NOT_FOUND' as const },
      );
    }
    return parse(sourceEpisodeStreamsSchema, raw, 'fetchEpisodeStreams');
  });

const getFilters = (source_id: string): Promise<MangaFilter[]> =>
  call(source_id, 'browse', async (source, parse) =>
    parse(sourceMangaFilterListSchema, await source.getFilters(), 'getFilters'),
  );

/** Fetches and validates chapter list without recording source health (used by update checks). */
const readChapterList = async (source_id: string, manga_slug: string): Promise<Chapters[]> => {
  const source = await installedSource(source_id);
  return parseSourceOutput(
    sourceChapterListSchema,
    await source.fetchMangaUpdates(manga_slug),
    source_id,
    'fetchMangaUpdates',
  );
};

const urlKeysResultSchema = z.object({
  supported: z.boolean(),
  manga: z.array(z.string().min(1).max(512).nullable()),
  chapters: z.array(z.string().min(1).max(512).nullable()),
});

/** Parses external backup URLs into source slugs/keys via `source.keysFromUrls` or `source.keyFromUrl` (offline). */
const keysFromUrls = async (sourceId: string, body: SourceUrlKeysBody): Promise<UrlKeysResult> => {
  const source = (await installedSource(sourceId)) as Partial<SandboxedSource> & Partial<Source>;
  const unsupported = {
    supported: false,
    manga: body.manga.map(() => null),
    chapters: body.chapters.map(() => null),
  };
  const hasBatch = typeof source.keysFromUrls === 'function';
  const hasSingle = typeof source.keyFromUrl === 'function';
  if (!hasBatch && !hasSingle) return unsupported;
  try {
    const raw = hasBatch
      ? await source.keysFromUrls!(body)
      : {
          supported: true,
          manga: body.manga.map((url) => source.keyFromUrl!(url, 'manga')),
          chapters: body.chapters.map((url) => source.keyFromUrl!(url, 'chapter')),
        };
    const result = urlKeysResultSchema.parse(raw);
    if (
      result.manga.length !== body.manga.length ||
      result.chapters.length !== body.chapters.length
    )
      return unsupported;
    return result;
  } catch (error) {
    if (error instanceof z.ZodError) return unsupported;
    translateSourceError(error);
  }
};

const verifiedSource = {
  isInstalled,
  kindOf,
  requireSource,
  getCapabilities,
  getCataloguePage,
  getManga,
  searchManga,
  getMangaDetails,
  getMangaThumbnail,
  getChapterPages,
  getEpisodeStreams,
  getFilters,
  readChapterList,
  keysFromUrls,
};

export default verifiedSource;
