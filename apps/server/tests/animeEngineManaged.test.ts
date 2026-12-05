import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  animeEngineStatus,
  checkAnimeEngineUpdates,
  engineEnvironment,
  managedAnimeEngineConnection,
  setAnimeEngineLauncherForTests,
  setAnimeEngineRootForTests,
  startAnimeEngine,
  stopAnimeEngine,
  updateAnimeEngine,
} from '../src/services/animeEngine/managed.js';
import { setEngineDownloadsForTests } from '../src/services/suwayomi/engine/download.js';
import { animeEngineConnection } from '../src/services/animeEngine/client.js';

let root: string;
const fakeEngine = path.join(os.tmpdir(), `fake-anime-engine-${process.pid}.mjs`);

/** Stands in for the engine jar: says it listens, echoes the token it was given, then idles. */
const FAKE_ENGINE = `
import http from 'node:http';
const server = http.createServer((req, res) => {
  const ok = req.headers.authorization === 'Bearer ' + process.env.ANIME_ENGINE_TOKEN;
  res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(ok ? { ok: true, secret: process.env.SECRET_KEY ?? null } : { error: 'no' }));
});
server.listen(0, '127.0.0.1', () => {
  console.log('ANIME_ENGINE_LISTENING port=' + server.address().port + ' version=0.1.0');
});
`;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'anime-engine-'));
  setAnimeEngineRootForTests(root);
  await fs.writeFile(fakeEngine, FAKE_ENGINE);
  setAnimeEngineLauncherForTests(() => ({ command: process.execPath, args: [fakeEngine] }));
});

