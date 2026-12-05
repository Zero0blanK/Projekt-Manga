/**
 * Application health facts only the desktop main process can see, for the diagnostic report.
 *
 * Intentionally minimizes host/machine telemetry: no paths, no OS build/edition, no CPU
 * model, no display geometry, no locale, no system RAM/disk totals, and no GPU hardware
 * fingerprints. Only platform/arch and the app's own process, database, update, and log
 * health cross the IPC boundary.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { getDb } from './db/connection';
import { readLog } from './log-buffer';
import { getServerStatus, type ServerProcessStatus } from './servers';
import { getUpdateState } from './updater';
import { getDesktopPreferences } from './desktop-preferences';
import { getAppLockState } from './app-lock';
import { getCachedSession } from './auth-cache';

/** A failure during start-up, kept for the report after the console has scrolled past. */
export interface StartupError {
  at: string;
  stage: string;
  message: string;
}

const MAX_STARTUP_ERRORS = 20;
const startupErrors: StartupError[] = [];

/** Records a start-up failure for the report. The renderer scrubs the message. */
export function recordStartupError(stage: string, error: unknown): void {
  startupErrors.push({
    at: new Date().toISOString(),
    stage,
    message: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
  if (startupErrors.length > MAX_STARTUP_ERRORS) startupErrors.shift();
}

export interface DesktopDiagnostics {
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  localDbVersion: number | null;
  localDbMigrationOk: boolean;
  /** Why the local cache could not be opened, when it could not. */
  localDbError: string | null;
  managedServers: boolean;
  packaged: boolean;
  appUptimeSeconds: number;
  appMemoryMb: number | null;
  storage: {
    lowDiskSpace: boolean | null;
    serverDbMb: number | null;
    localCacheMb: number | null;
    installedSourceBundles: number | null;
  };
  servers: Record<'api' | 'web', ServerProcessStatus> | null;
  update: {
    status: string;
    availableVersion: string | null;
    error: string | null;
  } | null;
  settings: {
    closeToTray: boolean;
    hideFromCapture: boolean;
    appLock: boolean;
    signedIn: boolean;
  } | null;
  startupErrors: StartupError[];
  logs: { api: string[]; web: string[]; main: string[] };
}

/** Highest applied migration in the local cache, or null if the table can't be read —
 * which is itself the interesting signal when the database is the problem. */
function readLocalDbVersion(): { version: number | null; ok: boolean; error: string | null } {
  try {
    const row = getDb().prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
      { version: number | null } | undefined;
    return { version: row?.version ?? null, ok: true, error: null };
  } catch (error) {
    return {
      version: null,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Each probe may fail on some platform or in some state; the report then lacks that one
 * fact rather than failing as a whole. */
function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

const toMb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
const LOW_DISK_BYTES = 1024 ** 3; // 1 GB

/** Combined size of the files, in MB, or null when none exists. */
function sizeMb(files: string[]): number | null {
  const sizes = files
    .map((file) => attempt(() => fs.statSync(file).size))
    .filter((size): size is number => size !== null);
  return sizes.length === 0 ? null : toMb(sizes.reduce((sum, size) => sum + size, 0));
}

function storageFacts(): DesktopDiagnostics['storage'] {
  const userData = app.getPath('userData');
  const disk = attempt(() => fs.statfsSync(userData));
  const localCaches =
    attempt(() =>
      fs.readdirSync(userData).filter((name) => /^local(-.+)?\.db(-wal)?$/.test(name)),
    ) ?? [];
  const bundles = attempt(
    () =>
      fs
        .readdirSync(path.join(userData, 'installed-extensions'), { recursive: true })
        .filter((name) => String(name).endsWith('.js')).length,
  );
  return {
    lowDiskSpace: disk ? disk.bavail * disk.bsize < LOW_DISK_BYTES : null,
    serverDbMb: sizeMb(
      ['projektmanga.db', 'projektmanga.db-wal'].map((f) => path.join(userData, f)),
    ),
    localCacheMb: sizeMb(localCaches.map((name) => path.join(userData, name))),
    installedSourceBundles: bundles,
  };
}

export function collectDiagnostics(managedServers: boolean): DesktopDiagnostics {
  const { version, ok, error } = readLocalDbVersion();
  const metrics = attempt(() => app.getAppMetrics());
  const update = attempt(() => getUpdateState());
  const preferences = attempt(() => getDesktopPreferences());
  // workingSetSize is reported in kilobytes.
  const appMemoryMb = metrics
    ? toMb(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) * 1024)
    : null;

  return {
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    localDbVersion: version,
    localDbMigrationOk: ok,
    localDbError: error,
    managedServers,
    packaged: app.isPackaged,
    appUptimeSeconds: Math.round(process.uptime()),
    appMemoryMb,
    storage: storageFacts(),
    servers: attempt(() => getServerStatus()),
    update: update && {
      status: update.status,
      availableVersion: update.availableVersion,
      error: update.error,
    },
    settings: preferences && {
      closeToTray: preferences.closeToTray,
      hideFromCapture: preferences.hideFromCapture,
      appLock: attempt(() => getAppLockState().enabled) ?? false,
      signedIn: attempt(() => getCachedSession() !== null) ?? false,
    },
    startupErrors: [...startupErrors],
    logs: {
      api: readLog('api'),
      web: readLog('web'),
      main: readLog('main'),
    },
  };
}
