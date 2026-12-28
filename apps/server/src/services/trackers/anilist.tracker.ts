import axios from 'axios';
import type { ContentKind, ShelfStatus } from '@projekt-manga/types';
import {
  ServiceUnavailableError,
  UpstreamError,
  ValidationError,
} from '../../utils/customErrors.js';
import { requestWithRetry, toTrackerError } from './httpRetry.js';
import type {
  TrackerAdapter,
  TrackerMediaSearchResult,
  TrackerProgress,
  TrackerTokens,
} from './tracker.interface.js';

const AUTHORIZE_URL = 'https://anilist.co/api/v2/oauth/authorize';
const TOKEN_URL = 'https://anilist.co/api/v2/oauth/token';
const GRAPHQL_URL = 'https://graphql.anilist.co';

function getClientId(): string {
  const id = process.env.ANILIST_CLIENT_ID;
  if (!id) throw new ServiceUnavailableError('ANILIST_CLIENT_ID is not configured');
  return id;
}

function getClientSecret(): string {
  const secret = process.env.ANILIST_CLIENT_SECRET;
  if (!secret) throw new ServiceUnavailableError('ANILIST_CLIENT_SECRET is not configured');
  return secret;
}

function getRedirectUri(): string {
  const uri = process.env.ANILIST_REDIRECT_URI;
  if (!uri) throw new ServiceUnavailableError('ANILIST_REDIRECT_URI is not configured');
  return uri;
}

interface GraphQLResponse<T> {
  data: T;
  errors?: { message: string }[];
}

async function graphqlRequest<T>(
  accessToken: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  let response;
  try {
    response = await requestWithRetry(() =>
      axios.post<GraphQLResponse<T>>(
        GRAPHQL_URL,
        { query, variables },
        {
          timeout: 15000,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        },
      ),
    );
  } catch (error) {
    toTrackerError(error, 'AniList');
  }

  if (response.data.errors?.length) {
    throw new UpstreamError(
      `AniList API error: ${response.data.errors.map((e) => e.message).join(', ')}`,
    );
  }
  return response.data.data;
}

// AniList access tokens are long-lived (1 year) and the API has no refresh grant (see
// docs.anilist.co/guide/auth). No `refreshTokens` export here; tracker.service.ts treats an
// expired AniList token as "reconnect required".
// No PKCE either — `codeVerifier` below is accepted (interface uniformity) and ignored.

