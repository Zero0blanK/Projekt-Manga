import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const state = vi.hoisted(() => ({
  sources: [] as Array<{ id: string; name: string; lang: string; provider: string; kind: string }>,
  library: [] as Array<{ id: string; source: string; slug: string }>,
  search: new URLSearchParams(),
  push: vi.fn(),
  replace: vi.fn(),
}));
const api = vi.hoisted(() => ({
  getSourceMangaPage: vi.fn(),
  searchSourceMangaPage: vi.fn(),
}));
const addSourceMangaToLibrary = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push, replace: state.replace, back: vi.fn() }),
  usePathname: () => '/anime/discover',
  useSearchParams: () => state.search,
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
vi.mock('@/lib/library-store', () => ({
  useSources: () => ({ sources: state.sources, loading: false, error: null, refresh: vi.fn() }),
  useMangaLibrary: () => ({ manga: state.library, refresh: vi.fn() }),
}));
vi.mock('@/lib/discover-actions', () => ({ addSourceMangaToLibrary }));
vi.mock('@/components/cover', () => ({ Cover: () => <div data-testid="cover" /> }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { AnimeDiscoverClient } = await import('@/app/anime/discover/client');
const { AnimePreviewClient } = await import('@/app/anime/discover/[sourceId]/[key]/client');
const { queryClient } = await import('@/lib/query-client');

const onsen = {
  id: 'aniyomi-1',
  name: 'AnimeOnsen',
  lang: 'all',
  provider: 'anime-engine',
  kind: 'anime',
};

beforeEach(() => {
  queryClient.clear();
  state.sources = [onsen];
  state.library = [];
  state.search = new URLSearchParams();
  state.push.mockReset();
  state.replace.mockReset();
  Object.values(api).forEach((fn) => fn.mockReset());
  addSourceMangaToLibrary.mockReset();
  localStorage.clear();
});
afterEach(cleanup);

describe('Discover anime', () => {
  it('explains where anime comes from when no anime source is installed', async () => {
    state.sources = [];
    render(<AnimeDiscoverClient />);
    expect(screen.getByRole('heading', { name: 'No anime sources yet' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Browse anime extensions' }));
    expect(state.replace).toHaveBeenCalledWith('/anime/discover?view=extensions', {
      scroll: false,
    });
  });

  it("shows a source's popular titles, linking to their previews or library pages", async () => {
    state.library = [{ id: 'row-9', source: 'aniyomi-1', slug: 'b' }];
    api.getSourceMangaPage.mockResolvedValue({
      items: [
        { id: 'a', slug: 'a', title: 'Frieren', source: 'aniyomi-1', thumbnail_url: '' },
        { id: 'b', slug: 'b', title: 'Mushishi', source: 'aniyomi-1', thumbnail_url: '' },
      ],
      hasMore: false,
    });
    render(<AnimeDiscoverClient />);

    const frieren = await screen.findByRole('link', { name: /Frieren/ });
    expect(frieren.getAttribute('href')).toBe('/anime/discover/aniyomi-1/a');
    expect(screen.getByRole('link', { name: /Mushishi/ }).getAttribute('href')).toBe(
      '/manga/row-9',
    );
    expect(screen.getByText('In library')).toBeTruthy();
    expect(api.getSourceMangaPage).toHaveBeenCalledWith(
      'aniyomi-1',
      { category: 'popular', cursor: undefined },
      expect.anything(),
    );
  });

  it('puts a search in the address', async () => {
    api.getSourceMangaPage.mockResolvedValue({ items: [], hasMore: false });
    render(<AnimeDiscoverClient />);
    await userEvent.type(screen.getByLabelText('Search anime'), 'frieren{Enter}');
    expect(state.replace).toHaveBeenCalledWith('/anime/discover?q=frieren', { scroll: false });
  });
});

describe('An anime preview', () => {
  const episode = (n: number) => ({
    id: `ep${n}`,
    name: `Episode ${n}`,
    url: '',
    chapter_number: n,
    last_page_read: 0,
    release_date: '',
    pages: [],
  });
  const details = {
    id: 'a',
    slug: 'a',
    title: 'Frieren',
    source: 'aniyomi-1',
    thumbnail_url: '',
    description: 'An elf mage.',
    genres: ['Fantasy'],
    status: 'ONGOING',
    chapters: [episode(2), episode(1)],
  };

  it('opens an episode on a row kept out of the library', async () => {
    addSourceMangaToLibrary.mockResolvedValue('row-1');
    render(<AnimePreviewClient sourceId="aniyomi-1" details={details} />);

    expect(screen.getByText('Airing')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Watch episode 1/ }));
    await waitFor(() => expect(state.push).toHaveBeenCalledWith('/watch/row-1?key=ep1'));
    expect(addSourceMangaToLibrary).toHaveBeenCalledWith('aniyomi-1', details, details, false);
  });

  it('lists episodes oldest first and can flip them', async () => {
    render(<AnimePreviewClient sourceId="aniyomi-1" details={details} />);
    const order = () =>
      screen
        .getAllByRole('listitem')
        .filter((item) => /Episode \d/.test(item.textContent ?? ''))
        .map((item) => item.textContent?.match(/Episode \d/)?.[0]);
    expect(order()).toEqual(['Episode 1', 'Episode 2']);
    await userEvent.click(screen.getByRole('button', { name: 'Show newest first' }));
    expect(order()).toEqual(['Episode 2', 'Episode 1']);
  });
});
