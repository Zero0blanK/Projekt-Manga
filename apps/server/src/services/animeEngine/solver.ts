import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  downloadVerified,
  EngineDownloadError,
  type DownloadProgress,
} from '../suwayomi/engine/download.js';
import {
  FLARESOLVERR_LICENSE,
  flareSolverrRelease,
  flareSolverrUrl,
} from '../suwayomi/engine/manifest.js';
import { unpack } from '../suwayomi/engine/unpack.js';
import { REMOVE_FOLDER, safeName } from '../suwayomi/engine/layout.js';

export type ProMaSolverProvider = 'off' | 'flaresolverr' | 'byparr';
export type ProMaFlareSolverrMode = 'managed' | 'external';

export const DEFAULT_SOLVER_URL = 'http://127.0.0.1:8191';
export const DEFAULT_SOLVER_TIMEOUT_SECS = 120;

export const BYPARR_LICENSE = {
  name: 'Byparr',
  license: 'MIT',
  url: 'https://github.com/ThePhaseless/Byparr/blob/main/LICENSE',
} as const;

export interface ProMaSolverConfig {
  provider: ProMaSolverProvider;
  flareSolverrMode: ProMaFlareSolverrMode;
  flareSolverrUrl: string;
  byparrUrl: string;
  timeoutSecs: number;
  asResponseFallback: boolean;
}

export interface ProMaSolverPatch {
  provider?: ProMaSolverProvider;
  flare_solverr_mode?: ProMaFlareSolverrMode;
  flare_solverr_url?: string;
  byparr_url?: string;
  timeout_secs?: number;
  as_response_fallback?: boolean;
}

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
    downloadReceived: number;
    downloadTotal: number | null;
    downloadBytes: number | null;
    error: string | null;
    license: typeof FLARESOLVERR_LICENSE;
  };
  byparr: {
    defaultUrl: string;
    license: typeof BYPARR_LICENSE;
  };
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

/**
 * Validates and normalizes a FlareSolverr / Byparr base URL:
 * - Requires http:// or https:// with host and no embedded credentials
 * - Strips trailing slashes and `/v1` (Suwayomi appends `/v1` internally)
 */
export function normalizeSolverUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Solver URL cannot be empty.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid http:// or https:// solver URL (e.g. http://127.0.0.1:8191).');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Solver URL must use http:// or https://.');
  }
  if (!parsed.hostname) {
    throw new Error('Solver URL must include a host.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Solver URL must not include embedded credentials.');
  }
  let clean = trimmed.replace(/\/+$/, '');
  if (clean.toLowerCase().endsWith('/v1')) {
    clean = clean.slice(0, -3).replace(/\/+$/, '');
  }
  return clean;
}

let solverChild: ChildProcess | null = null;
let solverLiveUrl: string | null = null;
let solverDownloading: AbortController | null = null;
let solverDownloadReceived = 0;
let solverDownloadTotal: number | null = null;
let solverError: string | null = null;

function configPath(engineRoot: string): string {
  return path.join(engineRoot, 'proma-solver.json');
}

function flareSolverrRoot(engineRoot: string): string {
  return path.join(engineRoot, 'flaresolverr');
}

function defaultSolverConfig(): ProMaSolverConfig {
  return {
    provider: 'off',
    flareSolverrMode: flareSolverrRelease() ? 'managed' : 'external',
    flareSolverrUrl: DEFAULT_SOLVER_URL,
    byparrUrl: DEFAULT_SOLVER_URL,
    timeoutSecs: DEFAULT_SOLVER_TIMEOUT_SECS,
    asResponseFallback: true,
  };
}

export function readProMaSolverConfig(engineRoot: string): ProMaSolverConfig {
  const fallback = defaultSolverConfig();
  try {
    const raw = JSON.parse(
      fs.readFileSync(configPath(engineRoot), 'utf8'),
    ) as Partial<ProMaSolverConfig>;
    const provider: ProMaSolverProvider =
      raw.provider === 'flaresolverr' || raw.provider === 'byparr' || raw.provider === 'off'
        ? raw.provider
        : 'off';
    let mode: ProMaFlareSolverrMode =
      raw.flareSolverrMode === 'managed' || raw.flareSolverrMode === 'external'
        ? raw.flareSolverrMode
        : fallback.flareSolverrMode;
    if (mode === 'managed' && !flareSolverrRelease()) mode = 'external';
    const timeout = Number(raw.timeoutSecs);
    return {
      provider,
      flareSolverrMode: mode,
      flareSolverrUrl:
        typeof raw.flareSolverrUrl === 'string' && raw.flareSolverrUrl.trim()
          ? raw.flareSolverrUrl
          : DEFAULT_SOLVER_URL,
      byparrUrl:
        typeof raw.byparrUrl === 'string' && raw.byparrUrl.trim()
          ? raw.byparrUrl
          : DEFAULT_SOLVER_URL,
      timeoutSecs: Number.isFinite(timeout)
        ? Math.min(300, Math.max(15, Math.round(timeout)))
        : DEFAULT_SOLVER_TIMEOUT_SECS,
      asResponseFallback: raw.asResponseFallback !== false,
    };
  } catch {
    return fallback;
  }
}

