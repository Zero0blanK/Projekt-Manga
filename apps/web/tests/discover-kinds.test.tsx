import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ContentKind, SourceSummary } from '@projekt-manga/types';

const state = vi.hoisted(() => ({
  sources: [] as SourceSummary[],
  library: [] as Array<{ id: string; source: string; slug: string; inLibrary: boolean }>,
  search: new URLSearchParams(),
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));
const api = vi.hoisted(() => ({
  getSourceMangaPage: vi.fn(),
  searchSourceMangaPage: vi.fn(),
  getSourceHealth: vi.fn(async () => []),
  getAnimeExtensions: vi.fn(),
  getAnimeEngine: vi.fn(),
}));
const addSourceMangaToLibrary = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push, replace: state.replace, back: state.back }),
  usePathname: () => '/discover',
  useSearchParams: () => state.search,
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  ...api,
}));
const stable = vi.hoisted(() => {
  const noop = vi.fn();
  return {
    caps: { latest: true, search: true, filters: false, languageFilter: false },
    emptyFilters: [] as never[],
    browseResult: {
      items: [
        { id: 'a', slug: 'a', title: 'Frieren', source: 'aniyomi-1', thumbnail_url: '' },
        { id: 'b', slug: 'b', title: 'Mushishi', source: 'aniyomi-1', thumbnail_url: '' },
      ],
      itemsQueryIdentity: 'test',
      loading: false,
      loadingMore: false,
      hasMore: false,
      nextCursor: undefined,
      loadMoreError: false,
      retryLoadMore: noop,
      loadMore: noop,
      error: null,
      retry: noop,
    },
    noop,
  };
});

