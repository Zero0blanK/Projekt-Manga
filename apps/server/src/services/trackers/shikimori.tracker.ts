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
  TrackerRefreshResult,
  TrackerTokens,
} from './tracker.interface.js';

/**
 * Shikimori: standard OAuth2 authorization-code flow (no PKCE) with short-lived access
 * tokens and a refresh grant — the same shape as MyAnimeList. Needs an app registered at
 * shikimori.io/oauth/applications (SHIKIMORI_CLIENT_ID/SECRET/REDIRECT_URI). Shikimori
 * also requires every request to carry a User-Agent naming that registered application;
 * SHIKIMORI_USER_AGENT overrides the default.
 *
 * Reads go through the GraphQL API, which Shikimori recommends over the outdated v2 REST
 * API. Its GraphQL has no mutations, so list entries ("user rates") are still written
 * through /api/v2/user_rates.
 */

const BASE_URL = 'https://shikimori.io';
const AUTHORIZE_URL = `${BASE_URL}/oauth/authorize`;
const TOKEN_URL = `${BASE_URL}/oauth/token`;
const GRAPHQL_URL = `${BASE_URL}/api/graphql`;

export interface ShikimoriTitle {
  id: string;
  name: string;
  russian?: string | null;
  poster?: { previewUrl?: string | null } | null;
  kind?: string | null;
  status?: string | null;
  airedOn?: { year?: number | null } | null;
  chapters?: number;
  episodes?: number;
  episodesAired?: number;
}

export interface ShikimoriUserRate {
  id: string;
  status: string;
  chapters?: number;
  episodes?: number;
  score: number;
  updatedAt: string | null;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new ServiceUnavailableError(`${name} is not configured`);
  return value;
}

function userAgent(): string {
  return process.env.SHIKIMORI_USER_AGENT || 'ProjektManga';
}

async function postToken(fields: Record<string, string>) {
  try {
    const response = await requestWithRetry(() =>
      axios.post<{ access_token: string; refresh_token?: string; expires_in?: number }>(
        TOKEN_URL,
        new URLSearchParams({
          client_id: requireEnv('SHIKIMORI_CLIENT_ID'),
          client_secret: requireEnv('SHIKIMORI_CLIENT_SECRET'),
          ...fields,
        }),
        {
          timeout: 15000,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': userAgent(),
          },
        },
      ),
    );
    return response.data;
  } catch (error) {
    toTrackerError(error, 'Shikimori token');
  }
}

async function graphql<T>(
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  let response;
  try {
    response = await requestWithRetry(() =>
      axios.post<{ data?: T; errors?: { message: string }[] }>(
        GRAPHQL_URL,
        { query, variables },
        {
          timeout: 15000,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': userAgent(),
            'Content-Type': 'application/json',
          },
        },
      ),
    );
  } catch (error) {
    toTrackerError(error, 'Shikimori');
  }
  const { data, errors } = response.data;
  if (errors?.length || !data) {
    throw new UpstreamError(
      `Shikimori API error: ${errors?.map((e) => e.message).join(', ') || 'empty response'}`,
    );
  }
  return data;
}

/** REST, for the writes GraphQL can't do. */
async function api<T>(
  method: 'post' | 'patch',
  accessToken: string,
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    const response = await requestWithRetry(() =>
      axios.request<T>({
        method,
        url: `${BASE_URL}/api${path}`,
        data: body,
        timeout: 15000,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': userAgent(),
          'Content-Type': 'application/json',
        },
      }),
    );
    return response.data;
  } catch (error) {
    toTrackerError(error, 'Shikimori');
  }
}

type User = { id: string; nickname: string };

async function whoami(accessToken: string): Promise<User> {
  const { currentUser } = await graphql<{ currentUser: User | null }>(
    accessToken,
    'query { currentUser { id nickname } }',
  );
  if (!currentUser) throw new UpstreamError('Shikimori did not return the signed-in user');
  return currentUser;
}

const targetTypeOf = (kind: ContentKind = 'manga'): 'Anime' | 'Manga' =>
  kind === 'anime' ? 'Anime' : 'Manga';

const listField = (kind: ContentKind = 'manga') => (kind === 'anime' ? 'animes' : 'mangas');

