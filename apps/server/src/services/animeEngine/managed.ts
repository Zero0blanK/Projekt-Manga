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
  type RuntimeRelease,
} from '../suwayomi/engine/download.js';
import { runtimePlatform } from '../suwayomi/engine/manifest.js';
import { findJava, unpack } from '../suwayomi/engine/unpack.js';
import { REMOVE_FOLDER, folderSize, renameWithRetry, safeName } from '../suwayomi/engine/layout.js';
import { announceEngineChange } from '../../utils/libraryChanges.js';

/**
 * The anime engine Projekt Manga installs and runs itself, as it does the Suwayomi engine:
 * a release jar of projektmanga-anime-engine on its own Eclipse Temurin runtime, downloaded
 * only when the user asks in Settings, checked against the SHA-256 GitHub records for each
 * asset, and started with a fresh token each time.
 */

/** Where the engine's releases are published. */
export const ANIME_ENGINE_REPOSITORY = 'Zero0blanK/projektmanga-anime-engine';
/** The release this build of Projekt Manga was tested with. */
export const PINNED_ANIME_ENGINE = 'v0.3.0';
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

export interface AnimeEngineUpdateOffer {
  version: string;
  runtime: string;
  /** Estimated bytes that will be downloaded (skips unchanged runtime libraries and Java). */
  downloadBytes: number;
  /** True when the update reuses the already-installed runtime libraries and Java runtime. */
  incremental: boolean;
}

export interface AnimeEngineStatus {
  state: AnimeEngineState;
  /** False where no Java runtime is published for this platform. */
  supported: boolean;
  /** True when ANIME_ENGINE_URL names an engine run by hand; this one is then left alone. */
  external: boolean;
  version: string | null;
  runtime: string | null;
  /** Set by "Check for updates" when a newer engine or Java runtime release exists. */
  update: AnimeEngineUpdateOffer | null;
  download: {
    step: 'engine' | 'libs' | 'runtime' | 'unpack';
    received: number;
    total: number | null;
  } | null;
  error: string | null;
  lastLines: string[];
  diskBytes: number;
  startWithServer: boolean | null;
  /** Installs a newer release as soon as a check finds one. */
  autoUpdate: boolean | null;
  repository: string;
  licenses: typeof ANIME_ENGINE_LICENSES;
}

interface AnimeEngineRecord {
  version: string;
  runtime: string;
  /** SHA-256 of the companion runtime-libraries jar for split releases; null for legacy fat jars. */
  libsSha256: string | null;
  startWithServer: boolean;
  autoUpdate: boolean;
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
  offer = null;
  error = null;
}

const LIBS_ASSET_NAME = 'projektmanga-anime-engine-libs.jar';
const MAIN_CLASS = 'engine.MainKt';

const paths = {
  record: () => path.join(animeEngineRoot(), 'anime-engine.json'),
  jar: (version: string) =>
    path.join(animeEngineRoot(), 'engine', safeName(version), 'projektmanga-anime-engine.jar'),
  libs: (sha256: string) =>
    path.join(animeEngineRoot(), 'libs', safeName(sha256.slice(0, 16)), LIBS_ASSET_NAME),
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
    const libsSha256 =
      typeof raw.libsSha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.libsSha256)
        ? raw.libsSha256.toLowerCase()
        : null;
    return {
      version: raw.version,
      runtime: raw.runtime,
      libsSha256,
      startWithServer: raw.startWithServer !== false,
      autoUpdate: raw.autoUpdate !== false,
      memoryMb:
        Number.isInteger(memory) && memory >= 256 && memory <= 8192 ? memory : DEFAULT_MEMORY_MB,
    };
  } catch {
    return null;
  }
}