vi.mock('@/lib/library-store', () => ({
  useSources: (kind?: ContentKind) => ({
    sources: kind
      ? state.sources.filter(
          (s) => (s.provider === 'anime-engine' ? 'anime' : (s.kind ?? 'manga')) === kind,
        )
      : state.sources,
    loading: false,
    error: null,
    refresh: stable.noop,
  }),
  useMangaLibrary: () => ({ manga: state.library, refresh: stable.noop }),
  useSourceCapabilities: () => ({
    capabilities: stable.caps,
    loading: false,
    error: null,
    retry: stable.noop,
  }),
  useSourceFilters: () => ({
    filters: stable.emptyFilters,
    loading: false,
    error: null,
    retry: stable.noop,
  }),
  useSourceBrowsePaged: () => stable.browseResult,
}));
vi.mock('@/lib/extensions-store', () => ({
  useInstalledExtensions: () => ({ installed: [] }),
  useSourceCatalog: () => ({
    entries: [],
    repositories: [],
    loading: false,
    hasNoRepositories: true,
  }),
  extensionActions: { install: vi.fn(), uninstall: vi.fn() },
}));
vi.mock('@/lib/engine-extensions', () => ({
  engineAuthor: () => null,
  useSuwayomiExtensions: () => ({ enabled: false, list: { data: [] } }),
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@/lib/profile-preferences', () => ({
  EMPTY_IDS: [],
  parseIdList: () => [],
  useProfilePreference: (_name: string, _parse: unknown, fallback: unknown) => [fallback, vi.fn()],
}));
vi.mock('@/lib/source-health-status', () => ({
  summarizeSourceHealth: () => 'ok',
  useSourceHealthStatus: () => 'ok',
}));
vi.mock('@/lib/source-display-language', () => ({
  useSourceDisplayLanguage: () => ['all', vi.fn()],
  sourceLanguageFilter: () => null,
  sourceLanguageValues: () => ({}),
}));
vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [{ hideAdult: false, blurAdult: false, privateNotifications: false }],
  isAdultSource: (rating: string | null | undefined, isNSFW: boolean) =>
    rating === 'nsfw' || (!rating && isNSFW),
}));
vi.mock('@/components/discover/source-catalog', () => ({
  SourceCatalog: () => <div data-testid="manga-extensions-catalog">Manga Extensions Catalog</div>,
}));
vi.mock('@/lib/discover-actions', () => ({ addSourceMangaToLibrary }));
vi.mock('@/components/cover', () => ({ Cover: () => <div data-testid="cover" /> }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { DiscoverPageClient } = await import('@/app/discover/client');
const { DiscoverBrowsePage } = await import('@/components/discover/browse-page');
const { AnimePreviewClient } = await import('@/app/anime/discover/[sourceId]/[key]/client');
const { queryClient } = await import('@/lib/query-client');

const mangadex: SourceSummary = {
  id: 'mangadex',
  name: 'MangaDex',
  lang: 'en',
  base_url: 'https://mangadex.org',
  isNSFW: false,
  provider: 'extension',
  kind: 'manga',
};

const onsen: SourceSummary = {
  id: 'aniyomi-1',
  name: 'AnimeOnsen',
  lang: 'all',
  base_url: 'https://animeonsen.example',
  isNSFW: false,
  provider: 'anime-engine',
  kind: 'anime',
};

beforeEach(() => {
  queryClient.clear();
  state.sources = [mangadex, onsen];
  state.library = [];
  state.search = new URLSearchParams();
  state.push.mockReset();
  state.replace.mockReset();
  state.back.mockReset();
  api.getSourceMangaPage.mockReset();
  api.searchSourceMangaPage.mockReset();
  api.getAnimeExtensions.mockReset();
  api.getAnimeEngine.mockReset();
  addSourceMangaToLibrary.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(cleanup);

describe('Discover media kinds (unified browse & extensions)', () => {
  it('switches between Manga and Anime using the same InstalledSourceCard + DiscoverFilterBar layout', async () => {
    render(<DiscoverPageClient />);

    // Default kind is Manga: shows MangaDex, never AnimeOnsen.
    expect(screen.getByRole('tab', { name: 'Manga' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('MangaDex')).toBeInTheDocument();
    expect(screen.queryByText('AnimeOnsen')).toBeNull();
    expect(screen.getByRole('group', { name: 'Installed source filters' })).toBeInTheDocument();
    expect(screen.getByLabelText('Filter sources by name')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Anime' }));
    expect(state.replace).toHaveBeenCalledWith('/discover?kind=anime', { scroll: false });
    expect(screen.getByRole('tab', { name: 'Anime' })).toHaveAttribute('aria-selected', 'true');
    expect(localStorage.getItem('discover-kind')).toBe('anime');
    expect(screen.queryByText('MangaDex')).toBeNull();

    // Anime uses the exact same InstalledSourceCard + DiscoverFilterBar + header name filter.
    expect(screen.getByText('AnimeOnsen')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Installed source filters' })).toBeInTheDocument();
    expect(screen.getByLabelText('Filter sources by name')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Popular/ })).toHaveAttribute(
      'href',
      '/discover/popular?source=aniyomi-1&kind=anime',
    );
    expect(screen.getByRole('link', { name: /Latest/ })).toHaveAttribute(
      'href',
      '/discover/latest?source=aniyomi-1&kind=anime',
    );
  });

  it('shows per-kind Extensions catalogs under Extensions view', async () => {
    state.search = new URLSearchParams('kind=manga&view=extensions');
    render(<DiscoverPageClient />);
    expect(screen.getByTestId('manga-extensions-catalog')).toBeInTheDocument();

    api.getAnimeExtensions.mockResolvedValue({ engine: true, available: [] });
    await userEvent.click(screen.getByRole('tab', { name: 'Anime' }));
    expect(await screen.findByText('No anime repository yet')).toBeInTheDocument();
    expect(screen.queryByTestId('manga-extensions-catalog')).toBeNull();
  });

  it('explains where anime comes from when no anime source is installed', async () => {
    state.sources = [mangadex];
    state.search = new URLSearchParams('kind=anime');
    api.getAnimeExtensions.mockResolvedValue({ engine: true, available: [] });
    render(<DiscoverPageClient />);
    expect(screen.getByText('Install a source to start watching.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Browse extensions' }));
    expect(state.replace).toHaveBeenCalledWith('/discover?kind=anime&view=extensions', {
      scroll: false,
    });
  });

  it('browses an anime source via unified DiscoverBrowsePage with kind-aware preview/library links', async () => {
    state.search = new URLSearchParams('source=aniyomi-1&kind=anime');
    state.library = [{ id: 'row-9', source: 'aniyomi-1', slug: 'b', inLibrary: true }];
    render(
      <DiscoverBrowsePage
        browseKey="test-popular"
        category="popular"
        emptyIcon={() => null}
        defaultTitle="Popular"
        showRankBadges
      />,
    );

    expect(screen.getByRole('link', { name: /Back to Discover/ })).toHaveAttribute(
      'href',
      '/discover?kind=anime',
    );
    expect(screen.getByRole('link', { name: /Frieren/ })).toHaveAttribute(
      'href',
      '/anime/discover/aniyomi-1/a',
    );
    expect(screen.getByRole('link', { name: /Mushishi/ })).toHaveAttribute('href', '/anime/row-9');
  });

  it('supports cross-source ?q= search for anime sources', async () => {
    state.search = new URLSearchParams('kind=anime&q=frieren');
    api.searchSourceMangaPage.mockResolvedValue({ items: [], hasMore: false });
    render(<DiscoverPageClient />);
    expect(screen.getByText('Results for “frieren”')).toBeInTheDocument();
    expect(screen.getByText('Searching 1 anime sources')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Clear search' })).toHaveAttribute(
      'href',
      '/discover?kind=anime',
    );
  });
});

describe('An anime preview with TitleHero', () => {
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
    description: 'An elf mage journeys after the hero party finishes its quest. '.repeat(8),
    genres: ['Fantasy', 'Adventure'],
    status: 'ONGOING',
    chapters: [episode(2), episode(1)],
  };

  it('renders TitleHero metadata, MangaDetailBackLink fallback, and opens an episode with &from=preview', async () => {
    addSourceMangaToLibrary.mockResolvedValue('row-1');
    render(<AnimePreviewClient sourceId="aniyomi-1" details={details} />);

    expect(screen.getByRole('link', { name: /Back to Discover/ })).toHaveAttribute(
      'href',
      '/discover?kind=anime',
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Frieren' })).toBeInTheDocument();
    expect(screen.getByText('Airing')).toBeTruthy();
    expect(screen.getByText('AnimeOnsen')).toBeTruthy();
    expect(screen.getByText('2 episodes')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Genres' })).toHaveTextContent('FantasyAdventure');

    const more = screen.getByRole('button', { name: 'Show more' });
    await userEvent.click(more);
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    await userEvent.click(screen.getByRole('button', { name: /Watch episode 1/ }));
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith('/watch/row-1?key=ep1&from=preview'),
    );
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
    await userEvent.click(screen.getByRole('button', { name: 'Oldest first' }));
    expect(order()).toEqual(['Episode 2', 'Episode 1']);
  });
});
