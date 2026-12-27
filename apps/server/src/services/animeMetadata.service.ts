import axios from 'axios';
import type {
  AnimeMetadata,
  ContentKind,
  TitleCharacter,
  TitleRelation,
  TitleRelations,
} from '@projekt-manga/types';
import { searchFallback } from './titleMetadataFallback.service.js';
import { buildAniListSearchQueries } from './trackers/anilist.tracker.js';
import mangaOverrideRepository from '../repositories/mangaOverride.repository.js';
import trackerLinkRepository from '../repositories/trackerLink.repository.js';

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const ANILIST_TIMEOUT_MS = 4_500;
const CACHE_MAX_ENTRIES = 500;
const HIT_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000;
const SEARCH_CANDIDATES = 8;

type MediaType = 'ANIME' | 'MANGA';

const MEDIA_FIELDS = `
    id
    idMal
    title {
      romaji
      english
      native
    }
    synonyms
    bannerImage
    coverImage {
      extraLarge
      large
    }
    description(asHtml: false)
    format
    status
    season
    seasonYear
    startDate {
      year
    }
    episodes
    duration
    chapters
    volumes
    countryOfOrigin
    isAdult
    averageScore
    studios {
      edges {
        isMain
        node {
          name
        }
      }
    }
    staff(perPage: 8, sort: [RELEVANCE]) {
      edges {
        role
        node {
          name {
            full
          }
        }
      }
    }
    genres
    nextAiringEpisode {
      episode
      airingAt
    }
    trailer {
      id
      site
    }
`;

const SEARCH_QUERY = `
query ($search: String!, $type: MediaType, $perPage: Int) {
  Page(perPage: $perPage) {
    media(search: $search, type: $type, sort: SEARCH_MATCH) {${MEDIA_FIELDS}}
  }
}
`;

const BY_ID_QUERY = `
query ($id: Int, $idMal: Int, $type: MediaType) {
  Media(id: $id, idMal: $idMal, type: $type) {${MEDIA_FIELDS}}
}
`;

export interface AniListMedia {
  id: number;
  idMal?: number | null;
  title?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  } | null;
  synonyms?: Array<string | null> | null;
  bannerImage?: string | null;
  coverImage?: {
    extraLarge?: string | null;
    large?: string | null;
  } | null;
  description?: string | null;
  format?: string | null;
  status?: string | null;
  season?: string | null;
  seasonYear?: number | null;
  startDate?: { year?: number | null } | null;
  episodes?: number | null;
  duration?: number | null;
  chapters?: number | null;
  volumes?: number | null;
  countryOfOrigin?: string | null;
  isAdult?: boolean | null;
  averageScore?: number | null;
  studios?: {
    edges?: Array<{
      isMain?: boolean | null;
      node?: { name?: string | null } | null;
    } | null> | null;
  } | null;
  staff?: {
    edges?: Array<{
      role?: string | null;
      node?: { name?: { full?: string | null } | null } | null;
    } | null> | null;
  } | null;
  genres?: Array<string | null> | null;
  nextAiringEpisode?: {
    episode?: number | null;
    airingAt?: number | null;
  } | null;
  trailer?: {
    id?: string | null;
    site?: string | null;
  } | null;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();

const PAREN_NOISE =
  /\((?:tv|dub|sub|dubbed|subbed|uncensored|censored|bd|blu-?ray|hd|web|raw|ona|ova|movie|special|dual\s+audio|english\s+(?:dub|sub)|jp|en|1080p|720p|480p|4k)\)/gi;
const BRACKET_TAG = /\[[^\]]{1,40}\]/g;
const TRAILING_RELEASE_NOISE =
  /(?:\s*[-–—|:]\s*|\s+)(?:(?:english\s+)?(?:dub|sub|dubbed|subbed)|uncensored|censored|1080p|720p|480p|blu-?ray|bd)$/gi;
const TRAILING_SEASON_FALLBACK =
  /(?:\s*[-–—|:]\s*|\s+)(?:(?:final|the\s+final|\d+(?:st|nd|rd|th))\s+season|season\s+\d+|part\s+\d+|cour\s+\d+|s\d{1,2})\s*$/i;

