import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AnimeMetadata, HistoryEntry, MangaChapterRecord } from '@projekt-manga/api-client';
import type { Chapters, ContentKind, MangaDetails, SourceSummary } from '@projekt-manga/types';
import type { Manga } from '@/lib/manga-data';

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  refresh: vi.fn(),
}));

const fixture = vi.hoisted(() => ({
  animeMetadata: null as AnimeMetadata | null,
  chapters: [] as MangaChapterRecord[],
  history: [] as HistoryEntry[],
  sources: [
    {
      id: 'aniwatch',
      name: 'AniWatch',
      lang: 'en',
      base_url: 'https://aniwatch.example',
      isNSFW: false,
      provider: 'anime-engine',
      kind: 'anime',
    },
    {
      id: 'mangadex',
      name: 'MangaDex',
      lang: 'en',
      base_url: 'https://mangadex.example',
      isNSFW: false,
      provider: 'extension',
      kind: 'manga',
    },
  ] as SourceSummary[],
  library: [] as Manga[],
}));

const getTitleMetadataMock = vi.hoisted(() =>
  vi.fn(async (_lookup: { title: string; kind: string }) => fixture.animeMetadata),
);
const getMangaChaptersMock = vi.hoisted(() => vi.fn(async () => fixture.chapters));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@projekt-manga/api-client')>()),
  getTitleMetadata: getTitleMetadataMock,
  getMangaChapters: getMangaChaptersMock,
  getAllDownloads: vi.fn(async () => []),
  getHistory: vi.fn(async () => fixture.history),
}));

