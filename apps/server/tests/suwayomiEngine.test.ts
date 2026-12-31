import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import request from 'supertest';

vi.mock('../src/services/sandboxedSourceRegistry.service.js', () => ({
  getInstalledSandboxedSource: vi.fn(async () => undefined),
  getInstalledSandboxedSources: vi.fn(async () => []),
}));

import app from '../src/app.js';
import { announceEngineChange } from '../src/utils/libraryChanges.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderManagedBlock, withManagedBlock } from '../src/services/suwayomi/engine/config.js';
import {
  downloadVerified,
  setEngineDownloadsForTests,
  type RuntimeRelease,
} from '../src/services/suwayomi/engine/download.js';
import {
  installEngine,
  installFlareSolverr,
  removeEngine,
  removeFlareSolverr,
} from '../src/services/suwayomi/engine/install.js';
import {
  enginePaths,
  patchRecord,
  readRecord,
  renameWithRetry,
  setEngineRootForTests,
} from '../src/services/suwayomi/engine/layout.js';
import {
  flareSolverrRelease as publishedFlareSolverr,
  runtimePlatform,
  type FlareSolverrRelease,
  type ServerRelease,
} from '../src/services/suwayomi/engine/manifest.js';
import {
  engineAnswers,
  engineProcess,
  setEngineLauncherForTests,
  setFlareSolverrLauncherForTests,
  setProcessInspectionForTests,
  stopFlareSolverrLeftovers,
  stopStaleEngine,
} from '../src/services/suwayomi/engine/process.js';
import { isSafeEntryName } from '../src/services/suwayomi/engine/unpack.js';
import { suwayomiGraphql } from '../src/services/suwayomi/client.js';
// Registers the running engine as the built-in connection, as server.ts does at start.
import {
  checkEngineUpdates,
  engineStatus,
  updateBuiltInEngine,
  updateEngineSettings,
} from '../src/services/suwayomi/engine/index.js';
import {
  readSuwayomiConnection,
  saveSuwayomiSettings,
  setBuiltInConnectionProvider,
  setSuwayomiMode,
  setSuwayomiSettingsFileForTests,
  getSuwayomiSettings,
} from '../src/services/suwayomi/settings.js';

/**
 * The built-in extension engine, without Java and without the network: a local mirror
 * stands in for GitHub and Adoptium, and tests/fixtures/fake-engine.mjs for Suwayomi.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeEngine = path.join(here, 'fixtures', 'fake-engine.mjs');
const fakeFlareSolverr = path.join(here, 'fixtures', 'fake-flaresolverr.mjs');
const sha = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * A local "download host": path → body. Redirects go only to targets a test registers
 * here (`/redirect/<name>`), never to one named in the request itself.
 */
const files = new Map<string, Buffer>();
const redirects = new Map<string, string>();
let mirror: http.Server;
let mirrorUrl = '';
beforeAll(async () => {
  mirror = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/redirect/')) {
      const target = redirects.get(url.pathname.slice('/redirect/'.length));
      if (target) response.writeHead(302, { Location: target }).end();
      else response.writeHead(404).end();
      return;
    }
    const body = files.get(url.pathname);
    if (!body) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Length': body.length });
    response.end(body);
  });
  await new Promise<void>((resolve) => mirror.listen(0, '127.0.0.1', resolve));
  const address = mirror.address() as { port: number };
  mirrorUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => mirror.close());

