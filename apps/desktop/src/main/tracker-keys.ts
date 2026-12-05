/**
 * OAuth trackers (AniList, MyAnimeList, Shikimori, Bangumi) only sign in through an app
 * registered with them, whose client id and secret belong to whoever runs the server. The
 * installer ships none (a secret inside a download isn't one), so the desktop reads them
 * from `tracker-keys.env` in its app-data directory, written by the person running it.
 */
import fs from 'node:fs';
import { parseEnv } from 'node:util';

export const TRACKER_KEYS_FILE = 'tracker-keys.env';

/** Env prefix → the `:tracker` path segment of its OAuth callback. */
const TRACKERS: Record<string, string> = {
  ANILIST: 'anilist',
  MAL: 'myanimelist',
  SHIKIMORI: 'shikimori',
  BANGUMI: 'bangumi',
  KITSU: 'kitsu',
};
const FIELDS = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI', 'USER_AGENT'];

/**
 * The tracker variables from `file`, for the API child. Only tracker keys pass, so the file
 * can't change anything else about the server. A tracker with a client id but no redirect
 * URI gets this app's own callback, which is what its registered app must list.
 */
export function readTrackerEnv(
  file: string | undefined,
  webOrigin: string,
): Record<string, string> {
  if (!file) return {};
  let parsed: Record<string, string | undefined>;
  try {
    parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[main] Could not read tracker keys:', (error as Error).message);
    }
    return {};
  }
  const env: Record<string, string> = {};
  for (const [prefix, route] of Object.entries(TRACKERS)) {
    for (const field of FIELDS) {
      const value = parsed[`${prefix}_${field}`]?.trim();
      if (value) env[`${prefix}_${field}`] = value;
    }
    if (env[`${prefix}_CLIENT_ID`] && !env[`${prefix}_REDIRECT_URI`]) {
      env[`${prefix}_REDIRECT_URI`] = `${webOrigin}/api/trackers/${route}/callback`;
    }
  }
  return env;
}
