import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface InstalledVersions {
  server: string;
  runtime: string;
}

export interface EngineRecord {
  active: InstalledVersions;
  previous: InstalledVersions | null;
  unverified: boolean;
  login: { username: string; password_encrypted: string };
  memoryMb: number;
  startWithServer: boolean;
  autoUpdate: boolean;
  flareSolverr: string | null;
  flareSolverrOff?: boolean;
  flareSolverrAutoUpdate?: boolean;
  /** Set once after migrating engine repos so deleted repos stay removed. */
  repositoriesAdopted?: boolean;
}

export const DEFAULT_MEMORY_MB = 512;
export const MIN_MEMORY_MB = 256;
export const MAX_MEMORY_MB = 8192;

let overrideRoot: string | null = null;

/** Returns the `suwayomi-engine` root directory beside the SQLite database. */
export function engineRoot(): string {
  if (overrideRoot) return overrideRoot;
  const databaseUrl = process.env.DATABASE_URL?.trim() || 'file:./data/projektmanga.db';
  const databaseDir = path.dirname(path.resolve(databaseUrl.slice('file:'.length)));
  return path.join(databaseDir, 'suwayomi-engine');
}

/** Overrides the engine root directory (intended for tests). */
export function setEngineRootForTests(root: string | null): void {
  overrideRoot = root;
}

export const enginePaths = {
  runtimeDir: (version: string) => path.join(engineRoot(), 'runtime', safeName(version)),
  serverDir: (version: string) => path.join(engineRoot(), 'server', safeName(version)),
  serverJar: (version: string) =>
    path.join(engineRoot(), 'server', safeName(version), 'Suwayomi-Server.jar'),
  dataDir: () => path.join(engineRoot(), 'data'),
  stagingDir: () => path.join(engineRoot(), 'staging'),
  logsDir: () => path.join(engineRoot(), 'logs'),
  logFile: () => path.join(engineRoot(), 'logs', 'engine.log'),
  pidFile: () => path.join(engineRoot(), 'engine.pid'),
  flareSolverrRoot: () => path.join(engineRoot(), 'flaresolverr'),
  flareSolverrHome: () => path.join(engineRoot(), 'flaresolverr', 'home'),
  flareSolverrDir: (version: string) => path.join(engineRoot(), 'flaresolverr', safeName(version)),
  flareSolverrExe: (version: string) =>
    path.join(
      engineRoot(),
      'flaresolverr',
      safeName(version),
      'flaresolverr',
      process.platform === 'win32' ? 'flaresolverr.exe' : 'flaresolverr',
    ),
  flareSolverrLogFile: () => path.join(engineRoot(), 'logs', 'flaresolverr.log'),
  flareSolverrPidFile: () => path.join(engineRoot(), 'flaresolverr.pid'),
  recordFile: () => path.join(engineRoot(), 'engine.json'),
};

/** Validates a release version string for safe use as a directory name. */
export function safeName(version: string): string {
  if (!/^[\w.+-]{1,64}$/.test(version) || version === '.' || version === '..') {
    throw new Error(`Not a version: ${JSON.stringify(version)}`);
  }
  return version;
}

function isSafeName(value: unknown): value is string {
  try {
    return typeof value === 'string' && safeName(value) === value;
  } catch {
    return false;
  }
}

function isVersions(value: unknown): value is InstalledVersions {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.server === 'string' && typeof v.runtime === 'string';
}

/** Reads and validates `engine.json`, returning null if missing or malformed. */
export function readRecord(): EngineRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(enginePaths.recordFile(), 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const login = r.login as Record<string, unknown> | undefined;
  if (
    !isVersions(r.active) ||
    !login ||
    typeof login.username !== 'string' ||
    typeof login.password_encrypted !== 'string'
  ) {
    return null;
  }
  const memory = Number(r.memoryMb);
  return {
    active: r.active,
    previous: isVersions(r.previous) ? r.previous : null,
    unverified: r.unverified === true,
    login: { username: login.username, password_encrypted: login.password_encrypted },
    memoryMb:
      Number.isInteger(memory) && memory >= MIN_MEMORY_MB && memory <= MAX_MEMORY_MB
        ? memory
        : DEFAULT_MEMORY_MB,
    startWithServer: r.startWithServer !== false,
    autoUpdate: r.autoUpdate !== false,
    flareSolverr: isSafeName(r.flareSolverr) ? r.flareSolverr : null,
    flareSolverrOff: r.flareSolverrOff === true,
    flareSolverrAutoUpdate: r.flareSolverrAutoUpdate !== false,
    repositoriesAdopted: r.repositoriesAdopted === true,
  };
}

// Serialize record writes so concurrent updates don't clobber each other or share the temp file.
let recordWrites: Promise<unknown> = Promise.resolve();
function queueRecordWrite(task: () => Promise<void>): Promise<void> {
  const run = recordWrites.then(task, task);
  recordWrites = run.catch(() => {});
  return run;
}

/** Atomically writes `engine.json` via temp file and rename. */
export function writeRecord(record: EngineRecord | null): Promise<void> {
  return queueRecordWrite(() => putRecord(record));
}

/** Applies a partial update to the current `engine.json` record atomically. */
export function patchRecord(patch: Partial<EngineRecord>): Promise<void> {
  return queueRecordWrite(async () => {
    const current = readRecord();
    if (current) await putRecord({ ...current, ...patch });
  });
}

async function putRecord(record: EngineRecord | null): Promise<void> {
  const file = enginePaths.recordFile();
  if (record === null) {
    await fsp.rm(file, { force: true });
    return;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
  await fsp.rename(temporary, file);
}

/** Returns recursive byte size of `dir` (0 if missing; ignores files deleted mid-walk). */
export async function folderSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await folderSize(full);
    else if (entry.isFile()) total += (await fsp.stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** Recursive `rm` options with retries for Windows transient file locks after process exit. */
export const REMOVE_FOLDER = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const;

/** Renames `from` to `to`, retrying on Windows `EPERM`/`EBUSY`/`EACCES` (e.g. AV scans). */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100 * (attempt + 1), 1000)));
    }
  }
}
