import path from 'node:path';
import {
  buildLocalWebUrl,
  LOCAL_API_BASE_URL,
  setManagedServerUrls,
  type ManagedServerUrls,
} from '../shared/config';
import {
  resolveServerPaths as realResolveServerPaths,
  shouldManageServers as realShouldManageServers,
  startServers as realStartServers,
} from './servers';
import { pruneUnusedPatches, rollbackActivePatch } from './app-patch';
import { TRACKER_KEYS_FILE } from './tracker-keys';

/** Outcome of server startup (`failed` is distinguished from `unmanaged` for diagnostics). */
export type ManagedStart =
  | { kind: 'unmanaged' }
  | ({
      kind: 'managed';
      apiBaseUrl: string;
      ready: Promise<void>;
    } & ManagedServerUrls)
  | { kind: 'failed'; error: unknown };

export interface ManagedStartDeps {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  userDataDir: string;
  resolveTokenKey: () => string | undefined;
  onApiStarting: () => void;
  onApiReady: () => void;
  onApiFailed: () => void;
  recordStartupError: (stage: 'servers-start' | 'servers-ready', error: unknown) => void;
  shouldManageServers?: typeof realShouldManageServers;
  resolveServerPaths?: typeof realResolveServerPaths;
  startServers?: typeof realStartServers;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Starts supervised servers if configured/packaged; never rejects (returns `{ kind: 'failed' }` on error). */
export async function startManagedServers(deps: ManagedStartDeps): Promise<ManagedStart> {
  const shouldManage = deps.shouldManageServers ?? realShouldManageServers;
  const resolvePaths = deps.resolveServerPaths ?? realResolveServerPaths;
  const start = deps.startServers ?? realStartServers;

  if (!shouldManage(deps.isPackaged)) return { kind: 'unmanaged' };

  const appRoot = path.join(deps.appPath, '..', '..');
  let paths = resolvePaths(deps.resourcesPath, appRoot, deps.userDataDir);
  if (!paths) {
    console.warn(
      '[main] Managed servers requested but no bundled API/web build was found — falling back to whatever is already running.',
    );
    return { kind: 'unmanaged' };
  }
  pruneUnusedPatches(deps.userDataDir, paths.activePatchVersion ?? null);

  let announced = false;
  try {
    const databaseFile = path.join(deps.userDataDir, 'projektmanga.db');
    const extensionBundlesDir = path.join(deps.userDataDir, 'installed-extensions');
    let tokenEncryptionKey: string | undefined;
    try {
      tokenEncryptionKey = deps.resolveTokenKey();
    } catch (error) {
      console.warn('[main] Could not prepare the server encryption key:', describe(error));
    }

    deps.onApiStarting();
    announced = true;
    let started;
    try {
      started = await start(paths, databaseFile, extensionBundlesDir, {
        tokenEncryptionKey,
        trackerKeysFile: path.join(deps.userDataDir, TRACKER_KEYS_FILE),
      });
    } catch (startError) {
      if (!paths.activePatchVersion) throw startError;
      console.warn(
        `[main] Patched servers (${paths.activePatchVersion}) failed to start (${describe(startError)}); rolling back to bundled base app.`,
      );
      rollbackActivePatch(deps.userDataDir);
      const fallbackPaths = resolvePaths(deps.resourcesPath, appRoot);
      if (!fallbackPaths) throw startError;
      paths = fallbackPaths;
      started = await start(paths, databaseFile, extensionBundlesDir, {
        tokenEncryptionKey,
        trackerKeysFile: path.join(deps.userDataDir, TRACKER_KEYS_FILE),
      });
    }
    const { apiPort, webPort, ready, apiReady } = started;
    const urls: ManagedServerUrls = {
      webUrl: buildLocalWebUrl(webPort),
      apiUrl: `http://127.0.0.1:${apiPort}/api`,
    };
    setManagedServerUrls(urls);

    apiReady.then(deps.onApiReady, deps.onApiFailed);

    // Not awaited so the window opens immediately onto its "Starting…" screen.
    const runningPatchVersion = paths.activePatchVersion ?? null;
    ready.catch((error: unknown) => {
      console.error('[main] Bundled servers did not become ready:', describe(error));
      if (runningPatchVersion) {
        console.warn(
          `[main] Rolling back incremental patch ${runningPatchVersion} after startup timeout so the next launch uses the bundled base app.`,
        );
        rollbackActivePatch(deps.userDataDir);
      }
      deps.recordStartupError('servers-ready', error);
    });

    return { kind: 'managed', apiBaseUrl: LOCAL_API_BASE_URL, ready, ...urls };
  } catch (error) {
    console.error('[main] Failed to start bundled servers:', describe(error));
    deps.recordStartupError('servers-start', error);
    if (announced) deps.onApiFailed();
    return { kind: 'failed', error };
  }
}