/** Normalizes an anime title for AniList lookup by stripping release tags and URL-slug hashes. */
export function cleanAnimeSearchTitle(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return '';
  // Aniyomi extensions sometimes fall back to URL slugs (e.g. "oshi-no-ko-38b7"); de-slugify for lookup.
  if (!/\s/.test(cleaned) && cleaned.includes('-')) {
    cleaned = cleaned
      .replace(/-(?=[a-z0-9]*\d)[a-f0-9]{4,8}$/i, '')
      .replace(/-+/g, ' ')
      .trim();
  }
  cleaned = cleaned.replace(BRACKET_TAG, ' ');
  cleaned = cleaned.replace(PAREN_NOISE, ' ');
  cleaned = cleaned.replace(TRAILING_RELEASE_NOISE, ' ');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  return cleaned || raw.trim();
}

function stripSeasonFallback(cleaned: string): string | null {
  const stripped = cleaned.replace(TRAILING_SEASON_FALLBACK, '').replace(/\s+/g, ' ').trim();
  if (!stripped || stripped.toLowerCase() === cleaned.toLowerCase()) return null;
  return stripped;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const value = Number.parseInt(code, 10);
      return Number.isFinite(value) && value > 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const value = Number.parseInt(hex, 16);
      return Number.isFinite(value) && value > 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : '';
    })
    .replace(/&amp;/gi, '&');
}

/** Strips HTML tags and entities from AniList descriptions into clean plain text. */
export function cleanHtmlDescription(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let stripped = raw.replace(/<\s*br\s*\/?\s*>/gi, '\n').replace(/<\/\s*p\s*>/gi, '\n\n');
  // Repeat until stable, so no nesting trick can leave a tag behind.
  for (let previous = ''; previous !== stripped;) {
    previous = stripped;
    stripped = stripped.replace(/<[^>]*>/g, '');
  }
  const text = decodeHtmlEntities(stripped)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
}

const cleanStrings = (values: Array<string | null | undefined> | null | undefined) => [
  ...new Set(
    (values ?? [])
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim()),
  ),
];

