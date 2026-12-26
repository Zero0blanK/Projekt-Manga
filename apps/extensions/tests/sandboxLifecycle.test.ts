import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSandboxedSource } from '../dist/sandbox/index.js';

const SIMPLE_BUNDLE = `
export default {
  id: 'lifecycle-test',
  name: 'Lifecycle Test',
  lang: 'en',
  base_url: 'https://example.invalid',
  isNSFW: false,
  async getCapabilities() {
    return {
      latest: true,
      search: true,
      filters: false,
      languageFilter: false,
      urlSearch: false,
      nativePagination: false,
    };
  },
  async fetchManga() {
    return [{ id: 'm1', title: 'Manga 1', thumbnail_url: '', source: 'lifecycle-test' }];
  },
};
`;

describe('spawnSandboxedSource idle lifecycle', () => {
  let tmpDir: string | null = null;
  let sandboxed: ReturnType<typeof spawnSandboxedSource> | null = null;

  afterEach(async () => {
    sandboxed?.dispose();
    sandboxed = null;
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('sleeps automatically after idleTimeoutMs and transparently respawns on the next call', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-idle-'));
    const bundlePath = path.join(tmpDir, 'bundle.mjs');
    await fs.writeFile(bundlePath, SIMPLE_BUNDLE);

    let spawnCount = 0;
    sandboxed = spawnSandboxedSource(
      {
        id: 'lifecycle-test',
        name: 'Lifecycle Test',
        lang: 'en',
        base_url: 'https://example.invalid',
        isNSFW: false,
      },
      {
        bundlePath,
        allowedNetHosts: [],
        idleTimeoutMs: 250,
        onSpawn: () => {
          spawnCount += 1;
        },
      },
    );

    expect(sandboxed.isRunning()).toBe(false);
    expect(spawnCount).toBe(0);

    const caps = await sandboxed.getCapabilities!();
    expect(caps.latest).toBe(true);
    expect(sandboxed.isRunning()).toBe(true);
    expect(sandboxed.isIdle()).toBe(true);
    expect(spawnCount).toBe(1);

    // Wait past idleTimeoutMs so the child process auto-sleeps.
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(sandboxed.isRunning()).toBe(false);

    // Next call transparently respawns a fresh child.
    const list = await sandboxed.fetchManga();
    expect(list).toHaveLength(1);
    expect(spawnCount).toBe(2);
    expect(sandboxed.isRunning()).toBe(true);

    // Manual sleep() stops an idle child immediately.
    expect(sandboxed.sleep()).toBe(true);
    expect(sandboxed.isRunning()).toBe(false);
    expect(sandboxed.sleep()).toBe(false);
  });
});
