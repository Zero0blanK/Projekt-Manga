import type {
  AnimeSource,
  Chapters,
  EpisodeAudioTrack,
  EpisodeStream,
  EpisodeStreamFetchOptions,
  EpisodeStreams,
  EpisodeSubtitle,
  FilterValue,
  MangaDetails,
  MangaFilter,
  Mangas,
  SourceCapabilities,
  SourceCataloguePage,
  SourcePageRequest,
} from '@projekt-manga/types';
import crypto from 'node:crypto';
import { recoverDemuxedHlsAudioTracks } from '../hlsAudioRecovery.service.js';
import { buildMagnetUri, parseMagnetUri } from '../torrent/bencode.js';
import { readTorrServerConnection } from '../torrent/registry.js';
import {
  addTorrentToTorrServer,
  buildTorrentProxyStreamPath,
  isVideoFilePath,
} from '../torrent/torrserver.js';
import { ANIME_ENGINE_PREFIX, AnimeEngineError, animeEngineRequest } from './client.js';
import { toAnimeFilterChanges, toAnimeMangaFilters, type AnimeEngineFilterDto } from './filters.js';

/** A source as the engine lists it (apps/anime-engine Api.kt SourceDto), plus its extension's
 * content warning. Ids are strings: Aniyomi's are 64-bit and would lose digits as numbers. */
export interface AnimeEngineSourceInfo {
  id: string;
  name: string;
  lang: string;
  baseUrl: string;
  supportsLatest: boolean;
  pkg: string;
  nsfw: boolean;
}

interface AnimeDto {
  url: string;
  title: string;
  thumbnailUrl?: string | null;
  description?: string | null;
  genre?: string | null;
  status?: number;
  author?: string | null;
  artist?: string | null;
}
interface PageDto {
  animes: AnimeDto[];
  hasNextPage: boolean;
}
interface EpisodeDto {
  url: string;
  name: string;
  episodeNumber: number;
  dateUpload: number;
  scanlator?: string | null;
}
interface VideoDto {
  url: string;
  quality: string;
  headers: Record<string, string>;
  subtitles: Array<{ url: string; lang: string }>;
  audioTracks?: Array<{ url: string; lang: string }>;
  audios?: Array<{ url: string; lang: string }>;
}

const FILTERS_TTL_MS = 10 * 60_000;

/**
 * Aniyomi names a title and an episode by a site path ("/anime/x-y", "?id=3"). This app puts
 * those keys in URLs and database rows, so they travel as base64url: path-safe, and the same
 * key for the same title every time.
 */
export const encodeKey = (url: string) => Buffer.from(url, 'utf8').toString('base64url');
export const decodeKey = (key: string) => Buffer.from(key, 'base64url').toString('utf8');

// The app caps stored episode keys at 512 chars (history, sync, backups); a Nyaa magnet with its
// trackers is ~1 KB. Those get a short hashed key ('~' is never base64url) mapped back to the URL.
const MAX_KEY_LENGTH = 512;
const longEpisodeUrls = new Map<string, string>();
const episodeKey = (url: string) => {
  const key = encodeKey(url);
  if (key.length <= MAX_KEY_LENGTH) return key;
  const short = `~${crypto.createHash('sha256').update(url).digest('base64url')}`;
  if (longEpisodeUrls.size >= 20_000) longEpisodeUrls.clear();
  longEpisodeUrls.set(short, url);
  return short;
};

// Nyaa-style details pages carry no title; the listing that linked to them did.
const listingTitles = new Map<string, string>();

/** SAnime.status, as Aniyomi numbers it. */
const STATUS: Record<number, string> = {
  1: 'ONGOING',
  2: 'COMPLETED',
  4: 'COMPLETED',
  5: 'CANCELLED',
  6: 'HIATUS',
};

const pageOf = (cursor: string | undefined) => {
  const page = Number(cursor ?? 1);
  return Number.isInteger(page) && page >= 1 ? page : 1;
};

