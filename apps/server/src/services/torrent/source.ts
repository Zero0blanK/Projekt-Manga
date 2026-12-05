import path from 'node:path';
import type {
  AnimeSource,
  Chapters,
  ContentKind,
  EpisodeStream,
  EpisodeStreams,
  FilterValue,
  MangaDetails,
  MangaFilter,
  MangaSource,
  Mangas,
  Source,
  SourceCapabilities,
  SourceCataloguePage,
  SourceErrorCode,
  SourcePageRequest,
  TorrentIndexerFormat,
} from '@projekt-manga/types';
import { UnsafeUrlError } from '../../utils/ssrfGuard.js';
import { buildMagnetUri, decodeTorrentBuffer } from './bencode.js';
import { downloadTorrentFile, fetchIndexerFeed } from './indexer.js';
import {
  groupTorrentItems,
  parseReleaseTitle,
  type GroupedTorrentEpisode,
  type GroupedTorrentSeries,
} from './parser.js';
import {
  addTorrentToTorrServer,
  buildTorrentProxyStreamPath,
  isVideoFilePath,
  TorrServerError,
  type TorrServerConnection,
} from './torrserver.js';

export const TORRENT_SOURCE_PREFIX = 'torrent-';

export class TorrentSourceError extends Error {
  readonly code: SourceErrorCode;
  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'TorrentSourceError';
    this.code = code;
  }
}

export interface TorrentSourceConfig {
  id: string;
  name: string;
  url: string;
  format: TorrentIndexerFormat;
  kind: ContentKind;
  lang: string;
  isNSFW: boolean;
  apiKey: string | null;
}

export interface TorrentSourceDeps {
  getTorrServerConnection: () => TorrServerConnection | null;
  getAllowLocalIndexers: () => boolean;
}

const FEED_CACHE_TTL_MS = 60_000;
const ENTITY_CACHE_TTL_MS = 5 * 60_000;
const MAX_FEED_CACHE_ENTRIES = 40;
const MAX_SERIES_CACHE_ENTRIES = 200;
const MAX_EPISODE_CACHE_ENTRIES = 500;
const DEFAULT_PAGE_LIMIT = 20;

const TORRENT_FILTERS: MangaFilter[] = [
  {
    label: 'Sort',
    value: 'sortBy',
    type: 'select',
    options: [
      { label: 'Latest', value: 'latest' },
      { label: 'Most episodes', value: 'episodes' },
      { label: 'Most seeders', value: 'seeders' },
      { label: 'Title A–Z', value: 'title' },
    ],
  },
  {
    label: 'Resolution',
    value: 'resolution',
    type: 'select',
    options: [
      { label: 'Any', value: '' },
      { label: '2160p (4K)', value: '2160p' },
      { label: '1080p', value: '1080p' },
      { label: '720p', value: '720p' },
      { label: '480p', value: '480p' },
    ],
  },
  {
    label: 'Release group',
    value: 'group',
    type: 'input',
  },
];

function seriesMaxSeeders(series: GroupedTorrentSeries): number {
  let max = 0;
  for (const episode of series.episodes) {
    for (const release of episode.releases) {
      if (typeof release.seeders === 'number' && release.seeders > max) {
        max = release.seeders;
      }
    }
  }
  return max;
}

function applyTorrentFilters(
  seriesList: GroupedTorrentSeries[],
  filters?: Record<string, FilterValue>,
): GroupedTorrentSeries[] {
  if (!filters || Object.keys(filters).length === 0) return seriesList;

  const resolution =
    typeof filters.resolution === 'string' ? filters.resolution.trim().toLowerCase() : '';
  const group = typeof filters.group === 'string' ? filters.group.trim().toLowerCase() : '';
  const sortBy = typeof filters.sortBy === 'string' ? filters.sortBy.trim().toLowerCase() : '';

  let filtered = seriesList;
  if (resolution) {
    filtered = filtered.filter((series) =>
      series.episodes.some((episode) =>
        episode.releases.some(
          (release) => (release.parsed.resolution ?? '').toLowerCase() === resolution,
        ),
      ),
    );
  }
  if (group) {
    filtered = filtered.filter(
      (series) =>
        series.groups.some((g) => g.toLowerCase().includes(group)) ||
        series.episodes.some((episode) =>
          episode.releases.some((release) =>
            (release.parsed.group ?? '').toLowerCase().includes(group),
          ),
        ),
    );
  }

  if (!sortBy || sortBy === 'latest') return filtered;
  const sorted = [...filtered];
  if (sortBy === 'episodes') {
    sorted.sort((a, b) => b.episodes.length - a.episodes.length || a.title.localeCompare(b.title));
  } else if (sortBy === 'seeders') {
    sorted.sort((a, b) => seriesMaxSeeders(b) - seriesMaxSeeders(a));
  } else if (sortBy === 'title') {
    sorted.sort((a, b) => a.title.localeCompare(b.title));
  }
  return sorted;
}