async function writeProMaSolverConfig(engineRoot: string, cfg: ProMaSolverConfig): Promise<void> {
  await fsp.mkdir(engineRoot, { recursive: true });
  const temp = `${configPath(engineRoot)}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    await fsp.rename(temp, configPath(engineRoot));
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function findExeRecursive(dir: string, target: string, depth: number): string | null {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === target.toLowerCase()) return full;
    }
    if (depth > 0) {
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const found = findExeRecursive(path.join(dir, entry.name), target, depth - 1);
          if (found) return found;
        }
      }
    }
  } catch {
    // Missing folder.
  }
  return null;
}

export function findInstalledProMaFlareSolverr(
  engineRoot: string,
): { version: string; exe: string } | null {
  const root = flareSolverrRoot(engineRoot);
  const target = process.platform === 'win32' ? 'flaresolverr.exe' : 'flaresolverr';
  try {
    const versions = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'home' && e.name !== 'staging')
      .map((e) => {
        const exe = findExeRecursive(path.join(root, e.name), target, 3);
        return exe ? { version: e.name, exe } : null;
      })
      .filter((item): item is { version: string; exe: string } => item !== null)
      .sort((a, b) => a.version.localeCompare(b.version));
    return versions.at(-1) ?? null;
  } catch {
    return null;
  }
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

export async function startManagedProMaFlareSolverr(engineRoot: string): Promise<string | null> {
  if (solverChild && solverChild.exitCode === null && solverLiveUrl) return solverLiveUrl;
  await stopManagedProMaFlareSolverr();
  solverError = null;
  const installed = findInstalledProMaFlareSolverr(engineRoot);
  if (!installed) return null;

  const home = path.join(flareSolverrRoot(engineRoot), 'home');
  await fsp.mkdir(home, { recursive: true });
  const port = await freeLoopbackPort();
  const proc = spawn(installed.exe, [], {
    cwd: path.dirname(installed.exe),
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'info',
      HOME: home,
      USERPROFILE: home,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });
  solverChild = proc;
  const url = `http://127.0.0.1:${port}`;
  solverLiveUrl = url;

  proc.on('exit', (code, signal) => {
    if (solverChild !== proc) return;
    solverChild = null;
    solverLiveUrl = null;
    if (code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      solverError = `FlareSolverr stopped (${signal ?? `exit code ${code}`}).`;
    }
  });

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (solverChild !== proc) return null;
    try {
      const resp = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
      if (resp.ok) return url;
    } catch {
      // Waiting for listener.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  await stopManagedProMaFlareSolverr();
  solverError = "FlareSolverr didn't become ready in time.";
  return null;
}

export async function stopManagedProMaFlareSolverr(): Promise<void> {
  if (solverDownloading) {
    solverDownloading.abort();
    solverDownloading = null;
  }
  const proc = solverChild;
  solverChild = null;
  solverLiveUrl = null;
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill.exe', ['/T', '/F', '/PID', String(proc.pid)], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    proc.kill('SIGTERM');
  }
  await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 4_000).unref())]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

export function killManagedProMaFlareSolverrNow(): void {
  const proc = solverChild;
  solverChild = null;
  solverLiveUrl = null;
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill.exe', ['/T', '/F', '/PID', String(proc.pid)], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    proc.kill('SIGKILL');
  }
}

function tryNormalizeSolverUrl(raw: string): string | null {
  try {
    return normalizeSolverUrl(raw);
  } catch {
    return null;
  }
}

export async function ensureActiveProMaSolver(engineRoot: string): Promise<{
  provider: ProMaSolverProvider;
  url: string | null;
  timeoutSecs: number;
  asResponseFallback: boolean;
}> {
  const cfg = readProMaSolverConfig(engineRoot);
  if (cfg.provider === 'byparr') {
    await stopManagedProMaFlareSolverr();
    return {
      provider: 'byparr',
      url: tryNormalizeSolverUrl(cfg.byparrUrl),
      timeoutSecs: cfg.timeoutSecs,
      asResponseFallback: cfg.asResponseFallback,
    };
  }
  if (cfg.provider === 'flaresolverr' && cfg.flareSolverrMode === 'external') {
    await stopManagedProMaFlareSolverr();
    return {
      provider: 'flaresolverr',
      url: tryNormalizeSolverUrl(cfg.flareSolverrUrl),
      timeoutSecs: cfg.timeoutSecs,
      asResponseFallback: cfg.asResponseFallback,
    };
  }
  if (cfg.provider === 'flaresolverr') {
    const live = await startManagedProMaFlareSolverr(engineRoot);
    return {
      provider: 'flaresolverr',
      url: live,
      timeoutSecs: cfg.timeoutSecs,
      asResponseFallback: cfg.asResponseFallback,
    };
  }
  await stopManagedProMaFlareSolverr();
  return {
    provider: 'off',
    url: null,
    timeoutSecs: cfg.timeoutSecs,
    asResponseFallback: cfg.asResponseFallback,
  };
}

