import type { ContentKind, ShelfStatus } from '@projekt-manga/types';

export interface TrackerMediaSearchResult {
  tracker_media_id: string;
  title: string;
  cover_image_url: string | null;
  /** What the tracker says about the entry; absent or null when it doesn't. */
  format?: string | null;
  status?: string | null;
  start_year?: number | null;
  /** Chapters, or episodes for anime. */
  total_units?: number | null;
  /** The newest one out, while the total isn't known. */
  latest_unit?: number | null;
}

/** "1989-08-25" or "1989" to 1989. */
export const yearOf = (date: string | null | undefined): number | undefined =>
  Number(/^\d{4}/.exec(date ?? '')?.[0]) || undefined;

export interface TrackerProgress {
  /** Tracker-native status string. */
  status: string;
  /** Integer chapter/episode count per the tracker. */
  progress: number;
  /** Normalized 0-100 score, or null if unscored. */
  score: number | null;
  /** Tracker's last-modified timestamp for LWW comparison; null disables status pull. */
  updated_at: Date | null;
}

export interface TrackerTokens {
  access_token: string;
  refresh_token: string | null;
  expires_at: Date | null;
  tracker_user_id: string;
  tracker_username: string;
}

export interface TrackerRefreshResult {
  access_token: string;
  refresh_token: string | null;
  expires_at: Date | null;
}

export type TrackerAuthKind = 'oauth' | 'password' | 'api_key';

export interface TrackerCredentials {
  username?: string;
  password?: string;
  base_url?: string;
  api_key?: string;
}

export interface TrackerAdapter {
  label: string;
  authKind: TrackerAuthKind;
  supportedKinds: readonly ContentKind[];
  /** Returns false when required server config is missing; must not throw. */
  isConfigured(): boolean;
  /** Only on `oauth` trackers; `codeVerifier` is PKCE bookkeeping. */
  getAuthUrl?(state: string, codeVerifier: string): string;
  exchangeCode?(code: string, codeVerifier: string): Promise<TrackerTokens>;
  /** Only on `password`/`api_key` trackers; returns a token string to encrypt at rest. */
  connectWithCredentials?(credentials: TrackerCredentials): Promise<TrackerTokens>;
  /** Omitted by trackers whose tokens cannot be refreshed. */
  refreshTokens?(refreshToken: string): Promise<TrackerRefreshResult>;
  searchMedia(
    accessToken: string,
    query: string,
    kind?: ContentKind,
  ): Promise<TrackerMediaSearchResult[]>;
  getProgress(
    accessToken: string,
    mediaId: string,
    kind?: ContentKind,
  ): Promise<TrackerProgress | null>;
  updateProgress(
    accessToken: string,
    mediaId: string,
    progress: number,
    kind?: ContentKind,
  ): Promise<void>;
  updateStatus(
    accessToken: string,
    mediaId: string,
    status: string,
    kind?: ContentKind,
  ): Promise<void>;
  /** `score` is normalized 0-100; the adapter converts to the tracker's native scale. */
  updateScore(
    accessToken: string,
    mediaId: string,
    score: number,
    kind?: ContentKind,
  ): Promise<void>;
  /** Maps native status to `ShelfStatus`, or null for unrecognized values. */
  mapToShelfStatus(nativeStatus: string, kind?: ContentKind): ShelfStatus | null;
  mapFromShelfStatus(shelf: ShelfStatus, kind?: ContentKind): string;
}