function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const parsed = Number(cursor);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function classifyFeedError(error: unknown): TorrentSourceError {
  if (error instanceof TorrentSourceError) return error;
  if (error instanceof TorrServerError) {
    return new TorrentSourceError(error.code, error.message);
  }
  if (error instanceof UnsafeUrlError) {
    return new TorrentSourceError(
      'BLOCKED',
      'This indexer URL is blocked. Enable "Allow local indexers" in Settings › Extensions › Torrent sources for loopback Prowlarr/Jackett instances.',
    );
  }
  const message = error instanceof Error ? error.message : 'Could not fetch torrent indexer feed';
  if (/timeout|timed out|ECONNABORTED|ETIMEDOUT/i.test(message)) {
    return new TorrentSourceError('TIMEOUT', message);
  }
  if (/rejected credentials|API key/i.test(message)) {
    return new TorrentSourceError('BLOCKED', message);
  }
  if (/ECONNREFUSED|ENOTFOUND|network/i.test(message)) {
    return new TorrentSourceError('NETWORK_ERROR', message);
  }
  return new TorrentSourceError('UPSTREAM_ERROR', message);
}

function formatQualityLabel(
  resolution: string | null,
  group: string | null,
  fallback = 'Torrent',
): string {
  const parts = [resolution, group].filter(Boolean);
  const label = parts.length > 0 ? parts.join(' · ') : fallback;
  return label.slice(0, 40);
}

function pruneMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Adapts a user-configured Torznab/RSS `TorrentIndexer` into a first-class `Source`
 * (`AnimeSource` for anime indexers, `MangaSource` for manga indexers).
 */