/** A title's `userRate` is the signed-in reader's own entry, so no user id is needed. */
function parseShikimoriMediaId(mediaId: string): number {
  if (!/^\d+$/.test(mediaId)) throw new ValidationError('Invalid Shikimori media ID');
  const id = Number(mediaId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ValidationError('Invalid Shikimori media ID');
  return id;
}

async function findRate(
  accessToken: string,
  mediaId: string,
  kind: ContentKind = 'manga',
): Promise<ShikimoriUserRate | null> {
  const safeId = String(parseShikimoriMediaId(mediaId));
  const field = listField(kind);
  const data = await graphql<Record<string, { userRate: ShikimoriUserRate | null }[]>>(
    accessToken,
    `query ($ids: String!) { ${field}(ids: $ids, limit: 1) {
      userRate { id status chapters episodes score updatedAt } } }`,
    { ids: safeId },
  );
  return data[field][0]?.userRate ?? null;
}

async function saveRate(
  accessToken: string,
  mediaId: string,
  fields: Partial<Pick<ShikimoriUserRate, 'status' | 'chapters' | 'episodes' | 'score'>>,
  kind: ContentKind = 'manga',
): Promise<void> {
  const idNum = parseShikimoriMediaId(mediaId);
  const safeId = String(idNum);
  // One request for both the reader's id (needed to create) and any existing entry.
  const field = listField(kind);
  const data = await graphql<{ currentUser: { id: string } | null } & Record<string, unknown>>(
    accessToken,
    `query ($ids: String!) { currentUser { id }
      ${field}(ids: $ids, limit: 1) { userRate { id } } }`,
    { ids: safeId },
  );
  const me = data.currentUser;
  if (!me) throw new UpstreamError('Shikimori did not return the signed-in user');
  const existing = (data[field] as { userRate: { id: string } | null }[])[0]?.userRate;
  if (existing) {
    await api('patch', accessToken, `/v2/user_rates/${existing.id}`, { user_rate: fields });
    return;
  }
  await api('post', accessToken, '/v2/user_rates', {
    user_rate: {
      user_id: Number(me.id),
      target_id: idNum,
      target_type: targetTypeOf(kind),
      status: 'watching',
      ...fields,
    },
  });
}

function expiresAt(expires_in: number | undefined): Date | null {
  return expires_in ? new Date(Date.now() + expires_in * 1000) : null;
}

// --- mapping (pure, unit-tested against recorded fixtures) ---

export function mapShikimoriSearch(data: ShikimoriTitle[]): TrackerMediaSearchResult[] {
  return data.map((m) => ({
    tracker_media_id: m.id,
    title: m.name || m.russian || m.id,
    // GraphQL poster URLs are absolute; a title without a poster has none.
    cover_image_url: m.poster?.previewUrl || null,
    format: m.kind,
    status: m.status,
    start_year: m.airedOn?.year,
    // 0 while the total is unknown.
    total_units: m.chapters || m.episodes || undefined,
    latest_unit: m.episodesAired || undefined,
  }));
}

export function mapShikimoriRate(
  rate: ShikimoriUserRate | null,
  kind: ContentKind = 'manga',
): TrackerProgress | null {
  if (!rate) return null;
  return {
    status: rate.status,
    progress: kind === 'anime' ? (rate.episodes ?? 0) : (rate.chapters ?? 0),
    // Plain 0-10 integer, 0 = unscored.
    score: rate.score > 0 ? rate.score * 10 : null,
    updated_at: rate.updatedAt ? new Date(rate.updatedAt) : null,
  };
}

// --- adapter ---

const getAuthUrl = (state: string, _codeVerifier: string): string => {
  const params = new URLSearchParams({
    client_id: requireEnv('SHIKIMORI_CLIENT_ID'),
    redirect_uri: requireEnv('SHIKIMORI_REDIRECT_URI'),
    response_type: 'code',
    scope: 'user_rates',
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
};

const exchangeCode = async (code: string, _codeVerifier: string): Promise<TrackerTokens> => {
  const { access_token, refresh_token, expires_in } = await postToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: requireEnv('SHIKIMORI_REDIRECT_URI'),
  });
  const me = await whoami(access_token);
  return {
    access_token,
    refresh_token: refresh_token ?? null,
    expires_at: expiresAt(expires_in),
    tracker_user_id: String(me.id),
    tracker_username: me.nickname,
  };
};

const refreshTokens = async (refreshToken: string): Promise<TrackerRefreshResult> => {
  const { access_token, refresh_token, expires_in } = await postToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  return {
    access_token,
    refresh_token: refresh_token ?? null,
    expires_at: expiresAt(expires_in),
  };
};

const searchMedia = async (
  accessToken: string,
  query: string,
  kind: ContentKind = 'manga',
): Promise<TrackerMediaSearchResult[]> => {
  const field = listField(kind);
  const data = await graphql<Record<string, ShikimoriTitle[]>>(
    accessToken,
    `query ($search: String!) { ${field}(search: $search, limit: 10) {
      id name russian poster { previewUrl }
      kind status airedOn { year } ${kind === 'anime' ? 'episodes episodesAired' : 'chapters'} } }`,
    { search: query },
  );
  return mapShikimoriSearch(data[field]);
};

const getProgress = async (
  accessToken: string,
  mediaId: string,
  kind: ContentKind = 'manga',
): Promise<TrackerProgress | null> =>
  mapShikimoriRate(await findRate(accessToken, mediaId, kind), kind);

// Shikimori's manga rates reuse the anime vocabulary ("watching" = reading).
const TO_SHELF: Record<string, ShelfStatus | undefined> = {
  watching: 'READING',
  rewatching: 'READING',
  planned: 'PLAN',
  completed: 'COMPLETED',
  on_hold: 'ON_HOLD',
  dropped: 'DROPPED',
};
const FROM_SHELF: Record<ShelfStatus, string> = {
  READING: 'watching',
  COMPLETED: 'completed',
  ON_HOLD: 'on_hold',
  PLAN: 'planned',
  DROPPED: 'dropped',
};

const shikimoriTracker: TrackerAdapter = {
  label: 'Shikimori',
  authKind: 'oauth',
  supportedKinds: ['manga', 'anime'],
  isConfigured: () =>
    !!process.env.SHIKIMORI_CLIENT_ID &&
    !!process.env.SHIKIMORI_CLIENT_SECRET &&
    !!process.env.SHIKIMORI_REDIRECT_URI,
  getAuthUrl,
  exchangeCode,
  refreshTokens,
  searchMedia,
  getProgress,
  updateProgress: (accessToken, mediaId, progress, kind = 'manga') =>
    saveRate(
      accessToken,
      mediaId,
      kind === 'anime' ? { episodes: progress } : { chapters: progress },
      kind,
    ),
  updateStatus: (accessToken, mediaId, status, kind = 'manga') =>
    saveRate(accessToken, mediaId, { status }, kind),
  updateScore: (accessToken, mediaId, score, kind = 'manga') =>
    saveRate(accessToken, mediaId, { score: Math.round(score / 10) }, kind),
  mapToShelfStatus: (nativeStatus) => TO_SHELF[nativeStatus] ?? null,
  mapFromShelfStatus: (shelf) => FROM_SHELF[shelf],
};

export default shikimoriTracker;
