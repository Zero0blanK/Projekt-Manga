import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { buildLocalWebUrl, LOCAL_API_BASE_URL } from '../shared/config';
import { readTrackerEnv } from './tracker-keys';
import { appendLog } from './log-buffer';
import { patchVersionDir, readActivePatch, readRuntimeManifest } from './app-patch';

export interface RunningServers {
  apiPort: number;
  webPort: number;
  ready: Promise<void>;
  apiReady: Promise<void>;
}

const READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 500;
const IMMEDIATE_EXIT_CHECK_MS = 400;
const MAX_START_ATTEMPTS = 2;
const BIND_HOST = '127.0.0.1';

let apiProcess: ChildProcess | null = null;
let webProcess: ChildProcess | null = null;

export interface ServerProcessStatus {
  started: boolean;
  running: boolean;
  uptimeSeconds: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  ready: boolean;
  readyError: string | null;
  usingBundledNode: boolean;
}

const emptyStatus = (): ServerProcessStatus => ({
  started: false,
  running: false,
  uptimeSeconds: null,
  exitCode: null,
  exitSignal: null,
  ready: false,
  readyError: null,
  usingBundledNode: false,
});

const processStatus: Record<'api' | 'web', ServerProcessStatus & { startedAt: number }> = {
  api: { ...emptyStatus(), startedAt: 0 },
  web: { ...emptyStatus(), startedAt: 0 },
};

export function getServerStatus(): Record<'api' | 'web', ServerProcessStatus> {
  const view = (channel: 'api' | 'web'): ServerProcessStatus => {
    const { startedAt, ...status } = processStatus[channel];
    return {
      ...status,
      uptimeSeconds: status.running ? Math.round((Date.now() - startedAt) / 1000) : null,
    };
  };
  return { api: view('api'), web: view('web') };
}

/** Preferred web port so browser bookmarks/tabs survive across launches. */
export const PREFERRED_WEB_PORT = 47811;

/** Binds `preferred` on loopback if free, otherwise falls back to an OS-assigned port. */
export async function findFreePort(preferred?: number): Promise<number> {
  if (preferred !== undefined) {
    try {
      return await listenOnce(preferred);
    } catch {
      // Fall back to any free port.
    }
  }
  return listenOnce(0);
}

