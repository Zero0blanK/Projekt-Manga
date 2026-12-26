import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Manga } from '@/lib/manga-data';
import type { ShelfStatus } from '@/lib/app-store';

const shelfState: Record<string, ShelfStatus> = {};

vi.mock('@/lib/library-store', () => ({
  useLibraryState: () => ({ shelf: shelfState }),
  applyLibraryAction: vi.fn(async () => true),
  libraryActions: { setShelf: vi.fn(async () => undefined) },
}));
vi.mock('@/components/cover', () => ({ Cover: () => null }));

const { actions } = await import('@/lib/app-store');
const { hideBuiltInShelf, renameBuiltInShelf } = await import('@/lib/category-preferences');
const { LibraryListRow } = await import('@/components/library/library-list-row');

beforeEach(() => {
  localStorage.clear();
  actions.resetAll();
  for (const key of Object.keys(shelfState)) delete shelfState[key];
});

afterEach(() => {
  cleanup();
});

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

  it('omits Clear shelf and respects renamed and hidden shelves', async () => {
    const user = userEvent.setup();
    shelfState.t1 = 'reading';
    renameBuiltInShelf('manga', 'reading', 'Active');
    hideBuiltInShelf('manga', 'dropped');

    render(
      <ul>
        <LibraryListRow manga={title({})} />
      </ul>,
    );

    const trigger = screen.getByRole('button', { name: 'Shelf' });
    expect(trigger).toHaveTextContent('Active');

    await user.click(trigger);

    expect(screen.queryByRole('menuitem', { name: 'Clear shelf' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Dropped' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Active' })).toBeInTheDocument();
  });
});
