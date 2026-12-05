import { request } from './client.js';

/** The anime engine Projekt Manga installs and runs (server: services/animeEngine/managed.ts). */
export interface AnimeEngineStatus {
  state: 'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';
  /** False where no Java runtime is published for this platform. */
  supported: boolean;
  /** An engine named by ANIME_ENGINE_URL is in use; this one is left alone. */
  external: boolean;
  version: string | null;
  download: { step: 'engine' | 'runtime' | 'unpack'; received: number; total: number | null } | null;
  error: string | null;
  lastLines: string[];
  diskBytes: number;
  startWithServer: boolean | null;
  repository: string;
  licenses: ReadonlyArray<{ name: string; license: string; url: string }>;
}

export const getAnimeEngine = (signal?: AbortSignal) =>
  request<AnimeEngineStatus>('/anime-engine', { signal, cache: 'no-store' });

export const installAnimeEngine = () =>
  request<AnimeEngineStatus>('/anime-engine/install', { method: 'POST' });

export const cancelAnimeEngineInstall = () =>
  request<AnimeEngineStatus>('/anime-engine/cancel', { method: 'POST' });

export const startAnimeEngine = () =>
  request<AnimeEngineStatus>('/anime-engine/start', { method: 'POST', timeoutMs: 150_000 });

export const stopAnimeEngine = () =>
  request<AnimeEngineStatus>('/anime-engine/stop', { method: 'POST' });

export const removeAnimeEngine = (keepData: boolean) =>
  request<AnimeEngineStatus>('/anime-engine', {
    method: 'DELETE',
    query: { keep_data: keepData ? 'true' : 'false' },
  });

export const setAnimeEngineStartWithServer = (startWithServer: boolean) =>
  request<AnimeEngineStatus>('/anime-engine/settings', {
    method: 'PUT',
    body: { start_with_server: startWithServer },
  });