function listenOnce(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(port, BIND_HOST, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('Could not determine a free port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

export function shouldManageServers(isPackaged: boolean): boolean {
  const override = process.env.PROJEKT_MANGA_MANAGED_SERVERS?.trim().toLowerCase();
  if (override === '1' || override === 'true') return true;
  if (override === '0' || override === 'false') return false;
  return isPackaged;
}

interface ServerPaths {
  apiEntry: string;
  webDir: string;
  webEntry: string;
  webStandalone: boolean;
  nodeBinary: string | null;
  activePatchVersion?: string | null;
}

const BUNDLED_NODE = process.platform === 'win32' ? 'node.exe' : 'node';

/** Locates bundled server/web entrypoints (preferring an active patch), or null if absent. */
export function resolveServerPaths(
  resourcesPath: string,
  appRoot: string,
  userDataDir?: string,
): ServerPaths | null {
  const packagedNode = path.join(resourcesPath, 'node', BUNDLED_NODE);
  const candidates: ServerPaths[] = [];

  if (userDataDir) {
    const baseManifest = readRuntimeManifest(resourcesPath);
    const activePatch = readActivePatch(userDataDir, baseManifest);
    if (activePatch) {
      const patchDir = patchVersionDir(userDataDir, activePatch.version);
      candidates.push({
        apiEntry: path.join(patchDir, 'server', 'dist', 'server.js'),
        webDir: path.join(patchDir, 'web', 'apps', 'web'),
        webEntry: path.join(patchDir, 'web', 'apps', 'web', 'server.js'),
        webStandalone: true,
        nodeBinary: fs.existsSync(packagedNode) ? packagedNode : null,
        activePatchVersion: activePatch.version,
      });
    }
  }

  candidates.push(
    // Packaged layout.
    {
      apiEntry: path.join(resourcesPath, 'server', 'dist', 'server.js'),
      // Next's standalone output keeps the monorepo's shape (stage-installer.mjs).
      webDir: path.join(resourcesPath, 'web', 'apps', 'web'),
      webEntry: path.join(resourcesPath, 'web', 'apps', 'web', 'server.js'),
      webStandalone: true,
      nodeBinary: fs.existsSync(packagedNode) ? packagedNode : null,
      activePatchVersion: null,
    },
    // Monorepo layout: apps/desktop -> repo root.
    {
      apiEntry: path.join(appRoot, 'apps', 'server', 'dist', 'server.js'),
      webDir: path.join(appRoot, 'apps', 'web'),
      webEntry: path.join(appRoot, 'node_modules', 'next', 'dist', 'bin', 'next'),
      webStandalone: false,
      nodeBinary: null,
      activePatchVersion: null,
    },
  );

  const resolved =
    candidates.find((c) => fs.existsSync(c.apiEntry) && fs.existsSync(c.webEntry)) ?? null;

  if (resolved && resolved.webStandalone && resolved.nodeBinary === null) {
    console.warn(
      `[supervisor] No bundled Node runtime at ${packagedNode}. Falling back to Electron's ` +
        'own Node, which is older than the extension sandbox requires — installed sources ' +
        'will fail on first use. The installer should have staged it (see ' +
        'scripts/stage-node-runtime.mjs).',
    );
  }

  return resolved;
}

interface SpawnedServer {
  child: ChildProcess;
  hadAddrInUse: () => boolean;
}

function spawnNode(
  entry: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  channel: 'api' | 'web',
  nodeBinary: string | null,
): SpawnedServer {
  const useBundled = nodeBinary !== null;
  // On POSIX, put each server in its own process group so stopServers() can tear down
  // spawned child workers (e.g. extension sandboxes) without orphaning them.
  const detached = process.platform !== 'win32';
  const child = spawn(useBundled ? nodeBinary : process.execPath, [entry, ...args], {
    cwd,
    // Only set ELECTRON_RUN_AS_NODE on the fallback path so sandboxed children don't inherit it.
    env: useBundled
      ? { ...process.env, ...env, ELECTRON_RUN_AS_NODE: undefined }
      : { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached,
  });

  processStatus[channel] = {
    ...emptyStatus(),
    started: true,
    running: true,
    usingBundledNode: useBundled,
    startedAt: Date.now(),
  };
  let addrInUse = false;
  const onOutput = (data: Buffer) => {
    const text = data.toString();
    if (/EADDRINUSE/i.test(text)) addrInUse = true;
    appendLog(channel, text);
  };
  child.stdout?.on('data', onOutput);
  child.stderr?.on('data', onOutput);
  child.on('error', (error) => {
    appendLog(channel, `[supervisor] could not start: ${error.message}`);
  });
  child.on('exit', (code, signal) => {
    Object.assign(processStatus[channel], { running: false, exitCode: code, exitSignal: signal });
    appendLog(channel, `[supervisor] process exited (code=${code}, signal=${signal})`);
  });

  return { child, hadAddrInUse: () => addrInUse };
}

function detectImmediateExit(
  api: SpawnedServer,
  web: SpawnedServer,
  timeoutMs: number,
): Promise<'running' | 'eaddrinuse' | 'exited'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: 'running' | 'eaddrinuse' | 'exited') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      api.child.off('close', onClose);
      web.child.off('close', onClose);
      resolve(result);
    };
    const onClose = () => {
      finish(api.hadAddrInUse() || web.hadAddrInUse() ? 'eaddrinuse' : 'exited');
    };
    const timer = setTimeout(() => finish('running'), timeoutMs);
    api.child.once('close', onClose);
    web.child.once('close', onClose);
  });
}

async function waitForPort(
  port: number,
  label: string,
  child?: ChildProcess | null,
): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(
        `${label} exited prematurely (code=${child.exitCode}, signal=${child.signalCode}) before listening on port ${port}`,
      );
    }
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host: BIND_HOST });
      const done = (result: boolean) => {
        socket.destroy();
        resolve(result);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(READY_POLL_MS, () => done(false));
    });

    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }

  throw new Error(`${label} did not start listening on port ${port} within ${READY_TIMEOUT_MS}ms`);
}

