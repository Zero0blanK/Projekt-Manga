import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  downloadVerified,
  EngineDownloadError,
  fetchJson,
  latestRuntime,
  type DownloadProgress,
} from '../suwayomi/engine/download.js';
import { runtimePlatform } from '../suwayomi/engine/manifest.js';
import { findJava, unpack } from '../suwayomi/engine/unpack.js';
import { folderSize, safeName } from '../suwayomi/engine/layout.js';

/**
 * The anime engine Projekt Manga installs and runs itself, as it does the Suwayomi engine:
 * a release jar of projektmanga-anime-engine on its own Eclipse Temurin runtime, downloaded
 * only when the user asks in Settings, checked against the SHA-256 GitHub records for each
 * asset, and started with a fresh token each time.
 */

/** Where the engine's releases are published. */
export const ANIME_ENGINE_REPOSITORY = 'Zero0blanK/projektmanga-anime-engine';
/** The release this build of Projekt Manga was tested with. */
export const PINNED_ANIME_ENGINE = 'v0.1.0';
export const ANIME_ENGINE_LICENSES = [
  {
    name: 'Projekt Manga Anime Engine',
    license: 'MPL-2.0',
    url: `https://github.com/${ANIME_ENGINE_REPOSITORY}/blob/main/LICENSE`,
  },
  {
    name: 'Eclipse Temurin',
    license: 'GPL-2.0 with the Classpath Exception',
    url: 'https://adoptium.net/about/',
  },
] as const;

const DEFAULT_MEMORY_MB = 1024;
/** Converting a large APK or loading many extensions takes a while on a cold JVM. */
const START_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 5_000;
const LAST_LINES = 40;
const LISTENING = /ANIME_ENGINE_LISTENING port=(\d+)/;

export type AnimeEngineState =
  'not-installed' | 'downloading' | 'stopped' | 'starting' | 'running' | 'error';

export interface AnimeEngineStatus {
  state: AnimeEngineState;
  /** False where no Java runtime is published for this platform. */
  supported: boolean;
  /** True when ANIME_ENGINE_URL names an engine run by hand; this one is then left alone. */
  external: boolean;
  version: string | null;
  download: {
    step: 'engine' | 'runtime' | 'unpack';
    received: number;
    total: number | null;
  } | null;
  error: string | null;
  lastLines: string[];
  diskBytes: number;
  startWithServer: boolean | null;
  repository: string;
  licenses: typeof ANIME_ENGINE_LICENSES;
}

interface AnimeEngineRecord {
  version: string;
  runtime: string;
  startWithServer: boolean;
  memoryMb: number;
}

let overrideRoot: string | null = null;

/** The engine folder, beside the database (and the Suwayomi engine's). */
export function animeEngineRoot(): string {
  if (overrideRoot) return overrideRoot;
  const databaseUrl = process.env.DATABASE_URL?.trim() || 'file:./data/projektmanga.db';
  return path.join(path.dirname(path.resolve(databaseUrl.slice('file:'.length))), 'anime-engine');
}

/** Test seam: puts the engine folder somewhere disposable. */
export function setAnimeEngineRootForTests(root: string | null): void {
  overrideRoot = root;
}

const paths = {
  record: () => path.join(animeEngineRoot(), 'anime-engine.json'),
  jar: (version: string) =>
    path.join(animeEngineRoot(), 'engine', safeName(version), 'projektmanga-anime-engine.jar'),
  runtime: (version: string) => path.join(animeEngineRoot(), 'runtime', safeName(version)),
  data: () => path.join(animeEngineRoot(), 'data'),
  staging: () => path.join(animeEngineRoot(), 'staging'),
  log: () => path.join(animeEngineRoot(), 'logs', 'engine.log'),
};

function readRecord(): AnimeEngineRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.record(), 'utf8')) as Partial<AnimeEngineRecord>;
    if (typeof raw.version !== 'string' || typeof raw.runtime !== 'string') return null;
    const memory = Number(raw.memoryMb);
    return {
      version: raw.version,
      runtime: raw.runtime,
      startWithServer: raw.startWithServer !== false,
      memoryMb:
        Number.isInteger(memory) && memory >= 256 && memory <= 8192 ? memory : DEFAULT_MEMORY_MB,
    };
  } catch {
    return null;
  }
}