export function proMaSolverStatus(engineRoot: string): ProMaSolverStatus {
  const cfg = readProMaSolverConfig(engineRoot);
  const rel = flareSolverrRelease();
  const installed = findInstalledProMaFlareSolverr(engineRoot);
  const running = solverChild !== null && solverChild.exitCode === null;
  return {
    provider: cfg.provider,
    flareSolverrMode: cfg.flareSolverrMode,
    flareSolverrUrl: cfg.flareSolverrUrl,
    byparrUrl: cfg.byparrUrl,
    timeoutSecs: cfg.timeoutSecs,
    asResponseFallback: cfg.asResponseFallback,
    managedFlareSolverr: {
      supported: rel !== null,
      installed: installed?.version ?? null,
      running,
      downloading: solverDownloading !== null,
      downloadReceived: solverDownloadReceived,
      downloadTotal: solverDownloadTotal,
      downloadBytes: rel?.size ?? null,
      error: solverError,
      license: FLARESOLVERR_LICENSE,
    },
    byparr: {
      defaultUrl: DEFAULT_SOLVER_URL,
      license: BYPARR_LICENSE,
    },
  };
}

export async function updateProMaSolverSettings(
  engineRoot: string,
  patch: ProMaSolverPatch,
): Promise<ProMaSolverConfig> {
  const cfg = readProMaSolverConfig(engineRoot);
  if (patch.provider !== undefined) {
    if (
      patch.provider !== 'off' &&
      patch.provider !== 'flaresolverr' &&
      patch.provider !== 'byparr'
    ) {
      throw new Error("Solver provider must be 'off', 'flaresolverr', or 'byparr'.");
    }
    cfg.provider = patch.provider;
  }
  if (patch.flare_solverr_mode !== undefined) {
    if (patch.flare_solverr_mode !== 'managed' && patch.flare_solverr_mode !== 'external') {
      throw new Error("FlareSolverr mode must be 'managed' or 'external'.");
    }
    if (patch.flare_solverr_mode === 'managed' && !flareSolverrRelease()) {
      throw new Error(
        'Built-in FlareSolverr is only published for Windows and Linux x64. Use External URL instead.',
      );
    }
    cfg.flareSolverrMode = patch.flare_solverr_mode;
  }
  if (patch.flare_solverr_url !== undefined) {
    cfg.flareSolverrUrl = normalizeSolverUrl(patch.flare_solverr_url);
  }
  if (patch.byparr_url !== undefined) {
    cfg.byparrUrl = normalizeSolverUrl(patch.byparr_url);
  }
  if (patch.timeout_secs !== undefined) {
    cfg.timeoutSecs = Math.min(300, Math.max(15, Math.round(patch.timeout_secs)));
  }
  if (patch.as_response_fallback !== undefined) {
    cfg.asResponseFallback = patch.as_response_fallback;
  }

  if (cfg.provider === 'byparr') {
    cfg.byparrUrl = normalizeSolverUrl(cfg.byparrUrl);
  } else if (cfg.provider === 'flaresolverr' && cfg.flareSolverrMode === 'external') {
    cfg.flareSolverrUrl = normalizeSolverUrl(cfg.flareSolverrUrl);
  }

  await writeProMaSolverConfig(engineRoot, cfg);
  if (cfg.provider !== 'flaresolverr' || cfg.flareSolverrMode !== 'managed') {
    await stopManagedProMaFlareSolverr();
  }
  return cfg;
}

