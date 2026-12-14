import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const download = (id: string, number: number, extra: Record<string, unknown>) => ({
  id,
  chapter_id: `row-${id}`,
  chapterNumber: number,
  source_id: 's0',
  status: 'COMPLETED',
  downloaded_path: `/downloads/${id}`,
  filePath: `/downloads/${id}`,
  pages_total: 20,
  pages_downloaded: 20,
  is_read: false,
  last_page_read: 0,
  last_position_sec: 0,
  duration_sec: null,
  createdAt: '2026-01-01T12:00:00Z',
  ...extra,
});
const manga = { manga_id: 'm1', mangaTitle: 'Ember Parade', kind: 'manga' };
const anime = { manga_id: 'a1', mangaTitle: 'Night Ferry', kind: 'anime', duration_sec: 1440 };

vi.mock('@projekt-manga/api-client', () => ({
  // Newest first, as the server lists them.
  getAllDownloads: () =>
    Promise.resolve([
      download('c3', 3, manga),
      download('c2', 2, { ...manga, last_page_read: 7 }),
      download('c1', 1, { ...manga, is_read: true, last_page_read: 20 }),
      download('e2', 2, { ...anime, last_position_sec: 725 }),
      download('e1', 1, { ...anime, is_read: true }),
    ]),
  buildApiUrl: (path: string) => path,
  subscribeToDownloadEvents: () => () => {},
}));
vi.mock('@/lib/library-store', () => ({ useMangaLibrary: () => ({ manga: [] }) }));
vi.mock('@/components/downloads/download-cover', () => ({ DownloadCover: () => null }));

const { useDownloadRows } = await import('@/components/downloads/row-data');
const { CompletedDownloadsList } = await import('@/components/downloads/completed-downloads-list');

function Downloads() {
  const { completed } = useDownloadRows();
  return <CompletedDownloadsList rows={completed} onChange={() => {}} />;
}

const openAll = (title: string, units: string) =>
  screen.getByRole('button', { name: `All downloaded ${units} of ${title}` });
const hrefOf = (name: string | RegExp) => screen.getByRole('link', { name }).getAttribute('href');

describe('opening downloads', () => {
  it('links titles to their page and continues each kind where it was left', async () => {
    render(<Downloads />);
    await waitFor(() => screen.getByRole('link', { name: 'Ember Parade' }));

    expect(hrefOf('Ember Parade')).toBe('/manga/m1');
    expect(hrefOf('Night Ferry')).toBe('/anime/a1');

    // The saved page goes along: without it the reader starts over and saves page 1.
    expect(hrefOf('Continue Ch. 2')).toBe('/reader/m1?ch=2&page=7&chapterId=row-c2');
    expect(hrefOf('Continue Ep. 2')).toBe('/watch/a1?ep=row-e2');

    expect(screen.getByText('3 chapters, 2 unread')).toBeInTheDocument();
    expect(screen.getByText('2 episodes, 1 unwatched')).toBeInTheDocument();

    fireEvent.click(openAll('Ember Parade', 'chapters'));
    expect(hrefOf('Chapter 1, Read')).toBe('/reader/m1?ch=1&chapterId=row-c1');
    expect(hrefOf('Chapter 2, Page 7 of 20')).toBe('/reader/m1?ch=2&page=7&chapterId=row-c2');
    expect(screen.getAllByRole('button', { name: /CBZ/ })).toHaveLength(3);
  });

  it('offers the CBZ export for chapters only', async () => {
    render(<Downloads />);
    await screen.findByRole('link', { name: 'Night Ferry' });
    fireEvent.click(openAll('Night Ferry', 'episodes'));
    expect(hrefOf('Episode 2, 12:05 of 24:00')).toBe('/watch/a1?ep=row-e2');
    expect(screen.getByRole('button', { name: 'Delete Episode 2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /CBZ/ })).toBeNull();
  });
});
