import type { SourceErrorCode } from '@projekt-manga/types';
import {
  animeEngineRoot,
  ensureAnimeEngineAwake,
  managedAnimeEngineConnection,
  touchAnimeEngineActivity,
} from './managed.js';
import { readProMaSolverConfig } from './solver.js';

/**
 * The unified APK extension engine (ProMa-Engines): runs Aniyomi anime and Mihon/Tachiyomi
 * manga extensions and answers JSON on the loopback interface.
 *
 * The app installs and runs one itself (managed.ts). PROMA_ENGINES_URL / PROMA_ENGINES_TOKEN
 * (or legacy ANIME_ENGINE_URL / ANIME_ENGINE_TOKEN) name an engine run by hand instead, which
 * then takes precedence.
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
  const url = (
    process.env.PROMA_ENGINES_URL?.trim() || process.env.ANIME_ENGINE_URL?.trim()
  )?.replace(/\/+$/, '');
  const token = process.env.PROMA_ENGINES_TOKEN?.trim() || process.env.ANIME_ENGINE_TOKEN?.trim();
  if (url) return token ? { url, token } : null;
  return managedAnimeEngineConnection();
}

export async function ensureAnimeEngineConnection(): Promise<AnimeEngineConnection | null> {
  const url = (
    process.env.PROMA_ENGINES_URL?.trim() || process.env.ANIME_ENGINE_URL?.trim()
  )?.replace(/\/+$/, '');
  const token = process.env.PROMA_ENGINES_TOKEN?.trim() || process.env.ANIME_ENGINE_TOKEN?.trim();
  if (url) return token ? { url, token } : null;
  const live = managedAnimeEngineConnection();
  if (live) {
    touchAnimeEngineActivity();
    return live;
  }
  return ensureAnimeEngineAwake();
}

/** One call into the engine. Extension calls go out to real sites, so they get a long timeout. */
export async function animeEngineRequest<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const connection = await ensureAnimeEngineConnection();
  if (!connection) {
    throw new AnimeEngineError('UPSTREAM_ERROR', "The anime engine isn't running");
  }
  const baseTimeoutMs = init.timeoutMs ?? 60_000;
  const solverCfg = readProMaSolverConfig(animeEngineRoot());
  const effectiveTimeoutMs =
    solverCfg.provider !== 'off'
      ? Math.max(baseTimeoutMs, (solverCfg.timeoutSecs + 25) * 1000)
      : baseTimeoutMs;
  let response: Response;
  try {
    response = await fetch(`${connection.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${connection.token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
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
