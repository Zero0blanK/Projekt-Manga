import axios from 'axios';
import type { ContentKind, ShelfStatus } from '@projekt-manga/types';
import { ServiceUnavailableError, ValidationError } from '../../utils/customErrors.js';
import { requestWithRetry, toTrackerError } from './httpRetry.js';
import type {
  TrackerAdapter,
  TrackerMediaSearchResult,
  TrackerProgress,
  TrackerTokens,
  TrackerRefreshResult,
} from './tracker.interface.js';
import { yearOf } from './tracker.interface.js';

/**
 * MyAnimeList requires MAL to approve an API application before it works at all — this
 * adapter is only reachable once MAL_CLIENT_ID is configured, same gating pattern as
 * AniList's own env-driven config.
 *
 * Unlike AniList, MAL's authorization code grant requires PKCE (only the "plain"
 * challenge method is supported — challenge and verifier are the same string) and its
 * access tokens are short-lived (1 hour) with a real refresh grant (refresh token valid
 * 1 month); see myanimelist.net/apiconfig/references/authorization.
 */

const AUTHORIZE_URL = 'https://myanimelist.net/v1/oauth2/authorize';
const TOKEN_URL = 'https://myanimelist.net/v1/oauth2/token';
const API_BASE = 'https://api.myanimelist.net/v2';

function getClientId(): string {
  const id = process.env.MAL_CLIENT_ID;
  if (!id) throw new ServiceUnavailableError('MAL_CLIENT_ID is not configured');
  return id;
}

// MAL supports both confidential clients (with a secret) and public clients (PKCE only,
// no secret) — unlike AniList, where the secret is always required.
function getClientSecret(): string | undefined {
  return process.env.MAL_CLIENT_SECRET || undefined;
}

function getRedirectUri(): string {
  const uri = process.env.MAL_REDIRECT_URI;
  if (!uri) throw new ServiceUnavailableError('MAL_REDIRECT_URI is not configured');
  return uri;
}

function tokenRequestBody(fields: Record<string, string>): URLSearchParams {
  const body = new URLSearchParams({ client_id: getClientId(), ...fields });
  const secret = getClientSecret();
  if (secret) {
    body.set('client_secret', secret);
  }
  return body;
}

