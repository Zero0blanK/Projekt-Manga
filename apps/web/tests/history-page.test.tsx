import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';

const { getHistory, deleteHistory, toast } = vi.hoisted(() => ({
  getHistory: vi.fn(),
  deleteHistory: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@projekt-manga/api-client', () => ({
  getHistory,
  deleteHistory,
  buildApiUrl: (path: string) => `/api${path}`,
  buildImageProxyUrl: (url: string) => url,
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({ manga: [], loading: false }),
  useSources: () => ({ sources: [], loading: false }),
}));
vi.mock('@/hooks/use-toast', () => ({ toast }));

const { HistoryPageClient, HISTORY_PAGE_SIZE } = await import('@/app/history/client');

const historyRow = {
  id: 'chapter-1',
  manga_id: 'manga-1',
  manga_slug: 'manga-1',
  source: 'source-a',
  title: 'Sample title',
  thumbnail_url: null,
  chapter_number: 1,
  name: 'First chapter',
  read_at: '2026-01-01T12:00:00Z',
  page_count: 10,
  last_page_read: 5,
  time_read: 1000,
};

beforeEach(() => {
  vi.clearAllMocks();
  getHistory.mockResolvedValue([historyRow]);
  deleteHistory.mockResolvedValue(undefined);
});

describe('History page', () => {
  it('shows a retry action after a failed read and recovers when retried', async () => {
    getHistory.mockRejectedValueOnce(new Error('offline'));
    render(<HistoryPageClient />);

    expect(await screen.findByText("Your history didn't load.")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing read or watched yet/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Sample title')).toBeInTheDocument();
    expect(getHistory).toHaveBeenCalledTimes(2);
  });

  it('allows Undo from the persistent toast after navigating away', async () => {
    const view = render(<HistoryPageClient />);
    await screen.findByText('Sample title');
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove from history' }));

      const action = toast.mock.calls.at(-1)?.[0]?.action as ReactElement<{ onClick: () => void }>;
      expect(action).toBeDefined();
      view.unmount();
      act(() => action.props.onClick());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(deleteHistory).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('progressively loads history in batches via IntersectionObserver and Load more', async () => {
    const total = HISTORY_PAGE_SIZE * 2 + 5;
    const rows = Array.from({ length: total }, (_, index) => {
      const day = String(28 - Math.floor(index / 10)).padStart(2, '0');
      return {
        ...historyRow,
        id: `entry-${index}`,
        manga_id: `manga-${index}`,
        manga_slug: `manga-${index}`,
        title: `Series ${index}`,
        read_at: `2026-01-${day}T12:${String(59 - (index % 60)).padStart(2, '0')}:00Z`,
        last_read: `2026-01-${day}T12:${String(59 - (index % 60)).padStart(2, '0')}:00Z`,
      };
    });
    getHistory.mockResolvedValueOnce(rows);

    let observerCallback: IntersectionObserverCallback | null = null;
    const originalIO = globalThis.IntersectionObserver;
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    try {
      render(<HistoryPageClient />);

      expect(await screen.findByText('Series 0')).toBeInTheDocument();
      // Only the first batch is mounted initially — later items are deferred.
      expect(screen.getByText(`Series ${HISTORY_PAGE_SIZE - 1}`)).toBeInTheDocument();
      expect(screen.queryByText(`Series ${HISTORY_PAGE_SIZE}`)).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: `Load more (${total - HISTORY_PAGE_SIZE} remaining)`,
        }),
      ).toBeInTheDocument();

      // Scrolling to the sentinel loads the next batch automatically.
      act(() => {
        observerCallback?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });

      await waitFor(() =>
        expect(screen.getByText(`Series ${HISTORY_PAGE_SIZE * 2 - 1}`)).toBeInTheDocument(),
      );
      expect(screen.queryByText(`Series ${HISTORY_PAGE_SIZE * 2}`)).not.toBeInTheDocument();

      // Clicking the fallback button loads the final remaining entries and hides the button.
      fireEvent.click(screen.getByRole('button', { name: 'Load more (5 remaining)' }));
      expect(await screen.findByText(`Series ${total - 1}`)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Load more/i })).not.toBeInTheDocument();
    } finally {
      vi.stubGlobal('IntersectionObserver', originalIO);
    }
  });

  it('deduplicates repeated chapter rows, hides -1 chapter numbers, and uses a compact single-row dropdown', async () => {
    getHistory.mockResolvedValueOnce([
      // 3 duplicate rows for the same unnumbered (-1) chapter on Tonari -> collapses to 1 SingleRow
      {
        ...historyRow,
        id: 'tonari-3',
        manga_id: null,
        manga_slug: 'tonari',
        title: 'Tonari',
        chapter_id: 'ch-tonari',
        source_chapter_key: '545',
        chapter_number: -1,
        name: 'Chapter',
        last_page_read: 22,
        page_count: 25,
        read_at: '2026-01-02T12:03:00Z',
        last_read: '2026-01-02T12:03:00Z',
      },
      {
        ...historyRow,
        id: 'tonari-2',
        manga_id: null,
        manga_slug: 'tonari',
        title: 'Tonari',
        chapter_id: 'ch-tonari',
        source_chapter_key: '545',
        chapter_number: -1,
        name: 'Chapter',
        last_page_read: 21,
        page_count: 25,
        read_at: '2026-01-02T12:02:00Z',
        last_read: '2026-01-02T12:02:00Z',
      },
      {
        ...historyRow,
        id: 'tonari-1',
        manga_id: null,
        manga_slug: 'tonari',
        title: 'Tonari',
        chapter_id: 'ch-tonari',
        source_chapter_key: '545',
        chapter_number: -1,
        name: 'Chapter',
        last_page_read: 20,
        page_count: 25,
        read_at: '2026-01-02T12:01:00Z',
        last_read: '2026-01-02T12:01:00Z',
      },
      // 4 rows across 2 distinct chapters for Taste -> collapses to 2 chapters read
      {
        ...historyRow,
        id: 'taste-8b',
        manga_id: null,
        manga_slug: '836',
        title: 'A Taste For Being Treated Roughly',
        chapter_id: 'ch-8',
        source_chapter_key: '760',
        chapter_number: 8,
        name: 'Chapter 8',
        last_page_read: 5,
        page_count: 10,
        read_at: '2026-01-02T11:05:00Z',
        last_read: '2026-01-02T11:05:00Z',
      },
      {
        ...historyRow,
        id: 'taste-8a',
        manga_id: null,
        manga_slug: '836',
        title: 'A Taste For Being Treated Roughly',
        chapter_id: 'ch-8',
        source_chapter_key: '760',
        chapter_number: 8,
        name: 'Chapter 8',
        last_page_read: 1,
        page_count: 10,
        read_at: '2026-01-02T11:01:00Z',
        last_read: '2026-01-02T11:01:00Z',
      },
      {
        ...historyRow,
        id: 'taste-6b',
        manga_id: null,
        manga_slug: '836',
        title: 'A Taste For Being Treated Roughly',
        chapter_id: 'ch-6',
        source_chapter_key: '758',
        chapter_number: 6,
        name: 'Chapter 6',
        last_page_read: 10,
        page_count: 10,
        read_at: '2026-01-02T10:05:00Z',
        last_read: '2026-01-02T10:05:00Z',
      },
      {
        ...historyRow,
        id: 'taste-6a',
        manga_id: null,
        manga_slug: '836',
        title: 'A Taste For Being Treated Roughly',
        chapter_id: 'ch-6',
        source_chapter_key: '758',
        chapter_number: 6,
        name: 'Chapter 6',
        last_page_read: 2,
        page_count: 10,
        read_at: '2026-01-02T10:01:00Z',
        last_read: '2026-01-02T10:01:00Z',
      },
    ]);

    render(<HistoryPageClient />);

    expect(await screen.findByText('Tonari')).toBeInTheDocument();
    expect(screen.queryByText(/Chapter -1/)).not.toBeInTheDocument();
    expect(screen.getByText('2 chapters read · latest Chapter 8')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2 chapters' })).toBeInTheDocument();
  });
});
