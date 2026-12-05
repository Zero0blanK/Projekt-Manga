import { request } from './client.js';

export interface AnimeEngineUpdateOffer {
  version: string;
  runtime: string;
  downloadBytes?: number;
  incremental?: boolean;
}

/** The anime engine Projekt Manga installs and runs (server: services/animeEngine/managed.ts). */
export interface AnimeEngineStatus {
  state: 'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';
  /** False where no Java runtime is published for this platform. */
  supported: boolean;
  /** An engine named by ANIME_ENGINE_URL is in use; this one is left alone. */
  external: boolean;
  version: string | null;
  runtime?: string | null;
  /** Set by "Check for updates" when newer engine or runtime releases exist. */
  update?: AnimeEngineUpdateOffer | null;
  download: {
    step: 'engine' | 'libs' | 'runtime' | 'unpack';
    received: number;
    total: number | null;
  } | null;
  error: string | null;
  lastLines: string[];
  diskBytes: number;
  startWithServer: boolean | null;
  /** Installs a newer release as soon as a check finds one (on unless turned off). */
  autoUpdate?: boolean | null;
  repository: string;
  licenses: ReadonlyArray<{ name: string; license: string; url: string }>;
}

export const getAnimeEngine = (signal?: AbortSignal) =>
  request<AnimeEngineStatus>('/anime-engine', { signal, cache: 'no-store' });

export const installAnimeEngine = () =>
  request<AnimeEngineStatus>('/anime-engine/install', { method: 'POST' });

export const cancelAnimeEngineInstall = () =>
  request<AnimeEngineStatus>('/anime-engine/cancel', { method: 'POST' });

export const checkAnimeEngineUpdates = () =>
  request<AnimeEngineStatus>('/anime-engine/check-updates', { method: 'POST' });

export const updateAnimeEngine = () =>
  request<AnimeEngineStatus>('/anime-engine/update', { method: 'POST' });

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

export const setAnimeEngineAutoUpdate = (autoUpdate: boolean) =>
  request<AnimeEngineStatus>('/anime-engine/settings', {
    method: 'PUT',
    body: { auto_update: autoUpdate },
  });
