import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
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
  if (parsed.href.includes('?') || parsed.href.includes('#')) {
    throw new Error('Solver URL must not include a query or fragment.');
  }
  let clean = parsed.href.replace(/\/+$/, '');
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
      .filter((e) => {
        if (!e.isDirectory()) return false;
        const lower = e.name.toLowerCase();
        return lower !== 'home' && !lower.startsWith('home-') && lower !== 'staging';
      })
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

function cleanupOrphanedFlareSolverrProcesses(root: string): void {
  if (!fs.existsSync(root)) return;
  if (process.platform === 'win32') {
    const resolved = path.resolve(root).replace(/'/g, "''");
    const script = [
      `$prefix = '${resolved}\\'.ToLowerInvariant()`,
      "$names = @('flaresolverr.exe','chromedriver.exe','undetected_chromedriver.exe','chrome.exe','chromium.exe')",
      'Get-CimInstance Win32_Process | Where-Object {',
      '  $_.ExecutablePath -and ($names -contains $_.Name.ToLowerInvariant()) -and $_.ExecutablePath.ToLowerInvariant().StartsWith($prefix)',
      '} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    ].join('; ');
    try {
      spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        { windowsHide: true, stdio: 'ignore', timeout: 5_000 },
      );
    } catch {
      // Best-effort orphan cleanup.
    }
  }
}

async function prepareFlareSolverrHome(root: string): Promise<string> {
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.toLowerCase().startsWith('home-')) {
        await fsp.rm(path.join(root, entry.name), REMOVE_FOLDER).catch(() => undefined);
      }
    }
  } catch {
    // Root may not exist yet.
  }

  const defaultHome = path.join(root, 'home');
  const ucDirs = [
    path.join(defaultHome, 'appdata', 'roaming', 'undetected_chromedriver'),
    path.join(defaultHome, '.local', 'share', 'undetected_chromedriver'),
  ];
  let locked = false;
  for (const uc of ucDirs) {
    if (fs.existsSync(uc)) {
      try {
        await fsp.rm(uc, { recursive: true, force: true });
      } catch {
        locked = true;
      }
    }
  }

  const chosen = locked ? path.join(root, `home-${crypto.randomUUID().slice(0, 8)}`) : defaultHome;
  await fsp.mkdir(path.join(chosen, 'appdata', 'roaming'), { recursive: true });
  await fsp.mkdir(path.join(chosen, 'appdata', 'local'), { recursive: true });
  return chosen;
}

function summarizeSolverOutput(lines: string[]): string | null {
  if (lines.length === 0) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const lower = line.toLowerCase();
    if (lower.includes('failed to execute script')) continue;
    if (
      lower.includes('permissionerror') ||
      lower.includes('exception:') ||
      lower.includes('error:') ||
      lower.includes(' error ') ||
      lower.includes('fatal')
    ) {
      return line;
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].toLowerCase().includes('failed to execute script')) return lines[i];
  }
  return lines.at(-1) ?? null;
}

export async function startManagedProMaFlareSolverr(engineRoot: string): Promise<string | null> {
  if (solverChild && solverChild.exitCode === null && solverLiveUrl) return solverLiveUrl;
  await stopManagedProMaFlareSolverr(engineRoot);
  solverError = null;
  const installed = findInstalledProMaFlareSolverr(engineRoot);
  if (!installed) return null;

  const root = flareSolverrRoot(engineRoot);
  cleanupOrphanedFlareSolverrProcesses(root);
  const home = await prepareFlareSolverrHome(root);
  const port = await freeLoopbackPort();
  const outputTail: string[] = [];
  const collectChunk = (chunk: Buffer | string) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      outputTail.push(trimmed.length > 260 ? `${trimmed.slice(0, 260)}...` : trimmed);
      while (outputTail.length > 30) outputTail.shift();
    }
  };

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
      ...(process.platform === 'win32'
        ? {
            APPDATA: path.join(home, 'appdata', 'roaming'),
            LOCALAPPDATA: path.join(home, 'appdata', 'local'),
          }
        : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout?.on('data', collectChunk);
  proc.stderr?.on('data', collectChunk);
  solverChild = proc;
  const url = `http://127.0.0.1:${port}`;
  solverLiveUrl = url;

  proc.on('exit', (code, signal) => {
    if (solverChild !== proc) return;
    solverChild = null;
    solverLiveUrl = null;
    if (code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      const detail = summarizeSolverOutput(outputTail);
      solverError = detail
        ? `FlareSolverr stopped (${signal ?? `exit code ${code}`}): ${detail}`
        : `FlareSolverr stopped (${signal ?? `exit code ${code}`}).`;
    }
  });

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (solverChild !== proc) {
      cleanupOrphanedFlareSolverrProcesses(root);
      return null;
    }
    try {
      const resp = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
      if (resp.ok) return url;
    } catch {
      // Waiting for listener.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  const detail = summarizeSolverOutput(outputTail);
  await stopManagedProMaFlareSolverr(engineRoot);
  solverError = detail
    ? `FlareSolverr didn't become ready in time: ${detail}`
    : "FlareSolverr didn't become ready in time.";
  return null;
}

export async function stopManagedProMaFlareSolverr(engineRoot?: string): Promise<void> {
  if (solverDownloading) {
    solverDownloading.abort();
    solverDownloading = null;
  }
  const proc = solverChild;
  solverChild = null;
  solverLiveUrl = null;
  if (proc && proc.exitCode === null) {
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
  if (engineRoot) cleanupOrphanedFlareSolverrProcesses(flareSolverrRoot(engineRoot));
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
      await stopManagedProMaFlareSolverr(engineRoot);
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
  await stopManagedProMaFlareSolverr(engineRoot);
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
        solverError ??
          'Built-in FlareSolverr is not running. Install it or switch to External URL.',
      );
    }
    targetUrl = live;
  } else {
    throw new Error('Select FlareSolverr or Byparr before testing.');
  }

  // Only manual settings diagnostics share a request. Remove it immediately after
  // completion so an explicit retest always reports the current service state.
  const key = JSON.stringify([expectedProvider, targetUrl]);
  const pending = connectionChecks.get(key);
  if (pending) return pending;
  if (connectionChecks.size >= 8) throw new Error('Connection checks are busy. Try again shortly.');
  const check = inspectHealth(targetUrl, expectedProvider).finally(() =>
    connectionChecks.delete(key),
  );
  connectionChecks.set(key, check);
  return check;
}

