import { announceEngineChange } from '../../../utils/libraryChanges.js';
import {
  getSuwayomiSettings,
  notifySuwayomiConnectionChange,
  setBuiltInConnectionProvider,
  setBuiltInLifecycleProviders,
} from '../settings.js';
import {
  latestFlareSolverrRelease,
  latestRuntime,
  latestServerRelease,
  type RuntimeRelease,
} from './download.js';
import {
  installEngine,
  installFlareSolverr,
  pruneFlareSolverr,
  removeEngine,
  removeFlareSolverr,
  type InstallOptions,
  type InstallProgress,
} from './install.js';
import {
  MAX_MEMORY_MB,
  MIN_MEMORY_MB,
  enginePaths,
  engineRoot,
  folderSize,
  readRecord,
  writeRecord,
  type InstalledVersions,
} from './layout.js';
import {
  FLARESOLVERR_LICENSE,
  LICENSES,
  PINNED_SERVER,
  flareSolverrRelease,
  runtimePlatform,
  type FlareSolverrRelease,
  type ServerRelease,
} from './manifest.js';
import { engineProcess, stopFlareSolverrLeftovers } from './process.js';
import { setClearanceLookup } from './cloudflare-bypass.js';
import { clearanceForSite } from '../../sourceBrowserSession.service.js';

/**
 * The extension engine as the rest of the server sees it: install, update, start, stop
 * and remove, one download at a time, and a status for Settings.
 */

export type EngineStatusState =
  'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';

export interface EngineUpdateOffer {
  server: string;
  runtime: string;
  /** A newer FlareSolverr, when it is installed and one is out. */
  flareSolverr: string | null;
}

export interface EngineStatus {
  state: EngineStatusState;
  /** Whether this computer has a Java runtime build at all. */
  supported: boolean;
  installed: InstalledVersions | null;
  download: InstallProgress | null;
  /** Set by "Check for updates" when newer versions exist. */
  update: EngineUpdateOffer | null;
  error: string | null;
  lastLines: string[];
  diskBytes: number;
  memoryMb: number | null;
  startWithServer: boolean | null;
  autoUpdate: boolean | null;
  licenses: typeof LICENSES;
  /** FlareSolverr, which passes Cloudflare checks for the engine's sources. */
  cloudflareBypass: {
    /** Whether FlareSolverr publishes a build for this computer. */
    supported: boolean;
    /** Its installed version, or null when it isn't installed. */
    installed: string | null;
    /** Installed and turned on, so it runs with the engine. */
    enabled: boolean;
    /** Whether a newer FlareSolverr installs by itself; null without the engine. */
    autoUpdate: boolean | null;
    running: boolean;
    error: string | null;
    downloadBytes: number | null;
    license: typeof FLARESOLVERR_LICENSE;
  };
}

let download: { controller: AbortController; progress: InstallProgress | null } | null = null;
let downloadError: string | null = null;
let offer: {
  server: ServerRelease;
  runtime: RuntimeRelease;
  flareSolverr: FlareSolverrRelease | null;
} | null = null;

const listeners = new Set<() => void>();

/** Called whenever the status changes (download progress, engine state). */
export function onEngineStatusChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  // Open apps and tabs re-read the status (libraryEvents.route.ts).
  announceEngineChange();
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A listener must never break the engine.
    }
  }
}

setBuiltInConnectionProvider(() => engineProcess.currentConnection());
setBuiltInLifecycleProviders({
  wake: async () => {
    const live = engineProcess.currentConnection();
    if (live) {
      engineProcess.touchActivity();
      return live;
    }
    // Wake any installed built-in engine (whether idle-sleeping, stopped with startWithServer: false,
    // or starting) so scheduled library updates and source calls never fail while the engine is asleep.
    if (download || getSuwayomiSettings()?.mode !== 'built-in' || !readRecord()) return null;
    try {
      await engineProcess.start();
    } catch (error) {
      console.warn('[Engine] Could not wake on demand:', (error as Error).message);
      return null;
    }
    const woken = engineProcess.currentConnection();
    if (woken) engineProcess.touchActivity();
    return woken;
  },
  touch: () => engineProcess.touchActivity(),
  beginActivity: () => engineProcess.beginActivity(),
  endActivity: () => engineProcess.endActivity(),
  isStandby: () => engineProcess.isStandby(),
  isInstalled: () => !download && Boolean(readRecord()),
});
// Without FlareSolverr, the engine's Cloudflare checks are answered from the app's own
// browser check (cloudflare-bypass.ts).
setClearanceLookup(clearanceForSite);
engineProcess.onChange(() => {
  notifySuwayomiConnectionChange();
  changed();
});