const getAuthUrl = (state: string, _codeVerifier: string): string => {
  const params = new URLSearchParams({
    client_id: getClientId(),
    redirect_uri: getRedirectUri(),
    response_type: 'code',
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
};

const exchangeCode = async (code: string, _codeVerifier: string): Promise<TrackerTokens> => {
  let tokenResponse;
  try {
    tokenResponse = await requestWithRetry(() =>
      axios.post(
        TOKEN_URL,
        {
          grant_type: 'authorization_code',
          client_id: getClientId(),
          client_secret: getClientSecret(),
          redirect_uri: getRedirectUri(),
          code,
        },
        {
          timeout: 15000,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        },
      ),
    );
  } catch (error) {
    toTrackerError(error, 'AniList token exchange');
  }

  const { access_token, refresh_token, expires_in } = tokenResponse.data as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  const viewer = await graphqlRequest<{ Viewer: { id: number; name: string } }>(
    access_token,
    `query { Viewer { id name } }`,
    {},
  );

  return {
    access_token,
    refresh_token: refresh_token ?? null,
    expires_at: expires_in ? new Date(Date.now() + expires_in * 1000) : null,
    tracker_user_id: String(viewer.Viewer.id),
    tracker_username: viewer.Viewer.name,
  };
};

const mediaTypeOf = (kind: ContentKind = 'manga'): 'ANIME' | 'MANGA' =>
  kind === 'anime' ? 'ANIME' : 'MANGA';

const ANILIST_BRACKET_NOISE = /\[[^\]]{1,48}\]/g;
const ANILIST_PAREN_NOISE =
  /\((?:official|colored|color|full\s*color|digital|webtoon|manga|manhwa|manhua|tv|dub|sub|dubbed|subbed|uncensored|censored|bd|blu-?ray|hd|web|raw|ona|ova|movie|special|dual\s+audio|english(?:\s+(?:dub|sub))?|jp|en|1080p|720p|480p|4k)\)/gi;
const ANILIST_TRAILING_NOISE =
  /(?:\s*[-–—|:]\s*|\s+)(?:(?:final|the\s+final|\d+(?:st|nd|rd|th))\s+season|season\s+\d+|part\s+\d+|cour\s+\d+|s\d{1,2}|(?:official\s+)?colored|(?:english\s+)?(?:dub|sub|dubbed|subbed)|uncensored|censored)$/gi;

/** Builds progressive fallback queries when AniList's strict full-text index returns 0 hits for long/noisy titles. */
export function buildAniListSearchQueries(raw: string): string[] {
  const candidates: string[] = [];
  const push = (value: string) => {
    const normalized = value.replace(/\s+/g, ' ').trim();
    if (normalized.length < 2) return;
    if (!candidates.some((c) => c.toLowerCase() === normalized.toLowerCase())) {
      candidates.push(normalized);
    }
  };

  const trimmed = raw.trim();
  if (!trimmed) return candidates;
  push(trimmed);

  const cleaned = trimmed
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(ANILIST_BRACKET_NOISE, ' ')
    .replace(ANILIST_PAREN_NOISE, ' ')
    .replace(ANILIST_TRAILING_NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) push(cleaned);

  const base = cleaned || trimmed;
  // Primary clause before subtitle delimiters (":", " - ", " | ", " ~ ", " / ").
  const clauseMatch = /^(.+?)(?:\s*:\s+|\s+[-|~/]\s+)/.exec(base);
  if (clauseMatch?.[1] && clauseMatch[1].trim().length >= 3) {
    push(clauseMatch[1]);
  }

  // Long multi-word titles (light novels / manhwa) often fail AniList's strict search index
  // unless shortened to the leading phrase.
  const words = base.split(/\s+/).filter(Boolean);
  if (words.length > 5) {
    const half = Math.max(3, Math.min(6, Math.ceil(words.length / 2)));
    push(words.slice(0, half).join(' '));
  }
  if (words.length > 3) {
    push(words.slice(0, 3).join(' '));
  }

  return candidates;
}

const searchMedia = async (
  accessToken: string,
  query: string,
  kind: ContentKind = 'manga',
): Promise<TrackerMediaSearchResult[]> => {
  const gql = `query ($search: String, $type: MediaType) {
      Page(perPage: 10) {
        media(search: $search, type: $type) {
          id
          title { romaji english }
          coverImage { medium }
          format status chapters episodes
          startDate { year }
          nextAiringEpisode { episode }
        }
      }
    }`;
  const mediaType = mediaTypeOf(kind);
  const queries = buildAniListSearchQueries(query);

  for (const candidate of queries) {
    const data = await graphqlRequest<{
      Page: {
        media: {
          id: number;
          title: { romaji: string; english: string | null };
          coverImage: { medium: string | null };
          format?: string | null;
          status?: string | null;
          chapters?: number | null;
          episodes?: number | null;
          startDate?: { year: number | null } | null;
          nextAiringEpisode?: { episode: number } | null;
        }[];
      };
    }>(accessToken, gql, { search: candidate, type: mediaType });

    if (data.Page.media.length > 0) {
      return data.Page.media.map((m) => ({
        tracker_media_id: String(m.id),
        title: m.title.english || m.title.romaji,
        cover_image_url: m.coverImage?.medium ?? null,
        format: m.format,
        status: m.status,
        start_year: m.startDate?.year,
        total_units: kind === 'anime' ? m.episodes : m.chapters,
        latest_unit: m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : undefined,
      }));
    }
  }

  return [];
};

function parseAniListMediaId(mediaId: string): number {
  if (!/^\d+$/.test(mediaId)) throw new ValidationError('Invalid AniList media ID');
  const id = Number(mediaId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ValidationError('Invalid AniList media ID');
  return id;
}

const getProgress = async (
  accessToken: string,
  mediaId: string,
  kind: ContentKind = 'manga',
): Promise<TrackerProgress | null> => {
  const id = parseAniListMediaId(mediaId);
  const data = await graphqlRequest<{
    Media: {
      mediaListEntry: {
        status: string;
        progress: number;
        score: number;
        updatedAt: number | null;
      } | null;
    };
  }>(
    accessToken,
    `query ($id: Int, $type: MediaType) {
      Media(id: $id, type: $type) {
        mediaListEntry { status progress score(format: POINT_100) updatedAt }
      }
    }`,
    { id, type: mediaTypeOf(kind) },
  );

  const entry = data.Media.mediaListEntry;
  if (!entry) {
    return null;
  }
  return {
    status: entry.status,
    progress: entry.progress,
    // Asked for as POINT_100, so the account's own display format doesn't matter.
    score: entry.score > 0 ? Math.round(entry.score) : null,
    // AniList's updatedAt is unix seconds, not milliseconds.
    updated_at: entry.updatedAt ? new Date(entry.updatedAt * 1000) : null,
  };
};

const updateProgress = async (
  accessToken: string,
  mediaId: string,
  progress: number,
  _kind: ContentKind = 'manga',
): Promise<void> => {
  const id = parseAniListMediaId(mediaId);
  await graphqlRequest(
    accessToken,
    `mutation ($mediaId: Int, $progress: Int) {
      SaveMediaListEntry(mediaId: $mediaId, progress: $progress) { id }
    }`,
    { mediaId: id, progress },
  );
};

const updateStatus = async (
  accessToken: string,
  mediaId: string,
  status: string,
  _kind: ContentKind = 'manga',
): Promise<void> => {
  const id = parseAniListMediaId(mediaId);
  await graphqlRequest(
    accessToken,
    `mutation ($mediaId: Int, $status: MediaListStatus) {
      SaveMediaListEntry(mediaId: $mediaId, status: $status) { id }
    }`,
    { mediaId: id, status },
  );
};

const updateScore = async (
  accessToken: string,
  mediaId: string,
  score: number,
  _kind: ContentKind = 'manga',
): Promise<void> => {
  const id = parseAniListMediaId(mediaId);
  await graphqlRequest(
    accessToken,
    `mutation ($mediaId: Int, $scoreRaw: Int) {
      SaveMediaListEntry(mediaId: $mediaId, scoreRaw: $scoreRaw) { id }
    }`,
    { mediaId: id, scoreRaw: score },
  );
};

// AniList's own status vocabulary (MediaListStatus) vs this app's ShelfStatus — REPEATING
// has no local equivalent, mapped to READING (closer than dropping the info entirely).
const TO_SHELF: Record<string, ShelfStatus | undefined> = {
  CURRENT: 'READING',
  REPEATING: 'READING',
  PLANNING: 'PLAN',
  COMPLETED: 'COMPLETED',
  DROPPED: 'DROPPED',
  PAUSED: 'ON_HOLD',
};
const FROM_SHELF: Record<ShelfStatus, string> = {
  READING: 'CURRENT',
  COMPLETED: 'COMPLETED',
  ON_HOLD: 'PAUSED',
  PLAN: 'PLANNING',
  DROPPED: 'DROPPED',
};

const mapToShelfStatus = (nativeStatus: string, _kind: ContentKind = 'manga'): ShelfStatus | null =>
  TO_SHELF[nativeStatus] ?? null;
const mapFromShelfStatus = (shelf: ShelfStatus, _kind: ContentKind = 'manga'): string =>
  FROM_SHELF[shelf];

const isConfigured = (): boolean =>
  !!process.env.ANILIST_CLIENT_ID &&
  !!process.env.ANILIST_CLIENT_SECRET &&
  !!process.env.ANILIST_REDIRECT_URI;

const anilistTracker: TrackerAdapter = {
  label: 'AniList',
  authKind: 'oauth',
  supportedKinds: ['manga', 'anime'],
  isConfigured,
  getAuthUrl,
  exchangeCode,
  searchMedia,
  getProgress,
  updateProgress,
  updateStatus,
  updateScore,
  mapToShelfStatus,
  mapFromShelfStatus,
};

export default anilistTracker;
