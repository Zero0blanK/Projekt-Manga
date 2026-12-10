import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Manga } from '@/lib/manga-data';

vi.mock('@/lib/library-store', () => ({
  useLibraryState: () => ({ shelf: {} }),
  applyLibraryAction: vi.fn(),
  libraryActions: {},
}));
vi.mock('@/components/cover', () => ({ Cover: () => null }));

const { LibraryListRow } = await import('@/components/library/library-list-row');

const title = (over: Partial<Manga>): Manga =>
  ({
    id: 't1',
    slug: 't1',
    title: 'Northbound',
    authors: ['Park Hana'],
    artists: null,
    groups: null,
    source: 'src',
    chapters: 64,
    latestChapter: 'Chapter 64',
    latestChapterNum: 64,
    updatedAt: new Date().toISOString(),
    status: 'Ongoing',
    tags: [],
    color: '',
    accent: '',
    synopsis: '',
    rating: null,
    thumbnailUrl: null,
    inLibrary: true,
    ...over,
  }) as Manga;

describe('a library list row', () => {
  it('shows how much is read and how much is left', () => {
    render(
      <ul>
        <LibraryListRow manga={title({ progress: 18 / 64 })} />
      </ul>,
    );
    expect(screen.getAllByText('18 of 64 read').length).toBeGreaterThan(0);
    expect(screen.getByText('46 unread')).toBeInTheDocument();
    // No current chapter known: none is guessed on the button.
    expect(screen.queryByText(/Ch\. 1/)).toBeNull();
  });

  it('counts the chapters of a title not started yet', () => {
    render(
      <ul>
        <LibraryListRow manga={title({ chapters: 1 })} />
      </ul>,
    );
    expect(screen.getAllByText('1 chapter').length).toBeGreaterThan(0);
    expect(screen.queryByText(/unread/)).toBeNull();
  });
});