export async function engineStatus(): Promise<EngineStatus> {
  const record = readRecord();
  const runtime = engineProcess.status();
  const state: EngineStatusState = download
    ? 'downloading'
    : !record
      ? 'not-installed'
      : runtime.state;
  return {
    state,
    supported: runtimePlatform() !== null,
    installed: record?.active ?? null,
    download: download?.progress ?? null,
    update:
      offer && record
        ? {
            server: offer.server.version,
            runtime: offer.runtime.version,
            flareSolverr: offer.flareSolverr?.version ?? null,
          }
        : null,
    error: downloadError ?? runtime.error,
    lastLines: runtime.state === 'error' ? runtime.lastLines : [],
    diskBytes: await folderSize(engineRoot()),
    memoryMb: record?.memoryMb ?? null,
    startWithServer: record?.startWithServer ?? null,
    autoUpdate: record?.autoUpdate ?? null,
    licenses: LICENSES,
    cloudflareBypass: {
      supported: flareSolverrRelease() !== null,
      installed: record?.flareSolverr ?? null,
      enabled: Boolean(record?.flareSolverr) && !record?.flareSolverrOff,
      autoUpdate: record ? record.flareSolverrAutoUpdate !== false : null,
      running: runtime.flareSolverr.running,
      error: runtime.flareSolverr.error,
      downloadBytes: flareSolverrRelease()?.size ?? null,
      license: FLARESOLVERR_LICENSE,
    },
  };
}

export class EngineBusyError extends Error {
  constructor() {
    super('The extension engine is already downloading');
    this.name = 'EngineBusyError';
  }
}

/** Starts a download (install or update) in the background; one at a time. */
function runDownload(
  options: { server?: ServerRelease; runtime?: RuntimeRelease },
  afterwards: () => Promise<void>,
  work: (options: InstallOptions) => Promise<unknown> = installEngine,
): void {
  if (download) throw new EngineBusyError();
  const controller = new AbortController();
  download = { controller, progress: null };
  downloadError = null;
  changed();
  void (async () => {
    try {
      await work({
        ...options,
        signal: controller.signal,
        onProgress: (progress) => {
          if (download) download.progress = progress;
          changed();
        },
      });
      if (work === installEngine) offer = null;
      download = null;
      changed();
      await afterwards();
    } catch (error) {
      download = null;
      downloadError = controller.signal.aborted ? null : (error as Error).message;
      changed();
    }
  })();
}

/** Downloads and installs the pinned engine. */
export function installBuiltInEngine(): void {
  runDownload({ server: PINNED_SERVER }, async () => {
    if (getSuwayomiSettings()?.mode === 'built-in') await engineProcess.start();
  });
}

/**
 * Installs the versions "Check for updates" offered, then restarts on them: all of them, or
 * only the parts asked for, as an automatic update does. What isn't installed stays offered.
 */
export function updateBuiltInEngine(parts = { engine: true, flareSolverr: true }): void {
  if (!offer) throw new Error('Check for updates first');
  const { server, runtime } = offer;
  const record = readRecord();
  const engineChanged =
    !record || server.version !== record.active.server || runtime.version !== record.active.runtime;
  const installEngineNow = engineChanged && parts.engine;
  const flareSolverr = parts.flareSolverr ? offer.flareSolverr : null;
  const left = offer.flareSolverr && !parts.flareSolverr ? offer.flareSolverr : null;
  const rest =
    (engineChanged && !parts.engine) || left ? { server, runtime, flareSolverr: left } : null;
  runDownload(
    { server, runtime },
    async () => {
      // The FlareSolverr it replaced is removed while nothing runs from it.
      const wasRunning = engineProcess.status().state !== 'stopped';
      if (wasRunning) await engineProcess.stop();
      if (flareSolverr) await pruneFlareSolverr();
      if (wasRunning) await engineProcess.start();
    },
    async (options) => {
      if (installEngineNow) await installEngine(options);
      if (flareSolverr) await installFlareSolverr({ ...options, release: flareSolverr });
      offer = rest;
    },
  );
}

/** Restarts a running engine, so a change to what runs beside it takes effect. */
async function restartIfRunning(): Promise<void> {
  if (engineProcess.status().state === 'stopped') return;
  await engineProcess.stop();
  await engineProcess.start();
}

/** Turns the Cloudflare bypass on: downloads FlareSolverr, then restarts with it. */
export function enableCloudflareBypass(): void {
  if (!readRecord()) throw new Error('The extension engine is not installed');
  if (!flareSolverrRelease()) throw new Error('FlareSolverr has no build for this computer');
  runDownload({}, restartIfRunning, installFlareSolverr);
}

/** Uninstalls FlareSolverr (the bypass goes off) and restarts without it. */
export async function disableCloudflareBypass(): Promise<void> {
  if (!readRecord()) throw new Error('The extension engine is not installed');
  // Stopped first: Windows can't delete the files of a program that is running.
  const wasRunning = engineProcess.status().state !== 'stopped';
  if (wasRunning) await engineProcess.stop();
  await stopFlareSolverrLeftovers();
  await removeFlareSolverr();
  changed();
  if (wasRunning) await engineProcess.start();
}

export function cancelEngineDownload(): boolean {
  if (!download) return false;
  download.controller.abort();
  return true;
}

/** Compares the installed versions with the latest releases, and installs newer ones when
 * the reader left "Update automatically" on. */
