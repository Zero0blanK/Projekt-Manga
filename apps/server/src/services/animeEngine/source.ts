import type {
  AnimeSource,
  Chapters,
  EpisodeStreams,
  EpisodeSubtitle,
  MangaDetails,
  Mangas,
  SourceCapabilities,
  SourceCataloguePage,
  SourcePageRequest,
} from '@projekt-manga/types';
import { ANIME_ENGINE_PREFIX, animeEngineRequest } from './client.js';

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
}

/**
 * Aniyomi names a title and an episode by a site path ("/anime/x-y", "?id=3"). This app puts
 * those keys in URLs and database rows, so they travel as base64url: path-safe, and the same
 * key for the same title every time.
 */
export const encodeKey = (url: string) => Buffer.from(url, 'utf8').toString('base64url');
export const decodeKey = (key: string) => Buffer.from(key, 'base64url').toString('utf8');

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

/** The anime engine's source as one of the app's anime sources. */
export function createAnimeEngineSource(info: AnimeEngineSourceInfo): AnimeSource {
  const id = `${ANIME_ENGINE_PREFIX}${info.id}`;
  const base = `/sources/${encodeURIComponent(info.id)}`;

  const toMangas = (anime: AnimeDto): Mangas => {
    const key = encodeKey(anime.url);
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

  const browse = (category: string | undefined, request?: SourcePageRequest) =>
    page(
      `${base}/${category === 'latest' && info.supportsLatest ? 'latest' : 'popular'}`,
      request?.cursor,
    );
  const search = (query: string | undefined, request?: SourcePageRequest) =>
    page(`${base}/search?q=${encodeURIComponent(query ?? '')}`, request?.cursor);

  const episodes = async (slug: string): Promise<Chapters[]> => {
    const list = await animeEngineRequest<EpisodeDto[]>(`${base}/episodes`, {
      method: 'POST',
      body: { url: decodeKey(slug) },
    });
    // Sources list newest first and some number every episode -1; the position stands in.
    return list.map((episode, index) => ({
      id: encodeKey(episode.url),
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
      return {
        latest: info.supportsLatest,
        search: true,
        filters: false,
        languageFilter: false,
        urlSearch: false,
        nativePagination: true,
      };
    },
    fetchMangaPage: (category, request) => browse(category, request),
    searchMangaPage: (query, request) => search(query, request),
    // The offset-paged calls read the engine's pages from the start; only a first page is asked for.
    fetchManga: async (category) => (await browse(category)).items,
    searchManga: async (query) => (await search(query)).items,

    async fetchMangaDetails(slug: string): Promise<MangaDetails> {
      const url = decodeKey(slug);
      const anime = await animeEngineRequest<AnimeDto>(`${base}/details`, {
        method: 'POST',
        body: { url },
      });
      return {
        ...toMangas({ ...anime, url }),
        // A details page often leaves the title to the listing it came from.
        title: anime.title || url.split('/').filter(Boolean).pop() || url,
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
    getFilters: async () => [],

    async fetchEpisodeStreams(episodeId: string): Promise<EpisodeStreams> {
      const videos = await animeEngineRequest<VideoDto[]>(`${base}/videos`, {
        method: 'POST',
        body: { url: decodeKey(episodeId) },
        // Resolving several servers' videos can take a while.
        timeoutMs: 120_000,
      });
      const subtitles = new Map<string, EpisodeSubtitle>();
      for (const video of videos) {
        for (const track of video.subtitles) {
          if (subtitles.has(track.url)) continue;
          subtitles.set(track.url, {
            url: track.url,
            lang: track.lang,
            format: /\.srt(\?|$)/i.test(track.url) ? 'srt' : 'vtt',
          });
        }
      }
      return {
        streams: videos.map((video) => ({
          url: video.url,
          type: /\.m3u8(\?|$)/i.test(video.url) ? 'hls' : 'mp4',
          quality: video.quality || undefined,
          headers: video.headers,
        })),
        subtitles: [...subtitles.values()],
      };
    },
  };
}