let root = '';
const originalKey = process.env.TOKEN_ENCRYPTION_KEY;
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pm-engine-'));
  setEngineRootForTests(path.join(root, 'engine'));
  setSuwayomiSettingsFileForTests(path.join(root, 'suwayomi.json'));
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  setEngineDownloadsForTests({
    fetch: (url, init) => fetch(url, init),
    hosts: ['127.0.0.1'],
    allowHttp: true,
  });
  setEngineLauncherForTests({
    launcher: (javaArgs) => ({ command: process.execPath, args: [fakeEngine, ...javaArgs] }),
    readyTimeoutMs: 15_000,
    restartDelaysMs: [100, 100, 100],
  });
  setProcessInspectionForTests({
    readCommandLine: async () => null,
    listProcesses: async () => [],
  });
  files.clear();
});
afterEach(async () => {
  await engineProcess.stop();
  setProcessInspectionForTests(null);
  setEngineDownloadsForTests(null);
  setEngineLauncherForTests(null);
  setEngineRootForTests(null);
  setSuwayomiSettingsFileForTests(null);
  if (originalKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalKey;
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The system tar (bsdtar in System32 on Windows), for building a test runtime archive. */
function tar(args: string[]) {
  const command =
    process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(command, args, { windowsHide: true });
}

/** A runtime archive like Temurin's: one top folder with bin/java in it. */
async function runtimeRelease(version: string): Promise<RuntimeRelease> {
  const build = path.join(root, `build-${version}`);
  const bin = path.join(build, `jdk-${version}-jre`, 'bin');
  await fsp.mkdir(bin, { recursive: true });
  await fsp.writeFile(path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java'), 'java');
  const archive = path.join(root, `runtime-${version}.tar.gz`);
  tar(['-czf', archive, '-C', build, `jdk-${version}-jre`]);
  const body = await fsp.readFile(archive);
  files.set(`/runtime-${version}.tar.gz`, body);
  return {
    version,
    url: new URL(`${mirrorUrl}/runtime-${version}.tar.gz`),
    sha256: sha(body),
    size: body.length,
    archive: 'tar.gz',
  };
}

/** A server "jar" whose contents choose the fake engine's behaviour. */
function serverRelease(version: string, behaviour = 'ok', checksumOf = behaviour): ServerRelease {
  const asset = `Suwayomi-Server-${version}.jar`;
  files.set(
    `/Suwayomi/Suwayomi-Server/releases/download/${version}/${asset}`,
    Buffer.from(behaviour),
  );
  return { version, asset, sha256: sha(checksumOf), size: Buffer.byteLength(behaviour) };
}

/** Downloads go to github.com in the real code; the mirror answers for it here. */
function useMirrorForGithub() {
  setEngineDownloadsForTests({
    fetch: (url, init) => {
      const local = new URL(url.pathname + url.search, mirrorUrl);
      return fetch(url.hostname === 'github.com' ? local : url, init);
    },
    hosts: ['127.0.0.1', 'github.com'],
    allowHttp: true,
  });
}

describe('moving downloads into place', () => {
  const busy = (code: string) => Object.assign(new Error(code), { code });

  it('retries a rename Windows reports busy, and gives up at once on anything else', async () => {
    const rename = vi
      .spyOn(fsp, 'rename')
      .mockRejectedValueOnce(busy('EPERM'))
      .mockRejectedValueOnce(busy('EBUSY'))
      .mockResolvedValueOnce(undefined);
    try {
      await renameWithRetry('from', 'to');
      expect(rename).toHaveBeenCalledTimes(3);
      rename.mockClear().mockRejectedValueOnce(busy('ENOENT'));
      await expect(renameWithRetry('from', 'to')).rejects.toThrow('ENOENT');
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      rename.mockRestore();
    }
  });

  it.skipIf(!runtimePlatform())(
    'keeps every change when the record is patched from two places at once',
    async () => {
      useMirrorForGithub();
      const runtime = await runtimeRelease('21.0.1');
      await installEngine({ server: serverRelease('v1'), runtime });
      await installEngine({ server: serverRelease('v2'), runtime });
      // The engine's first start confirms the update while the repository sync marks the
      // record adopted; neither may undo the other.
      await Promise.all([
        patchRecord({ previous: null, unverified: false }),
        patchRecord({ repositoriesAdopted: true }),
      ]);
      expect(readRecord()).toMatchObject({
        active: { server: 'v2' },
        previous: null,
        unverified: false,
        repositoriesAdopted: true,
      });
    },
  );
});

describe('engine config', () => {
  const config = { port: 4321, username: 'u', password: 'p"w' };

  it('locks the engine to this machine, with a login and no user interface of its own', () => {
    const block = renderManagedBlock(config);
    expect(block).toContain('server.ip = "127.0.0.1"');
    expect(block).toContain('server.port = 4321');
    expect(block).toContain('server.authMode = "BASIC_AUTH"');
    expect(block).toContain('server.authPassword = "p\\"w"');
    for (const off of ['webUIEnabled', 'initialOpenInBrowserEnabled', 'systemTrayEnabled']) {
      expect(block).toContain(`server.${off} = false`);
    }
    expect(block).toContain('server.globalUpdateInterval = 0');
    expect(block).toContain('server.autoDownloadNewChapters = false');
  });

  it('turns on FlareSolverr only when one runs beside the engine', () => {
    expect(renderManagedBlock(config)).toContain('server.flareSolverrEnabled = false');
    expect(renderManagedBlock(config)).not.toContain('server.flareSolverrUrl');
    const block = renderManagedBlock({ ...config, flareSolverrUrl: 'http://127.0.0.1:8191' });
    expect(block).toContain('server.flareSolverrEnabled = true');
    expect(block).toContain('server.flareSolverrUrl = "http://127.0.0.1:8191"');
    // Passing a check can take over a minute; Suwayomi's default of 60s gave up too early.
    expect(block).toContain('server.flareSolverrTimeout = 120');
    expect(renderManagedBlock(config)).not.toContain('server.flareSolverrTimeout');
  });

  it("replaces the last start's block and keeps the engine's own settings", () => {
    const first = withManagedBlock(
      'server.extensionRepos = ["https://repo.test/index.min.json"]\n',
      config,
    );
    const second = withManagedBlock(first, { ...config, port: 5555 });
    expect(second).toContain('server.extensionRepos');
    expect(second).toContain('server.port = 5555');
    expect(second).not.toContain('server.port = 4321');
    expect(second.match(/managed settings: rewritten/g)).toHaveLength(1);
  });
});

describe('engine downloads', () => {
  it('keeps a download only when it matches its published checksum', async () => {
    files.set('/part', Buffer.from('engine part'));
    const target = path.join(root, 'part');
    const seen: number[] = [];
    await downloadVerified(new URL(`${mirrorUrl}/part`), target, sha('engine part'), {
      onProgress: (p) => seen.push(p.received),
    });
    expect(await fsp.readFile(target, 'utf8')).toBe('engine part');
    expect(seen.at(-1)).toBe(11);

    await expect(
      downloadVerified(new URL(`${mirrorUrl}/part`), target, sha('something else'), {}),
    ).rejects.toThrow(/checksum/);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('refuses hosts other than the publishers, also through a redirect', async () => {
    files.set('/part', Buffer.from('x'));
    setEngineDownloadsForTests({
      fetch: (url, init) => fetch(url, init),
      hosts: ['localhost'],
      allowHttp: true,
    });
    await expect(
      downloadVerified(new URL(`${mirrorUrl}/part`), path.join(root, 'a'), sha('x'), {}),
    ).rejects.toThrow(/not allowed/);
    setEngineDownloadsForTests({
      fetch: (url, init) => fetch(url, init),
      hosts: ['127.0.0.1'],
      allowHttp: true,
    });
    redirects.set('away', 'http://localhost:1/part');
    await expect(
      downloadVerified(new URL(`${mirrorUrl}/redirect/away`), path.join(root, 'b'), sha('x'), {}),
    ).rejects.toThrow(/not allowed/);
  });

  it('refuses unsafe archive entries', () => {
    expect(isSafeEntryName('jdk-21/bin/java')).toBe(true);
    for (const bad of ['/etc/passwd', '../outside', 'jdk/../../x', 'C:/Windows/x', '..\\x']) {
      expect(isSafeEntryName(bad)).toBe(false);
    }
  });
});

describe('installing the engine', () => {
  it.skipIf(!runtimePlatform())('puts the runtime and jar in place and records them', async () => {
    useMirrorForGithub();
    const runtime = await runtimeRelease('21.0.1');
    const record = await installEngine({ server: serverRelease('v1'), runtime });
    expect(record.active).toEqual({ server: 'v1', runtime: '21.0.1' });
    expect(record.unverified).toBe(false);
    expect(fs.existsSync(enginePaths.serverJar('v1'))).toBe(true);
    expect(fs.existsSync(enginePaths.stagingDir())).toBe(false);
    expect(readRecord()?.login.username).toBe('projektmanga');
  });

  it.skipIf(!runtimePlatform())(
    'never replaces a working engine with a failed download',
    async () => {
      useMirrorForGithub();
      const runtime = await runtimeRelease('21.0.1');
      await installEngine({ server: serverRelease('v1'), runtime });
      // v2's published checksum doesn't match what is downloaded.
      await expect(
        installEngine({ server: serverRelease('v2', 'ok', 'tampered'), runtime }),
      ).rejects.toThrow(/checksum/);
      expect(readRecord()?.active.server).toBe('v1');
      expect(fs.existsSync(enginePaths.serverDir('v2'))).toBe(false);
      expect(fs.existsSync(enginePaths.serverJar('v1'))).toBe(true);
    },
  );

  it.skipIf(!runtimePlatform())(
    'updates itself when a check finds a newer engine, unless that is turned off',
    { timeout: 30_000 },
    async () => {
      const runtime = await runtimeRelease('21.0.1');
      const v2 = serverRelease('v2');
      const answer = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      setEngineDownloadsForTests({
        hosts: ['127.0.0.1', 'github.com', 'api.github.com', 'api.adoptium.net'],
        allowHttp: true,
        fetch: async (url, init) => {
          if (url.hostname === 'api.github.com') {
            return answer({
              tag_name: 'v2',
              assets: [{ name: v2.asset, size: v2.size, digest: `sha256:${v2.sha256}` }],
            });
          }
          if (url.hostname === 'api.adoptium.net') {
            return answer([
              {
                release_name: '21.0.1',
                binary: {
                  package: {
                    name: 'jre.tar.gz',
                    link: 'https://github.com/runtime-21.0.1.tar.gz',
                    checksum: runtime.sha256,
                    size: runtime.size,
                  },
                },
              },
            ]);
          }
          const local = new URL(url.pathname + url.search, mirrorUrl);
          return fetch(url.hostname === 'github.com' ? local : url, init);
        },
      });
      await installEngine({ server: serverRelease('v1'), runtime });
      expect((await engineStatus()).autoUpdate).toBe(true);

      // Off: the check only offers v2.
      await updateEngineSettings({ autoUpdate: false });
      expect(await checkEngineUpdates()).toEqual({
        server: 'v2',
        runtime: '21.0.1',
        flareSolverr: null,
      });
      expect((await engineStatus()).state).not.toBe('downloading');
      expect(readRecord()?.active.server).toBe('v1');

      // On (the default): the check installs it.
      await updateEngineSettings({ autoUpdate: true });
      await checkEngineUpdates();
      await vi.waitFor(
        async () => {
          expect((await engineStatus()).state).not.toBe('downloading');
          expect(readRecord()?.active.server).toBe('v2');
        },
        { timeout: 20_000, interval: 25 },
      );
      expect(readRecord()?.active.server).toBe('v2');
      const status = await engineStatus();
      expect(status.update).toBeNull();
      expect(status.error).toBeNull();
      expect(status.autoUpdate).toBe(true);
    },
  );

  it.skipIf(!runtimePlatform() || !publishedFlareSolverr())(
    'offers a newer FlareSolverr with the engine updates, installs it and removes the old one',
    { timeout: 30_000 },
    async () => {
      const runtime = await runtimeRelease('21.0.1');
      // The engine itself stays on v1 at first; only FlareSolverr has a newer release.
      const v1 = serverRelease('v1');
      let latestServer = v1;
      const asset = publishedFlareSolverr()!.asset;
      let newer = await flareSolverrRelease('v9.0.0', asset);
      const answer = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      setEngineDownloadsForTests({
        hosts: ['127.0.0.1', 'github.com', 'api.github.com', 'api.adoptium.net'],
        allowHttp: true,
        fetch: async (url, init) => {
          if (url.hostname === 'api.github.com') {
            return url.pathname.includes('FlareSolverr')
              ? answer({
                  tag_name: newer.version,
                  assets: [{ name: asset, size: newer.size, digest: `sha256:${newer.sha256}` }],
                })
              : answer({
                  tag_name: latestServer.version,
                  assets: [
                    {
                      name: latestServer.asset,
                      size: latestServer.size,
                      digest: `sha256:${latestServer.sha256}`,
                    },
                  ],
                });
          }
          if (url.hostname === 'api.adoptium.net') {
            return answer([
              {
                release_name: '21.0.1',
                binary: {
                  package: {
                    name: 'jre.tar.gz',
                    link: 'https://github.com/runtime-21.0.1.tar.gz',
                    checksum: runtime.sha256,
                    size: runtime.size,
                  },
                },
              },
            ]);
          }
          const local = new URL(url.pathname + url.search, mirrorUrl);
          return fetch(url.hostname === 'github.com' ? local : url, init);
        },
      });
      await installEngine({ server: v1, runtime });
      // Without FlareSolverr installed, its releases aren't looked at.
      await updateEngineSettings({ autoUpdate: false, flareSolverrAutoUpdate: false });
      expect(await checkEngineUpdates()).toBeNull();

      await installFlareSolverr({ release: await flareSolverrRelease('v3.5.2', asset) });
      expect(await checkEngineUpdates()).toEqual({
        server: 'v1',
        runtime: '21.0.1',
        flareSolverr: 'v9.0.0',
      });
      expect((await engineStatus()).update?.flareSolverr).toBe('v9.0.0');

      // Its own "Update automatically" is off, so the check only offered it.
      expect(readRecord()?.flareSolverr).toBe('v3.5.2');

      updateBuiltInEngine();
      await vi.waitFor(
        async () => {
          expect((await engineStatus()).state).not.toBe('downloading');
          expect(fs.existsSync(enginePaths.flareSolverrDir('v3.5.2'))).toBe(false);
        },
        { timeout: 20_000, interval: 25 },
      );
      expect(readRecord()?.flareSolverr).toBe('v9.0.0');
      expect(readRecord()?.active.server).toBe('v1');
      expect(fs.existsSync(enginePaths.flareSolverrExe('v9.0.0'))).toBe(true);
      const status = await engineStatus();
      expect(status.update).toBeNull();
      expect(status.error).toBeNull();

      // FlareSolverr's own setting on, the engine's off: a check installs FlareSolverr only,
      // and the newer engine stays on offer.
      await updateEngineSettings({ flareSolverrAutoUpdate: true });
      expect((await engineStatus()).cloudflareBypass.autoUpdate).toBe(true);
      newer = await flareSolverrRelease('v9.1.0', asset);
      latestServer = serverRelease('v2');
      await checkEngineUpdates();
      await vi.waitFor(
        async () => {
          expect((await engineStatus()).state).not.toBe('downloading');
          expect(readRecord()?.flareSolverr).toBe('v9.1.0');
        },
        { timeout: 20_000, interval: 25 },
      );
      expect(readRecord()?.active.server).toBe('v1');
      expect((await engineStatus()).update).toEqual({
        server: 'v2',
        runtime: '21.0.1',
        flareSolverr: null,
      });
    },
  );

  it.skipIf(!runtimePlatform())(
    'removes the engine, keeping its data only when asked',
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await fsp.mkdir(enginePaths.dataDir(), { recursive: true });
      await removeEngine({ keepData: true });
      expect(readRecord()).toBeNull();
      expect(fs.existsSync(enginePaths.dataDir())).toBe(true);
      await removeEngine({ keepData: false });
      expect(fs.existsSync(enginePaths.dataDir())).toBe(false);
    },
  );
});

/** A FlareSolverr archive like the published one: its program in a flaresolverr/ folder. */
async function flareSolverrRelease(
  version: string,
  asset = `flaresolverr-${version}.tar.gz`,
): Promise<FlareSolverrRelease> {
  const build = path.join(root, `flare-${version}`);
  await fsp.mkdir(path.join(build, 'flaresolverr'), { recursive: true });
  await fsp.writeFile(
    path.join(
      build,
      'flaresolverr',
      process.platform === 'win32' ? 'flaresolverr.exe' : 'flaresolverr',
    ),
    'flaresolverr',
  );
  const archive = path.join(root, `flare-${version}.tar.gz`);
  tar(['-czf', archive, '-C', build, 'flaresolverr']);
  const body = await fsp.readFile(archive);
  files.set(`/FlareSolverr/FlareSolverr/releases/download/${version}/${asset}`, body);
  return { version, asset, sha256: sha(body), size: body.length };
}

/** Whether a process is still running. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('the Cloudflare bypass', () => {
  it(
    'stops what a FlareSolverr left running from its folder, and nothing else',
    { timeout: 30_000 },
    async () => {
      const dir = path.join(enginePaths.flareSolverrRoot(), 'v1', 'flaresolverr');
      const leftover = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        await expect.poll(() => alive(leftover.pid!)).toBe(true);
        const stopped = await stopFlareSolverrLeftovers(async () => [
          { pid: leftover.pid!, executablePath: path.join(dir, 'flaresolverr.exe') },
          { pid: outside.pid!, executablePath: path.join(root, 'outside', 'other.exe') },
          { pid: process.pid, executablePath: path.join(dir, 'self.exe') },
        ]);
        expect(stopped).toBe(1);
        await expect.poll(() => alive(leftover.pid!)).toBe(false);
        expect(alive(outside.pid!)).toBe(true);
      } finally {
        const exited = [leftover, outside].map(
          (child) =>
            new Promise<void>((resolve) =>
              child.exitCode !== null || child.signalCode !== null
                ? resolve()
                : child.once('exit', () => resolve()),
            ),
        );
        leftover.kill('SIGKILL');
        outside.kill('SIGKILL');
        await Promise.all(exited);
      }
    },
  );

  it.skipIf(!runtimePlatform())(
    'installs FlareSolverr beside the engine, and uninstalls it',
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      const record = await installFlareSolverr({ release: await flareSolverrRelease('v3.5.2') });
      expect(record.flareSolverr).toBe('v3.5.2');
      expect(readRecord()?.flareSolverr).toBe('v3.5.2');
      expect(fs.existsSync(enginePaths.flareSolverrExe('v3.5.2'))).toBe(true);
      expect(fs.existsSync(enginePaths.stagingDir())).toBe(false);
      await updateEngineSettings({ flareSolverrAutoUpdate: false, cloudflareBypass: false });
      await removeFlareSolverr();
      // Gone, and a later install starts on the defaults again.
      expect(readRecord()).toMatchObject({
        flareSolverr: null,
        flareSolverrOff: false,
        flareSolverrAutoUpdate: true,
      });
      expect(fs.existsSync(enginePaths.flareSolverrDir('v3.5.2'))).toBe(false);
    },
  );

  it.skipIf(!runtimePlatform())(
    'turns an installed FlareSolverr off and on without removing it',
    { timeout: 30_000 },
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await expect(updateEngineSettings({ cloudflareBypass: true })).rejects.toThrow(
        'FlareSolverr is not installed',
      );
      await installFlareSolverr({ release: await flareSolverrRelease('v3.5.2') });
      expect((await engineStatus()).cloudflareBypass.enabled).toBe(true);

      await updateEngineSettings({ cloudflareBypass: false });
      expect((await engineStatus()).cloudflareBypass).toMatchObject({
        installed: 'v3.5.2',
        enabled: false,
      });
      expect(fs.existsSync(enginePaths.flareSolverrExe('v3.5.2'))).toBe(true);
      setFlareSolverrLauncherForTests({
        launcher: () => ({ command: process.execPath, args: [fakeFlareSolverr] }),
        readyTimeoutMs: 15_000,
      });
      try {
        // Off: the engine starts on the app's own browser check instead.
        await engineProcess.start();
        expect(engineProcess.status().flareSolverr.running).toBe(false);
        await engineProcess.stop();
      } finally {
        setFlareSolverrLauncherForTests();
      }

      await updateEngineSettings({ cloudflareBypass: true });
      expect((await engineStatus()).cloudflareBypass.enabled).toBe(true);
    },
  );

  it.skipIf(!runtimePlatform())(
    "points the engine at the app's own browser check when FlareSolverr isn't installed",
    { timeout: 30_000 },
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await engineProcess.start();
      const conf = await fsp.readFile(path.join(enginePaths.dataDir(), 'server.conf'), 'utf8');
      expect(conf).toContain('server.flareSolverrEnabled = true');
      const url = JSON.parse(/^server\.flareSolverrUrl = (.+)$/m.exec(conf)![1]) as string;
      // On this machine only, under a path made for this start.
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}$/);
      const answer = await fetch(`${url}/v1`, {
        method: 'POST',
        body: JSON.stringify({ cmd: 'request.get', url: 'https://example.org/' }),
      });
      // Nothing passed for that site: it says no, as FlareSolverr does when it fails.
      expect(answer.status).toBe(500);
      await engineProcess.stop();
      await expect(fetch(`${url}/v1`, { method: 'POST', body: '{}' })).rejects.toThrow();
    },
  );

  it.skipIf(!runtimePlatform())(
    'runs FlareSolverr before the engine, points the engine at it, and stops both',
    { timeout: 30_000 },
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await installFlareSolverr({ release: await flareSolverrRelease('v3.5.2') });
      setFlareSolverrLauncherForTests({
        launcher: () => ({ command: process.execPath, args: [fakeFlareSolverr] }),
        readyTimeoutMs: 15_000,
      });
      try {
        await engineProcess.start();
        expect(engineProcess.status().flareSolverr).toEqual({ running: true, error: null });
        const conf = await fsp.readFile(path.join(enginePaths.dataDir(), 'server.conf'), 'utf8');
        expect(conf).toContain('server.flareSolverrEnabled = true');
        const url = JSON.parse(/^server\.flareSolverrUrl = (.+)$/m.exec(conf)![1]) as string;
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect((await fetch(`${url}/health`)).ok).toBe(true);
        const pid = JSON.parse(await fsp.readFile(enginePaths.flareSolverrPidFile(), 'utf8'))
          .pid as number;

        await engineProcess.stop();
        expect(engineProcess.status().flareSolverr.running).toBe(false);
        expect(fs.existsSync(enginePaths.flareSolverrPidFile())).toBe(false);
        await expect
          .poll(() => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          })
          .toBe(false);
      } finally {
        setFlareSolverrLauncherForTests(null);
      }
    },
  );
});

describe('running the engine', () => {
  it.skipIf(!runtimePlatform())(
    'starts it, answers with its login, and stops it with nothing left',
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await engineProcess.start();
      expect(engineProcess.status().state).toBe('running');
      const connection = engineProcess.currentConnection();
      expect(connection?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(await engineAnswers(connection!)).toBe(true);
      // Without the login it is refused.
      expect(await engineAnswers({ ...connection!, authorization: 'Basic eDp5' })).toBe(false);
      const pid = JSON.parse(await fsp.readFile(enginePaths.pidFile(), 'utf8')).pid as number;

      await engineProcess.stop();
      expect(engineProcess.status().state).toBe('stopped');
      expect(engineProcess.currentConnection()).toBeNull();
      expect(fs.existsSync(enginePaths.pidFile())).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    },
  );

  it.skipIf(!runtimePlatform())(
    'stops anything the engine started, too',
    { timeout: 30_000 },
    async () => {
      useMirrorForGithub();
      await installEngine({
        server: serverRelease('v1', 'with-helper'),
        runtime: await runtimeRelease('21.0.1'),
      });
      await engineProcess.start();
      const helper = Number(
        await fsp.readFile(path.join(enginePaths.dataDir(), 'helper.pid'), 'utf8'),
      );
      expect(() => process.kill(helper, 0)).not.toThrow();
      await engineProcess.stop();
      await expect
        .poll(
          () => {
            try {
              process.kill(helper, 0);
              return 'alive';
            } catch {
              return 'gone';
            }
          },
          { timeout: 10_000 },
        )
        .toBe('gone');
    },
  );

  it.skipIf(!runtimePlatform())('restarts it after a crash', { timeout: 40_000 }, async () => {
    useMirrorForGithub();
    await installEngine({
      server: serverRelease('v1', 'crash-once'),
      runtime: await runtimeRelease('21.0.1'),
    });
    await engineProcess.start();
    const firstPort = engineProcess.currentConnection()?.baseUrl;
    // It crashes after ~400 ms, then comes back on its own.
    await expect
      .poll(() => engineProcess.currentConnection()?.baseUrl ?? null, { timeout: 15_000 })
      .not.toBe(firstPort);
    await expect.poll(() => engineProcess.status().state, { timeout: 15_000 }).toBe('running');
    expect(await engineAnswers(engineProcess.currentConnection()!)).toBe(true);
  });

  it.skipIf(!runtimePlatform())(
    'gives up after three retries, with its last output',
    { timeout: 40_000 },
    async () => {
      useMirrorForGithub();
      await installEngine({
        server: serverRelease('v1', 'broken'),
        runtime: await runtimeRelease('21.0.1'),
      });
      await engineProcess.start();
      await expect.poll(() => engineProcess.status().state, { timeout: 30_000 }).toBe('error');
      expect(engineProcess.status().lastLines.join('\n')).toContain('broken build');
      expect(engineProcess.currentConnection()).toBeNull();
    },
  );

  it.skipIf(!runtimePlatform())(
    'goes back to the previous version when an update does not start',
    async () => {
      useMirrorForGithub();
      const runtime = await runtimeRelease('21.0.1');
      await installEngine({ server: serverRelease('v1'), runtime });
      const updated = await installEngine({ server: serverRelease('v2', 'broken'), runtime });
      expect(updated).toMatchObject({
        active: { server: 'v2' },
        previous: { server: 'v1' },
        unverified: true,
      });

      await engineProcess.start();
      expect(engineProcess.status().state).toBe('running');
      expect(readRecord()).toMatchObject({
        active: { server: 'v1' },
        previous: null,
        unverified: false,
      });
      expect(fs.existsSync(enginePaths.serverDir('v2'))).toBe(false);
    },
  );

  it.skipIf(!runtimePlatform())(
    'keeps the previous version only until the update has started once',
    async () => {
      useMirrorForGithub();
      const runtime = await runtimeRelease('21.0.1');
      await installEngine({ server: serverRelease('v1'), runtime });
      await installEngine({ server: serverRelease('v2'), runtime });
      await engineProcess.start();
      expect(readRecord()).toMatchObject({
        active: { server: 'v2' },
        previous: null,
        unverified: false,
      });
      expect(fs.existsSync(enginePaths.serverDir('v1'))).toBe(false);
    },
  );
});

describe('a stale engine from a hard kill', () => {
  let dummy: ChildProcess | null = null;
  afterEach(() => {
    if (dummy?.exitCode === null) dummy.kill('SIGKILL');
    dummy = null;
  });

  async function spawnDummy(extra: string[]): Promise<number> {
    dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...extra], {
      stdio: 'ignore',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    return dummy.pid!;
  }

  it('stops only a process whose command line names our jar and data folder', async () => {
    await fsp.mkdir(path.dirname(enginePaths.pidFile()), { recursive: true });
    const jar = path.join(root, 'engine', 'server', 'v1', 'Suwayomi-Server.jar');
    const dataDir = path.join(root, 'engine', 'data');

    const stranger = await spawnDummy([]);
    await fsp.writeFile(enginePaths.pidFile(), JSON.stringify({ pid: stranger, jar, dataDir }));
    expect(
      await stopStaleEngine(async (pid) =>
        pid === stranger ? `${process.execPath} -e setInterval` : null,
      ),
    ).toBe('not-ours');
    expect(() => process.kill(stranger, 0)).not.toThrow();
    dummy?.kill('SIGKILL');

    const ours = await spawnDummy([jar, dataDir]);
    await fsp.writeFile(enginePaths.pidFile(), JSON.stringify({ pid: ours, jar, dataDir }));
    expect(
      await stopStaleEngine(async (pid) =>
        pid === ours ? `${process.execPath} -jar ${jar} -Droot=${dataDir}` : null,
      ),
    ).toBe('stopped');
    await expect.poll(() => dummy?.exitCode !== null || dummy?.signalCode !== null).toBe(true);
  }, 60_000);
});

describe('requests through the built-in engine', () => {
  it.skipIf(!runtimePlatform())(
    'wakes an installed stopped built-in engine on demand, and says so when disabled',
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      await setSuwayomiMode('off');
      await expect(suwayomiGraphql('{ aboutServer { name version } }')).rejects.toThrow(
        'The Suwayomi server is not connected',
      );
      await setSuwayomiMode('built-in');
      // Even before start(), an installed built-in engine wakes on demand (e.g. scheduled library updates).
      await expect(
        suwayomiGraphql<{ aboutServer: { name: string } }>('{ aboutServer { name version } }'),
      ).resolves.toEqual({ aboutServer: { name: 'Suwayomi', version: 'fake' } });
    },
  );
});

describe('connection modes', () => {
  it('reads a settings file from before modes as an external server', async () => {
    await fsp.writeFile(
      path.join(root, 'suwayomi.json'),
      JSON.stringify({
        enabled: true,
        url: 'http://127.0.0.1:4567',
        username: null,
        password_encrypted: null,
      }),
    );
    setSuwayomiSettingsFileForTests(path.join(root, 'suwayomi.json'));
    expect(getSuwayomiSettings()?.mode).toBe('external');
    expect(readSuwayomiConnection()?.baseUrl).toBe('http://127.0.0.1:4567');
  });

  it('uses the running engine in built-in mode, and nothing when off', async () => {
    await saveSuwayomiSettings({ enabled: true, url: 'http://127.0.0.1:4567' } as never);
    setBuiltInConnectionProvider(() => ({
      baseUrl: 'http://127.0.0.1:9999',
      authorization: 'Basic x',
    }));
    await setSuwayomiMode('built-in');
    expect(readSuwayomiConnection()?.baseUrl).toBe('http://127.0.0.1:9999');
    // The external address is kept, to switch back.
    expect(getSuwayomiSettings()?.url).toBe('http://127.0.0.1:4567');
    await setSuwayomiMode('off');
    expect(readSuwayomiConnection()).toBeNull();
    await setSuwayomiMode('external');
    expect(readSuwayomiConnection()?.baseUrl).toBe('http://127.0.0.1:4567');
    setBuiltInConnectionProvider(() => engineProcess.currentConnection());
  });
});

describe('the engine API', () => {
  const api = () => request(app);

  it('is for the server host only', async () => {
    process.env.ADMIN_TOKEN = 'a-sixteen-char-token';
    try {
      const res = await api().get('/api/suwayomi/engine').set('X-Forwarded-For', '203.0.113.9');
      expect(res.status).toBe(403);
    } finally {
      delete process.env.ADMIN_TOKEN;
    }
  });

  it('reports the engine as not installed, with its licenses', async () => {
    const res = await api().get('/api/suwayomi/engine');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ state: 'not-installed', installed: null, update: null });
    expect(res.body.data.licenses.map((l: { license: string }) => l.license)).toContain('MPL-2.0');
  });

  it('runs one download at a time, and cancels it', async () => {
    // A download that waits until it is cancelled.
    setEngineDownloadsForTests({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
      hosts: ['api.adoptium.net'],
    });
    const first = await api().post('/api/suwayomi/engine/install');
    expect(first.status).toBe(202);
    expect(first.body.data.state).toBe('downloading');
    expect((await api().post('/api/suwayomi/engine/install')).status).toBe(409);
    await api().post('/api/suwayomi/engine/cancel');
    await expect
      .poll(async () => (await api().get('/api/suwayomi/engine')).body.data.state)
      .toBe('not-installed');
    // A cancel is not an error.
    expect((await api().get('/api/suwayomi/engine')).body.data.error).toBeNull();
  });

  it('shows a download that fails as an error', async () => {
    // Only the local mirror is allowed here, so the Java runtime lookup is refused.
    expect((await api().post('/api/suwayomi/engine/install')).status).toBe(202);
    await expect
      .poll(async () => (await api().get('/api/suwayomi/engine')).body.data.error)
      .toMatch(/not allowed/);
    expect((await api().get('/api/suwayomi/engine')).body.data.state).toBe('not-installed');
  });

  it.skipIf(!runtimePlatform())('starts, stops, and changes settings', async () => {
    useMirrorForGithub();
    await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
    expect((await api().post('/api/suwayomi/engine/start')).body.data.state).toBe('running');
    const settings = await api()
      .put('/api/suwayomi/engine/settings')
      .send({ memory_mb: 1024, start_with_server: false });
    expect(settings.body.data).toMatchObject({ memoryMb: 1024, startWithServer: false });
    expect((await api().put('/api/suwayomi/engine/settings').send({ memory_mb: 64 })).status).toBe(
      400,
    );
    expect((await api().post('/api/suwayomi/engine/stop')).body.data.state).toBe('stopped');
  });

  it.skipIf(!runtimePlatform())(
    'starts the engine when built-in is chosen, and stops it otherwise',
    async () => {
      useMirrorForGithub();
      await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
      const chosen = await api().put('/api/suwayomi/mode').send({ mode: 'built-in' });
      expect(chosen.body.data.mode).toBe('built-in');
      expect(engineProcess.status().state).toBe('running');
      await api().put('/api/suwayomi/mode').send({ mode: 'off' });
      expect(engineProcess.status().state).toBe('stopped');
      // The external server needs its address saved first.
      expect((await api().put('/api/suwayomi/mode').send({ mode: 'external' })).status).toBe(400);
    },
  );

  it.skipIf(!runtimePlatform())('removes the engine, keeping its data when asked', async () => {
    useMirrorForGithub();
    await installEngine({ server: serverRelease('v1'), runtime: await runtimeRelease('21.0.1') });
    await fsp.mkdir(enginePaths.dataDir(), { recursive: true });
    const removed = await api().delete('/api/suwayomi/engine?keep_data=true');
    expect(removed.body.data.state).toBe('not-installed');
    expect(fs.existsSync(enginePaths.dataDir())).toBe(true);
    expect((await api().delete('/api/suwayomi/engine?keep_data=maybe')).status).toBe(400);
  });
});

describe('live engine status', () => {
  it('tells open library streams to re-read the engine status', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const received: string[] = [];
    const stream = http.get(`http://127.0.0.1:${port}/api/library-events/stream`, (res) => {
      res.on('data', (chunk: Buffer) => received.push(chunk.toString('utf8')));
    });
    try {
      await expect.poll(() => received.join('')).toContain('event: connected');
      announceEngineChange();
      announceEngineChange();
      await expect.poll(() => received.join('')).toContain('event: engine');
      // A burst becomes one event.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(received.join('').match(/event: engine/g)).toHaveLength(1);
    } finally {
      stream.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
