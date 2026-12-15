import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Manga } from '@/lib/manga-data';
import type { ShelfStatus } from '@/lib/app-store';

const { mockLibrary, mockShelf, setShelfMock, removeShelfMock, reportErrorMock, toastMock } =
  vi.hoisted(() => ({
    mockLibrary: { current: [] as Manga[] },
    mockShelf: { current: {} as Record<string, ShelfStatus> },
    setShelfMock: vi.fn<(mangaId: string, status: ShelfStatus) => Promise<void>>(),
    removeShelfMock: vi.fn<(mangaId: string) => Promise<void>>(),
    reportErrorMock: vi.fn(),
    toastMock: vi.fn(),
  }));

vi.mock('@projekt-manga/api-client', () => ({
  getDownloadStats: vi.fn(async () => null),
  getDownloadDirectory: vi.fn(async () => ({ path: null })),
  hasLocalDataBridge: () => false,
}));
vi.mock('@/lib/session-resource', () => ({ useCurrentUser: () => ({ user: null }) }));
vi.mock('@/lib/desktop-sync', () => ({
  runDesktopSync: vi.fn(),
  useDesktopSyncState: () => ({ running: false, lastSuccess: null, error: null }),
}));
vi.mock('@/lib/restore-job', () => ({ useRestorePending: () => false }));
vi.mock('@/lib/report-error', () => ({ isAborted: () => false, reportError: reportErrorMock }));
vi.mock('@/hooks/use-toast', () => ({ toast: toastMock }));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({
    manga: mockLibrary.current,
    loading: false,
    filling: false,
    fetching: false,
  }),
  useLibraryState: () => ({ shelf: mockShelf.current }),
  useSources: () => ({ sources: [] }),
  libraryActions: {
    setShelf: setShelfMock,
    removeShelf: removeShelfMock,
  },
}));
vi.mock('@/components/settings/download-folder-field', () => ({ DownloadFolderField: () => null }));
vi.mock('@/components/downloads/open-folder-button', () => ({ OpenFolderButton: () => null }));
vi.mock('@/components/settings/trackers-panel', () => ({ TrackersPanel: () => null }));

const { actions, getAppState } = await import('@/lib/app-store');
const {
  allRuleCategories,
  combinedCategoryMembers,
  hiddenShelvesForKind,
  renameBuiltInShelf,
  shelfRuleKey,
  visibleShelvesForKind,
} = await import('@/lib/category-preferences');
const { NO_UPDATE_RULES, entriesInGlobalUpdate, isInGlobalUpdate } =
  await import('@/lib/library-update');
const { isNotificationMuted, notifiableNewChapters, resolveUpdateIntervalHours, updateBuckets } =
  await import('@/lib/update-schedule');
const { CategoryDeleteDialog } = await import('@/components/library/category-delete-dialog');
const { FilterPills } = await import('@/components/library/filter-pills');
const { LibraryPanel } = await import('@/components/settings/library-panel');
const { SyncPanel } = await import('@/components/settings/sync-panel');

const makeTitle = (id: string, extra: Partial<Manga> = {}): Manga =>
  ({
    id,
    title: `Title ${id}`,
    slug: id,
    source: 'source-a',
    status: 'Ongoing',
    chapters: 10,
    progress: 0.5,
    kind: 'manga',
    ...extra,
  }) as Manga;

