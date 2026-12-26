import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { prismaMock } from './mocks/prismaMock.js';

const spawnSandboxedSource = vi.fn();
const dispose = vi.fn();
const mockGetCapabilities = vi.fn();
const mockSleep = vi.fn(() => true);
let spawnFactory: ((...args: unknown[]) => Record<string, unknown>) | null = null;

// The `/sandbox` subpath, matching what the registry imports.
vi.mock('@projekt-manga/extensions/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@projekt-manga/extensions/sandbox')>();
  return {
    ...actual,
    spawnSandboxedSource: (...args: unknown[]) => {
      spawnSandboxedSource(...args);
      if (spawnFactory) return spawnFactory(...args);
      return {
        id: 'test-source',
        dispose,
        getCapabilities: mockGetCapabilities,
        isRunning: () => false,
        isIdle: () => false,
        lastUsedAt: () => 0,
        sleep: mockSleep,
      };
    },
  };
});

const { getInstalledSandboxedSources, disposeAllSandboxedSources } =
  await import('../src/services/sandboxedSourceRegistry.service.js');

const BUNDLE = 'export default { fetchManga: async () => [] };';
const BUNDLE_HASH = crypto.createHash('sha256').update(Buffer.from(BUNDLE)).digest('hex');

let tmpBundlesDir: string;

/** One enabled installed row, with its bundle written to disk. */
function installedRow(sourceCodeHash: string) {
  return {
    id: 'ext-1',
    repository_id: 'repo-1',
    source_key: 'test-source',
    name: 'Test Source',
    lang: 'en',
    base_url: 'https://example.com',
    is_nsfw: false,
    content_rating: 'safe',
    allowed_hosts: ['example.com'],
    version: '1.0.0',
    entry_url: 'https://example.com/bundle.js',
    source_code_hash: sourceCodeHash,
    enabled: true,
  };
}

async function writeBundle(contents: string) {
  const dir = path.join(tmpBundlesDir, 'ext-1');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'bundle.js'), contents);
}

beforeEach(async () => {
  tmpBundlesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'registry-test-'));
  process.env.EXTENSION_BUNDLES_DIR = tmpBundlesDir;
  spawnSandboxedSource.mockReset();
  dispose.mockReset();
  mockGetCapabilities.mockReset();
  mockSleep.mockReset().mockReturnValue(true);
  spawnFactory = null;
});

afterEach(async () => {
  // The registry caches a live child per row for the process lifetime; without this a
  // source spawned by one test is reused by the next and its spawn never happens again.
  disposeAllSandboxedSources();
  delete process.env.EXTENSION_BUNDLES_DIR;
  delete process.env.PROJEKT_MANGA_MAX_WARM_SANDBOXES;
  await fs.rm(tmpBundlesDir, { recursive: true, force: true });
});

describe('getInstalledSandboxedSources', () => {
  it('runs a bundle whose bytes still match the hash recorded at install time', async () => {
    await writeBundle(BUNDLE);
    prismaMock.installed_extension.findMany.mockResolvedValueOnce([installedRow(BUNDLE_HASH)]);

    const sources = await getInstalledSandboxedSources();

    expect(sources).toHaveLength(1);
    expect(spawnSandboxedSource).toHaveBeenCalledTimes(1);
  });

  it('refuses to run a bundle that changed on disk after it was installed', async () => {
    // Same row, same recorded hash — but the file is no longer what was installed.
    await writeBundle('export default { fetchManga: async () => ["tampered"] };');
    prismaMock.installed_extension.findMany.mockResolvedValueOnce([installedRow(BUNDLE_HASH)]);

    const sources = await getInstalledSandboxedSources();

    expect(sources).toHaveLength(0);
    // The point: no child process is ever spawned against the modified file.
    expect(spawnSandboxedSource).not.toHaveBeenCalled();
  });

  it('skips an installed extension whose bundle file is missing', async () => {
    prismaMock.installed_extension.findMany.mockResolvedValueOnce([installedRow(BUNDLE_HASH)]);

    const sources = await getInstalledSandboxedSources();

    expect(sources).toHaveLength(0);
    expect(spawnSandboxedSource).not.toHaveBeenCalled();
  });

  it('caches getCapabilities() on disk by source_code_hash so subsequent boots skip spawning', async () => {
    await writeBundle(BUNDLE);
    const caps = {
      latest: true,
      search: true,
      filters: false,
      languageFilter: false,
      urlSearch: false,
      nativePagination: true,
    };
    mockGetCapabilities.mockResolvedValue(caps);
    prismaMock.installed_extension.findMany.mockResolvedValue([installedRow(BUNDLE_HASH)]);

    const [first] = await getInstalledSandboxedSources();
    expect(await first.getCapabilities!()).toEqual(caps);
    expect(mockGetCapabilities).toHaveBeenCalledTimes(1);

    // Wait briefly for fire-and-forget cache persistence, then simulate a fresh server boot.
    await new Promise((resolve) => setTimeout(resolve, 50));
    disposeAllSandboxedSources();
    mockGetCapabilities.mockClear();

    const [second] = await getInstalledSandboxedSources();
    expect(await second.getCapabilities!()).toEqual(caps);
    expect(mockGetCapabilities).not.toHaveBeenCalled();
  });

  it('evicts the oldest idle sandbox via LRU when onSpawn exceeds PROJEKT_MANGA_MAX_WARM_SANDBOXES', async () => {
    process.env.PROJEKT_MANGA_MAX_WARM_SANDBOXES = '1';
    const dir1 = path.join(tmpBundlesDir, 'ext-1');
    const dir2 = path.join(tmpBundlesDir, 'ext-2');
    await fs.mkdir(dir1, { recursive: true });
    await fs.mkdir(dir2, { recursive: true });
    await fs.writeFile(path.join(dir1, 'bundle.js'), BUNDLE);
    await fs.writeFile(path.join(dir2, 'bundle.js'), BUNDLE);

    const onSpawns = new Map<string, () => void>();
    const sleeps = new Map<string, ReturnType<typeof vi.fn>>();
    let runningId: string | null = 'ext-1';

    spawnFactory = (meta: unknown, opts: unknown) => {
      const m = meta as { id: string };
      const o = opts as { onSpawn?: () => void };
      const sleep = vi.fn(() => {
        if (runningId === m.id) runningId = null;
        return true;
      });
      sleeps.set(m.id, sleep);
      if (o.onSpawn) onSpawns.set(m.id, o.onSpawn);
      return {
        id: m.id,
        dispose,
        isRunning: () => runningId === m.id,
        isIdle: () => runningId === m.id,
        lastUsedAt: () => (m.id === 'ext-1' ? 100 : 200),
        sleep,
      };
    };

    prismaMock.installed_extension.findMany.mockResolvedValueOnce([
      installedRow(BUNDLE_HASH),
      { ...installedRow(BUNDLE_HASH), id: 'ext-2', source_key: 'ext-2' },
    ]);
    await getInstalledSandboxedSources();

    // Spawning ext-2 while ext-1 is running & idle triggers LRU eviction of ext-1.
    runningId = 'test-source';
    onSpawns.get('ext-2')!();
    expect(sleeps.get('test-source')).toHaveBeenCalledTimes(1);
  });
});