async function writeRecord(record: AnimeEngineRecord): Promise<void> {
  await fsp.mkdir(animeEngineRoot(), { recursive: true });
  const temporary = `${paths.record()}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
  await fsp.rename(temporary, paths.record());
}

let child: ChildProcess | null = null;
let state: 'stopped' | 'starting' | 'running' | 'error' = 'stopped';
let connection: { url: string; token: string } | null = null;
let error: string | null = null;
let lastLines: string[] = [];
let download: AnimeEngineStatus['download'] = null;
let installing: AbortController | null = null;

const listeners = new Set<() => void>();
/** Called when the engine's state changes, so cached source lists are dropped. */
export function onAnimeEngineChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A listener must never break the engine.
    }
  }
}

type Launcher = (java: string, args: string[]) => { command: string; args: string[] };
let launcher: Launcher = (java, args) => ({ command: java, args });

/** Test seam: runs something else in place of Java. */
export function setAnimeEngineLauncherForTests(next: Launcher | null): void {
  launcher = next ?? ((java, args) => ({ command: java, args }));
}

const externalEngine = () => Boolean(process.env.ANIME_ENGINE_URL?.trim());

/** The running engine's address and token; null unless it is up. */
export function managedAnimeEngineConnection(): { url: string; token: string } | null {
  return state === 'running' ? connection : null;
}

/** The pinned release's jar, with the digest GitHub records for it. */
async function releaseJar(signal?: AbortSignal) {
  const release = await fetchJson<{
    assets?: Array<{ name?: string; size?: number; digest?: string }>;
  }>(
    new URL(
      `https://api.github.com/repos/${ANIME_ENGINE_REPOSITORY}/releases/tags/${PINNED_ANIME_ENGINE}`,
    ),
    signal,
  );
  const name = `projektmanga-anime-engine-${PINNED_ANIME_ENGINE.replace(/^v/, '')}.jar`;
  const asset = release.assets?.find((item) => item.name === name);
  const sha256 = asset?.digest?.match(/^sha256:([0-9a-f]{64})$/i)?.[1];
  if (!asset?.size || !sha256) {
    throw new EngineDownloadError('The anime engine release has no verifiable jar');
  }
  return {
    url: new URL(
      `https://github.com/${ANIME_ENGINE_REPOSITORY}/releases/download/${PINNED_ANIME_ENGINE}/${name}`,
    ),
    sha256: sha256.toLowerCase(),
    size: asset.size,
  };
}

const progress =
  (step: 'engine' | 'runtime') =>
  ({ received, total }: DownloadProgress) => {
    download = { step, received, total };
  };

/** Downloads the pinned engine and a Java runtime, then starts the engine. Runs in the
 * background; `animeEngineStatus()` reports progress. */
export function installAnimeEngine(): void {
  if (installing || externalEngine()) return;
  const platform = runtimePlatform();
  if (!platform) {
    error = 'No Java runtime is published for this platform';
    changed();
    return;
  }
  const abort = new AbortController();
  installing = abort;
  error = null;
  download = { step: 'engine', received: 0, total: null };
  changed();
  void (async () => {
    try {
      await fsp.mkdir(paths.staging(), { recursive: true });
      const jar = await releaseJar(abort.signal);
      const jarTarget = paths.jar(PINNED_ANIME_ENGINE);
      const stagedJar = path.join(paths.staging(), 'engine.jar');
      await downloadVerified(jar.url, stagedJar, jar.sha256, {
        size: jar.size,
        signal: abort.signal,
        onProgress: progress('engine'),
      });
      await fsp.mkdir(path.dirname(jarTarget), { recursive: true });
      await fsp.rename(stagedJar, jarTarget);

      const runtime = await latestRuntime(platform, abort.signal);
      if (!(await findJava(paths.runtime(runtime.version)))) {
        const archive = path.join(paths.staging(), `runtime.${runtime.archive}`);
        await downloadVerified(runtime.url, archive, runtime.sha256, {
          size: runtime.size,
          signal: abort.signal,
          onProgress: progress('runtime'),
        });
        download = { step: 'unpack', received: 0, total: null };
        changed();
        await fsp.rm(paths.runtime(runtime.version), { recursive: true, force: true });
        await unpack(archive, paths.runtime(runtime.version), abort.signal);
        await fsp.rm(archive, { force: true });
      }
      const previous = readRecord();
      await writeRecord({
        version: PINNED_ANIME_ENGINE,
        runtime: runtime.version,
        startWithServer: previous?.startWithServer ?? true,
        memoryMb: previous?.memoryMb ?? DEFAULT_MEMORY_MB,
      });
      download = null;
      await startAnimeEngine();
    } catch (failure) {
      error = abort.signal.aborted
        ? null
        : failure instanceof Error
          ? failure.message
          : String(failure);
    } finally {
      installing = null;
      download = null;
      await fsp.rm(paths.staging(), { recursive: true, force: true }).catch(() => undefined);
      changed();
    }
  })();
}

export function cancelAnimeEngineInstall(): boolean {
  if (!installing) return false;
  installing.abort();
  return true;
}

/**
 * What the engine may see of this process's environment. Extensions are third-party code
 * running inside it, so the server's own secrets (database, keys, tokens) stay out.
 */
export function engineEnvironment(
  token: string,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'TZ',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const name of keep) if (source[name] !== undefined) env[name] = source[name];
  return {
    ...env,
    ANIME_ENGINE_TOKEN: token,
    ANIME_ENGINE_DATA: paths.data(),
    ANIME_ENGINE_PORT: '0',
  };
}