const connectionChecks = new Map<string, Promise<ProMaSolverTestResult>>();
const MAX_HEALTH_BYTES = 64 * 1024;

async function readHealthResponse(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_HEALTH_BYTES) {
        throw new Error('Health response exceeded 64 KiB. Check the configured service URL.');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function inspectHealth(
  targetUrl: string,
  expectedProvider: ProMaSolverProvider,
): Promise<ProMaSolverTestResult> {
  const startedAt = performance.now();
  const signal = AbortSignal.timeout(8_000);
  let text: string;
  try {
    const get = (pathname: string) =>
      fetch(targetUrl + pathname, {
        signal,
        redirect: 'manual',
        cache: 'no-store',
        headers: { Accept: 'application/json, text/plain' },
      });
    let response = await get('/health');
    if ([404, 405, 501].includes(response.status)) {
      await response.body?.cancel();
      response = await get('/');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(healthStatusError(response.status));
    }
    text = await readHealthResponse(response);
  } catch (error) {
    if (signal.aborted) {
      throw new Error('Connection check timed out after 8 seconds.', { cause: error });
    }
    if (error instanceof TypeError) {
      throw new Error('Could not reach the service. Check its address and whether it is running.', {
        cause: error,
      });
    }
    throw error;
  }

  const latencyMs = Math.round(performance.now() - startedAt);
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    // Some services have a plain-text health endpoint.
  }
  const status = parsed?.status;
  const healthy = parsed?.healthy;
  const msg =
    [parsed?.msg, parsed?.message, status].find(
      (value): value is string => typeof value === 'string',
    ) ?? '';
  const version = typeof parsed?.version === 'string' ? parsed.version.slice(0, 80) : null;
  const combined = text.trim().toLowerCase();
  const detectedProvider: ProMaSolverTestResult['detectedProvider'] = combined.includes('byparr')
    ? 'byparr'
    : combined.includes('flaresolverr')
      ? 'flaresolverr'
      : 'unknown';

  const health = typeof status === 'string' ? status.trim().toLowerCase() : combined;
  if (
    healthy === false ||
    parsed?.ready === false ||
    parsed?.ok === false ||
    status === false ||
    /^(?:unhealthy|unavailable|error|failed|failure|offline|down|not[ _-]?ready|starting|stopping|initializing)$/.test(
      health,
    )
  ) {
    throw new Error(
      'The service reports that it is unhealthy. Check its logs and retry when ready.',
    );
  }
  if (combined.startsWith('<')) {
    throw new Error('The service returned a web page. Check the base URL.');
  }
  const warning =
    detectedProvider === 'unknown'
      ? 'The endpoint responded, but the service could not be identified. Check the base URL.'
      : expectedProvider !== 'off' && detectedProvider !== expectedProvider
        ? `Detected ${detectedProvider} at this URL. Check the selected provider.`
        : null;
  return {
    ok: true,
    url: targetUrl,
    detectedProvider,
    version,
    message: msg.slice(0, 200) || 'Service is reachable',
    latencyMs,
    warning,
  };
}

function healthStatusError(status: number): string {
  if (status >= 300 && status < 400)
    return 'The service redirected the check. Use its final base URL.';
  if (status === 401 || status === 403)
    return `Service denied access (HTTP ${status}). Check its access settings.`;
  if (status === 429) return 'The service is rate limited (HTTP 429). Wait before testing again.';
  if (status === 404 || status === 405 || status === 501)
    return `No health endpoint found (HTTP ${status}). Check the base URL.`;
  return `Service unavailable (HTTP ${status}). Check the service logs.`;
}
