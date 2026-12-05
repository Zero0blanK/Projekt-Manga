import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  animeEngineStatus,
  engineEnvironment,
  managedAnimeEngineConnection,
  setAnimeEngineLauncherForTests,
  setAnimeEngineRootForTests,
  startAnimeEngine,
  stopAnimeEngine,
} from '../src/services/animeEngine/managed.js';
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
  setAnimeEngineLauncherForTests(null);
  setAnimeEngineRootForTests(null);
  delete process.env.ANIME_ENGINE_URL;
  await fs.rm(root, { recursive: true, force: true });
});

afterAll(() => fs.rm(fakeEngine, { force: true }));

/** An installed engine as the installer leaves it: a record and a runtime with a java. */
async function installed() {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  await fs.mkdir(path.join(root, 'runtime', 'jdk-21', 'bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'runtime', 'jdk-21', 'bin', exe), '');
  await fs.writeFile(
    path.join(root, 'anime-engine.json'),
    JSON.stringify({ version: 'v0.1.0', runtime: 'jdk-21', startWithServer: true, memoryMb: 1024 }),
  );
}

describe('the managed anime engine', () => {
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
});
