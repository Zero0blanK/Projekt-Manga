import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEnvCacheForTests } from '../../src/configs/env.js';
import {
  clearActiveLocalSessionId,
  isSharedLocalSessionEnabled,
  readActiveLocalSessionId,
  writeActiveLocalSessionId,
} from '../../src/utils/localSharedSession.js';
import { mapConcurrent } from '../../src/utils/mapConcurrent.js';
import { isBusyError, withBusyRetry } from '../../src/utils/sqliteRetry.js';
import { resizedThumbnail, thumbnailWidth } from '../../src/utils/thumbnailResize.js';

describe('mapConcurrent', () => {
  it('preserves input order while enforcing the concurrency ceiling', async () => {
    let active = 0;
    let peak = 0;
    const delays = [30, 5, 20, 1, 15, 2];

    const results = await mapConcurrent(delays, 2, async (ms) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active -= 1;
      return ms * 10;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([300, 50, 200, 10, 150, 20]);
    await expect(mapConcurrent([], 4, async (x: number) => x)).resolves.toEqual([]);
  });

  it('stops scheduling new items on first error and waits for in-flight siblings to settle', async () => {
    const started: number[] = [];
    let siblingFinished = false;
    const onError = vi.fn();

    await expect(
      mapConcurrent(
        [1, 2, 3, 4],
        2,
        async (n) => {
          started.push(n);
          if (n === 1) throw new Error('boom-1');
          await new Promise((r) => setTimeout(r, 25));
          siblingFinished = true;
          return n;
        },
        { onError },
      ),
    ).rejects.toThrow('boom-1');

    expect(siblingFinished).toBe(true);
    expect(started).toEqual([1, 2]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('sqliteRetry', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('recognizes retryable SQLite/Prisma busy errors and ignores non-busy errors', () => {
    expect(isBusyError({ code: 'SQLITE_BUSY' })).toBe(true);
    expect(isBusyError({ code: 'SQLITE_BUSY_SNAPSHOT' })).toBe(true);
    expect(isBusyError({ code: 'P2034' })).toBe(true);
    expect(isBusyError(new Error('SQLITE_LOCKED: table locked'))).toBe(true);
    expect(isBusyError(new Error('database is locked'))).toBe(true);
    expect(isBusyError({ code: 'P2002', message: 'Unique constraint failed' })).toBe(false);
    expect(isBusyError(null)).toBe(false);
  });

  it('retries busy failures until success and rethrows non-busy errors immediately', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let attempts = 0;
    const result = await withBusyRetry(async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('database is locked');
        throw err;
      }
      return 'committed';
    }, 'test-op');
    expect(result).toBe('committed');
    expect(attempts).toBe(3);

    let nonBusyAttempts = 0;
    await expect(
      withBusyRetry(async () => {
        nonBusyAttempts += 1;
        throw new Error('UNIQUE constraint failed');
      }, 'non-busy'),
    ).rejects.toThrow('UNIQUE constraint failed');
    expect(nonBusyAttempts).toBe(1);
  });

  it('throws the final busy error after exhausting all 5 attempts', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    const run = withBusyRetry(async () => {
      attempts += 1;
      throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
    }, 'exhausted-op');
    const caught = run.catch((err) => err);
    await vi.runAllTimersAsync();
    const err = await caught;
    expect((err as { code?: string }).code).toBe('SQLITE_BUSY');
    expect(attempts).toBe(5);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('localSharedSession & thumbnailResize', () => {
  const origDir = process.env.PROJEKT_MANGA_DATA_DIR;
  const origTestFlag = process.env.PROJEKT_MANGA_SHARED_SESSION_IN_TEST;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (origDir === undefined) delete process.env.PROJEKT_MANGA_DATA_DIR;
    else process.env.PROJEKT_MANGA_DATA_DIR = origDir;
    if (origTestFlag === undefined) delete process.env.PROJEKT_MANGA_SHARED_SESSION_IN_TEST;
    else process.env.PROJEKT_MANGA_SHARED_SESSION_IN_TEST = origTestFlag;
    resetEnvCacheForTests();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('persists, reads, validates, and clears active-local-session.json safely', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-shared-sess-'));
    process.env.PROJEKT_MANGA_DATA_DIR = tempDir;

    expect(isSharedLocalSessionEnabled()).toBe(false);
    process.env.PROJEKT_MANGA_SHARED_SESSION_IN_TEST = '1';
    expect(isSharedLocalSessionEnabled()).toBe(true);

    expect(readActiveLocalSessionId()).toBeNull();
    writeActiveLocalSessionId('   ');
    expect(readActiveLocalSessionId()).toBeNull();

    writeActiveLocalSessionId('hashed-session-id-123');
    expect(readActiveLocalSessionId()).toBe('hashed-session-id-123');

    // Oversized or corrupt JSON returns null safely.
    await fs.writeFile(
      path.join(tempDir, 'active-local-session.json'),
      JSON.stringify({ sessionId: 'x'.repeat(300) }),
    );
    expect(readActiveLocalSessionId()).toBeNull();

    await fs.writeFile(path.join(tempDir, 'active-local-session.json'), '{corrupt');
    expect(readActiveLocalSessionId()).toBeNull();

    clearActiveLocalSessionId();
    expect(readActiveLocalSessionId()).toBeNull();
  });

  it('validates thumbnail widths and falls back to the original path on unreadable input', async () => {
    expect(thumbnailWidth('200')).toBe(200);
    expect(thumbnailWidth(400)).toBe(400);
    expect(thumbnailWidth(800)).toBe(800);
    expect(thumbnailWidth(300)).toBeNull();
    expect(thumbnailWidth('bad')).toBeNull();

    const missing = path.join(os.tmpdir(), `does-not-exist-${Date.now()}.png`);
    await expect(resizedThumbnail(missing, 200)).resolves.toBe(missing);
  });
});