async function postToken(
  body: URLSearchParams,
): Promise<{ access_token: string; refresh_token?: string; expires_in?: number }> {
  try {
    const response = await requestWithRetry(() =>
      axios.post(TOKEN_URL, body, {
        timeout: 15000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
    return response.data;
  } catch (error) {
    toTrackerError(error, 'MyAnimeList token');
  }
}

async function apiGet<T>(accessToken: string, path: string): Promise<T> {
  try {
    const response = await requestWithRetry(() =>
      axios.get<T>(`${API_BASE}${path}`, {
        timeout: 15000,
        headers: { Authorization: `Bearer ${accessToken}` },
      }),
    );
    return response.data;
  } catch (error) {
    toTrackerError(error, 'MyAnimeList');
  }
}

async function apiPatch(
  accessToken: string,
  path: string,
  fields: Record<string, string>,
): Promise<void> {
  try {
    await requestWithRetry(() =>
      axios.patch(`${API_BASE}${path}`, new URLSearchParams(fields), {
        timeout: 15000,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }),
    );
  } catch (error) {
    toTrackerError(error, 'MyAnimeList');
  }
}

const getAuthUrl = (state: string, codeVerifier: string): string => {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: getClientId(),
    code_challenge: codeVerifier,
    code_challenge_method: 'plain',
    redirect_uri: getRedirectUri(),
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
};

const exchangeCode = async (code: string, codeVerifier: string): Promise<TrackerTokens> => {
  const { access_token, refresh_token, expires_in } = await postToken(
    tokenRequestBody({
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      redirect_uri: getRedirectUri(),
    }),
  );

  const profile = await apiGet<{ id: number; name: string }>(
    access_token,
    '/users/@me?fields=name',
  );

  return {
    access_token,
    refresh_token: refresh_token ?? null,
    expires_at: expires_in ? new Date(Date.now() + expires_in * 1000) : null,
    tracker_user_id: String(profile.id),
    tracker_username: profile.name,
  };
};

const refreshTokens = async (refreshToken: string): Promise<TrackerRefreshResult> => {
  const { access_token, refresh_token, expires_in } = await postToken(
    tokenRequestBody({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  );
  return {
    access_token,
    refresh_token: refresh_token ?? null,
    expires_at: expires_in ? new Date(Date.now() + expires_in * 1000) : null,
  };
};

const resourceOf = (kind: ContentKind = 'manga'): 'anime' | 'manga' =>
  kind === 'anime' ? 'anime' : 'manga';

const progressFieldOf = (
  kind: ContentKind = 'manga',
): 'num_episodes_watched' | 'num_chapters_read' =>
  kind === 'anime' ? 'num_episodes_watched' : 'num_chapters_read';

const searchMedia = async (
  accessToken: string,
  query: string,
  kind: ContentKind = 'manga',
): Promise<TrackerMediaSearchResult[]> => {
  const data = await apiGet<{
    data: {
      node: {
        id: number;
        title: string;
        main_picture?: { medium: string };
        media_type?: string;
        status?: string;
        start_date?: string;
        num_chapters?: number;
        num_episodes?: number;
      };
    }[];
  }>(
    accessToken,
    `/${resourceOf(kind)}?q=${encodeURIComponent(query)}&limit=10&fields=id,title,main_picture,media_type,status,start_date,${kind === 'anime' ? 'num_episodes' : 'num_chapters'}`,
  );
  return data.data.map((entry) => ({
    tracker_media_id: String(entry.node.id),
    title: entry.node.title,
    cover_image_url: entry.node.main_picture?.medium ?? null,
    format: entry.node.media_type,
    status: entry.node.status,
    start_year: yearOf(entry.node.start_date),
    // 0 while the total is unknown.
    total_units: entry.node.num_chapters || entry.node.num_episodes || undefined,
  }));
};

function assertMalMediaId(mediaId: string): string {
  if (!/^\d+$/.test(mediaId) || Number(mediaId) <= 0 || !Number.isSafeInteger(Number(mediaId))) {
    throw new ValidationError('Invalid MyAnimeList media ID');
  }
  return mediaId;
}

const getProgress = async (
  accessToken: string,
  mediaId: string,
  kind: ContentKind = 'manga',
): Promise<TrackerProgress | null> => {
  const safeId = assertMalMediaId(mediaId);
  const data = await apiGet<{
    my_list_status?: {
      status: string;
      num_chapters_read?: number;
      num_episodes_watched?: number;
      score: number;
      updated_at: string;
    };
  }>(accessToken, `/${resourceOf(kind)}/${safeId}?fields=my_list_status`);

  const entry = data.my_list_status;
  if (!entry) {
    return null;
  }
  const progress =
    kind === 'anime' ? (entry.num_episodes_watched ?? 0) : (entry.num_chapters_read ?? 0);
  return {
    status: entry.status,
    progress,
    // MAL's score is a plain 0-10 integer (no per-account format like AniList) —
    // normalized to this app's fixed 0-100 scale.
    score: entry.score > 0 ? Math.round((entry.score / 10) * 100) : null,
    updated_at: entry.updated_at ? new Date(entry.updated_at) : null,
  };
};

const updateProgress = async (
  accessToken: string,
  mediaId: string,
  progress: number,
  kind: ContentKind = 'manga',
): Promise<void> => {
  const safeId = assertMalMediaId(mediaId);
  await apiPatch(accessToken, `/${resourceOf(kind)}/${safeId}/my_list_status`, {
    [progressFieldOf(kind)]: String(progress),
  });
};

const updateStatus = async (
  accessToken: string,
  mediaId: string,
  status: string,
  kind: ContentKind = 'manga',
): Promise<void> => {
  const safeId = assertMalMediaId(mediaId);
  await apiPatch(accessToken, `/${resourceOf(kind)}/${safeId}/my_list_status`, { status });
};

const updateScore = async (
  accessToken: string,
  mediaId: string,
  score: number,
  kind: ContentKind = 'manga',
): Promise<void> => {
  const safeId = assertMalMediaId(mediaId);
  const malScore = Math.round((score / 100) * 10);
  await apiPatch(accessToken, `/${resourceOf(kind)}/${safeId}/my_list_status`, {
    score: String(malScore),
  });
};

const MANGA_TO_SHELF: Record<string, ShelfStatus | undefined> = {
  reading: 'READING',
  completed: 'COMPLETED',
  on_hold: 'ON_HOLD',
  dropped: 'DROPPED',
  plan_to_read: 'PLAN',
};
const ANIME_TO_SHELF: Record<string, ShelfStatus | undefined> = {
  watching: 'READING',
  completed: 'COMPLETED',
  on_hold: 'ON_HOLD',
  dropped: 'DROPPED',
  plan_to_watch: 'PLAN',
};
const MANGA_FROM_SHELF: Record<ShelfStatus, string> = {
  READING: 'reading',
  COMPLETED: 'completed',
  ON_HOLD: 'on_hold',
  PLAN: 'plan_to_read',
  DROPPED: 'dropped',
};
const ANIME_FROM_SHELF: Record<ShelfStatus, string> = {
  READING: 'watching',
  COMPLETED: 'completed',
  ON_HOLD: 'on_hold',
  PLAN: 'plan_to_watch',
  DROPPED: 'dropped',
};

const mapToShelfStatus = (nativeStatus: string, kind: ContentKind = 'manga'): ShelfStatus | null =>
  (kind === 'anime' ? ANIME_TO_SHELF : MANGA_TO_SHELF)[nativeStatus] ?? null;
const mapFromShelfStatus = (shelf: ShelfStatus, kind: ContentKind = 'manga'): string =>
  (kind === 'anime' ? ANIME_FROM_SHELF : MANGA_FROM_SHELF)[shelf];

const isConfigured = (): boolean => !!process.env.MAL_CLIENT_ID && !!process.env.MAL_REDIRECT_URI;

const malTracker: TrackerAdapter = {
  label: 'MyAnimeList',
  authKind: 'oauth',
  supportedKinds: ['manga', 'anime'],
  isConfigured,
  getAuthUrl,
  exchangeCode,
  refreshTokens,
  searchMedia,
  getProgress,
  updateProgress,
  updateStatus,
  updateScore,
  mapToShelfStatus,
  mapFromShelfStatus,
};

export default malTracker;