const splitList = (value: string | null | undefined) =>
  (value ?? '')
    .split(/\s*,\s*/)
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * Aniyomi torrent sources (Nyaa) hand out magnets with an `index` file id; the app's TorrServer
 * turns them into a playable proxied stream, as the built-in torrent sources do.
 */
async function torrentStreamPath(magnet: string): Promise<string> {
  const connection = readTorrServerConnection();
  if (!connection) {
    throw new AnimeEngineError(
      'UPSTREAM_ERROR',
      'TorrServer is not configured. Add your TorrServer URL in Settings › Extensions › Torrent sources to stream torrent episodes.',
    );
  }
  let parsed: ReturnType<typeof parseMagnetUri>;
  try {
    parsed = parseMagnetUri(magnet);
  } catch (error) {
    throw new AnimeEngineError(
      'PARSE_ERROR',
      error instanceof Error ? error.message : 'Invalid magnet',
    );
  }
  const index =
    Number(new URLSearchParams(magnet.slice(magnet.indexOf('?') + 1)).get('index')) || 0;
  // Rebuilt from the parsed parts so only a well-formed magnet reaches TorrServer.
  const stat = await addTorrentToTorrServer(
    connection,
    buildMagnetUri(parsed.infoHash, parsed.name, parsed.trackers),
    parsed.name,
  );
  // Multi-file ids match TorrServer's (from 1); a single-file torrent is 0, so take its largest video.
  const file =
    stat.files.find((entry) => entry.index === index) ??
    [...stat.files]
      .filter((entry) => isVideoFilePath(entry.path))
      .sort((a, b) => b.length - a.length)[0];
  // No file list yet (metadata still resolving) streams by index; a list without a video can't play.
  if (!file && stat.files.length > 0) {
    throw new AnimeEngineError('NOT_FOUND', 'This torrent has no playable video file.');
  }
  return buildTorrentProxyStreamPath(
    stat.hash,
    file?.index ?? Math.max(index, 1),
    file?.path ?? 'video.mp4',
  );
}