/** Starts both API and web servers on free loopback ports and returns readiness promises. */
export async function startServers(
  paths: ServerPaths,
  databaseFile: string,
  extensionBundlesDir: string,
  apiSecrets: { tokenEncryptionKey?: string; trackerKeysFile?: string } = {},
): Promise<RunningServers> {
  // The window reaches the API through the web server, and the API refuses host-only actions
  // (download folder, engines) to proxied requests without this. New on every launch.
  const adminToken = process.env.ADMIN_TOKEN?.trim() || randomBytes(32).toString('hex');

  for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
    const webPort = await findFreePort(attempt === 0 ? PREFERRED_WEB_PORT : undefined);
    let apiPort = await findFreePort();
    while (apiPort === webPort) {
      apiPort = await findFreePort();
    }

    const apiSpawned = spawnNode(
      paths.apiEntry,
      [],
      path.dirname(path.dirname(paths.apiEntry)),
      {
        SERVER_PORT: String(apiPort),
        SERVER_HOST: BIND_HOST,
        NODE_ENV: 'production',
        ADMIN_TOKEN: adminToken,
        DATABASE_URL: `file:${databaseFile}`,
        EXTENSION_BUNDLES_DIR: extensionBundlesDir,
        PROJEKT_MANGA_AUTO_MIGRATE: '1',
        TRANSLATE_ALLOW_PRIVATE_HOSTS: 'true',
        TRANSLATION_MODELS_DIR: path.join(path.dirname(extensionBundlesDir), 'translation-models'),
        CLIENT_URL: buildLocalWebUrl(webPort),
        ...readTrackerEnv(apiSecrets.trackerKeysFile, buildLocalWebUrl(webPort)),
        ...(apiSecrets.tokenEncryptionKey
          ? { TOKEN_ENCRYPTION_KEY: apiSecrets.tokenEncryptionKey }
          : {}),
      },
      'api',
      paths.nodeBinary,
    );

    const webSpawned = spawnNode(
      paths.webEntry,
      paths.webStandalone ? [] : ['start', '--hostname', BIND_HOST, '--port', String(webPort)],
      paths.webDir,
      {
        PROJEKT_MANGA_API_PORT: String(apiPort),
        PROJEKT_MANGA_DESKTOP_ADMIN_TOKEN: adminToken,
        // next start re-evaluates next.config.ts at boot, so NEXT_PUBLIC_API_URL must be set at runtime.
        NEXT_PUBLIC_API_URL: LOCAL_API_BASE_URL,
        NODE_ENV: 'production',
        ...(paths.webStandalone ? { PORT: String(webPort), HOSTNAME: BIND_HOST } : {}),
      },
      'web',
      paths.nodeBinary,
    );

    apiProcess = apiSpawned.child;
    webProcess = webSpawned.child;

    if (attempt + 1 < MAX_START_ATTEMPTS) {
      const outcome = await detectImmediateExit(apiSpawned, webSpawned, IMMEDIATE_EXIT_CHECK_MS);
      if (outcome === 'eaddrinuse') {
        appendLog(
          'main',
          '[supervisor] Port became busy during startup (EADDRINUSE); retrying with fresh ports',
        );
        stopServers();
        continue;
      }
    }

    const track = (channel: 'api' | 'web', wait: Promise<void>) =>
      wait.then(
        () => {
          processStatus[channel].ready = true;
        },
        (error: unknown) => {
          processStatus[channel].readyError =
            error instanceof Error ? error.message : String(error);
          throw error;
        },
      );
    const apiReady = track('api', waitForPort(apiPort, 'API server', apiProcess));
    const ready = Promise.all([
      apiReady,
      track('web', waitForPort(webPort, 'Web server', webProcess)),
    ]).then(() => undefined);
    // Prevent unhandledRejection when callers only await `ready`.
    apiReady.catch(() => {});

    return { apiPort, webPort, ready, apiReady };
  }

  throw new Error('Could not start managed servers after port conflict retry');
}

/** Synchronously kills both server processes (taskkill /T on Windows, process group on POSIX). */
export function stopServers(): void {
  for (const child of [webProcess, apiProcess]) {
    if (!child || child.exitCode !== null || child.killed || child.pid === undefined) continue;

    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
      });
      if (result.error) child.kill();
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
      }
    }
  }
  webProcess = null;
  apiProcess = null;
}
