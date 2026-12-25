import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWakeLock } from '@/lib/use-wake-lock';

const mocks = vi.hoisted(() => ({
  initiateDownload: vi.fn(),
  getSetting: vi.fn(),
  getAppState: vi.fn(),
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  initiateDownload: mocks.initiateDownload,
}));

vi.mock('@/lib/app-store', () => ({
  getSetting: mocks.getSetting,
  getAppState: mocks.getAppState,
}));

import { autoDownloadNewChapters } from '@/lib/auto-downloads';

describe('useWakeLock lifecycle & unmount race safety', () => {
  const origWakeLock = (navigator as Navigator & { wakeLock?: unknown }).wakeLock;

  afterEach(() => {
    if (origWakeLock === undefined) {
      delete (navigator as unknown as Record<string, unknown>).wakeLock;
    } else {
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: origWakeLock,
      });
    }
    vi.restoreAllMocks();
  });

  it('immediately releases a sentinel that resolves after unmount (prevents wake-lock leak)', async () => {
    let resolveSentinel!: (s: { release: () => Promise<void> }) => void;
    const pending = new Promise<{ release: () => Promise<void> }>((resolve) => {
      resolveSentinel = resolve;
    });
    const release = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: vi.fn(() => pending) },
    });

    const { unmount } = renderHook(() => useWakeLock(true));
    unmount();

    await act(async () => {
      resolveSentinel({ release });
      await pending;
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases a superseded sentinel when re-acquiring on visibilitychange', async () => {
    const release1 = vi.fn().mockResolvedValue(undefined);
    const release2 = vi.fn().mockResolvedValue(undefined);
    const request = vi
      .fn()
      .mockResolvedValueOnce({ release: release1 })
      .mockResolvedValueOnce({ release: release2 });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    const { unmount } = renderHook(() => useWakeLock(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(release1).toHaveBeenCalledTimes(1);

    unmount();
    expect(release2).toHaveBeenCalledTimes(1);
  });
});

describe('autoDownloadNewChapters per-kind category scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initiateDownload.mockResolvedValue({ id: 'dl-1' });
  });

  it('checks categoryMembersByKind for anime titles rather than manga-only categoryMembers', async () => {
    mocks.getSetting.mockReturnValue('category:Favorites');
    mocks.getAppState.mockReturnValue({
      categoryMembers: { Favorites: ['manga-only-id'] },
      categoryMembersByKind: {
        manga: { Favorites: ['manga-only-id'] },
        anime: { Favorites: ['anime-1'] },
      },
    });

    await autoDownloadNewChapters(
      { id: 'anime-1', source: 'ani-src', slug: 'frieren', title: 'Frieren', kind: 'anime' },
      [{ source_chapter_key: 'ep-1', chapter_number: 1, name: 'Ep 1' }],
    );
    expect(mocks.initiateDownload).toHaveBeenCalledTimes(1);

    // An anime title NOT in anime Favorites must not trigger download even if id were elsewhere.
    mocks.initiateDownload.mockClear();
    await autoDownloadNewChapters(
      { id: 'manga-only-id', source: 'ani-src', slug: 'other', title: 'Other', kind: 'anime' },
      [{ source_chapter_key: 'ep-1', chapter_number: 1, name: 'Ep 1' }],
    );
    expect(mocks.initiateDownload).not.toHaveBeenCalled();
  });
});