export async function startAnimeEngine(): Promise<void> {
  if (child || externalEngine()) return;
  const record = readRecord();
  if (!record) throw new EngineDownloadError('The anime engine is not installed');
  const java = await findJava(paths.runtime(record.runtime));
  if (!java) {
    throw new EngineDownloadError("The anime engine's Java runtime is missing; reinstall it");
  }

  const token = crypto.randomBytes(32).toString('hex');
  await fsp.mkdir(path.dirname(paths.log()), { recursive: true });
  const log = fs.createWriteStream(paths.log(), { flags: 'a' });
  const launch = launcher(java, [`-Xmx${record.memoryMb}m`, '-jar', paths.jar(record.version)]);
  const proc = spawn(launch.command, launch.args, {
    env: engineEnvironment(token),
    cwd: animeEngineRoot(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child = proc;
  state = 'starting';
  error = null;
  lastLines = [];
  connection = null;
  changed();

  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('The anime engine took too long to start'));
      proc.kill();
    }, START_TIMEOUT_MS);
    const onLine = (line: string) => {
      lastLines = [...lastLines, line].slice(-LAST_LINES);
      const ready = LISTENING.exec(line);
      if (ready && state === 'starting') {
        clearTimeout(timer);
        connection = { url: `http://127.0.0.1:${ready[1]}`, token };
        state = 'running';
        changed();
        resolve();
      }
    };
    for (const stream of [proc.stdout, proc.stderr]) {
      let buffered = '';
      stream?.on('data', (chunk: Buffer) => {
        log.write(chunk);
        buffered += chunk.toString('utf8');
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() ?? '';
        lines.forEach(onLine);
      });
    }
    proc.on('exit', (code) => {
      clearTimeout(timer);
      log.end();
      child = null;
      connection = null;
      if (state !== 'stopped') {
        state = 'error';
        error = `The anime engine stopped unexpectedly (exit code ${code ?? 'none'})`;
      }
      changed();
      reject(new Error(error ?? 'The anime engine stopped'));
    });
    proc.on('error', (failure) => {
      clearTimeout(timer);
      reject(failure);
    });
  });
  try {
    await started;
  } catch (failure) {
    // Read afresh: stopAnimeEngine may have run while this waited.
    const now: string = state;
    if (now !== 'stopped') {
      state = 'error';
      error = failure instanceof Error ? failure.message : String(failure);
      changed();
    }
    throw failure;
  }
}

export async function stopAnimeEngine(): Promise<void> {
  const proc = child;
  state = 'stopped';
  connection = null;
  changed();
  if (!proc) return;
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  proc.kill();
  const timeout = new Promise<'late'>((resolve) =>
    setTimeout(() => resolve('late'), STOP_GRACE_MS),
  );
  if ((await Promise.race([exited, timeout])) === 'late') proc.kill('SIGKILL');
}

/** Removes the engine; `keepData` keeps installed extensions and their settings. */
export async function removeAnimeEngine(options: { keepData: boolean }): Promise<void> {
  cancelAnimeEngineInstall();
  await stopAnimeEngine();
  const root = animeEngineRoot();
  if (!options.keepData) {
    await fsp.rm(root, { recursive: true, force: true });
  } else {
    for (const part of ['engine', 'runtime', 'staging', 'logs', 'anime-engine.json']) {
      await fsp.rm(path.join(root, part), { recursive: true, force: true });
    }
  }
  error = null;
  changed();
}

export async function setAnimeEngineStartWithServer(startWithServer: boolean): Promise<void> {
  const record = readRecord();
  if (!record) throw new EngineDownloadError('The anime engine is not installed');
  await writeRecord({ ...record, startWithServer });
  changed();
}

export async function animeEngineStatus(): Promise<AnimeEngineStatus> {
  const record = readRecord();
  return {
    state: download ? 'downloading' : !record ? 'not-installed' : state,
    supported: runtimePlatform() !== null,
    external: externalEngine(),
    version: record?.version ?? null,
    download,
    error,
    lastLines: state === 'error' ? lastLines : [],
    diskBytes: await folderSize(animeEngineRoot()),
    startWithServer: record?.startWithServer ?? null,
    repository: ANIME_ENGINE_REPOSITORY,
    licenses: ANIME_ENGINE_LICENSES,
  };
}

/** On server start: runs the installed engine when it is set to start with the server. */
export function bootAnimeEngine(): void {
  if (externalEngine() || !readRecord()?.startWithServer) return;
  startAnimeEngine().catch((failure) =>
    console.warn(
      '[anime-engine] Could not start:',
      failure instanceof Error ? failure.message : failure,
    ),
  );
}

/** On a crash or a forced exit: no engine process may outlive the server. */
export function killAnimeEngineNow(): void {
  child?.kill('SIGKILL');
}
