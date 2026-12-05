import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Where the extension engine lives, and the record of what is installed.
 *
 * Everything is in `suwayomi-engine/` beside the database, which on desktop is the app's
 * user-data folder:
 *   runtime/<version>/   the Java runtime
 *   server/<version>/    Suwayomi-Server's jar
 *   data/                the engine's own data: its extensions, their settings, server.conf
 *   staging/             downloads in progress; nothing in it is ever used to run
 *   logs/engine.log      the engine's output
 *   engine.json          what is installed (below)
 */

export interface InstalledVersions {
  server: string;
  runtime: string;
}

export interface EngineRecord {
  /** The versions the engine runs. */
  active: InstalledVersions;
  /** The versions before the last update, kept until the new ones have started once. */
  previous: InstalledVersions | null;
  /** Set by an update; cleared once the engine has started on the new versions. */
  unverified: boolean;
  /** The engine's generated login, the password encrypted with tokenCrypto. */
  login: { username: string; password_encrypted: string };
  /** Java heap limit, in MB. */
  memoryMb: number;
  /** Start the engine when the server starts. */
  startWithServer: boolean;
  /** Install newer versions as soon as a check finds them. */
  autoUpdate: boolean;
  /** The installed FlareSolverr (the Cloudflare bypass), or null when it isn't installed. */
  flareSolverr: string | null;
  /** FlareSolverr is installed but turned off: it doesn't start with the engine. */
  flareSolverrOff?: boolean;
  /** Install a newer FlareSolverr as soon as a check finds one; on unless turned off. */
  flareSolverrAutoUpdate?: boolean;
  /** The repositories the engine already had were copied into the app's repository list
   * once, when there came to be one list; never again, so one removed there stays gone. */
  repositoriesAdopted?: boolean;
}

export const DEFAULT_MEMORY_MB = 512;
export const MIN_MEMORY_MB = 256;
export const MAX_MEMORY_MB = 8192;

let overrideRoot: string | null = null;

/** The engine folder, beside the database. */
export function engineRoot(): string {
  if (overrideRoot) return overrideRoot;
  const databaseUrl = process.env.DATABASE_URL?.trim() || 'file:./data/projektmanga.db';
  const databaseDir = path.dirname(path.resolve(databaseUrl.slice('file:'.length)));
  return path.join(databaseDir, 'suwayomi-engine');
}

/** Test seam: puts the engine folder somewhere disposable. */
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
  /** Everything of FlareSolverr's: its versions, and `home/` below. */
  flareSolverrRoot: () => path.join(engineRoot(), 'flaresolverr'),
  /** Its home folder, where it keeps the chromedriver it patches; its own, so it never
   * shares one with another FlareSolverr on the machine. */
  flareSolverrHome: () => path.join(engineRoot(), 'flaresolverr', 'home'),
  flareSolverrDir: (version: string) => path.join(engineRoot(), 'flaresolverr', safeName(version)),
  /** Its executable, in the `flaresolverr/` folder its archive unpacks. */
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

/** A version as a folder name: only the characters a release tag uses. */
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

/** Reads engine.json, keeping only a well-formed record. */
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

// Record writes run one at a time: two at once shared the temp file, and a slow
// read-modify-write could put back fields another write had just changed.
let recordWrites: Promise<unknown> = Promise.resolve();
function queueRecordWrite(task: () => Promise<void>): Promise<void> {
  const run = recordWrites.then(task, task);
  recordWrites = run.catch(() => {});
  return run;
}

/** Writes engine.json whole and renames it into place, so a crash never leaves half. */
export function writeRecord(record: EngineRecord | null): Promise<void> {
  return queueRecordWrite(() => putRecord(record));
}

/** Changes some fields of the record as it is when the write runs, not when it was asked for. */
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

/** Total size of a folder, for "disk use". Missing folders count as 0. */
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
    // A download moves and deletes files while this walks; a vanished one counts as 0.
    else if (entry.isFile()) total += (await fsp.stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Options to delete a folder a program just stopped running from: Windows keeps its files
 * locked for a moment after it exits, so Node retries for a few seconds on EBUSY/EPERM.
 */
export const REMOVE_FOLDER = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const;

/**
 * Renames, retrying for a few seconds while Windows reports the files busy: antivirus
 * scans freshly unpacked files and holds them open, which fails a rename with EPERM.
 */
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