export function installProMaManagedFlareSolverr(
  engineRoot: string,
  onComplete: () => Promise<void>,
): void {
  const rel = flareSolverrRelease();
  if (!rel) {
    throw new EngineDownloadError(
      'Built-in FlareSolverr is only available for Windows and Linux x64. Switch FlareSolverr mode to External URL or use Byparr.',
    );
  }
  if (solverDownloading) return;
  const abort = new AbortController();
  solverDownloading = abort;
  solverDownloadReceived = 0;
  solverDownloadTotal = rel.size;
  solverError = null;

  void (async () => {
    const root = flareSolverrRoot(engineRoot);
    const staging = path.join(root, 'staging');
    try {
      await fsp.mkdir(staging, { recursive: true });
      const archive = path.join(staging, rel.asset);
      await downloadVerified(flareSolverrUrl(rel), archive, rel.sha256, {
        size: rel.size,
        signal: abort.signal,
        onProgress: ({ received, total }: DownloadProgress) => {
          solverDownloadReceived = received;
          solverDownloadTotal = total;
        },
      });
      const target = path.join(root, safeName(rel.version));
      await fsp.rm(target, REMOVE_FOLDER);
      await unpack(archive, target, abort.signal);
      await fsp.rm(staging, REMOVE_FOLDER);

      const cfg = readProMaSolverConfig(engineRoot);
      cfg.provider = 'flaresolverr';
      cfg.flareSolverrMode = 'managed';
      await writeProMaSolverConfig(engineRoot, cfg);
      solverDownloading = null;
      await onComplete();
    } catch (failure) {
      solverError = abort.signal.aborted
        ? null
        : failure instanceof Error
          ? failure.message
          : String(failure);
    } finally {
      solverDownloading = null;
      await fsp.rm(staging, REMOVE_FOLDER).catch(() => undefined);
    }
  })();
}

export async function uninstallProMaManagedFlareSolverr(engineRoot: string): Promise<void> {
  await stopManagedProMaFlareSolverr();
  await fsp.rm(flareSolverrRoot(engineRoot), REMOVE_FOLDER);
  const cfg = readProMaSolverConfig(engineRoot);
  if (cfg.provider === 'flaresolverr' && cfg.flareSolverrMode === 'managed') {
    cfg.provider = 'off';
    await writeProMaSolverConfig(engineRoot, cfg);
  }
  solverError = null;
}

export async function testProMaSolverConnection(
  engineRoot: string,
  options?: { provider?: ProMaSolverProvider; url?: string },
): Promise<ProMaSolverTestResult> {
  const cfg = readProMaSolverConfig(engineRoot);
  const expectedProvider = options?.provider ?? cfg.provider;
  let targetUrl: string;
  if (options?.url?.trim()) {
    targetUrl = normalizeSolverUrl(options.url);
  } else if (expectedProvider === 'byparr') {
    targetUrl = normalizeSolverUrl(cfg.byparrUrl);
  } else if (expectedProvider === 'flaresolverr' && cfg.flareSolverrMode === 'external') {
    targetUrl = normalizeSolverUrl(cfg.flareSolverrUrl);
  } else if (expectedProvider === 'flaresolverr') {
    const live = await startManagedProMaFlareSolverr(engineRoot);
    if (!live) {
      throw new Error(
        'Built-in FlareSolverr is not running. Install it or switch to External URL.',
      );
    }
    targetUrl = live;
  } else {
    throw new Error('Select FlareSolverr or Byparr before testing.');
  }

  const startedAt = Date.now();
  let lastError = '';
  let text = '';
  let parsed: Record<string, unknown> | null = null;

  for (const probePath of ['/health', '/']) {
    const probeUrl = `${targetUrl}${probePath}`;
    try {
      const resp = await fetch(probeUrl, { signal: AbortSignal.timeout(8_000) });
      if (resp.ok) {
        text = await resp.text();
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        lastError = '';
        break;
      }
      lastError = `Solver at ${probeUrl} answered HTTP ${resp.status}`;
    } catch (err) {
      lastError = `Could not reach ${targetUrl}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (lastError) {
    let hint = lastError;
    if (targetUrl.includes('localhost')) {
      hint += ' (Tip: try http://127.0.0.1:8191 instead of localhost on Windows.)';
    } else if (expectedProvider === 'byparr') {
      hint += ' Make sure Byparr is running (e.g. Docker container on port 8191).';
    }
    throw new Error(hint);
  }

  const latencyMs = Date.now() - startedAt;
  const msg = String(parsed?.msg ?? parsed?.message ?? parsed?.status ?? '');
  const version = typeof parsed?.version === 'string' ? parsed.version : null;
  const combined = `${msg} ${text}`.toLowerCase();
  const detectedProvider: 'byparr' | 'flaresolverr' | 'unknown' = combined.includes('byparr')
    ? 'byparr'
    : combined.includes('flaresolverr')
      ? 'flaresolverr'
      : 'unknown';

  const warning =
    detectedProvider !== 'unknown' &&
    (expectedProvider === 'byparr' || expectedProvider === 'flaresolverr') &&
    detectedProvider !== expectedProvider
      ? `Detected ${detectedProvider} at this URL (compatible with the FlareSolverr /v1 API).`
      : null;

  return {
    ok: true,
    url: targetUrl,
    detectedProvider,
    version,
    message: msg || 'Solver is reachable',
    latencyMs,
    warning,
  };
}