function mangaStaff(media: AniListMedia): Array<{ name: string; role: string }> {
  const seen = new Set<string>();
  const staff: Array<{ name: string; role: string }> = [];
  for (const edge of media.staff?.edges ?? []) {
    const name = edge?.node?.name?.full?.trim();
    const role = edge?.role?.replace(/\s*\(.*\)\s*$/, '').trim();
    if (!name || !role || !/story|art|original creator/i.test(role)) continue;
    const key = `${name}|${role}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    staff.push({ name, role });
  }
  return staff.slice(0, 6);
}

function mapMedia(media: AniListMedia, type: MediaType): AnimeMetadata {
  const edges = (media.studios?.edges ?? []).filter(
    (edge): edge is { isMain?: boolean | null; node: { name: string } } =>
      Boolean(edge?.node?.name && edge.node.name.trim()),
  );
  const mainStudios = edges.filter((edge) => edge.isMain).map((edge) => edge.node.name.trim());
  const allStudios = edges.map((edge) => edge.node.name.trim());
  const studios = [...new Set(mainStudios.length > 0 ? mainStudios : allStudios)].slice(0, 6);

  const nextAiring =
    media.nextAiringEpisode &&
    typeof media.nextAiringEpisode.episode === 'number' &&
    typeof media.nextAiringEpisode.airingAt === 'number'
      ? {
          episode: media.nextAiringEpisode.episode,
          airingAt: media.nextAiringEpisode.airingAt,
        }
      : null;

  const trailer =
    media.trailer &&
    typeof media.trailer.id === 'string' &&
    media.trailer.id.trim().length > 0 &&
    typeof media.trailer.site === 'string' &&
    media.trailer.site.trim().length > 0
      ? {
          id: media.trailer.id.trim(),
          site: media.trailer.site.trim(),
        }
      : null;

  return {
    anilistId: media.id,
    malId: media.idMal ?? null,
    titleRomaji: media.title?.romaji ?? null,
    titleEnglish: media.title?.english ?? null,
    titleNative: media.title?.native ?? null,
    bannerImage: media.bannerImage ?? null,
    coverImage: media.coverImage?.extraLarge ?? media.coverImage?.large ?? null,
    description: cleanHtmlDescription(media.description),
    format: media.format ?? null,
    status: media.status ?? null,
    season: media.season ?? null,
    seasonYear: media.seasonYear ?? null,
    episodes: media.episodes ?? null,
    duration: media.duration ?? null,
    averageScore: media.averageScore ?? null,
    studios,
    genres: cleanStrings(media.genres),
    nextAiringEpisode: nextAiring,
    trailer,
    startYear: media.startDate?.year ?? null,
    synonyms: cleanStrings(media.synonyms).slice(0, 10),
    isAdult: media.isAdult ?? null,
    ...(type === 'MANGA'
      ? {
          chapters: media.chapters ?? null,
          volumes: media.volumes ?? null,
          countryOfOrigin: media.countryOfOrigin ?? null,
          staff: mangaStaff(media),
        }
      : {}),
  };
}

const mediaTypeOf = (kind: ContentKind): MediaType => (kind === 'anime' ? 'ANIME' : 'MANGA');

async function postAniList<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<T | null> {
  try {
    const response = await axios.post<{ data?: T }>(
      ANILIST_ENDPOINT,
      { query, variables },
      {
        timeout: ANILIST_TIMEOUT_MS,
        proxy: false,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        validateStatus: (status) => status >= 200 && status < 500,
      },
    );
    if (response.status !== 200) return null;
    return response.data?.data ?? null;
  } catch {
    return null;
  }
}

async function searchAniList(search: string, type: MediaType): Promise<AniListMedia[]> {
  const data = await postAniList<{ Page?: { media?: Array<AniListMedia | null> | null } | null }>(
    SEARCH_QUERY,
    { search, type, perPage: SEARCH_CANDIDATES },
  );
  return (data?.Page?.media ?? []).filter(
    (media): media is AniListMedia => !!media && typeof media.id === 'number',
  );
}

async function fetchAniListEntry(
  by: { id: number } | { idMal: number },
  type: MediaType,
): Promise<AniListMedia | null> {
  // Send only the requested ID; AniList treats `idMal: null` as a filter and returns nothing.
  const data = await postAniList<{ Media?: AniListMedia | null }>(BY_ID_QUERY, { ...by, type });
  const media = data?.Media;
  return media && typeof media.id === 'number' ? media : null;
}

export const normalizeName = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function bigrams(value: string): Map<string, number> {
  const compact = value.replace(/ /g, '');
  const grams = new Map<string, number>();
  for (let index = 0; index < compact.length - 1; index++) {
    const gram = compact.slice(index, index + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const left = bigrams(a);
  const right = bigrams(b);
  let total = 0;
  let shared = 0;
  for (const count of left.values()) total += count;
  for (const [gram, count] of right) {
    total += count;
    shared += Math.min(count, left.get(gram) ?? 0);
  }
  return total === 0 ? 0 : (2 * shared) / total;
}

const namesOf = (media: AniListMedia) =>
  cleanStrings([
    media.title?.romaji,
    media.title?.english,
    media.title?.native,
    ...(media.synonyms ?? []),
  ]).map(normalizeName);

const unwantedFormat = (media: AniListMedia, type: MediaType) => {
  const format = media.format?.toUpperCase();
  return type === 'ANIME' ? format === 'MUSIC' : format === 'NOVEL';
};

const SIMILAR_ENOUGH = 0.82;

const ROMAN_SEASONS: Record<string, number> = { ii: 2, iii: 3, iv: 4, vi: 6, vii: 7, viii: 8 };

/** Extracts the season number from a normalized title, or null if none. */
export function seasonNumberOf(name: string): number | null {
  return splitSeason(name).season;
}

function splitSeason(name: string): { base: string; season: number | null } {
  const patterns = [
    /\s(\d{1,2})(?:st|nd|rd|th) season\b/,
    /\sseason (\d{1,2})\b/,
    /\ss(\d{1,2})$/,
    /\s(\d{1,2})$/,
    /\s(ii|iii|iv|vi|vii|viii)$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(name);
    if (!match) continue;
    const marker = match[1]!;
    const season = ROMAN_SEASONS[marker] ?? Number(marker);
    return { base: name.replace(match[0], ' ').replace(/\s+/g, ' ').trim(), season };
  }
  return { base: name, season: null };
}

/** Selects the highest-confidence AniList match for `search`, or null if ambiguous. */
export function pickConfidentMatch(
  search: string,
  results: AniListMedia[],
  type: MediaType,
): AniListMedia | null {
  const wanted = normalizeName(search);
  if (!wanted) return null;
  const candidates = results.filter((media) => !unwantedFormat(media, type));
  const exact = candidates.find((media) => namesOf(media).includes(wanted));
  if (exact) return exact;
  // Compare base names without season markers, preferring matching season numbers.
  const want = splitSeason(wanted);
  const wantedSeason = want.season ?? 1;
  const close = candidates
    .map((media) => {
      const names = namesOf(media).map(splitSeason);
      return {
        media,
        score: Math.max(...names.map((name) => similarity(name.base, want.base))),
        sameSeason: names.some((name) => (name.season ?? 1) === wantedSeason),
      };
    })
    .filter((candidate) => candidate.score >= SIMILAR_ENOUGH)
    .sort((a, b) => Number(b.sameSeason) - Number(a.sameSeason) || b.score - a.score)[0];
  if (close) return close.media;
  const first = candidates[0];
  if (!first || wanted.replace(/ /g, '').length < 4) return null;
  const words = wanted.split(' ');
  const contains = namesOf(first).some((name) => {
    const nameWords = new Set(name.split(' '));
    return words.every((word) => nameWords.has(word));
  });
  return contains ? first : null;
}

function readCache(key: string): { hit: boolean; value: unknown } {
  const entry = cache.get(key);
  if (!entry) return { hit: false, value: null };
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return { hit: false, value: null };
  }
  // Refresh LRU recency.
  cache.delete(key);
  cache.set(key, entry);
  return { hit: true, value: entry.value };
}

function writeCache(key: string, value: unknown): void {
  cache.delete(key);
  cache.set(key, {
    value,
    expiresAt: Date.now() + (value ? HIT_TTL_MS : MISS_TTL_MS),
  });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function cached<T>(key: string, load: () => Promise<T | null>): Promise<T | null> {
  const hit = readCache(key);
  if (hit.hit) return Promise.resolve(hit.value as T | null);
  const pending = inFlight.get(key) as Promise<T | null> | undefined;
  if (pending) return pending;
  const task = load()
    .then((value) => {
      writeCache(key, value);
      return value;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

export type TitleMetadataLookup = {
  title: string;
  kind: ContentKind;
  /** Manual override ID; `0` disables AniList lookup for this title. */
  anilistId?: number | null;
  malId?: number | null;
};

const positiveId = (value: string | null | undefined) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * Which AniList entry a library title is, for this identity: the one they picked in the
 * edit dialog, else their AniList or MyAnimeList tracker link, else none (search by title).
 */
export const resolveEntry = async (
  manga_id: string,
  user_id: string | null,
): Promise<Pick<TitleMetadataLookup, 'anilistId' | 'malId'>> => {
  const override = await mangaOverrideRepository.find(manga_id, user_id);
  if (override?.anilist_id != null) return { anilistId: override.anilist_id };
  if (!user_id) return {};
  const links = await trackerLinkRepository.getForUserAndManga(user_id, manga_id);
  const anilist = positiveId(links.find((link) => link.tracker === 'ANILIST')?.tracker_media_id);
  if (anilist) return { anilistId: anilist };
  const mal = positiveId(links.find((link) => link.tracker === 'MYANIMELIST')?.tracker_media_id);
  return mal ? { malId: mal } : {};
};

/** Batched version of `resolveEntry` for release estimates, avoiding 2N+1 queries. */
export const resolveEntries = async (
  manga_ids: string[],
  user_id: string | null,
): Promise<Map<string, Pick<TitleMetadataLookup, 'anilistId' | 'malId'>>> => {
  const result = new Map<string, Pick<TitleMetadataLookup, 'anilistId' | 'malId'>>();
  if (manga_ids.length === 0) return result;
  const overrides = await mangaOverrideRepository.mapForManga(manga_ids, user_id);
  const needLinks: string[] = [];
  for (const id of manga_ids) {
    const override = overrides.get(id);
    if (override?.anilist_id != null) {
      result.set(id, { anilistId: override.anilist_id });
    } else if (user_id) {
      needLinks.push(id);
    } else {
      result.set(id, {});
    }
  }
  if (user_id && needLinks.length > 0) {
    const links = await trackerLinkRepository.getForUserAndMangas(user_id, needLinks);
    const byManga = new Map<string, typeof links>();
    for (const link of links) {
      const list = byManga.get(link.manga_id);
      if (list) list.push(link);
      else byManga.set(link.manga_id, [link]);
    }
    for (const id of needLinks) {
      const mangaLinks = byManga.get(id) ?? [];
      const anilist = positiveId(
        mangaLinks.find((link) => link.tracker === 'ANILIST')?.tracker_media_id,
      );
      if (anilist) {
        result.set(id, { anilistId: anilist });
        continue;
      }
      const mal = positiveId(
        mangaLinks.find((link) => link.tracker === 'MYANIMELIST')?.tracker_media_id,
      );
      result.set(id, mal ? { malId: mal } : {});
    }
  }
  return result;
};
/** The cache key a lookup is stored under, or null when it never reaches AniList. */
function cacheKeyOf(lookup: TitleMetadataLookup): string | null {
  const type = mediaTypeOf(lookup.kind);
  if (lookup.anilistId === 0) return null;
  if (lookup.anilistId) return `${type}:id:${lookup.anilistId}`;
  if (lookup.malId) return `${type}:mal:${lookup.malId}`;
  const cleaned = cleanAnimeSearchTitle(lookup.title);
  return cleaned ? `${type}:q:${cleaned.toLowerCase()}` : null;
}

/** What an earlier lookup already found, without asking AniList again. */
export function peekTitleMetadata(lookup: TitleMetadataLookup): AnimeMetadata | null {
  const key = cacheKeyOf(lookup);
  return key ? (readCache(key).value as AnimeMetadata | null) : null;
}

/** Fetches AniList metadata by ID, MAL ID, or confident title match (with LRU cache). */
export async function getTitleMetadata(lookup: TitleMetadataLookup): Promise<AnimeMetadata | null> {
  const type = mediaTypeOf(lookup.kind);
  const key = cacheKeyOf(lookup);
  if (!key) return null;
  if (lookup.anilistId) {
    const id = lookup.anilistId;
    return cached(key, async () => {
      const media = await fetchAniListEntry({ id }, type);
      return media ? mapMedia(media, type) : null;
    });
  }
  if (lookup.malId) {
    const idMal = lookup.malId;
    return cached(key, async () => {
      const media = await fetchAniListEntry({ idMal }, type);
      return media ? mapMedia(media, type) : null;
    });
  }

  const cleaned = cleanAnimeSearchTitle(lookup.title);
  return cached(key, async () => {
    let match = pickConfidentMatch(cleaned, await searchAniList(cleaned, type), type);
    if (!match) {
      const fallback = stripSeasonFallback(cleaned);
      if (fallback) match = pickConfidentMatch(fallback, await searchAniList(fallback, type), type);
    }
    if (match) return mapMedia(match, type);
    // Not on AniList: MangaUpdates (manga) or Kitsu (anime), held to the same match rules.
    const hits = await searchFallback(cleaned, type);
    const picked = pickConfidentMatch(
      cleaned,
      hits.map((hit) => hit.media),
      type,
    );
    const hit = hits.find((candidate) => candidate.media === picked);
    return hit ? { ...mapMedia(hit.media, type), source: hit.source } : null;
  });
}

/** Fetches AniList metadata for an anime title by search. */
export function getAnimeMetadata(rawTitle: string): Promise<AnimeMetadata | null> {
  return getTitleMetadata({ title: rawTitle, kind: 'anime' });
}

/** Returns unfiltered AniList search candidates for manual title matching. */
export async function searchTitleMetadata(
  rawTitle: string,
  kind: ContentKind,
): Promise<AnimeMetadata[]> {
  const cleaned = cleanAnimeSearchTitle(rawTitle);
  const candidates = buildAniListSearchQueries(cleaned || rawTitle);
  if (candidates.length === 0) return [];
  const type = mediaTypeOf(kind);
  for (const candidate of candidates) {
    const hits = await searchAniList(candidate, type);
    if (hits.length > 0) {
      return hits.map((media) => mapMedia(media, type));
    }
  }
  return [];
}

const RELATION_NODE_FIELDS = `
      id
      type
      format
      isAdult
      title { romaji english }
      coverImage { large }
      startDate { year }
      episodes
      averageScore`;

const RELATIONS_QUERY = `
query ($id: Int) {
  Media(id: $id) {${RELATION_NODE_FIELDS}
    relations { edges { relationType(version: 2) node {${RELATION_NODE_FIELDS} } } }
    recommendations(perPage: 10, sort: [RATING_DESC]) { nodes { mediaRecommendation {${RELATION_NODE_FIELDS} } } }
    characters(perPage: 12, sort: [ROLE, RELEVANCE, ID]) { edges { role node { id name { full } image { medium } } } }
  }
}
`;

interface AniListRelationNode {
  id: number;
  type?: string | null;
  format?: string | null;
  isAdult?: boolean | null;
  title?: { romaji?: string | null; english?: string | null } | null;
  coverImage?: { large?: string | null } | null;
  startDate?: { year?: number | null } | null;
  episodes?: number | null;
  averageScore?: number | null;
}

interface AniListRelationsMedia extends AniListRelationNode {
  relations?: {
    edges?: Array<{
      relationType?: string | null;
      node?: AniListRelationNode | null;
    } | null> | null;
  } | null;
  recommendations?: {
    nodes?: Array<{ mediaRecommendation?: AniListRelationNode | null } | null> | null;
  } | null;
  characters?: {
    edges?: Array<{
      role?: string | null;
      node?: {
        id?: number | null;
        name?: { full?: string | null } | null;
        image?: { medium?: string | null } | null;
      } | null;
    } | null> | null;
  } | null;
}

const CHARACTER_ROLES = new Set(['MAIN', 'SUPPORTING', 'BACKGROUND']);

const SKIPPED_RELATIONS = new Set(['CHARACTER']);
const SEASON_RELATIONS = new Set(['PREQUEL', 'SEQUEL']);

function mapRelationNode(
  node: AniListRelationNode | null | undefined,
  relation: string | null,
): TitleRelation | null {
  if (!node || typeof node.id !== 'number' || node.isAdult) return null;
  if (node.type !== 'ANIME' && node.type !== 'MANGA') return null;
  const title = node.title?.english?.trim() || node.title?.romaji?.trim();
  if (!title) return null;
  return {
    anilistId: node.id,
    title,
    coverImage: node.coverImage?.large ?? null,
    format: node.format ?? null,
    type: node.type,
    startYear: node.startDate?.year ?? null,
    episodes: node.episodes ?? null,
    averageScore: node.averageScore ?? null,
    relation,
  };
}

export function mapRelations(media: AniListRelationsMedia): TitleRelations {
  const self = mapRelationNode(media, null);
  const seasons: TitleRelation[] = self ? [{ ...self, current: true }] : [];
  const related: TitleRelation[] = [];
  for (const edge of media.relations?.edges ?? []) {
    const type = edge?.relationType ?? null;
    if (!type || SKIPPED_RELATIONS.has(type)) continue;
    const entry = mapRelationNode(edge?.node, type);
    if (!entry) continue;
    if (SEASON_RELATIONS.has(type) && entry.type === media.type) seasons.push(entry);
    else related.push(entry);
  }
  // Prequels before, sequels after; a missing year keeps the order AniList gave.
  const rank = (entry: TitleRelation) => (entry.current ? 1 : entry.relation === 'PREQUEL' ? 0 : 2);
  seasons.sort((a, b) => rank(a) - rank(b) || (a.startYear ?? 0) - (b.startYear ?? 0));
  const seen = new Set([media.id, ...related.map((entry) => entry.anilistId)]);
  const recommendations: TitleRelation[] = [];
  for (const node of media.recommendations?.nodes ?? []) {
    const entry = mapRelationNode(node?.mediaRecommendation, null);
    if (!entry || seen.has(entry.anilistId)) continue;
    seen.add(entry.anilistId);
    recommendations.push(entry);
  }
  const characters: TitleCharacter[] = [];
  for (const edge of media.characters?.edges ?? []) {
    const name = edge?.node?.name?.full?.trim();
    const role = edge?.role ?? '';
    if (!name || typeof edge?.node?.id !== 'number' || !CHARACTER_ROLES.has(role)) continue;
    characters.push({
      anilistId: edge.node.id,
      name,
      image: edge.node.image?.medium ?? null,
      role: role as TitleCharacter['role'],
    });
  }
  return { seasons: seasons.length > 1 ? seasons : [], related, recommendations, characters };
}

const SEASON_CHAIN_QUERY = `
query ($ids: [Int]) {
  Page(perPage: 50) {
    media(id_in: $ids) {
      id
      relations { edges { relationType(version: 2) node {${RELATION_NODE_FIELDS} } } }
    }
  }
}
`;
const SEASON_CHAIN_HOPS = 6;
const SEASON_CHAIN_MAX = 24;

// Walk prequel/sequel graph up to SEASON_CHAIN_HOPS since AniList only returns direct neighbors.
async function extendSeasonChain(relations: TitleRelations, type: string): Promise<void> {
  const seasons = relations.seasons;
  if (seasons.length === 0) return;
  const known = new Set(seasons.map((entry) => entry.anilistId));
  let frontier = seasons.filter((entry) => !entry.current).map((entry) => entry.anilistId);
  for (let hop = 0; hop < SEASON_CHAIN_HOPS && frontier.length > 0; hop++) {
    const data = await postAniList<{
      Page?: {
        media?: Array<Pick<AniListRelationsMedia, 'id' | 'relations'> | null> | null;
      } | null;
    }>(SEASON_CHAIN_QUERY, { ids: frontier });
    if (!data) break;
    const next: number[] = [];
    for (const media of data.Page?.media ?? []) {
      for (const edge of media?.relations?.edges ?? []) {
        const relation = edge?.relationType ?? '';
        if (!SEASON_RELATIONS.has(relation) || edge?.node?.type !== type) continue;
        const entry = mapRelationNode(edge.node, relation);
        if (!entry || known.has(entry.anilistId) || known.size >= SEASON_CHAIN_MAX) continue;
        known.add(entry.anilistId);
        seasons.push(entry);
        next.push(entry.anilistId);
      }
    }
    frontier = next;
  }
  // Oldest first; an entry with no year yet (announced) goes last.
  seasons.sort(
    (a, b) => (a.startYear ?? Number.MAX_SAFE_INTEGER) - (b.startYear ?? Number.MAX_SAFE_INTEGER),
  );
}

/** Fetches seasons, related entries, recommendations, and characters for an AniList ID. */
export function getTitleRelations(anilistId: number): Promise<TitleRelations | null> {
  return cached(`relations:${anilistId}`, async () => {
    const data = await postAniList<{ Media?: AniListRelationsMedia | null }>(RELATIONS_QUERY, {
      id: anilistId,
    });
    const media = data?.Media;
    if (!media || typeof media.id !== 'number') return null;
    const relations = mapRelations(media);
    await extendSeasonChain(relations, media.type ?? '');
    return relations;
  });
}

/** Clears the in-memory metadata cache (intended for tests). */
export function clearAnimeMetadataCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

export default {
  cleanAnimeSearchTitle,
  cleanHtmlDescription,
  getAnimeMetadata,
  getTitleMetadata,
  searchTitleMetadata,
  getTitleRelations,
  clearAnimeMetadataCacheForTests,
};