async function fileSha256(filePath: string): Promise<string | null> {
  try {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex');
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

interface AnimeAsset {
  url: URL;
  sha256: string;
  size: number;
}

interface AnimeJarRelease extends AnimeAsset {
  version: string;
  /** Companion runtime-libraries jar for split releases; null for legacy monolithic jars. */
  libs: AnimeAsset | null;
}

let child: ChildProcess | null = null;
let state: 'stopped' | 'starting' | 'running' | 'error' = 'stopped';
let connection: { url: string; token: string } | null = null;
let error: string | null = null;
let lastLines: string[] = [];
let download: AnimeEngineStatus['download'] = null;
let installing: AbortController | null = null;
let offer: { jar: AnimeJarRelease; runtime: RuntimeRelease } | null = null;

const listeners = new Set<() => void>();
/** Called when the engine's state changes, so cached source lists are dropped. */
export function onAnimeEngineChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed(): void {
  // Notify connected clients via SSE so status and background update offers appear immediately.
  announceEngineChange();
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

interface GitHubReleasePayload {
  tag_name?: string;
  assets?: Array<{ name?: string; size?: number; digest?: string }>;
}

const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function parseReleaseJar(tag: string, release: GitHubReleasePayload): AnimeJarRelease {
  if (!RELEASE_TAG.test(tag)) {
    throw new EngineDownloadError('The anime engine release has an unexpected version tag');
  }
  const name = `projektmanga-anime-engine-${tag.replace(/^v/, '')}.jar`;
  const asset = release.assets?.find((item) => item.name === name);
  const sha256 = asset?.digest?.match(/^sha256:([0-9a-f]{64})$/i)?.[1];
  if (!asset?.size || !sha256) {
    throw new EngineDownloadError('The anime engine release has no verifiable jar');
  }
  const libsAsset = release.assets?.find((item) => item.name === LIBS_ASSET_NAME);
  let libs: AnimeAsset | null = null;
  if (libsAsset) {
    const libsSha = libsAsset.digest?.match(/^sha256:([0-9a-f]{64})$/i)?.[1];
    if (!libsAsset.size || !libsSha) {
      throw new EngineDownloadError('The anime engine release has no verifiable libraries jar');
    }
    libs = {
      url: new URL(
        `https://github.com/${ANIME_ENGINE_REPOSITORY}/releases/download/${tag}/${LIBS_ASSET_NAME}`,
      ),
      sha256: libsSha.toLowerCase(),
      size: libsAsset.size,
    };
  }
  return {
    version: tag,
    url: new URL(`https://github.com/${ANIME_ENGINE_REPOSITORY}/releases/download/${tag}/${name}`),
    sha256: sha256.toLowerCase(),
    size: asset.size,
    libs,
  };
}

function summarizeOffer(
  record: AnimeEngineRecord,
  target: { jar: AnimeJarRelease; runtime: RuntimeRelease },
): AnimeEngineUpdateOffer {
  const needsEngine =
    target.jar.version !== record.version || !fs.existsSync(paths.jar(target.jar.version));
  const reusesLibs = Boolean(
    target.jar.libs &&
    record.libsSha256 === target.jar.libs.sha256 &&
    fs.existsSync(paths.libs(target.jar.libs.sha256)),
  );
  const needsLibs = Boolean(target.jar.libs && !reusesLibs);
  const needsRuntime = target.runtime.version !== record.runtime;
  const downloadBytes =
    (needsEngine ? target.jar.size : 0) +
    (needsLibs && target.jar.libs ? target.jar.libs.size : 0) +
    (needsRuntime ? target.runtime.size : 0);
  return {
    version: target.jar.version,
    runtime: target.runtime.version,
    downloadBytes,
    incremental: reusesLibs && !needsRuntime,
  };
}

/** The pinned release's jar, with the digest GitHub records for it. */
async function releaseJar(signal?: AbortSignal): Promise<AnimeJarRelease> {
  const release = await fetchJson<GitHubReleasePayload>(
    new URL(
      `https://api.github.com/repos/${ANIME_ENGINE_REPOSITORY}/releases/tags/${PINNED_ANIME_ENGINE}`,
    ),
    signal,
  );
  return parseReleaseJar(PINNED_ANIME_ENGINE, release);
}

/** The latest published release's jar, with the digest GitHub records for it. */
async function latestAnimeEngineRelease(signal?: AbortSignal): Promise<AnimeJarRelease> {
  const release = await fetchJson<GitHubReleasePayload>(
    new URL(`https://api.github.com/repos/${ANIME_ENGINE_REPOSITORY}/releases/latest`),
    signal,
  );
  return parseReleaseJar(release.tag_name ?? '', release);
}

const progress =
  (step: 'engine' | 'libs' | 'runtime') =>
  ({ received, total }: DownloadProgress) => {
    download = { step, received, total };
  };

function runEngineDownload(options: {
  resolveTarget: (
    platform: NonNullable<ReturnType<typeof runtimePlatform>>,
    signal: AbortSignal,
  ) => Promise<{ jar: AnimeJarRelease; runtime: RuntimeRelease }>;
  isUpdate: boolean;
}): void {
  if (installing) throw new EngineDownloadError('The anime engine is already downloading');
  if (externalEngine()) return;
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
      const { jar, runtime } = await options.resolveTarget(platform, abort.signal);
      const jarTarget = paths.jar(jar.version);
      if ((await fileSha256(jarTarget)) !== jar.sha256) {
        const stagedJar = path.join(paths.staging(), 'engine.jar');
        await downloadVerified(jar.url, stagedJar, jar.sha256, {
          size: jar.size,
          signal: abort.signal,
          onProgress: progress('engine'),
        });
        await fsp.mkdir(path.dirname(jarTarget), { recursive: true });
        await renameWithRetry(stagedJar, jarTarget);
      }

      if (jar.libs) {
        const libsTarget = paths.libs(jar.libs.sha256);
        if ((await fileSha256(libsTarget)) !== jar.libs.sha256) {
          const stagedLibs = path.join(paths.staging(), 'libs.jar');
          await downloadVerified(jar.libs.url, stagedLibs, jar.libs.sha256, {
            size: jar.libs.size,
            signal: abort.signal,
            onProgress: progress('libs'),
          });
          await fsp.mkdir(path.dirname(libsTarget), { recursive: true });
          await renameWithRetry(stagedLibs, libsTarget);
        }
      }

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
      const nextLibsSha256 = jar.libs?.sha256 ?? null;
      const wasRunning = state === 'running' || state === 'starting';
      if (options.isUpdate && wasRunning) {
        await stopAnimeEngine();
      }
      await writeRecord({
        version: jar.version,
        runtime: runtime.version,
        libsSha256: nextLibsSha256,
        startWithServer: previous?.startWithServer ?? true,
        autoUpdate: previous?.autoUpdate ?? true,
        memoryMb: previous?.memoryMb ?? DEFAULT_MEMORY_MB,
      });
      offer = null;
      // Clean up superseded engine/libs/runtime folders once the new record is committed.
      if (previous && previous.version !== jar.version) {
        await fsp
          .rm(path.dirname(paths.jar(previous.version)), { recursive: true, force: true })
          .catch(() => undefined);
      }
      if (previous?.libsSha256 && previous.libsSha256 !== nextLibsSha256) {
        await fsp
          .rm(path.dirname(paths.libs(previous.libsSha256)), { recursive: true, force: true })
          .catch(() => undefined);
      }
      if (previous && previous.runtime !== runtime.version) {
        await fsp
          .rm(paths.runtime(previous.runtime), { recursive: true, force: true })
          .catch(() => undefined);
      }
      download = null;
      if (!options.isUpdate || wasRunning) {
        await startAnimeEngine();
      }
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

/** Downloads the pinned engine and a Java runtime, then starts the engine. Runs in the
 * background; `animeEngineStatus()` reports progress. */
export function installAnimeEngine(): void {
  if (installing || externalEngine()) return;
  runEngineDownload({
    isUpdate: false,
    resolveTarget: async (platform, signal) => {
      const jar = await releaseJar(signal);
      const runtime = await latestRuntime(platform, signal);
      return { jar, runtime };
    },
  });
}

/** Compares the installed engine & Java runtime against the latest published releases, and
 * installs a newer one when the reader left "Update automatically" on. */
export async function checkAnimeEngineUpdates(): Promise<AnimeEngineUpdateOffer | null> {
  if (externalEngine() || installing) return null;
  const record = readRecord();
  const platform = runtimePlatform();
  if (!record || !platform) return null;
  const [jar, runtime] = await Promise.all([latestAnimeEngineRelease(), latestRuntime(platform)]);
  const hasUpdate =
    jar.version !== record.version ||
    runtime.version !== record.runtime ||
    (jar.libs?.sha256 ?? null) !== record.libsSha256;
  offer = hasUpdate ? { jar, runtime } : null;
  const summary = offer ? summarizeOffer(record, offer) : null;
  if (offer && record.autoUpdate && !installing) updateAnimeEngine();
  else changed();
  return summary;
}

/** Downloads and installs the versions offered by `checkAnimeEngineUpdates()`, restarting
 * the engine if it was running. */
export function updateAnimeEngine(): void {
  if (!offer) throw new Error('Check for updates first');
  const target = offer;
  runEngineDownload({
    isUpdate: true,
    resolveTarget: async () => target,
  });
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

let startingAnimeEngine: Promise<void> | null = null;

export async function startAnimeEngine(): Promise<void> {
  if (child || externalEngine()) return;
  if (startingAnimeEngine) return startingAnimeEngine;
  startingAnimeEngine = startAnimeEngineInner().finally(() => {
    startingAnimeEngine = null;
  });
  return startingAnimeEngine;
}

async function startAnimeEngineInner(): Promise<void> {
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
  log.on('error', () => undefined);
  const javaArgs = [`-Xmx${record.memoryMb}m`, '-Xss4m'];
  if (record.libsSha256) {
    const libsJar = paths.libs(record.libsSha256);
    if (!fs.existsSync(libsJar)) {
      log.end();
      throw new EngineDownloadError(
        "The anime engine's runtime libraries are missing; reinstall it",
      );
    }
    javaArgs.push('-cp', `${paths.jar(record.version)}${path.delimiter}${libsJar}`, MAIN_CLASS);
  } else {
    javaArgs.push('-jar', paths.jar(record.version));
  }
  const launch = launcher(java, javaArgs);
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
      if (child === proc) child = null;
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
      log.end();
      if (child === proc) child = null;
      connection = null;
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
    await fsp.rm(root, REMOVE_FOLDER);
  } else {
    for (const part of ['engine', 'libs', 'runtime', 'staging', 'logs', 'anime-engine.json']) {
      await fsp.rm(path.join(root, part), REMOVE_FOLDER);
    }
  }
  offer = null;
  error = null;
  changed();
}

export async function setAnimeEngineSettings(settings: {
  startWithServer?: boolean;
  autoUpdate?: boolean;
}): Promise<void> {
  const record = readRecord();
  if (!record) throw new EngineDownloadError('The anime engine is not installed');
  await writeRecord({
    ...record,
    startWithServer: settings.startWithServer ?? record.startWithServer,
    autoUpdate: settings.autoUpdate ?? record.autoUpdate,
  });
  changed();
}

export async function animeEngineStatus(): Promise<AnimeEngineStatus> {
  const record = readRecord();
  return {
    state: download ? 'downloading' : !record ? 'not-installed' : state,
    supported: runtimePlatform() !== null,
    external: externalEngine(),
    version: record?.version ?? null,
    runtime: record?.runtime ?? null,
    update: offer && record ? summarizeOffer(record, offer) : null,
    download,
    error,
    lastLines: state === 'error' ? lastLines : [],
    diskBytes: await folderSize(animeEngineRoot()),
    startWithServer: record?.startWithServer ?? null,
    autoUpdate: record?.autoUpdate ?? null,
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
