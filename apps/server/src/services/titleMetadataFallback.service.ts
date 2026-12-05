import axios from 'axios';
import type { AnimeMetadata } from '@projekt-manga/types';
import type { AniListMedia } from './animeMetadata.service.js';

/**
 * Where a title's details come from when AniList has no confident match: MangaUpdates for
 * manga (it lists far more manhwa and manhua), Kitsu for anime. Public search only, no
 * account. Results are shaped like AniList's (with id 0) so the same matcher and mapper
 * apply; `source` says where they came from.
 */

export type FallbackHit = { media: AniListMedia; source: NonNullable<AnimeMetadata['source']> };

const TIMEOUT_MS = 4_500;
const CANDIDATES = 8;

interface MangaUpdatesRecord {
  series_id: number;
  title?: string | null;
  url?: string | null;
  description?: string | null;
  image?: { url?: { original?: string | null; thumb?: string | null } | null } | null;
  type?: string | null;
  year?: string | null;
  bayesian_rating?: number | null;
  genres?: Array<{ genre?: string | null } | null> | null;
}

const COUNTRY_BY_TYPE: Record<string, string> = {
  manga: 'JP',
  manhwa: 'KR',
  manhua: 'CN',
};

export function fromMangaUpdates(
  results: Array<{ record?: MangaUpdatesRecord | null; hit_title?: string | null }>,
): FallbackHit[] {
  return results.flatMap(({ record, hit_title }) => {
    if (!record?.title || !record.url) return [];
    const type = record.type?.toLowerCase() ?? '';
    const year = Number.parseInt(record.year ?? '', 10);
    const media: AniListMedia = {
      id: 0,
      title: { english: record.title },
      // The name the search matched, when it was another of the series' names.
      synonyms: hit_title && hit_title !== record.title ? [hit_title] : [],
      coverImage: { large: record.image?.url?.original ?? null },
      description: record.description ?? null,
      format: type.includes('novel') ? 'NOVEL' : type === 'one-shot' ? 'ONE_SHOT' : 'MANGA',
      startDate: { year: Number.isFinite(year) ? year : null },
      countryOfOrigin: COUNTRY_BY_TYPE[type] ?? null,
      averageScore:
        typeof record.bayesian_rating === 'number' && record.bayesian_rating > 0
          ? Math.round(record.bayesian_rating * 10)
          : null,
      genres: (record.genres ?? []).map((genre) => genre?.genre ?? null),
    };
    return [{ media, source: { tracker: 'MANGAUPDATES', name: 'MangaUpdates', url: record.url } }];
  });
}

interface KitsuEntry {
  id: string;
  attributes?: {
    slug?: string | null;
    canonicalTitle?: string | null;
    titles?: Record<string, string | null> | null;
    abbreviatedTitles?: Array<string | null> | null;
    synopsis?: string | null;
    averageRating?: string | null;
    startDate?: string | null;
    status?: string | null;
    subtype?: string | null;
    episodeCount?: number | null;
    episodeLength?: number | null;
    posterImage?: { original?: string | null; large?: string | null } | null;
    coverImage?: { original?: string | null; large?: string | null } | null;
    youtubeVideoId?: string | null;
    nsfw?: boolean | null;
  } | null;
}

const KITSU_STATUS: Record<string, string> = {
  finished: 'FINISHED',
  current: 'RELEASING',
  upcoming: 'NOT_YET_RELEASED',
  unreleased: 'NOT_YET_RELEASED',
  tba: 'NOT_YET_RELEASED',
};

export function fromKitsu(data: KitsuEntry[]): FallbackHit[] {
  return data.flatMap(({ id, attributes: a }) => {
    if (!a?.canonicalTitle) return [];
    const year = Number.parseInt(a.startDate?.slice(0, 4) ?? '', 10);
    const rating = Number.parseFloat(a.averageRating ?? '');
    const media: AniListMedia = {
      id: 0,
      title: {
        romaji: a.titles?.en_jp ?? a.canonicalTitle,
        english: a.titles?.en ?? null,
        native: a.titles?.ja_jp ?? null,
      },
      synonyms: [a.canonicalTitle, ...(a.abbreviatedTitles ?? [])],
      bannerImage: a.coverImage?.original ?? a.coverImage?.large ?? null,
      coverImage: {
        extraLarge: a.posterImage?.original ?? null,
        large: a.posterImage?.large ?? null,
      },
      description: a.synopsis ?? null,
      format: a.subtype ? a.subtype.toUpperCase() : null,
      status: KITSU_STATUS[a.status ?? ''] ?? null,
      seasonYear: Number.isFinite(year) ? year : null,
      startDate: { year: Number.isFinite(year) ? year : null },
      episodes: a.episodeCount ?? null,
      duration: a.episodeLength ?? null,
      isAdult: a.nsfw ?? null,
      averageScore: Number.isFinite(rating) ? Math.round(rating) : null,
      trailer: a.youtubeVideoId ? { id: a.youtubeVideoId, site: 'youtube' } : null,
    };
    const url = `https://kitsu.app/anime/${a.slug || id}`;
    return [{ media, source: { tracker: 'KITSU', name: 'Kitsu', url } }];
  });
}

/** Candidates for a title AniList had nothing confident for; [] on any failure. */
export async function searchFallback(
  search: string,
  type: 'ANIME' | 'MANGA',
): Promise<FallbackHit[]> {
  try {
    if (type === 'MANGA') {
      const response = await axios.post(
        'https://api.mangaupdates.com/v1/series/search',
        { search, perpage: CANDIDATES },
        { timeout: TIMEOUT_MS, proxy: false },
      );
      return fromMangaUpdates(response.data?.results ?? []);
    }
    const response = await axios.get('https://kitsu.app/api/edge/anime', {
      params: { 'filter[text]': search, 'page[limit]': CANDIDATES },
      headers: { Accept: 'application/vnd.api+json' },
      timeout: TIMEOUT_MS,
      proxy: false,
    });
    return fromKitsu(response.data?.data ?? []);
  } catch {
    return [];
  }
}
