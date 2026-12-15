import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearOfflineDataCaches } from '@/lib/service-worker';

const originalCaches = globalThis.caches;

afterEach(() => {
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    writable: true,
    value: originalCaches,
  });
});

describe('clearOfflineDataCaches', () => {
  it('deletes every versioned pm-data, pm-images, and pm-chapters cache while keeping static/pages', async () => {
    const deleted: string[] = [];
    const mockCaches = {
      keys: vi.fn(async () => [
        'pm-static-v2',
        'pm-pages-v2',
        'pm-data-v1',
        'pm-data-v2',
        'pm-images-v2',
        'pm-chapters-v2',
        'other-cache',
      ]),
      delete: vi.fn(async (name: string) => {
        deleted.push(name);
        return true;
      }),
    };
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      writable: true,
      value: mockCaches,
    });

    await clearOfflineDataCaches();

    expect(deleted.sort()).toEqual(['pm-chapters-v2', 'pm-data-v1', 'pm-data-v2', 'pm-images-v2']);
  });

  it('no-ops safely when Cache Storage is unavailable', async () => {
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    await expect(clearOfflineDataCaches()).resolves.toBeUndefined();
  });
});