afterEach(async () => {
  await stopAnimeEngine();
  setEngineDownloadsForTests(null);
  setAnimeEngineLauncherForTests(null);
  setAnimeEngineRootForTests(null);
  delete process.env.ANIME_ENGINE_URL;
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

afterAll(() => fs.rm(fakeEngine, { force: true }));

/** An installed engine as the installer leaves it: a record and a runtime with a java. */
async function installed(settings: { autoUpdate?: boolean } = { autoUpdate: false }) {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  await fs.mkdir(path.join(root, 'runtime', 'jdk-21', 'bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'runtime', 'jdk-21', 'bin', exe), '');
  await fs.writeFile(
    path.join(root, 'anime-engine.json'),
    JSON.stringify({
      version: 'v0.1.0',
      runtime: 'jdk-21',
      startWithServer: true,
      memoryMb: 1024,
      ...settings,
    }),
  );
}

/** GitHub and Adoptium as they answer for a published v0.2.0 with a single jar. */
function v020Release(jarBytes: Buffer) {
  const jarSha = crypto.createHash('sha256').update(jarBytes).digest('hex');
  return async (url: URL) => {
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.0',
          assets: [
            {
              name: 'projektmanga-anime-engine-0.2.0.jar',
              size: jarBytes.length,
              digest: `sha256:${jarSha}`,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.hostname === 'api.adoptium.net') {
      return new Response(
        JSON.stringify([
          {
            release_name: 'jdk-21',
            binary: {
              package: {
                name: 'jre.zip',
                link: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21/jre.zip',
                checksum: 'a'.repeat(64),
                size: 123,
              },
            },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (
      url.hostname === 'github.com' &&
      url.pathname.endsWith('/v0.2.0/projektmanga-anime-engine-0.2.0.jar')
    ) {
      return new Response(jarBytes, {
        status: 200,
        headers: { 'Content-Length': String(jarBytes.length) },
      });
    }
    return new Response('not found', { status: 404 });
  };
}

/** Waits for a background update to land. Generous: a loaded machine takes its time. */
async function settled(version: string, state?: 'running') {
  await vi.waitFor(
    async () => {
      const current = await animeEngineStatus();
      expect(current.state).not.toBe('downloading');
      if (state) expect(current.state).toBe(state);
      expect(current.version).toBe(version);
    },
    { timeout: 10_000, interval: 25 },
  );
  return animeEngineStatus();
}

// Updates run in the background; on a loaded machine they take longer than the default.
describe('the managed anime engine', { timeout: 30_000 }, () => {
  it('is not installed until the installer has run', async () => {
    expect((await animeEngineStatus()).state).toBe('not-installed');
    await expect(startAnimeEngine()).rejects.toThrow(/not installed/);
  });

  it('starts with a fresh token, answers through the client, and stops', async () => {
    await installed();
    process.env.SECRET_KEY = 'must-not-leak';
    try {
      await startAnimeEngine();
      expect((await animeEngineStatus()).state).toBe('running');
      const connection = managedAnimeEngineConnection();
      expect(connection?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(connection?.token).toMatch(/^[0-9a-f]{64}$/);
      // The client uses it when no engine is configured by hand.
      expect(animeEngineConnection()).toEqual(connection);

      const answer = await fetch(`${connection!.url}/health`, {
        headers: { Authorization: `Bearer ${connection!.token}` },
      });
      // The engine saw the token, and none of the server's own secrets.
      expect(await answer.json()).toEqual({ ok: true, secret: null });
    } finally {
      delete process.env.SECRET_KEY;
    }

    await stopAnimeEngine();
    expect((await animeEngineStatus()).state).toBe('stopped');
    expect(managedAnimeEngineConnection()).toBeNull();
  });

  it('reports an engine that dies while starting, with its last lines', async () => {
    await installed();
    setAnimeEngineLauncherForTests(() => ({
      command: process.execPath,
      args: ['-e', "console.error('Error: no main manifest attribute'); process.exit(1)"],
    }));
    await expect(startAnimeEngine()).rejects.toThrow(/stopped unexpectedly/);
    const status = await animeEngineStatus();
    expect(status.state).toBe('error');
    expect(status.lastLines.join('\n')).toContain('no main manifest attribute');
  });

  it('leaves an engine configured by hand alone', async () => {
    await installed();
    process.env.ANIME_ENGINE_URL = 'http://127.0.0.1:1';
    await startAnimeEngine();
    expect((await animeEngineStatus()).external).toBe(true);
    expect(managedAnimeEngineConnection()).toBeNull();
  });

  it('passes the engine only an allowlisted environment', () => {
    const env = engineEnvironment('t', {
      PATH: '/bin',
      DATABASE_URL: 'file:x',
      ENCRYPTION_KEY: 'k',
      SystemRoot: 'C:\\Windows',
    });
    expect(env).toMatchObject({ PATH: '/bin', SystemRoot: 'C:\\Windows', ANIME_ENGINE_TOKEN: 't' });
    expect(env).not.toHaveProperty('DATABASE_URL');
    expect(env).not.toHaveProperty('ENCRYPTION_KEY');
  });

  it('updates by itself when a check finds a newer release, unless that is turned off', async () => {
    await installed({});
    expect((await animeEngineStatus()).autoUpdate).toBe(true);
    const jarBytes = Buffer.from('fake-v0.2.0-jar-payload');
    const release = v020Release(jarBytes);
    let limited = true;
    setEngineDownloadsForTests({
      hosts: ['api.github.com', 'github.com', 'api.adoptium.net'],
      fetch: async (url) =>
        limited && url.hostname === 'api.github.com'
          ? new Response('rate limit exceeded', {
              status: 403,
              headers: {
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 14 * 60),
              },
            })
          : release(url),
    });

    // GitHub's rate limit reads as that, not as a refused download.
    await expect(checkAnimeEngineUpdates()).rejects.toThrow(
      /limit for update checks is used up for now\. Try again in about 14 minutes/,
    );

    limited = false;
    expect(await checkAnimeEngineUpdates()).toMatchObject({ version: 'v0.2.0' });
    const updated = await settled('v0.2.0');
    expect(updated.version).toBe('v0.2.0');
    expect(updated.update).toBeNull();
    expect(updated.autoUpdate).toBe(true);

    // Rate-limited again: the last answer stands in, so the check still says "up to date".
    limited = true;
    await expect(checkAnimeEngineUpdates()).resolves.toBeNull();
  });

  it('checks for updates and installs a verified newer release', async () => {
    await installed();
    const jarBytes = Buffer.from('fake-v0.2.0-jar-payload');
    setEngineDownloadsForTests({
      hosts: ['api.github.com', 'github.com', 'api.adoptium.net'],
      fetch: v020Release(jarBytes),
    });

    expect(() => updateAnimeEngine()).toThrow(/Check for updates first/);

    const offer = await checkAnimeEngineUpdates();
    expect(offer).toEqual({
      version: 'v0.2.0',
      runtime: 'jdk-21',
      downloadBytes: jarBytes.length,
      incremental: false,
    });
    expect((await animeEngineStatus()).update).toEqual({
      version: 'v0.2.0',
      runtime: 'jdk-21',
      downloadBytes: jarBytes.length,
      incremental: false,
    });

    updateAnimeEngine();
    const updated = await settled('v0.2.0');
    expect(updated.version).toBe('v0.2.0');
    expect(updated.runtime).toBe('jdk-21');
    expect(updated.update).toBeNull();
    expect(updated.error).toBeNull();
  });

  it('reuses unchanged runtime libraries on split releases and launches via classpath', async () => {
    await installed();
    const libsBytes = Buffer.from('shared-runtime-libraries-jar-payload');
    const libsSha = crypto.createHash('sha256').update(libsBytes).digest('hex');
    const v3Bytes = Buffer.from('thin-engine-v0.3.0');
    const v3Sha = crypto.createHash('sha256').update(v3Bytes).digest('hex');
    const v31Bytes = Buffer.from('thin-engine-v0.3.1-tiny-fix');
    const v31Sha = crypto.createHash('sha256').update(v31Bytes).digest('hex');

    let latestTag = 'v0.3.0';
    let latestEngine = { name: 'projektmanga-anime-engine-0.3.0.jar', bytes: v3Bytes, sha: v3Sha };
    const downloadedPaths: string[] = [];

    setEngineDownloadsForTests({
      hosts: ['api.github.com', 'github.com', 'api.adoptium.net'],
      fetch: async (url) => {
        if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: latestTag,
              assets: [
                {
                  name: latestEngine.name,
                  size: latestEngine.bytes.length,
                  digest: `sha256:${latestEngine.sha}`,
                },
                {
                  name: 'projektmanga-anime-engine-libs.jar',
                  size: libsBytes.length,
                  digest: `sha256:${libsSha}`,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.hostname === 'api.adoptium.net') {
          return new Response(
            JSON.stringify([
              {
                release_name: 'jdk-21',
                binary: {
                  package: {
                    name: 'jre.zip',
                    link: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21/jre.zip',
                    checksum: 'a'.repeat(64),
                    size: 123,
                  },
                },
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.hostname === 'github.com') {
          downloadedPaths.push(url.pathname);
          if (url.pathname.endsWith(`/${latestEngine.name}`)) {
            return new Response(latestEngine.bytes, {
              status: 200,
              headers: { 'Content-Length': String(latestEngine.bytes.length) },
            });
          }
          if (url.pathname.endsWith('/projektmanga-anime-engine-libs.jar')) {
            return new Response(libsBytes, {
              status: 200,
              headers: { 'Content-Length': String(libsBytes.length) },
            });
          }
        }
        return new Response('not found', { status: 404 });
      },
    });

    const recordedLaunchArgs: string[][] = [];
    setAnimeEngineLauncherForTests((_java, args) => {
      recordedLaunchArgs.push(args);
      return { command: process.execPath, args: [fakeEngine] };
    });

    // First split update (from legacy v0.1.0 -> split v0.3.0): downloads both engine and libs.
    const firstOffer = await checkAnimeEngineUpdates();
    expect(firstOffer).toEqual({
      version: 'v0.3.0',
      runtime: 'jdk-21',
      downloadBytes: v3Bytes.length + libsBytes.length,
      incremental: false,
    });
    updateAnimeEngine();
    await settled('v0.3.0');
    expect(downloadedPaths).toEqual([
      '/Zero0blanK/projektmanga-anime-engine/releases/download/v0.3.0/projektmanga-anime-engine-0.3.0.jar',
      '/Zero0blanK/projektmanga-anime-engine/releases/download/v0.3.0/projektmanga-anime-engine-libs.jar',
    ]);

    // Launching a split install uses `-cp <engineJar><delim><libsJar> engine.MainKt`.
    await startAnimeEngine();
    expect(recordedLaunchArgs[0]).toContain('-cp');
    expect(recordedLaunchArgs[0]).toContain('engine.MainKt');
    const cpArg = recordedLaunchArgs[0][recordedLaunchArgs[0].indexOf('-cp') + 1];
    expect(cpArg.split(path.delimiter)).toHaveLength(2);
    expect(cpArg).toContain('projektmanga-anime-engine-libs.jar');

    // Second split update (v0.3.0 -> v0.3.1) with identical libs SHA-256: skips libs entirely!
    downloadedPaths.length = 0;
    latestTag = 'v0.3.1';
    latestEngine = { name: 'projektmanga-anime-engine-0.3.1.jar', bytes: v31Bytes, sha: v31Sha };

    const secondOffer = await checkAnimeEngineUpdates();
    expect(secondOffer).toEqual({
      version: 'v0.3.1',
      runtime: 'jdk-21',
      downloadBytes: v31Bytes.length,
      incremental: true,
    });

    updateAnimeEngine();
    await settled('v0.3.1', 'running');

    expect(downloadedPaths).toEqual([
      '/Zero0blanK/projektmanga-anime-engine/releases/download/v0.3.1/projektmanga-anime-engine-0.3.1.jar',
    ]);
    const finalStatus = await animeEngineStatus();
    expect(finalStatus.version).toBe('v0.3.1');
    expect(finalStatus.state).toBe('running');
  });
});