export async function checkEngineUpdates(): Promise<EngineUpdateOffer | null> {
  if (download) return null;
  const record = readRecord();
  const platform = runtimePlatform();
  if (!record || !platform) return null;
  const installedFlareSolverr = record.flareSolverr ? flareSolverrRelease() : null;
  const [server, runtime, latestFlareSolverr] = await Promise.all([
    latestServerRelease(),
    latestRuntime(platform),
    installedFlareSolverr ? latestFlareSolverrRelease(installedFlareSolverr) : null,
  ]);
  const flareSolverr =
    latestFlareSolverr && latestFlareSolverr.version !== record.flareSolverr
      ? latestFlareSolverr
      : null;
  const engineChanged =
    server.version !== record.active.server || runtime.version !== record.active.runtime;
  offer = engineChanged || flareSolverr ? { server, runtime, flareSolverr } : null;
  const found = offer
    ? {
        server: server.version,
        runtime: runtime.version,
        flareSolverr: flareSolverr?.version ?? null,
      }
    : null;
  // Each part updates by itself only when its own "Update automatically" is on.
  const auto = {
    engine: engineChanged && record.autoUpdate,
    flareSolverr: Boolean(flareSolverr) && record.flareSolverrAutoUpdate !== false,
  };
  if ((auto.engine || auto.flareSolverr) && !download) updateBuiltInEngine(auto);
  else changed();
  return found;
}

export async function startBuiltInEngine(): Promise<void> {
  if (!readRecord()) throw new Error('The extension engine is not installed');
  await engineProcess.start();
}

export async function stopBuiltInEngine(): Promise<void> {
  await engineProcess.stop();
}

export async function removeBuiltInEngine(options: { keepData: boolean }): Promise<void> {
  cancelEngineDownload();
  await engineProcess.stop();
  await stopFlareSolverrLeftovers();
  await removeEngine(options);
  offer = null;
  downloadError = null;
  changed();
}

export async function updateEngineSettings(settings: {
  memoryMb?: number;
  startWithServer?: boolean;
  autoUpdate?: boolean;
  /** Turns an installed FlareSolverr on or off, keeping its files. */
  cloudflareBypass?: boolean;
  flareSolverrAutoUpdate?: boolean;
}): Promise<void> {
  const record = readRecord();
  if (!record) throw new Error('The extension engine is not installed');
  const memoryMb = settings.memoryMb ?? record.memoryMb;
  if (!Number.isInteger(memoryMb) || memoryMb < MIN_MEMORY_MB || memoryMb > MAX_MEMORY_MB) {
    throw new Error(`The memory limit must be ${MIN_MEMORY_MB}-${MAX_MEMORY_MB} MB`);
  }
  if (settings.cloudflareBypass !== undefined && !record.flareSolverr) {
    throw new Error('FlareSolverr is not installed');
  }
  const flareSolverrOff =
    settings.cloudflareBypass === undefined ? record.flareSolverrOff : !settings.cloudflareBypass;
  await writeRecord({
    ...record,
    memoryMb,
    startWithServer: settings.startWithServer ?? record.startWithServer,
    autoUpdate: settings.autoUpdate ?? record.autoUpdate,
    flareSolverrOff,
    flareSolverrAutoUpdate: settings.flareSolverrAutoUpdate ?? record.flareSolverrAutoUpdate,
  });
  changed();
  // FlareSolverr starts and stops with the engine.
  if (Boolean(flareSolverrOff) !== Boolean(record.flareSolverrOff)) await restartIfRunning();
}

export function ensureBuiltInEngineStartedInBackground(): void {
  if (download) return;
  if (getSuwayomiSettings()?.mode !== 'built-in') return;
  const record = readRecord();
  if (!record) return;
  if (engineProcess.status().state !== 'stopped') return;
  void engineProcess.start().catch((error: Error) => {
    console.warn('[Engine] Could not start on demand:', error.message);
  });
}

/** At server start: starts the built-in engine when `startWithServer` is enabled (or enters
 * lazy-boot standby only when `PROJEKT_MANGA_ENGINE_LAZY_BOOT=1` is set). */
export function bootBuiltInEngine(): void {
  if (getSuwayomiSettings()?.mode !== 'built-in') return;
  const record = readRecord();
  if (!record?.startWithServer) return;
  if (process.env.PROJEKT_MANGA_ENGINE_LAZY_BOOT === '1') {
    engineProcess.enterStandby();
    console.log('[Engine] Built-in engine in lazy-boot standby (will wake on first use)');
    return;
  }
  void engineProcess.start().catch((error: Error) => {
    console.warn('[Engine] Did not start:', error.message);
  });
}

/** At server shutdown: stops the engine before the server exits. */
export async function shutdownBuiltInEngine(): Promise<void> {
  cancelEngineDownload();
  await engineProcess.stop();
}

/** Last resort on process exit, when nothing can be awaited. */
export function killBuiltInEngineNow(): void {
  engineProcess.killNow();
}

export { enginePaths };
