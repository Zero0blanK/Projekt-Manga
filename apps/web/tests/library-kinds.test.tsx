import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ContentKind, SourceSummary } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';

const fixture = vi.hoisted(() => ({
  library: [] as Manga[],
  sources: [] as SourceSummary[],
  bookmarks: [] as string[],
  shelf: {} as Record<string, 'reading'>,
  privacy: { blurAdult: false, hideAdult: false, privateNotifications: false },
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: fixture.push, replace: fixture.replace }),
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  getHistory: vi.fn(async () => []),
  getAllMangaLinks: vi.fn(async () => []),
}));
vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({
    manga: fixture.library,
    loading: false,
    filling: false,
    error: null,
    refresh: vi.fn(),
  }),
  useLibraryState: () => ({
    shelf: fixture.shelf,
    bookmarks: fixture.bookmarks,
  }),
  useSources: (kind?: ContentKind) => ({
    sources: kind
      ? fixture.sources.filter(
          (s) => (s.provider === 'anime-engine' ? 'anime' : (s.kind ?? 'manga')) === kind,
        )
      : fixture.sources,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
  libraryActions: { toggleBookmark: vi.fn(async () => undefined) },
  applyLibraryAction: vi.fn(),
}));
vi.mock('@/lib/extensions-store', () => ({
  useInstalledExtensions: () => ({ installed: [] }),
}));
vi.mock('@/components/discover/content-privacy', () => ({
  useContentPrivacy: () => [fixture.privacy],
  isAdultSource: (rating: string | null | undefined, isNSFW: boolean) =>
    rating === 'nsfw' || (!rating && isNSFW),
}));
vi.mock('@/components/downloads/row-data', () => ({
  useDownloadRows: () => ({ completed: [] }),
  useDownloadCounts: () => new Map<string, number>(),
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@/lib/profile-preferences', () => ({
  useProfilePreference: (_name: string, _parse: unknown, fallback: unknown) => [fallback, vi.fn()],
}));
vi.mock('@/components/library/update-library-button', () => ({ UpdateLibraryButton: () => null }));
vi.mock('@/components/library/library-more-menu', () => ({ LibraryMoreMenu: () => null }));
vi.mock('@/components/library/view-toggle', () => ({ ViewToggle: () => null }));
vi.mock('@/components/library/library-grid', () => ({
  LibraryGrid: ({ manga }: { manga: Manga[] }) => (
    <ol data-testid="library-grid">
      {manga.map((m) => (
        <li key={m.id}>{m.title}</li>
      ))}
    </ol>
  ),
}));
vi.mock('@/components/manga-card', () => ({ MangaCover: () => null }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { LibraryPageClient } = await import('@/app/client');
const { actions, setServerCategories } = await import('@/lib/app-store');
const { CoverPrivacyProvider, isSourceCoverBlurred } =
  await import('@/components/discover/cover-privacy-provider');
const { Cover } = await import('@/components/cover');
const { queryClient } = await import('@/lib/query-client');

const makeTitle = (id: string, title: string, kind: ContentKind, source = 'src-1'): Manga => ({
  id,
  slug: id,
  title,
  kind,
  source,
  authors: null,
  artists: null,
  groups: null,
  chapters: 12,
  latestChapter: kind === 'anime' ? 'Episode 12' : 'Chapter 12',
  latestChapterNum: 12,
  updatedAt: '2026-01-01T00:00:00Z',
  status: 'Ongoing',
  progress: 0.25,
  currentChapter: 3,
  tags: [],
  color: '',
  accent: '',
  synopsis: '',
  rating: null,
  thumbnailUrl: null,
  inLibrary: true,
});

beforeEach(() => {
  queryClient.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  actions.resetAll();
  setServerCategories([]);
  fixture.replace.mockReset();
  fixture.push.mockReset();
  fixture.bookmarks = [];
  fixture.shelf = {};
  fixture.privacy.blurAdult = false;
  fixture.sources = [
    {
      id: 'aniyomi-nsfw',
      name: 'AdultAnime',
      lang: 'en',
      base_url: 'https://adult.example',
      isNSFW: true,
      provider: 'anime-engine',
      kind: 'anime',
    },
    {
      id: 'aniyomi-safe',
      name: 'SafeAnime',
      lang: 'en',
      base_url: 'https://safe.example',
      isNSFW: false,
      provider: 'anime-engine',
      kind: 'anime',
    },
  ];
  fixture.library = [
    makeTitle('m1', 'Berserk', 'manga', 'mangadex'),
    makeTitle('m2', 'Vagabond', 'manga', 'mangadex'),
    makeTitle('a1', 'Frieren Anime', 'anime', 'aniyomi-safe'),
  ];
});

afterEach(cleanup);

describe('Unified Library media kinds & per-kind categories', () => {
  it('shows the kind switch with counts when multiple kinds have titles, and scopes the grid', async () => {
    const user = userEvent.setup();
    render(<LibraryPageClient />);

    const mangaTab = screen.getByRole('tab', { name: /Manga/ });
    const animeTab = screen.getByRole('tab', { name: /Anime/ });
    expect(mangaTab).toHaveTextContent('2');
    expect(animeTab).toHaveTextContent('1');
    expect(mangaTab).toHaveAttribute('aria-selected', 'true');

    const grid = await screen.findByTestId('library-grid');
    expect(grid).toHaveTextContent('Berserk');
    expect(grid).toHaveTextContent('Vagabond');
    expect(grid).not.toHaveTextContent('Frieren Anime');

    await user.click(animeTab);
    expect(fixture.replace).toHaveBeenCalledWith('/?kind=anime', { scroll: false });
    expect(animeTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('library-grid')).toHaveTextContent('Frieren Anime');
    expect(screen.getByTestId('library-grid')).not.toHaveTextContent('Berserk');
    // Continue hero switches to "Continue watching" and links to /watch/[id].
    expect(await screen.findByText('Continue watching')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Resume/ })).toHaveAttribute('href', '/watch/a1');

    // Anime library shelves show Watching & Plan to Watch, never Reading / Plan to Read.
    expect(screen.getByRole('button', { name: /^Watching/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Plan to Watch/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Reading/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Plan to Read/ })).toBeNull();
    // Sort menu shows Latest Episode & Last Watched for anime.
    await user.click(screen.getByRole('button', { name: /Latest Episode/ }));
    expect(screen.getByRole('menuitemradio', { name: 'Last Watched' })).toBeInTheDocument();
  });

  it('hides the kind switch when only one kind has titles', async () => {
    fixture.library = [makeTitle('m1', 'Berserk', 'manga', 'mangadex')];
    render(<LibraryPageClient />);
    await screen.findByTestId('library-grid');
    expect(screen.queryByRole('tablist', { name: 'Media kind' })).toBeNull();
  });

  it('isolates categories per kind: an Anime category never appears under Manga', async () => {
    const user = userEvent.setup();
    setServerCategories([
      { name: 'Favorites', kind: 'manga', manga_ids: ['m1'] },
      { name: 'Favorites', kind: 'anime', manga_ids: ['a1'] },
    ]);
    render(<LibraryPageClient />);

    // Under Manga, "Favorites" filters to manga m1 only.
    await user.click(screen.getByRole('button', { name: /Favorites/ }));
    expect(screen.getByTestId('library-grid')).toHaveTextContent('Berserk');
    expect(screen.getByTestId('library-grid')).not.toHaveTextContent('Vagabond');

    // Switch to Anime and create a new category "Seasonal".
    await user.click(screen.getByRole('tab', { name: /Anime/ }));
    await user.click(screen.getByRole('button', { name: 'Add category' }));
    const input = screen.getByRole('textbox', { name: 'New category name' });
    fireEvent.change(input, { target: { value: 'Seasonal' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Seasonal' })).toBeInTheDocument();

    // Switch back to Manga: "Seasonal" must not appear under Manga.
    await user.click(screen.getByRole('tab', { name: /Manga/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Seasonal' })).toBeNull());
    expect(screen.getByRole('button', { name: /Favorites/ })).toBeInTheDocument();
  });

  it('blurs anime engine NSFW covers using SourceSummary.isNSFW when cover privacy is enabled', async () => {
    expect(
      isSourceCoverBlurred({ id: 'aniyomi-nsfw', isNSFW: true, provider: 'anime-engine' }, []),
    ).toBe(true);
    expect(
      isSourceCoverBlurred({ id: 'aniyomi-safe', isNSFW: false, provider: 'anime-engine' }, []),
    ).toBe(false);

    fixture.privacy.blurAdult = true;
    render(
      <CoverPrivacyProvider>
        <Cover src="/a.png" sourceId="aniyomi-nsfw" alt="NSFW Anime" />
        <Cover src="/b.png" sourceId="aniyomi-safe" alt="Safe Anime" />
      </CoverPrivacyProvider>,
    );
    expect(await screen.findByRole('img', { name: 'Adult cover hidden: NSFW Anime' })).toHaveClass(
      'blur-xl',
    );
    expect(await screen.findByRole('img', { name: 'Safe Anime' })).not.toHaveClass('blur-xl');
  });
});