beforeEach(() => {
  localStorage.clear();
  actions.resetAll();
  vi.clearAllMocks();
  mockLibrary.current = [];
  mockShelf.current = {};
  setShelfMock.mockResolvedValue(undefined);
  removeShelfMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('Settings › Library & SyncPanel categories visibility', () => {
  it('shows built-in default shelves in SyncPanel even when no custom categories exist', () => {
    render(<SyncPanel show="library" />);

    expect(screen.queryByText('No categories yet')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Reading / Watching' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Completed' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Plan to Read / Watch' }).length).toBeGreaterThan(
      0,
    );
    expect(
      screen.getByRole('button', { name: 'Reading / Watching check interval' }),
    ).toBeInTheDocument();
  });

  it('includes custom categories from every media kind in allRuleCategories & SyncPanel', () => {
    actions.addCategory('Weekly Manga', 'manga');
    actions.addCategory('Seasonal Anime', 'anime');

    const rules = allRuleCategories(getAppState());
    expect(rules.map((r) => r.key)).toContain('shelf:reading');
    expect(rules.map((r) => r.key)).toContain('Weekly Manga');
    expect(rules.map((r) => r.key)).toContain('Seasonal Anime');

    render(<SyncPanel show="library" />);
    expect(screen.getByRole('button', { name: 'Weekly Manga check interval' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Seasonal Anime check interval' }),
    ).toBeInTheDocument();
  });

  it('allows adding, renaming, deleting, and restoring shelves and custom categories in LibraryPanel', async () => {
    const user = userEvent.setup();
    mockLibrary.current = [makeTitle('m1'), makeTitle('a1', { kind: 'anime' })];
    mockShelf.current = { m1: 'reading', a1: 'reading' };

    render(<LibraryPanel />);

    // Default shelves are visible under Manga tab
    const categoriesSection = screen
      .getByRole('heading', { name: 'Categories' })
      .closest('section')!;
    expect(within(categoriesSection).getByText('Reading')).toBeInTheDocument();
    expect(within(categoriesSection).getByText('Plan to Read')).toBeInTheDocument();

    // Add a custom manga category
    const addInput = within(categoriesSection).getByRole('textbox', { name: 'New category name' });
    await user.type(addInput, 'Favourites');
    await user.click(within(categoriesSection).getByRole('button', { name: 'Add category' }));
    expect(within(categoriesSection).getByText('Favourites')).toBeInTheDocument();
    expect(getAppState().categoriesByKind.manga).toContain('Favourites');

    // Rename a default shelf ("On Hold" -> "Paused")
    const onHoldRow = within(categoriesSection).getByText('On Hold').closest('div')!.parentElement!;
    await user.click(within(onHoldRow).getByRole('button', { name: 'Edit On Hold' }));
    const renameDialog = await screen.findByRole('dialog', { name: 'Rename shelf' });
    const renameInput = within(renameDialog).getByRole('textbox');
    await user.clear(renameInput);
    await user.type(renameInput, 'Paused');
    await user.click(within(renameDialog).getByRole('button', { name: 'Save' }));
    expect(within(categoriesSection).getByText('Paused')).toBeInTheDocument();

    // Delete an empty default shelf ("Dropped") and restore hidden default shelves
    const droppedRow = within(categoriesSection)
      .getByText('Dropped')
      .closest('div')!.parentElement!;
    await user.click(within(droppedRow).getByRole('button', { name: 'Delete Dropped' }));
    const deleteDialog = await screen.findByRole('alertdialog', { name: 'Delete "Dropped"?' });
    await user.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));
    expect(hiddenShelvesForKind('manga', getAppState().settings)).toContain('dropped');

    await user.click(
      within(categoriesSection).getByRole('button', { name: 'Restore hidden default shelves' }),
    );
    expect(hiddenShelvesForKind('manga', getAppState().settings)).toEqual([]);
    expect(within(categoriesSection).getByText('Dropped')).toBeInTheDocument();

    // Switch to Anime tab and verify anime shelf labels
    await user.click(within(categoriesSection).getByRole('tab', { name: 'Anime' }));
    expect(within(categoriesSection).getByText('Watching')).toBeInTheDocument();
    expect(within(categoriesSection).getByText('Plan to Watch')).toBeInTheDocument();
  });
});

describe('CategoryDeleteDialog & FilterPills migration flow', () => {
  it('deletes an empty custom category directly without migration controls', async () => {
    const user = userEvent.setup();
    actions.addCategory('Empty Cat', 'manga');
    const onDeleted = vi.fn();

    render(
      <CategoryDeleteDialog
        open
        onOpenChange={vi.fn()}
        kind="manga"
        target={{ type: 'category', name: 'Empty Cat' }}
        affectedIds={[]}
        availableShelves={[{ value: 'reading', label: 'Reading' }]}
        availableCategories={[]}
        onDeleted={onDeleted}
      />,
    );

    expect(screen.queryByLabelText('Move titles to')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(setShelfMock).not.toHaveBeenCalled();
    expect(getAppState().categoriesByKind.manga).not.toContain('Empty Cat');
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it('migrates custom category titles to a chosen shelf before deleting the category', async () => {
    const user = userEvent.setup();
    actions.addCategory('Weekend', 'manga');
    actions.setCategoryMember('Weekend', 'm1', true, 'manga');
    actions.setCategoryMember('Weekend', 'm2', true, 'manga');
    const onDeleted = vi.fn();

    render(
      <CategoryDeleteDialog
        open
        onOpenChange={vi.fn()}
        kind="manga"
        target={{ type: 'category', name: 'Weekend' }}
        affectedIds={['m1', 'm2']}
        availableShelves={[
          { value: 'reading', label: 'Reading' },
          { value: 'completed', label: 'Completed' },
        ]}
        availableCategories={['Archive']}
        onDeleted={onDeleted}
      />,
    );

    await user.click(screen.getByLabelText('Move titles to'));
    expect(screen.queryByRole('menuitemradio', { name: 'Library (no shelf)' })).toBeNull();
    await user.click(await screen.findByRole('menuitemradio', { name: 'Completed' }));
    await user.click(screen.getByRole('button', { name: 'Migrate & delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(setShelfMock).toHaveBeenCalledWith('m1', 'completed');
    expect(setShelfMock).toHaveBeenCalledWith('m2', 'completed');
    expect(getAppState().categoriesByKind.manga).not.toContain('Weekend');
  });

  it('migrates default shelf titles to a custom category and clears old shelf before hiding shelf', async () => {
    const user = userEvent.setup();
    actions.addCategory('Keepers', 'anime');
    const onDeleted = vi.fn();

    render(
      <CategoryDeleteDialog
        open
        onOpenChange={vi.fn()}
        kind="anime"
        target={{ type: 'shelf', status: 'on-hold', label: 'On Hold' }}
        affectedIds={['a1']}
        availableShelves={[{ value: 'reading', label: 'Watching' }]}
        availableCategories={['Keepers']}
        onDeleted={onDeleted}
      />,
    );

    await user.click(screen.getByLabelText('Move titles to'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Keepers' }));
    await user.click(screen.getByRole('button', { name: 'Migrate & delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(removeShelfMock).toHaveBeenCalledWith('a1');
    expect(getAppState().categoryMembersByKind.anime.Keepers).toContain('a1');
    expect(hiddenShelvesForKind('anime', getAppState().settings)).toContain('on-hold');
  });

  it('keeps the category untouched when migration fails', async () => {
    const user = userEvent.setup();
    actions.addCategory('Fragile', 'manga');
    actions.setCategoryMember('Fragile', 'm1', true, 'manga');
    setShelfMock.mockRejectedValueOnce(new Error('Network offline'));
    const onDeleted = vi.fn();

    render(
      <CategoryDeleteDialog
        open
        onOpenChange={vi.fn()}
        kind="manga"
        target={{ type: 'category', name: 'Fragile' }}
        affectedIds={['m1']}
        availableShelves={[{ value: 'reading', label: 'Reading' }]}
        availableCategories={[]}
        onDeleted={onDeleted}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Migrate & delete' }));

    await waitFor(() => expect(reportErrorMock).toHaveBeenCalledOnce());
    expect(onDeleted).not.toHaveBeenCalled();
    expect(getAppState().categoriesByKind.manga).toContain('Fragile');
    expect(getAppState().categoryMembersByKind.manga.Fragile).toContain('m1');
  });

  it('blocks deletion when titles exist and no other shelf or category is available', () => {
    render(
      <CategoryDeleteDialog
        open
        onOpenChange={vi.fn()}
        kind="manga"
        target={{ type: 'shelf', status: 'reading', label: 'Reading' }}
        affectedIds={['m1']}
        availableShelves={[]}
        availableCategories={[]}
        onDeleted={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('Move titles to')).toBeNull();
    expect(screen.getByRole('button', { name: 'Migrate & delete' })).toBeDisabled();
  });

  it('supports editing and migrating-before-deleting a default shelf from FilterPills', async () => {
    const user = userEvent.setup();
    mockLibrary.current = [makeTitle('m1'), makeTitle('m2')];
    mockShelf.current = { m1: 'plan', m2: 'reading' };
    renameBuiltInShelf('manga', 'plan', 'Backlog');
    const onChange = vi.fn();

    render(<FilterPills filter="plan" onChange={onChange} kind="manga" />);

    const backlogPill = screen.getByRole('button', { name: /Backlog/ });
    expect(backlogPill).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename shelf' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete shelf' })).toBeNull();

    fireEvent.contextMenu(backlogPill, { clientX: 16, clientY: 16 });
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete "Backlog"?' });
    expect(within(dialog).getByText(/1 title is currently in “Backlog”/)).toBeInTheDocument();
    await user.click(within(dialog).getByLabelText('Move titles to'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Reading' }));
    await user.click(within(dialog).getByRole('button', { name: 'Migrate & delete' }));

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('all'));
    expect(setShelfMock).toHaveBeenCalledWith('m1', 'reading');
    expect(
      visibleShelvesForKind('manga', getAppState().settings).map((s) => s.value),
    ).not.toContain('plan');
  });

  it('opens shelf edit dialog via context menu on built-in shelf pill', async () => {
    const user = userEvent.setup();
    render(<FilterPills filter="all" onChange={vi.fn()} kind="manga" />);

    const pill = screen.getByRole('button', { name: 'Reading' });
    fireEvent.contextMenu(pill, { clientX: 16, clientY: 16 });
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));

    const dialog = await screen.findByRole('dialog', { name: 'Rename shelf' });
    const input = within(dialog).getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'Currently Reading');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    expect(screen.getByRole('button', { name: 'Currently Reading' })).toBeInTheDocument();
  });
});

describe('Update rules & schedule with shelf:<status> keys', () => {
  const library = [makeTitle('m-read'), makeTitle('m-drop'), makeTitle('m-custom')];
  const shelf: Partial<Record<string, ShelfStatus>> = {
    'm-read': 'reading',
    'm-drop': 'dropped',
  };
  const members = { Favorites: ['m-custom'] };

  it('honors shelf:<status> in isInGlobalUpdate include and exclude lists', () => {
    const includeReading = {
      ...NO_UPDATE_RULES,
      categoryMembers: members,
      includeCategories: [shelfRuleKey('reading'), 'Favorites'],
    };
    expect(entriesInGlobalUpdate(library, shelf, includeReading).map((m) => m.id)).toEqual([
      'm-read',
      'm-custom',
    ]);

    const excludeDropped = {
      ...NO_UPDATE_RULES,
      categoryMembers: members,
      excludeCategories: [shelfRuleKey('dropped')],
    };
    expect(isInGlobalUpdate(library[1], shelf, excludeDropped)).toBe(false);
    expect(isInGlobalUpdate(library[0], shelf, excludeDropped)).toBe(true);
  });

  it('honors shelf:<status> in resolveUpdateIntervalHours, updateBuckets, and notification muting', () => {
    expect(
      resolveUpdateIntervalHours('m-read', {
        globalHours: 12,
        categoryIntervals: { [shelfRuleKey('reading')]: 3 },
        categoryMembers: members,
        shelf,
      }),
    ).toBe(3);

    const buckets = updateBuckets(library, {
      globalHours: 12,
      sourceMinimumHours: () => null,
      categoryIntervals: { [shelfRuleKey('reading')]: 4, Favorites: 24 },
      categoryMembers: members,
      shelf,
    });
    expect([...buckets.keys()].sort()).toEqual(['source-a', 'source-a@24h', 'source-a@4h']);
    expect(buckets.get('source-a@4h')?.entries.map((e) => e.id)).toEqual(['m-read']);
    expect(buckets.get('source-a@24h')?.entries.map((e) => e.id)).toEqual(['m-custom']);

    expect(isNotificationMuted('m-drop', [shelfRuleKey('dropped')], members, shelf)).toBe(true);
    expect(isNotificationMuted('m-read', [shelfRuleKey('dropped')], members, shelf)).toBe(false);
    expect(
      notifiableNewChapters(
        { 'm-read': 2, 'm-drop': 5, 'm-custom': 1 },
        {
          sourceOf: () => 'source-a',
          sourceNotifies: () => true,
          mutedCategories: [shelfRuleKey('dropped')],
          categoryMembers: members,
          shelf,
        },
      ),
    ).toBe(3);
  });

  it('merges categoryMembers across all media kinds in combinedCategoryMembers', () => {
    const combined = combinedCategoryMembers({
      categoryMembers: { Shared: ['m1'] },
      categoryMembersByKind: {
        manga: { Shared: ['m1', 'm2'], MangaOnly: ['m3'] },
        anime: { Shared: ['a1'], AnimeOnly: ['a2'] },
      },
    });
    expect(combined.Shared).toEqual(['m1', 'm2', 'a1']);
    expect(combined.MangaOnly).toEqual(['m3']);
    expect(combined.AnimeOnly).toEqual(['a2']);
  });
});