/** The anime engine's source as one of the app's anime sources. */
export function createAnimeEngineSource(info: AnimeEngineSourceInfo): AnimeSource {
  const id = `${ANIME_ENGINE_PREFIX}${info.id}`;
  const base = `/sources/${encodeURIComponent(info.id)}`;

  const toMangas = (anime: AnimeDto): Mangas => {
    const key = encodeKey(anime.url);
    if (anime.title) {
      if (listingTitles.size >= 5000) listingTitles.clear();
      listingTitles.set(`${id}:${key}`, anime.title);
    }
    return {
      id: key,
      slug: key,
      title: anime.title,
      source: id,
      thumbnail_url: anime.thumbnailUrl ?? '',
    };
  };

  const page = async (path: string, cursor?: string): Promise<SourceCataloguePage> => {
    const current = pageOf(cursor);
    const separator = path.includes('?') ? '&' : '?';
    const result = await animeEngineRequest<PageDto>(`${path}${separator}page=${current}`);
    return {
      items: result.animes.slice(0, 200).map(toMangas),
      hasMore: result.hasNextPage && result.animes.length > 0,
      ...(result.hasNextPage && result.animes.length > 0
        ? { nextCursor: String(current + 1) }
        : {}),
    };
  };

  // An engine installed before v0.2.0 has no GET /sources/{id}/filters (answers 404); later
  // releases that do expose Aniyomi's AnimeFilterList are picked up automatically here.
  let filterCache: { at: number; filters: AnimeEngineFilterDto[] } | null = null;
  const sourceFilters = async (): Promise<AnimeEngineFilterDto[]> => {
    if (filterCache && Date.now() - filterCache.at < FILTERS_TTL_MS) {
      return filterCache.filters;
    }
    try {
      const list = await animeEngineRequest<AnimeEngineFilterDto[]>(`${base}/filters`);
      const normalized = Array.isArray(list) ? list : [];
      filterCache = { at: Date.now(), filters: normalized };
      return normalized;
    } catch (error) {
      if (error instanceof AnimeEngineError && error.code === 'NOT_FOUND') {
        filterCache = { at: Date.now(), filters: [] };
        return [];
      }
      return filterCache?.filters ?? [];
    }
  };

  const pageWithBody = async (
    path: string,
    body: unknown,
    cursor?: string,
  ): Promise<SourceCataloguePage> => {
    const current = pageOf(cursor);
    const separator = path.includes('?') ? '&' : '?';
    const result = await animeEngineRequest<PageDto>(`${path}${separator}page=${current}`, {
      method: 'POST',
      body,
    });
    return {
      items: result.animes.slice(0, 200).map(toMangas),
      hasMore: result.hasNextPage && result.animes.length > 0,
      ...(result.hasNextPage && result.animes.length > 0
        ? { nextCursor: String(current + 1) }
        : {}),
    };
  };

  const search = async (
    query: string | undefined,
    request?: SourcePageRequest,
    filters?: Record<string, FilterValue>,
  ): Promise<SourceCataloguePage> => {
    const hasFilters = Boolean(filters && Object.keys(filters).length > 0);
    if (hasFilters) {
      const changes = toAnimeFilterChanges(await sourceFilters(), filters);
      if (changes.length > 0) {
        return pageWithBody(
          `${base}/search`,
          { query: query?.trim() ?? '', filters: changes },
          request?.cursor,
        );
      }
    }
    return page(`${base}/search?q=${encodeURIComponent(query ?? '')}`, request?.cursor);
  };

  const browse = async (
    category: string | undefined,
    request?: SourcePageRequest,
    filters?: Record<string, FilterValue>,
  ): Promise<SourceCataloguePage> => {
    if (filters && Object.keys(filters).length > 0) {
      return search('', request, filters);
    }
    return page(
      `${base}/${category === 'latest' && info.supportsLatest ? 'latest' : 'popular'}`,
      request?.cursor,
    );
  };

  const episodes = async (slug: string): Promise<Chapters[]> => {
    const list = await animeEngineRequest<EpisodeDto[]>(`${base}/episodes`, {
      method: 'POST',
      body: { url: decodeKey(slug) },
    });
    // Sources list newest first and some number every episode -1; the position stands in.
    return list.map((episode, index) => ({
      id: episodeKey(episode.url),
      name: episode.name,
      url: episode.url,
      chapter_number: episode.episodeNumber > 0 ? episode.episodeNumber : list.length - index,
      scanlator: episode.scanlator ?? undefined,
      last_page_read: 0,
      release_date: episode.dateUpload > 0 ? new Date(episode.dateUpload).toISOString() : '',
      pages: [],
    }));
  };

  return {
    id,
    name: info.name,
    lang: info.lang,
    base_url: info.baseUrl,
    isNSFW: info.nsfw,
    kind: 'anime',

    async getCapabilities(): Promise<SourceCapabilities> {
      const filters = toAnimeMangaFilters(await sourceFilters());
      return {
        latest: info.supportsLatest,
        search: true,
        filters: filters.length > 0,
        languageFilter: false,
        urlSearch: false,
        nativePagination: true,
      };
    },
    fetchMangaPage: (category, request, filters) => browse(category, request, filters),
    searchMangaPage: (query, request, filters) => search(query, request, filters),
    // The offset-paged calls read the engine's pages from the start; only a first page is asked for.
    fetchManga: async (category, _pagination, filters) =>
      (await browse(category, undefined, filters)).items,
    searchManga: async (query, _pagination, filters) =>
      (await search(query, undefined, filters)).items,

    async fetchMangaDetails(slug: string): Promise<MangaDetails> {
      const url = decodeKey(slug);
      const anime = await animeEngineRequest<AnimeDto>(`${base}/details`, {
        method: 'POST',
        body: { url },
      });
      return {
        ...toMangas({ ...anime, url }),
        // A details page often leaves the title to the listing it came from.
        title:
          anime.title ||
          listingTitles.get(`${id}:${slug}`) ||
          url.split('/').filter(Boolean).pop() ||
          url,
        url,
        author: splitList(anime.author),
        artist: splitList(anime.artist),
        description: anime.description ?? '',
        genres: splitList(anime.genre),
        status: STATUS[anime.status ?? 0] ?? 'UNKNOWN',
        chapters: await episodes(slug),
      };
    },
    fetchChapters: episodes,
    fetchMangaUpdates: episodes,
    async getFilters(): Promise<MangaFilter[]> {
      return toAnimeMangaFilters(await sourceFilters());
    },

    keyFromUrl(url: string): string | null {
      if (!url) return null;
      const encoded = encodeKey(url);
      return encoded.length <= 512 ? encoded : null;
    },

    async fetchEpisodeStreams(
      episodeId: string,
      mangaSlug?: string,
      options?: EpisodeStreamFetchOptions,
    ): Promise<EpisodeStreams> {
      let url = episodeId.startsWith('~') ? longEpisodeUrls.get(episodeId) : decodeKey(episodeId);
      if (url === undefined && mangaSlug) {
        // A hashed key outlives the server's memory; listing the episodes maps it again.
        await episodes(mangaSlug);
        url = longEpisodeUrls.get(episodeId);
      }
      if (url === undefined) {
        throw new AnimeEngineError(
          'NOT_FOUND',
          'This episode link is no longer known. Reopen the title to refresh its episodes.',
        );
      }
      const videosPath = options?.firstOnly ? `${base}/videos?first=1` : `${base}/videos`;
      const videos = await animeEngineRequest<VideoDto[]>(videosPath, {
        method: 'POST',
        body: { url },
        // Resolving several servers' videos can take a while.
        timeoutMs: 120_000,
      });
      const subtitles = new Map<string, EpisodeSubtitle>();
      const seenStreams = new Set<string>();
      const rawStreams: EpisodeStream[] = [];
      for (const video of videos) {
        const videoHeaders =
          video.headers && Object.keys(video.headers).length > 0 ? video.headers : undefined;
        for (const track of video.subtitles ?? []) {
          if (subtitles.size >= 100 || subtitles.has(track.url)) continue;
          subtitles.set(track.url, {
            url: track.url,
            lang: track.lang,
            format: /\.srt(\?|$)/i.test(track.url) ? 'srt' : 'vtt',
            ...(videoHeaders ? { headers: videoHeaders } : {}),
          });
        }
        if (rawStreams.length >= 100) continue;
        const streamKey = `${video.url}\0${video.quality ?? ''}`;
        if (seenStreams.has(streamKey)) continue;
        seenStreams.add(streamKey);
        const rawAudios = video.audioTracks ?? video.audios ?? [];
        const audioTracks: EpisodeAudioTrack[] = rawAudios
          .filter((track) => Boolean(track?.url))
          .slice(0, 20)
          .map((track) => ({
            url: track.url,
            lang: track.lang || 'Audio',
            ...(videoHeaders ? { headers: videoHeaders } : {}),
          }));
        if (video.url.toLowerCase().startsWith('magnet:')) {
          rawStreams.push({
            url: await torrentStreamPath(video.url),
            type: 'mp4',
            quality: video.quality || 'Torrent',
          });
          continue;
        }
        rawStreams.push({
          url: video.url,
          type:
            /\.m3u8(\?|$)/i.test(video.url) || video.url.toLowerCase().includes('.m3u8')
              ? 'hls'
              : 'mp4',
          quality: video.quality || undefined,
          headers: video.headers,
          ...(audioTracks.length > 0 ? { audioTracks } : {}),
        });
      }
      const streams = await recoverDemuxedHlsAudioTracks(id, rawStreams);
      return {
        streams,
        subtitles: [...subtitles.values()],
      };
    },
  };
}