vi.mock('@/lib/library-store', () => ({
  useMangaLibrary: () => ({
    manga: fixture.library,
    loading: false,
    filling: false,
    error: null,
    refresh: vi.fn(),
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

vi.mock('@/lib/manga-updates', () => ({
  useChapterListVersion: () => 0,
  useMangaUpdateCheck: () => ({ checking: false }),
  useCheckOnManualReload: () => undefined,
}));

vi.mock('@/lib/external-backup/extras', () => ({
  applyExternalChapterState: vi.fn(async () => null),
}));

vi.mock('@/components/cover', () => ({
  Cover: ({ alt }: { alt?: string }) => <div data-testid="cover">{alt}</div>,
}));

vi.mock('@/components/manga-card', () => ({
  MangaCover: ({ manga }: { manga: Manga }) => <div data-testid="manga-cover">{manga.title}</div>,
}));

vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { MangaDetailLayout } = await import('@/components/manga-detail/detail-layout');
const { ChapterList } = await import('@/components/manga-detail/chapter-list');
const { SourceChapterList } = await import('@/components/manga-detail/source-chapter-list');
const { AnimePreviewClient } = await import('@/app/anime/discover/[sourceId]/[key]/client');
const { queryClient } = await import('@/lib/query-client');
const { actions } = await import('@/lib/app-store');

const makeManga = (overrides: Partial<Manga> = {}): Manga => ({
  id: 'm-1',
  slug: 'berserk',
  title: 'Berserk',
  authors: ['Kentaro Miura'],
  artists: ['Kentaro Miura'],
  groups: null,
  source: 'mangadex',
  chapters: 2,
  latestChapter: 'Chapter 2',
  latestChapterNum: 2,
  updatedAt: '2026-01-01T00:00:00Z',
  status: 'Ongoing',
  tags: ['Action', 'Dark Fantasy'],
  color: '',
  accent: '#d97706',
  synopsis: 'A dark fantasy epic.',
  rating: 9.4,
  thumbnailUrl: 'https://example.com/cover.jpg',
  inLibrary: true,
  kind: 'manga',
  ...overrides,
});

const makeChapterRecord = (n: number): MangaChapterRecord => ({
  id: `ch-row-${n}`,
  source: 'mangadex',
  manga_slug: 'berserk',
  source_chapter_key: `ch-${n}`,
  manga_id: 'm-1',
  url: `https://mangadex.example/chapter/${n}`,
  name: `Chapter ${n}: The Journey`,
  scanlator: 'Band of Hawks',
  is_read: n === 1,
  is_bookmark: false,
  chapter_number: n,
  last_page_read: 0,
  page_count: 24,
  fetched_at: '2026-01-01T00:00:00Z',
  release_date: '2026-01-01T00:00:00Z',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
});

const makeSourceChapter = (n: number): Chapters => ({
  id: `src-ch-${n}`,
  name: `Chapter ${n}: Prelude`,
  url: `https://mangadex.example/chapter/${n}`,
  chapter_number: n,
  release_date: '2026-01-01T00:00:00Z',
  scanlator: 'Scans Group',
  page_count: 20,
});

const sampleAnimeMetadata: AnimeMetadata = {
  anilistId: 154587,
  malId: 52991,
  titleRomaji: 'Sousou no Frieren',
  titleEnglish: "Frieren: Beyond Journey's End",
  titleNative: '葬送のフリーレン',
  bannerImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/154587.jpg',
  coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/154587.jpg',
  description: 'An elf mage reflects on the meaning of time and companionship.',
  format: 'TV',
  status: 'FINISHED',
  season: 'FALL',
  seasonYear: 2023,
  episodes: 28,
  duration: 24,
  averageScore: 91,
  studios: ['Madhouse'],
  genres: ['Adventure', 'Drama', 'Fantasy'],
  nextAiringEpisode: null,
  trailer: { id: 'Iwr1aLEDpe4', site: 'youtube' },
};

beforeEach(() => {
  localStorage.clear();
  queryClient.clear();
  actions.setSetting('profile:anonymous:chapterListView', '');
  fixture.animeMetadata = null;
  fixture.chapters = [makeChapterRecord(1), makeChapterRecord(2)];
  fixture.history = [];
  fixture.library = [];
  getTitleMetadataMock.mockClear();
  getMangaChaptersMock.mockClear();
  routerMock.push.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('MangaDetailLayout hero styles', () => {
  it('renders the classic open DETAIL_GRID layout without a boxed hero card for manga', async () => {
    const { container } = render(
      <MangaDetailLayout
        manga={makeManga()}
        backHref="/"
        backLabel="library"
        actions={<button type="button">Start Reading</button>}
      >
        <div>Body</div>
      </MangaDetailLayout>,
    );

    // Classic open layout has no rounded-3xl boxed hero <section>.
    expect(container.querySelector('section.rounded-3xl')).toBeNull();
    // Classic uppercase status label + Story/Art credits render directly.
    expect(screen.getByText('Ongoing')).toBeInTheDocument();
    expect(screen.getByText('Story: Kentaro Miura')).toBeInTheDocument();
    expect(screen.getByText('Art: Kentaro Miura')).toBeInTheDocument();
    // Manga asks AniList too, as a manga.
    await waitFor(() =>
      expect(getTitleMetadataMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'manga' }),
        expect.anything(),
      ),
    );
  });

  it('fills a manga’s gaps from AniList: score, credits for an unknown author, other names', async () => {
    fixture.animeMetadata = {
      anilistId: 30002,
      titleRomaji: 'Berserk',
      titleEnglish: 'Berserk',
      titleNative: 'ベルセルク',
      averageScore: 94,
      format: 'MANGA',
      countryOfOrigin: 'JP',
      startYear: 1989,
      volumes: 42,
      studios: [],
      genres: ['Action', 'Horror'],
      staff: [{ name: 'Kentarou Miura', role: 'Story & Art' }],
    };
    render(
      <MangaDetailLayout
        manga={makeManga({ authors: ['Unknown'], artists: null, rating: null })}
        backHref="/"
        backLabel="library"
        actions={<button type="button">Start Reading</button>}
      >
        <div>Body</div>
      </MangaDetailLayout>,
    );

    expect(await screen.findByText('ベルセルク')).toBeInTheDocument();
    expect(screen.getByText('Story: Kentarou Miura')).toBeInTheDocument();
    expect(screen.getByText('Art: Kentarou Miura')).toBeInTheDocument();
    expect(screen.getByText('9.4')).toBeInTheDocument();
    expect(screen.getByText('Horror')).toBeInTheDocument();
  });

  it('switches manga to the Panels layout from Settings › Appearance, chapters beside the cover', () => {
    actions.setSetting('titlePageLayout', 'Panels');
    try {
      render(
        <MangaDetailLayout
          manga={makeManga()}
          backHref="/"
          backLabel="library"
          actions={<button type="button">Start Reading</button>}
        >
          <div>Body</div>
        </MangaDetailLayout>,
      );

      const panel = screen.getByRole('heading', { level: 1 }).closest('section')!;
      expect(panel).toContainElement(screen.getByRole('button', { name: 'Start Reading' }));
      // The stat tiles sit under the cover, and the body runs in the column beside it.
      expect(screen.getByText('Rating')).toBeInTheDocument();
      expect(screen.getByText('Updated')).toBeInTheDocument();
      expect(panel.parentElement).toContainElement(screen.getByText('Body'));
    } finally {
      actions.setSetting('titlePageLayout', 'Classic');
    }
  });

  it('uses Panels for anime too, filling the score, studio and synopsis from AniList', async () => {
    fixture.animeMetadata = sampleAnimeMetadata;
    actions.setSetting('titlePageLayout', 'Panels');
    try {
      render(
        <MangaDetailLayout
          manga={makeManga({
            id: 'a-1',
            slug: 'frieren',
            title: 'Sousou no Frieren',
            kind: 'anime',
            source: 'aniwatch',
            authors: null,
            synopsis: '',
            rating: null,
            tags: [],
          })}
          backHref="/anime"
          backLabel="anime"
          actions={<button type="button">Start Watching</button>}
        >
          <div>Episodes</div>
        </MangaDetailLayout>,
      );

      const panel = screen.getByRole('heading', { level: 1 }).closest('section')!;
      expect(panel).toContainElement(screen.getByRole('button', { name: 'Start Watching' }));
      expect(screen.queryByText(/^Story:/)).not.toBeInTheDocument();
      // Studios sit with the other facts in the side panel's Details card.
      expect((await screen.findAllByText('Madhouse')).length).toBeGreaterThan(0);
      // The same AniList strip the cinematic header shows.
      expect(
        screen.getByText("Frieren: Beyond Journey's End · 葬送のフリーレン"),
      ).toBeInTheDocument();
      expect(screen.getByText('Fall 2023')).toBeInTheDocument();
      expect(screen.getByText('24 min')).toBeInTheDocument();
      expect(screen.getByText('Fantasy')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Trailer/ })).toHaveAttribute(
        'href',
        'https://www.youtube.com/watch?v=Iwr1aLEDpe4',
      );
      expect(screen.getAllByText('9.1').length).toBeGreaterThan(0);
    } finally {
      actions.setSetting('titlePageLayout', 'Classic');
    }
  });

  it('renders the cinematic AnimeHero with enriched AniList metadata for anime titles', async () => {
    fixture.animeMetadata = sampleAnimeMetadata;

    const { container } = render(
      <MangaDetailLayout
        manga={makeManga({
          id: 'a-1',
          slug: 'frieren',
          title: 'Sousou no Frieren',
          kind: 'anime',
          source: 'aniwatch',
          authors: null,
          synopsis: '',
          tags: [],
        })}
        backHref="/anime"
        backLabel="anime"
        actions={<button type="button">Start Watching</button>}
      >
        <div>Episodes</div>
      </MangaDetailLayout>,
    );

    const hero = container.querySelector('section');
    expect(hero).not.toBeNull();
    expect(hero?.className).not.toContain('bg-card');
    expect(hero?.className).not.toContain('rounded-3xl');
    // Full-bleed backdrop spans the top outside the hero section (not cut off inside a card).
    const backdrop = screen.getByTestId('anime-top-backdrop');
    expect(backdrop.className).toContain('inset-x-0');
    expect(hero).not.toContainElement(backdrop);
    await waitFor(() => {
      expect(screen.getByText('9.1')).toBeInTheDocument();
    });
    expect(screen.getByText('TV')).toBeInTheDocument();
    expect(screen.getByText('Fall 2023')).toBeInTheDocument();
    expect(screen.getByText('24m')).toBeInTheDocument();
    expect(screen.getByText(/Madhouse/)).toBeInTheDocument();
    expect(
      screen.getByText('An elf mage reflects on the meaning of time and companionship.'),
    ).toBeInTheDocument();
    const trailer = screen.getByRole('link', { name: /Trailer/i });
    expect(trailer).toHaveAttribute('href', 'https://www.youtube.com/watch?v=Iwr1aLEDpe4');
  });
});

describe('ChapterList and SourceChapterList grid toggle', () => {
  it('toggles ChapterList between List and Grid card views, persists preference, and reuses query cache', async () => {
    const user = userEvent.setup();
    const manga = makeManga();

    const firstRender = render(<ChapterList manga={manga} />);

    // The row shows the name once, with the number beside it, not "Chapter 2: …" twice.
    await waitFor(() => {
      expect(screen.getAllByText('The Journey').length).toBeGreaterThan(0);
    });
    expect(getMangaChaptersMock).toHaveBeenCalledTimes(1);

    const toggle = screen.getByRole('button', { name: 'List view. Switch to grid view' });
    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('Grid view. Switch to list view');
    const gridList = screen.getByRole('list', { name: 'Chapters' });
    expect(gridList.className).toContain('grid');
    expect(gridList.className).toContain('lg:grid-cols-3');

    // Remounting preserves the persisted Grid view AND renders from TanStack Query cache.
    firstRender.unmount();
    render(<ChapterList manga={manga} />);
    expect(
      screen.getByRole('button', { name: 'Grid view. Switch to list view' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('The Journey').length).toBeGreaterThan(0);
    expect(getMangaChaptersMock).toHaveBeenCalledTimes(1);
  });

  it('toggles SourceChapterList between List and Grid views', async () => {
    const user = userEvent.setup();
    render(
      <SourceChapterList
        chapters={[makeSourceChapter(1), makeSourceChapter(2)]}
        mangaSlug="berserk"
        sourceMangaId="berserk"
        sourceId="mangadex"
        mangaTitle="Berserk"
        readChapterIds={new Set(['src-ch-1'])}
        chapterProgress={new Map()}
        readerHref={(n) => `/discover/preview/mangadex/berserk/read?ch=${n}`}
        onDownload={vi.fn(async () => undefined)}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'List view. Switch to grid view' });
    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('Grid view. Switch to list view');

    const list = screen.getByRole('list', { name: 'Chapters' });
    expect(list.className).toContain('grid');
    expect(screen.getAllByText('Prelude').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Bookmark chapter 2' })).toBeInTheDocument();
  });
});

describe('AnimePreviewClient modernized preview', () => {
  it('reuses MangaDetailLayout (full-bleed backdrop + AnimeHero) and SourceChapterList with full manga parity', async () => {
    const user = userEvent.setup();
    fixture.animeMetadata = sampleAnimeMetadata;
    fixture.history = [
      {
        id: 'hist-1',
        source: 'aniwatch',
        manga_slug: 'frieren',
        source_chapter_key: 'ep-2',
        chapter_number: 2,
        pages_read: 0,
        time_read: 300,
        last_read: '2026-01-02T00:00:00Z',
        read_at: '2026-01-02T00:00:00Z',
        is_read: false,
        last_page_read: 0,
        last_position_sec: 325,
        duration_sec: 1440,
        page_count: 0,
      },
      {
        id: 'hist-0',
        source: 'aniwatch',
        manga_slug: 'frieren',
        source_chapter_key: 'ep-1',
        chapter_number: 1,
        pages_read: 0,
        time_read: 1440,
        last_read: '2026-01-01T00:00:00Z',
        read_at: '2026-01-01T00:00:00Z',
        is_read: true,
        last_page_read: 0,
        last_position_sec: 1440,
        duration_sec: 1440,
        page_count: 0,
      },
    ];

    const details: MangaDetails = {
      id: 'frieren',
      slug: 'frieren',
      title: 'Sousou no Frieren',
      author: '',
      status: 'COMPLETED',
      description: '',
      genres: [],
      thumbnail_url: 'https://aniwatch.example/frieren.jpg',
      chapters: Array.from({ length: 12 }, (_, i) => ({
        id: `ep-${i + 1}`,
        name: `Episode ${i + 1}`,
        url: `https://aniwatch.example/watch/ep-${i + 1}`,
        chapter_number: i + 1,
        release_date: '2024-01-01T00:00:00Z',
      })),
    };

    const { container } = render(<AnimePreviewClient sourceId="aniwatch" details={details} />);

    // Full-bleed top backdrop sits outside the hero section so it spans edge-to-edge.
    const backdrop = screen.getByTestId('anime-top-backdrop');
    expect(backdrop.className).toContain('inset-x-0');
    expect(container.querySelector('section')).not.toContainElement(backdrop);

    // Enriched AniList metadata appears in AnimeHero.
    await waitFor(() => {
      expect(screen.getByText('9.1')).toBeInTheDocument();
    });
    expect(screen.getByText('TV')).toBeInTheDocument();
    expect(screen.getByText('Fall 2023')).toBeInTheDocument();
    expect(screen.getByText(/Madhouse/)).toBeInTheDocument();
    expect(
      screen.getByText('An elf mage reflects on the meaning of time and companionship.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Trailer/i })).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=Iwr1aLEDpe4',
    );

    // Smart primary CTA resumes episode 2 at 5:25 from history.
    expect(screen.getByRole('button', { name: /Resume Ep\. 2 · 5:25/i })).toBeInTheDocument();

    // Shared SourceChapterList toolbar: search, Watched/Unwatched/Downloaded/Bookmarked filters, sort, and view toggle.
    expect(screen.getByRole('button', { name: 'Find an episode' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unwatched' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Watched' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bookmarked' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bookmark episode 1' })).toBeInTheDocument();

    // Filtering by Watched narrows to episode 1.
    await user.click(screen.getByRole('button', { name: 'Watched' }));
    expect(screen.getByText('1 of 12')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'All' }));

    // Toggling List <-> Grid view works identically to manga chapters.
    const toggle = screen.getByRole('button', { name: 'List view. Switch to grid view' });
    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('Grid view. Switch to list view');
    expect(screen.getByRole('list', { name: 'Episodes' }).className).toContain('grid');
    expect(screen.getByText('5:25')).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('List view. Switch to grid view');
  });
});
