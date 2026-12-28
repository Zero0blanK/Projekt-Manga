import { request } from './client.js';

export interface AnimeEngineUpdateOffer {
  version: string;
  runtime: string;
  downloadBytes?: number;
  incremental?: boolean;
}

export type ProMaSolverProvider = 'off' | 'flaresolverr' | 'byparr';
export type ProMaFlareSolverrMode = 'managed' | 'external';

export interface ProMaSolverStatus {
  provider: ProMaSolverProvider;
  flareSolverrMode: ProMaFlareSolverrMode;
  flareSolverrUrl: string;
  byparrUrl: string;
  timeoutSecs: number;
  asResponseFallback: boolean;
  managedFlareSolverr: {
    supported: boolean;
    installed: string | null;
    running: boolean;
    downloading: boolean;
    downloadReceived?: number;
    downloadTotal?: number | null;
    downloadBytes: number | null;
    error: string | null;
    license: { name: string; license: string; url: string };
  };
  byparr: {
    defaultUrl: string;
    license: { name: string; license: string; url: string };
  };
}

export interface ProMaSolverPatch {
  provider?: ProMaSolverProvider;
  flare_solverr_mode?: ProMaFlareSolverrMode;
  flare_solverr_url?: string;
  byparr_url?: string;
  timeout_secs?: number;
  as_response_fallback?: boolean;
}

export interface ProMaSolverTestResult {
  ok: boolean;
  url: string;
  detectedProvider: 'byparr' | 'flaresolverr' | 'unknown';
  version: string | null;
  message: string;
  latencyMs: number;
  warning: string | null;
}

/** The unified ProMa-Engines engine Projekt Manga installs and runs. */
export interface AnimeEngineStatus {
  state: 'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';
  /** False where no compatible runtime is published for this platform. */
  supported: boolean;
  /** An engine named by PROMA_ENGINES_URL / ANIME_ENGINE_URL is in use; this one is left alone. */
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
  cloudflareBypass?: ProMaSolverStatus;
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

export const saveAnimeEngineSolverSettings = (solver: ProMaSolverPatch) =>
  request<AnimeEngineStatus>('/anime-engine/settings', {
    method: 'PUT',
    body: { solver },
  });

export const installAnimeEngineSolver = () =>
  request<AnimeEngineStatus>('/anime-engine/solver/install', { method: 'POST' });

export const uninstallAnimeEngineSolver = () =>
  request<AnimeEngineStatus>('/anime-engine/solver', { method: 'DELETE' });

export const testAnimeEngineSolver = (
  input?: { provider?: ProMaSolverProvider; url?: string },
  signal?: AbortSignal,
) =>
  request<ProMaSolverTestResult>('/anime-engine/solver/test', {
    method: 'POST',
    body: input ?? {},
    signal,
    timeoutMs: 15_000,
  });