export function createTorrentSource(config: TorrentSourceConfig, deps: TorrentSourceDeps): Source {
  const sourceId = `${TORRENT_SOURCE_PREFIX}${config.id}`;
  const baseUrl = safeOrigin(config.url);

  const feedCache = new Map<string, { at: number; series: GroupedTorrentSeries[] }>();
  const seriesCache = new Map<string, { at: number; series: GroupedTorrentSeries }>();
  const episodeCache = new Map<
    string,
    { at: number; episode: GroupedTorrentEpisode; seriesTitle: string }
  >();

  const rememberSeries = (seriesList: GroupedTorrentSeries[]) => {
    const now = Date.now();
    for (const series of seriesList) {
      seriesCache.delete(series.slug);
      seriesCache.set(series.slug, { at: now, series });
      for (const episode of series.episodes) {
        episodeCache.delete(episode.id);
        episodeCache.set(episode.id, { at: now, episode, seriesTitle: series.title });
      }
    }
    pruneMap(seriesCache, MAX_SERIES_CACHE_ENTRIES);
    pruneMap(episodeCache, MAX_EPISODE_CACHE_ENTRIES);
  };

  const fetchGrouped = async (query?: string): Promise<GroupedTorrentSeries[]> => {
    const key = (query ?? '').trim().toLowerCase();
    const cached = feedCache.get(key);
    if (cached && Date.now() - cached.at < FEED_CACHE_TTL_MS) {
      return cached.series;
    }
    try {
      const items = await fetchIndexerFeed(
        { url: config.url, format: config.format, apiKey: config.apiKey },
        {
          query: query?.trim() || undefined,
          limit: 100,
          allowLocal: deps.getAllowLocalIndexers(),
        },
      );
      const grouped = groupTorrentItems(items);
      feedCache.delete(key);
      feedCache.set(key, { at: Date.now(), series: grouped });
      pruneMap(feedCache, MAX_FEED_CACHE_ENTRIES);
      rememberSeries(grouped);
      return grouped;
    } catch (error) {
      throw classifyFeedError(error);
    }
  };

  const toMangas = (series: GroupedTorrentSeries): Mangas => ({
    id: series.slug,
    slug: series.slug,
    title: series.title,
    source: sourceId,
    thumbnail_url: series.thumbnailUrl,
  });

  const toChapters = (series: GroupedTorrentSeries): Chapters[] =>
    series.episodes.map((episode) => {
      const primary = episode.releases[0];
      return {
        id: episode.id,
        name: episode.name,
        url: primary?.magnet || primary?.torrentUrl || primary?.link || '',
        chapter_number: episode.episodeNumber,
        scanlator: episode.scanlator,
        last_page_read: 0,
        release_date: episode.releaseDate,
        pages: [],
      };
    });

  const paginateSeries = (
    seriesList: GroupedTorrentSeries[],
    pagination?: SourcePageRequest,
  ): SourceCataloguePage => {
    const offset = parseOffsetCursor(pagination?.cursor);
    const limit = Math.min(Math.max(pagination?.limit ?? DEFAULT_PAGE_LIMIT, 1), 100);
    const slice = seriesList.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const hasMore = slice.length > 0 && nextOffset < seriesList.length;
    return {
      items: slice.map(toMangas),
      hasMore,
      ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
    };
  };

  const resolveSeries = async (slug: string): Promise<GroupedTorrentSeries> => {
    const cached = seriesCache.get(slug);
    if (cached && Date.now() - cached.at < ENTITY_CACHE_TTL_MS) {
      return cached.series;
    }

    // Try searching the indexer using the humanised slug, then fall back to the latest feed.
    const searchHint = slug.replace(/-/g, ' ').trim();
    if (searchHint) {
      const searched = await fetchGrouped(searchHint);
      const exact = searched.find((entry) => entry.slug === slug);
      if (exact) return exact;
      if (searched.length > 0 && !slug.startsWith('series-')) {
        return searched[0];
      }
    }

    const latest = await fetchGrouped();
    const fromLatest = latest.find((entry) => entry.slug === slug);
    if (fromLatest) return fromLatest;

    throw new TorrentSourceError(
      'NOT_FOUND',
      `Could not find "${slug}" on torrent indexer ${config.name}.`,
    );
  };

  const baseMethods = {
    id: sourceId,
    name: config.name,
    lang: config.lang,
    base_url: baseUrl,
    isNSFW: config.isNSFW,

    async getCapabilities(): Promise<SourceCapabilities> {
      return {
        latest: true,
        search: true,
        filters: true,
        languageFilter: false,
        urlSearch: false,
        nativePagination: true,
      };
    },

    async fetchMangaPage(
      _category?: string,
      pagination?: SourcePageRequest,
      filters?: Record<string, FilterValue>,
    ): Promise<SourceCataloguePage> {
      const series = applyTorrentFilters(await fetchGrouped(), filters);
      return paginateSeries(series, pagination);
    },

    async searchMangaPage(
      query?: string,
      pagination?: SourcePageRequest,
      filters?: Record<string, FilterValue>,
    ): Promise<SourceCataloguePage> {
      const series = applyTorrentFilters(await fetchGrouped(query), filters);
      return paginateSeries(series, pagination);
    },

    async fetchManga(
      _category?: string,
      pagination?: { limit: number; offset: number },
      filters?: Record<string, FilterValue>,
    ) {
      const series = applyTorrentFilters(await fetchGrouped(), filters);
      const offset = pagination?.offset ?? 0;
      const limit = pagination?.limit ?? DEFAULT_PAGE_LIMIT;
      return series.slice(offset, offset + limit).map(toMangas);
    },

    async searchManga(
      query?: string,
      pagination?: { limit: number; offset: number },
      filters?: Record<string, FilterValue>,
    ) {
      const series = applyTorrentFilters(await fetchGrouped(query), filters);
      const offset = pagination?.offset ?? 0;
      const limit = pagination?.limit ?? DEFAULT_PAGE_LIMIT;
      return series.slice(offset, offset + limit).map(toMangas);
    },

    async fetchMangaDetails(mangaId: string): Promise<MangaDetails> {
      const series = await resolveSeries(mangaId);
      const releaseCount = series.episodes.reduce((sum, ep) => sum + ep.releases.length, 0);
      const summary = [
        `Indexed from ${config.name} (${config.format.toUpperCase()}).`,
        `${series.episodes.length} ${series.episodes.length === 1 ? 'episode' : 'episodes'} (${releaseCount} ${releaseCount === 1 ? 'release' : 'releases'}).`,
      ].join(' ');
      return {
        ...toMangas(series),
        groups: series.groups,
        description: summary,
        genres: [],
        status: 'ONGOING',
        chapters: toChapters(series),
      };
    },

    async fetchChapters(mangaId: string): Promise<Chapters[]> {
      const series = await resolveSeries(mangaId);
      return toChapters(series);
    },

    async fetchMangaUpdates(mangaSlug: string): Promise<Chapters[]> {
      // Force fresh lookup for update checks.
      seriesCache.delete(mangaSlug);
      const series = await resolveSeries(mangaSlug);
      return toChapters(series);
    },

    async getFilters() {
      return TORRENT_FILTERS;
    },
  };

  if (config.kind === 'manga') {
    const mangaSource: MangaSource = {
      ...baseMethods,
      kind: 'manga',
      async fetchChapterPages() {
        throw new TorrentSourceError(
          'UPSTREAM_ERROR',
          'Direct page reading for manga torrent archives is not supported yet. Configure an anime torrent indexer with TorrServer to stream video.',
        );
      },
    };
    return mangaSource;
  }

  const animeSource: AnimeSource = {
    ...baseMethods,
    kind: 'anime',
    async fetchEpisodeStreams(episodeId: string, mangaSlug?: string): Promise<EpisodeStreams> {
      const connection = deps.getTorrServerConnection();
      if (!connection) {
        throw new TorrentSourceError(
          'UPSTREAM_ERROR',
          'TorrServer is not configured. Add your TorrServer URL in Settings › Extensions › Torrent sources to stream torrent episodes.',
        );
      }

      let cached = episodeCache.get(episodeId);
      if (!cached && mangaSlug) {
        try {
          await resolveSeries(mangaSlug);
          cached = episodeCache.get(episodeId);
        } catch {
          // Fall through to btih reconstruction below.
        }
      }

      interface StreamCandidate {
        link: string;
        title: string;
        resolution: string | null;
        group: string | null;
        episodeNumber: number | null;
        isBatch: boolean;
      }

      const candidates: StreamCandidate[] = [];
      if (cached) {
        for (const release of cached.episode.releases.slice(0, 3)) {
          const link = release.magnet || release.torrentUrl;
          if (!link) continue;
          candidates.push({
            link,
            title: release.title,
            resolution: release.parsed.resolution,
            group: release.parsed.group,
            episodeNumber: cached.episode.episodeNumber,
            isBatch: cached.episode.isBatch,
          });
        }
      } else {
        const btihMatch = /^btih:([a-fA-F0-9]{40})(?::(\d+(?:\.\d+)?))?$/.exec(episodeId);
        if (btihMatch) {
          const hash = btihMatch[1].toLowerCase();
          const epNum = btihMatch[2] ? Number(btihMatch[2]) : null;
          candidates.push({
            link: buildMagnetUri(hash),
            title: mangaSlug ? `${mangaSlug} ${epNum ?? ''}`.trim() : hash,
            resolution: null,
            group: null,
            episodeNumber: epNum,
            isBatch: false,
          });
        }
      }

      if (candidates.length === 0) {
        throw new TorrentSourceError(
          'NOT_FOUND',
          'Torrent link for this episode is no longer available. Refresh the episode list and try again.',
        );
      }

      const streams: EpisodeStream[] = [];
      let lastError: unknown = null;

      const allowLocal = deps.getAllowLocalIndexers();
      for (const candidate of candidates) {
        try {
          let torrLink = candidate.link;
          if (!torrLink.toLowerCase().startsWith('magnet:')) {
            // Never pass an unvalidated remote indexer URL directly to TorrServer (indirect SSRF).
            // Download and decode the .torrent on the server with SSRF guards, then hand TorrServer
            // the safe magnet URI derived from its bencoded info_hash.
            const rawTorrent = await downloadTorrentFile(torrLink, allowLocal);
            torrLink = decodeTorrentBuffer(rawTorrent).magnet;
          }
          const stat = await addTorrentToTorrServer(connection, torrLink, candidate.title);
          const videoFiles = stat.files.filter((file) => isVideoFilePath(file.path));
          const pool = videoFiles.length > 0 ? videoFiles : stat.files;

          if (pool.length === 0) {
            // Fallback to file index 1 when metadata hasn't listed individual files yet.
            streams.push({
              url: buildTorrentProxyStreamPath(stat.hash, 1, 'video.mp4'),
              type: 'mp4',
              quality: formatQualityLabel(candidate.resolution, candidate.group),
            });
            continue;
          }

          let selected = pool;
          if (pool.length > 1 && candidate.episodeNumber !== null && !candidate.isBatch) {
            const matched = pool.filter(
              (file) =>
                parseReleaseTitle(path.basename(file.path)).episodeNumber ===
                candidate.episodeNumber,
            );
            selected =
              matched.length > 0
                ? matched
                : [...pool].sort((a, b) => b.length - a.length).slice(0, 1);
          } else if (pool.length > 1 && !candidate.isBatch) {
            selected = [...pool].sort((a, b) => b.length - a.length).slice(0, 1);
          } else if (pool.length > 10) {
            selected = pool.slice(0, 10);
          }

          for (const file of selected) {
            const fileName = path.basename(file.path) || 'video.mp4';
            const parsedFile = parseReleaseTitle(fileName);
            streams.push({
              url: buildTorrentProxyStreamPath(stat.hash, file.index, fileName),
              type: /\.m3u8(\?|$)/i.test(fileName) ? 'hls' : 'mp4',
              quality: formatQualityLabel(
                candidate.resolution ?? parsedFile.resolution,
                candidate.group ?? parsedFile.group,
                selected.length > 1 ? fileName.slice(0, 40) : 'Torrent',
              ),
            });
          }
        } catch (error) {
          lastError = error;
        }
      }

      if (streams.length === 0) {
        throw classifyFeedError(
          lastError ?? new TorrServerError('NOT_FOUND', 'No playable video files found in torrent'),
        );
      }

      return { streams: streams.slice(0, 20), subtitles: [] };
    },
  };

  return animeSource;
}
