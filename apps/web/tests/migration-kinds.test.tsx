import { useSyncExternalStore } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentKind } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';

/** Manga and anime migrate to their own sources, and what was chosen is kept. */
const store = vi.hoisted(() => ({
  settings: {} as Record<string, string>,
  listeners: new Set<() => void>(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/cover', () => ({ Cover: () => null }));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@/lib/extensions-store', () => ({ useInstalledExtensions: () => ({ installed: [] }) }));
vi.mock('@/lib/library-store', () => {
  const sources = [
    { id: 'm1', name: 'Manga One', lang: 'en', kind: 'manga' },
    { id: 'm2', name: 'Manga Two', lang: 'en', kind: 'manga' },
    { id: 'a1', name: 'Anime One', lang: 'en', kind: 'anime' },
    { id: 'a2', name: 'Anime Two', lang: 'en', kind: 'anime' },
  ];
  const manga = [
    { id: 'x', title: 'A manga', source: 'm1', kind: 'manga', inLibrary: true },
    { id: 'y', title: 'An anime', source: 'a1', kind: 'anime', inLibrary: true },
  ];
  return {
    useSources: (kind?: string) => ({
      sources: sources.filter((source) => !kind || source.kind === kind),
      loading: false,
    }),
    useMangaLibrary: () => ({ manga, refresh: vi.fn() }),
    useLibraryState: () => ({ shelf: {}, bookmarks: [] }),
    libraryActions: {},
  };
});
vi.mock('@/lib/app-store', async (original) => ({
  ...(await original<typeof import('@/lib/app-store')>()),
  getAppState: () => store,
  useAppState: (select: (state: { settings: Record<string, string> }) => unknown) =>
    useSyncExternalStore(
      (callback) => {
        store.listeners.add(callback);
        return () => store.listeners.delete(callback);
      },
      () => select(store),
    ),
  actions: {
    setSetting: (key: string, value: string) => {
      store.settings = { ...store.settings, [key]: value };
      store.listeners.forEach((callback) => callback());
      return true;
    },
  },
}));

const { BulkMigration } = await import('@/components/migrate/bulk-migration');
const { SourceMigration } = await import('@/components/manga-detail/source-switch');
const { bulkMigration } = await import('@/lib/bulk-migration');
const { updateSourceOrder } = await import('@/lib/migration-state');

const title = (id: string, source: string, kind: ContentKind) =>
  ({ id, title: id, source, kind, chapters: 1 }) as Manga;
const selected = () =>
  within(screen.getByRole('region', { name: /^Selected/ }))
    .queryAllByRole('button')
    .map((button) => button.getAttribute('aria-label'));

beforeEach(() => {
  store.settings = {};
  bulkMigration.reset();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

describe('migrating by kind', () => {
  it('lists only anime sources and titles for an anime migration', () => {
    render(<BulkMigration kind="anime" />);
    expect(screen.queryByText('Manga One')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Migrate titles from Anime One' }));
    expect(screen.getByRole('button', { name: 'Add Anime Two' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add Manga/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Watching shelf' })).toBeChecked();
  });

  it('offers an anime title anime sources on its own migrate page', () => {
    render(<SourceMigration manga={title('y', 'a1', 'anime')} />);
    expect(screen.getByRole('button', { name: 'Select Anime Two' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Select Manga/ })).toBeNull();
  });

  it('does not show unfinished manga matches on the anime page', async () => {
    bulkMigration.chooseSource('m1', 'manga');
    await bulkMigration.findMatches([], ['m2']);
    render(<BulkMigration kind="anime" />);
    expect(screen.getByText('A manga migration is not finished')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard its matches' }));
    expect(
      screen.getByRole('button', { name: 'Migrate titles from Anime One' }),
    ).toBeInTheDocument();
  });
});

describe('what a migration remembers', () => {
  it('keeps a bulk migration’s sources and options for the next one, bulk or single', () => {
    const bulk = render(<BulkMigration kind="manga" />);
    fireEvent.click(screen.getByRole('button', { name: 'Migrate titles from Manga One' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Manga Two' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bookmark' }));
    bulk.unmount();
    bulkMigration.reset();

    const again = render(<BulkMigration kind="manga" />);
    fireEvent.click(screen.getByRole('button', { name: 'Migrate titles from Manga One' }));
    expect(screen.getByRole('button', { name: 'Remove Manga Two' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Bookmark' })).not.toBeChecked();
    again.unmount();

    render(<SourceMigration manga={title('x', 'm1', 'manga')} />);
    expect(selected()).toEqual(['Remove Manga Two from selected sources']);
  });

  it('keeps sources a title could not offer: its own, and the other kind’s', () => {
    const first = render(<SourceMigration manga={title('x', 'm1', 'manga')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select Manga Two' }));
    first.unmount();
    // Manga Two's own title cannot list Manga Two, and neither can an anime.
    const second = render(<SourceMigration manga={title('z', 'm2', 'manga')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select Manga One' }));
    second.unmount();
    const anime = render(<SourceMigration manga={title('y', 'a1', 'anime')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select Anime Two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    anime.unmount();
    render(<SourceMigration manga={title('x', 'm1', 'manga')} />);
    expect(selected()).toEqual(['Remove Manga Two from selected sources']);
  });

  it('holds unoffered sources in place while the offered ones move', () => {
    expect(updateSourceOrder(['a', 'hidden', 'b'], ['a', 'b', 'c'], ['b', 'a', 'c'])).toEqual([
      'b',
      'hidden',
      'a',
      'c',
    ]);
    expect(updateSourceOrder(['a', 'hidden', 'b'], ['a', 'b'], [])).toEqual(['hidden']);
  });
});
