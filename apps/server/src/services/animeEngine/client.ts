import type { SourceErrorCode } from '@projekt-manga/types';
import { managedAnimeEngineConnection } from './managed.js';

/**
 * The anime engine (projektmanga-anime-engine): a separate JVM process that runs Aniyomi
 * anime extensions and answers JSON on the loopback interface.
 *
 * The app installs and runs one itself (managed.ts). ANIME_ENGINE_URL and ANIME_ENGINE_TOKEN
 * name an engine run by hand instead, which then takes precedence.
 */

export const ANIME_ENGINE_PREFIX = 'aniyomi-';

/** A classified failure, read by verifiedSource like any source's own SourceError. */
export class AnimeEngineError extends Error {
  readonly code: SourceErrorCode;
  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'AnimeEngineError';
    this.code = code;
  }
}

export interface AnimeEngineConnection {
  url: string;
  token: string;
}

export function animeEngineConnection(): AnimeEngineConnection | null {
  const url = process.env.ANIME_ENGINE_URL?.trim().replace(/\/+$/, '');
  const token = process.env.ANIME_ENGINE_TOKEN?.trim();
  if (url) return token ? { url, token } : null;
  return managedAnimeEngineConnection();
}

/** One call into the engine. Extension calls go out to real sites, so they get a long timeout. */
export async function animeEngineRequest<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const connection = animeEngineConnection();
  if (!connection) {
    throw new AnimeEngineError('UPSTREAM_ERROR', "The anime engine isn't running");
  }
  let response: Response;
  try {
    response = await fetch(`${connection.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${connection.token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });
  } catch (error) {
    throw new AnimeEngineError(
      error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      "The anime engine isn't reachable",
    );
  }
  const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok) {
    const message =
      typeof data?.error === 'string' && data.error
        ? data.error
        : `The anime engine answered ${response.status}`;
    throw new AnimeEngineError(response.status === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR', message);
  }
  return data as T;
}
