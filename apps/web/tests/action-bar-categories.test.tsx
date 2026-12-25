import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Manga } from '@/lib/manga-data';
import type { ShelfStatus } from '@/lib/app-store';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  shelf: {} as Record<string, ShelfStatus>,
  bookmarks: [] as string[],
  setShelf: vi.fn<(mangaId: string, status: ShelfStatus) => Promise<void>>(),
  setTitleInLibrary: vi.fn<(mangaId: string, inLibrary: boolean) => Promise<void>>(),
  toast: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock('@projekt-manga/api-client', () => ({
  addManga: vi.fn(),
  getSourceMangaDetails: vi.fn(),
  getMangaChapters: vi.fn(async () => []),
  pendingProgressWrites: () => [],
  getMangaDetailsById: vi.fn(async () => null),
  usesLocalFirstDataSync: () => false,
  initiateDownload: vi.fn(),
  cancelDownload: vi.fn(),
}));
vi.mock('@/hooks/use-toast', () => ({ toast: mocks.toast }));
vi.mock('@/lib/undo-toast', () => ({ toastWithUndo: vi.fn() }));
vi.mock('@/lib/shared-queries', () => ({
  invalidateDownloads: vi.fn(),
  useDownloads: () => ({ data: [], error: null }),
}));
vi.mock('@/components/downloads/row-data', () => ({ refreshDownloads: vi.fn() }));
vi.mock('@/components/manga-detail/tracker-link-button', () => ({
  TrackerLinkButton: () => null,
}));
vi.mock('@/components/manga-detail/source-switch', () => ({ SourceSwitch: () => null }));
vi.mock('@/lib/library-store', () => ({
  useLibraryState: () => ({ shelf: mocks.shelf, bookmarks: mocks.bookmarks }),
  libraryActions: {
    setShelf: mocks.setShelf,
    toggleBookmark: vi.fn(async () => undefined),
  },
  applyLibraryAction: (action: Promise<unknown>) => action.then(() => true).catch(() => false),
  setTitleInLibrary: mocks.setTitleInLibrary,
}));

const { actions, getAppState } = await import('@/lib/app-store');
const { hideBuiltInShelf, renameBuiltInShelf, SHELF_ORDER } =
  await import('@/lib/category-preferences');
const { MangaActionBar } = await import('@/components/manga-detail/action-bar');

const makeManga = (overrides: Partial<Manga> = {}): Manga =>
  ({
    id: 'm1',
    slug: 'm1',
    title: 'Sample Title',
    authors: ['Author'],
    artists: null,
    groups: null,
    source: 'src',
    chapters: 10,
    latestChapter: 'Chapter 10',
    latestChapterNum: 10,
    updatedAt: new Date().toISOString(),
    status: 'Ongoing',
    tags: [],
    color: '',
    accent: '',
    synopsis: '',
    rating: null,
    thumbnailUrl: null,
    inLibrary: true,
    kind: 'manga',
    ...overrides,
  }) as Manga;

beforeEach(() => {
  localStorage.clear();
  actions.resetAll();
  vi.clearAllMocks();
  for (const key of Object.keys(mocks.shelf)) delete mocks.shelf[key];
  mocks.bookmarks.length = 0;
  mocks.setShelf.mockResolvedValue(undefined);
  mocks.setTitleInLibrary.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('MangaActionBar library category menu', () => {
  it('omits Clear shelf and relies on visible shelves and custom categories', async () => {
    const user = userEvent.setup();
    mocks.shelf.m1 = 'reading';
    renameBuiltInShelf('manga', 'reading', 'Currently Reading');
    hideBuiltInShelf('manga', 'dropped');
    actions.addCategory('Favorites', 'manga');

    render(<MangaActionBar manga={makeManga()} knownChapters={[]} />);

    const trigger = screen.getByRole('button', { name: 'Library category' });
    expect(trigger).toHaveTextContent('Currently Reading');

    await user.click(trigger);

    expect(screen.queryByRole('menuitem', { name: 'Clear shelf' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Dropped' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Currently Reading' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Favorites' })).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: 'Favorites' }));
    expect(getAppState().categoryMembersByKind.manga.Favorites).toContain('m1');
  });

  it('shows the custom category name instead of No shelf when a title has no built-in shelf', () => {
    actions.addCategory('Weekend', 'manga');
    actions.setCategoryMember('Weekend', 'm1', true, 'manga');

    render(<MangaActionBar manga={makeManga()} knownChapters={[]} />);

    const trigger = screen.getByRole('button', { name: 'Library category' });
    expect(trigger).toHaveTextContent('Weekend');
    expect(screen.queryByText('No shelf')).toBeNull();
  });

  it('files a title into the first custom category when adding to library with all shelves hidden', async () => {
    const user = userEvent.setup();
    for (const status of SHELF_ORDER) hideBuiltInShelf('manga', status);
    actions.addCategory('Vault', 'manga');
    const onAdded = vi.fn();

    render(
      <MangaActionBar
        manga={makeManga({ inLibrary: false })}
        knownChapters={[]}
        onAdded={onAdded}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Add to Library' }));

    await waitFor(() => expect(onAdded).toHaveBeenCalledOnce());
    expect(mocks.setTitleInLibrary).toHaveBeenCalledWith('m1', true);
    expect(mocks.setShelf).not.toHaveBeenCalled();
    expect(getAppState().categoryMembersByKind.manga.Vault).toContain('m1');
  });
});
