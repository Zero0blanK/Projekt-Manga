import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const { getAllDownloads, events } = vi.hoisted(() => ({
  getAllDownloads: vi.fn(),
  events: {} as { onProgress?: (event: Record<string, unknown>) => void },
}));
vi.mock('@projekt-manga/api-client', () => ({
  getAllDownloads,
  subscribeToDownloadEvents: (handlers: typeof events) => {
    Object.assign(events, handlers);
    return () => {};
  },
}));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({ manga: [] }),
}));

const { useDownloadRows, useDownloadQueueCount, useDownloadCounts } =
  await import('@/components/downloads/row-data');

describe('download list recovery', () => {
  it('reports a failed load and excludes failed jobs from the live queue badge', async () => {
    getAllDownloads.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([
      {
        id: 'download-1',
        manga_id: 'manga-1',
        mangaTitle: 'Title',
        chapterNumber: 1,
        status: 'FAILED',
        pages_total: 10,
        pages_downloaded: 2,
        createdAt: '2026-01-01T12:00:00Z',
      },
    ]);

    const { result } = renderHook(() => ({
      rows: useDownloadRows(),
      count: useDownloadQueueCount(),
    }));
    await waitFor(() => expect(result.current.rows.error).toBe(true));
    expect(result.current.rows.active).toHaveLength(0);

    act(() => result.current.rows.refresh());
    await waitFor(() => expect(result.current.rows.active).toHaveLength(1));
    expect(result.current.rows.error).toBe(false);
    expect(result.current.count).toBe(0);
  });

  it('surfaces completed records with a missing folder as failed cleanup candidates', async () => {
    getAllDownloads.mockResolvedValueOnce([
      {
        id: 'stale-download',
        manga_id: 'manga-1',
        mangaTitle: 'Title',
        chapterNumber: 1,
        status: 'COMPLETED',
        downloaded_path: '',
        filePath: 'Title/Chapter 1',
        pages_total: 10,
        pages_downloaded: 10,
        createdAt: '2026-01-01T12:00:00Z',
      },
    ]);
    const { result } = renderHook(() => useDownloadRows());
    await waitFor(() => expect(result.current.active).toHaveLength(1));
    expect(result.current.active[0].status).toBe('failed');
    expect(result.current.completed).toHaveLength(0);
  });

  it('keeps the per-title counts unchanged while a download only makes progress', async () => {
    const row = (id: string, status: string) => ({
      id,
      manga_id: 'manga-1',
      mangaTitle: 'Title',
      chapterNumber: 1,
      status,
      downloaded_path: status === 'COMPLETED' ? 'Title/Chapter 1' : '',
      filePath: 'Title/Chapter 1',
      pages_total: 10,
      pages_downloaded: 2,
      createdAt: '2026-01-01T12:00:00Z',
    });
    getAllDownloads.mockResolvedValue([row('done-1', 'COMPLETED'), row('busy-1', 'IN_PROGRESS')]);
    const { result } = renderHook(() => ({
      counts: useDownloadCounts(),
      rows: useDownloadRows(),
    }));
    act(() => result.current.rows.refresh());
    await waitFor(() =>
      expect(result.current.rows.active.some((r) => r.id === 'busy-1')).toBe(true),
    );
    const before = result.current.counts;
    act(() => events.onProgress?.({ downloadId: 'busy-1', pagesDownloaded: 5, totalPages: 10 }));
    expect(result.current.rows.active.find((r) => r.id === 'busy-1')?.progress).toBe(0.5);
    expect(result.current.counts).toBe(before);
  });
});
