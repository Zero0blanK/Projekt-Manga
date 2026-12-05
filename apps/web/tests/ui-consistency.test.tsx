import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HistoryEntry } from '@projekt-manga/api-client';
import type { ContentKind, SourceSummary } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));

const fixture = vi.hoisted(() => ({
  library: [] as Manga[],
  sources: [] as SourceSummary[],
  history: [] as HistoryEntry[],
  shelf: {} as Record<string, 'reading' | 'completed' | 'plan'>,
  bookmarks: [] as string[],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  getHistory: vi.fn(async () => fixture.history),
  deleteHistory: vi.fn(async () => undefined),
  getDownloadStats: vi.fn(async () => ({
    completed: 5,
    inProgress: 0,
    failed: 0,
    totalSize: 0,
    storageLimit: 0,
  })),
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
}));
vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));
vi.mock('@/components/cover', () => ({ Cover: () => <div data-testid="cover" /> }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { setPreviousLocation, getPreviousLocation, setLastVisitedPath, getLastVisitedPath } =
  await import('@/lib/nav-history');
const { MangaDetailBackLink } = await import('@/components/manga-detail/back-link');
const { HistoryPageClient } = await import('@/app/history/client');
const { StatisticsPanel } = await import('@/components/settings/statistics-panel');
const { PlayerPanel } = await import('@/components/settings/player-panel');
const { queryClient } = await import('@/lib/query-client');
const { actions } = await import('@/lib/app-store');

const makeTitle = (id: string, title: string, kind: ContentKind, source: string): Manga => ({
  id,
  slug: id,
  title,
  kind,
  source,
  authors: null,
  artists: null,
  groups: null,
  chapters: 10,
  latestChapter: kind === 'anime' ? 'Episode 10' : 'Chapter 10',
  latestChapterNum: 10,
  updatedAt: '2026-01-01T00:00:00Z',
  status: 'Ongoing',
  progress: kind === 'anime' ? 0.5 : 0.2,
  currentChapter: 2,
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
  sessionStorage.clear();
  localStorage.clear();
  actions.resetAll();
  routerMock.push.mockReset();
  routerMock.replace.mockReset();
  routerMock.back.mockReset();
  fixture.library = [
    makeTitle('m1', 'Berserk', 'manga', 'mangadex'),
    makeTitle('a1', 'Frieren', 'anime', 'aniyomi-1'),
  ];
  fixture.sources = [
    {
      id: 'mangadex',
      name: 'MangaDex',
      lang: 'en',
      base_url: 'https://mangadex.org',
      isNSFW: false,
      provider: 'extension',
      kind: 'manga',
    },
    {
      id: 'aniyomi-1',
      name: 'AnimeOnsen',
      lang: 'en',
      base_url: 'https://animeonsen.example',
      isNSFW: false,
      provider: 'anime-engine',
      kind: 'anime',
    },
  ];
  fixture.shelf = { m1: 'reading', a1: 'reading' };
  fixture.bookmarks = ['a1'];
  fixture.history = [
    {
      id: 'h-manga',
      source: 'mangadex',
      manga_id: 'm1',
      in_library: true,
      manga_slug: 'm1',
      kind: 'manga',
      chapter_id: 'ch-1',
      source_chapter_key: 'ch-1',
      title: 'Berserk',
      chapter_number: 3,
      name: 'Chapter 3',
      is_read: false,
      last_page_read: 5,
      page_count: 20,
      pages_read: 5,
      time_read: 120_000,
      last_read: new Date().toISOString(),
      read_at: new Date().toISOString(),
    },
    {
      id: 'h-anime',
      source: 'aniyomi-1',
      manga_id: 'a1',
      in_library: true,
      manga_slug: 'a1',
      kind: 'anime',
      chapter_id: 'ep-4',
      source_chapter_key: 'ep-key-4',
      title: 'Frieren',
      chapter_number: 4,
      name: 'The Land Where Souls Rest',
      is_read: false,
      last_page_read: 0,
      page_count: 0,
      last_position_sec: 250,
      duration_sec: 1440,
      pages_read: 0,
      time_read: 250_000,
      last_read: new Date().toISOString(),
      read_at: new Date().toISOString(),
    },
  ];
});

afterEach(cleanup);

describe('MangaDetailBackLink + nav-history loop prevention', () => {
  it('never records /watch/ or /reader/ as previousLocation and pushes previous.href after returning from /watch/', async () => {
    const user = userEvent.setup();
    setPreviousLocation('/discover?kind=anime');
    setPreviousLocation('/watch/a1?key=ep-1&from=preview');
    setPreviousLocation('/reader/m1?ch=1');
    expect(getPreviousLocation()).toEqual({ href: '/discover?kind=anime', label: 'Discover' });

    // Simulates returning from /watch/a1 to preview, then clicking Back.
    setLastVisitedPath('/watch/a1');
    expect(getLastVisitedPath()).toBe('/watch/a1');

    render(<MangaDetailBackLink fallbackHref="/discover?kind=anime" fallbackLabel="Discover" />);
    await user.click(await screen.findByRole('button', { name: /Back to Discover/ }));
    expect(routerMock.push).toHaveBeenCalledWith('/discover?kind=anime');
    expect(routerMock.back).not.toHaveBeenCalled();
  });

  it('uses router.back() when lastVisitedPath is a normal list page', async () => {
    const user = userEvent.setup();
    setPreviousLocation('/discover?kind=anime');
    setLastVisitedPath('/discover');

    render(<MangaDetailBackLink fallbackHref="/discover?kind=anime" fallbackLabel="Discover" />);
    await user.click(await screen.findByRole('button', { name: /Back to Discover/ }));
    expect(routerMock.back).toHaveBeenCalledTimes(1);
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

describe('HistoryPageClient anime episodes & playback progress', () => {
  it('shows Episode N, playback time, /watch resume href, and kind tabs when multiple kinds exist', async () => {
    const user = userEvent.setup();
    render(<HistoryPageClient />);

    expect(await screen.findByText('Episode 4 · The Land Where Souls Rest')).toBeInTheDocument();
    expect(screen.getByText('4:10 / 24:00')).toBeInTheDocument();

    const resumeLinks = screen.getAllByRole('link', { name: /Resume/ });
    expect(resumeLinks.some((link) => link.getAttribute('href') === '/watch/a1?ep=ep-4')).toBe(
      true,
    );

    // Filter to Anime only using SegmentedTabs.
    await user.click(screen.getByRole('tab', { name: /Anime/ }));
    expect(screen.getByText('Frieren')).toBeInTheDocument();
    expect(screen.queryByText('Berserk')).toBeNull();
  });
});

describe('StatisticsPanel kind switching', () => {
  it('switches between Manga and Anime stats with kind-specific labels and supports downloads for Anime', async () => {
    const user = userEvent.setup();
    render(<StatisticsPanel />);

    expect(await screen.findByText('Read duration')).toBeInTheDocument();
    expect(screen.getAllByText('Chapters read').length).toBeGreaterThan(0);
    expect(screen.getByText('Plan to Read')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Your year in manga/ })).toHaveAttribute(
      'href',
      '/year?kind=manga',
    );

    await user.click(screen.getByRole('tab', { name: /Anime/ }));
    expect(screen.getByText('Watch duration')).toBeInTheDocument();
    expect(screen.getAllByText('Episodes watched').length).toBeGreaterThan(0);
    expect(screen.getByText('Watching')).toBeInTheDocument();
    expect(screen.getByText('Plan to Watch')).toBeInTheDocument();
    expect(screen.getAllByText('Downloaded').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Your year in anime/ })).toHaveAttribute(
      'href',
      '/year?kind=anime',
    );
  });
});

describe('PlayerPanel settings', () => {
  it('renders all shared watch-* player preference controls and persists toggles', async () => {
    const user = userEvent.setup();
    render(<PlayerPanel />);

    expect(screen.getByText('Autoplay episodes')).toBeInTheDocument();
    expect(screen.getByText('Autoplay next episode')).toBeInTheDocument();
    expect(screen.getByText('Automatic stream fallback')).toBeInTheDocument();
    expect(screen.getByText('Default playback speed')).toBeInTheDocument();
    expect(screen.getByText('Intro skip length')).toBeInTheDocument();
    expect(screen.getByText('Video aspect mode')).toBeInTheDocument();
    expect(screen.getByText('Subtitle size')).toBeInTheDocument();

    const autoplaySwitch = screen.getByRole('switch', { name: 'Autoplay episodes' });
    expect(autoplaySwitch).toHaveAttribute('aria-checked', 'true');
    await user.click(autoplaySwitch);
    expect(autoplaySwitch).toHaveAttribute('aria-checked', 'false');
  });
});
