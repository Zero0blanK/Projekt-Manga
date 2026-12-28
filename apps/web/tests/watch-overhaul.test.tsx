import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AnimeEngineStatus, MangaChapterRecord } from '@projekt-manga/api-client';
import type { EpisodeStreams } from '@projekt-manga/types';
import { WatchPageClient } from '@/app/watch/[id]/client';
import { WatchServerRow } from '@/components/player/watch-server-row';
import {
  applySubtitleDelayToCues,
  aspectModeClass,
  aspectModeLabel,
  availableAudioTracks,
  buildHlsQualityLevels,
  buildWatchHref,
  chunkEpisodes,
  clampSubtitleDelay,
  detectStreamAudioTrack,
  filterStreamsByAudioTrack,
  findChunkIndexForEpisode,
  findEpisodeByNumber,
  formatPlaybackRate,
  formatSubtitleDelay,
  formatTimecode,
  isEditableTarget,
  labelStreams,
  mergeEpisodeStreams,
  nextAspectMode,
  parseAspectMode,
  parseAutoFallback,
  parsePlaybackRate,
  parseSkipIntroSec,
  parseSubtitleSize,
  pickNextFallbackStreamIndex,
  resolveTitleHref,
  shouldPrefetchNextEpisode,
  stepPlaybackRate,
} from '@/components/player/watch-helpers';
import { actions } from '@/lib/app-store';
import type { Manga } from '@/lib/manga-data';
import { markNavigatedInApp } from '@/lib/nav-history';
import { queryClient, queryKeys } from '@/lib/query-client';

const routerMock = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
}));
const searchParamsState = vi.hoisted(() => ({ current: new URLSearchParams() }));
const apiMocks = vi.hoisted(() => ({
  getMangaChapters: vi.fn(),
  getEpisodeStreams: vi.fn(),
  getAnimeEngine: vi.fn(),
  getTitleMetadata: vi.fn(),
  saveEpisodePosition: vi.fn().mockResolvedValue({ count: 1 }),
  addHistory: vi.fn().mockResolvedValue(undefined),
}));
const libraryMocks = vi.hoisted(() => ({
  setTitleInLibrary: vi.fn().mockResolvedValue(undefined),
}));
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => searchParamsState.current,
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    replace: _replace,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    replace?: boolean;
  } & Record<string, unknown>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@projekt-manga/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@projekt-manga/api-client')>();
  return {
    ...actual,
    getMangaChapters: apiMocks.getMangaChapters,
    getEpisodeStreams: apiMocks.getEpisodeStreams,
    getAnimeEngine: apiMocks.getAnimeEngine,
    getTitleMetadata: apiMocks.getTitleMetadata,
    saveEpisodePosition: apiMocks.saveEpisodePosition,
    addHistory: apiMocks.addHistory,
  };
});

vi.mock('@/lib/library-store', () => ({
  setTitleInLibrary: libraryMocks.setTitleInLibrary,
}));

vi.mock('@/lib/session-resource', () => ({
  useCurrentUser: () => ({ user: null, loading: false }),
}));

vi.mock('@/hooks/use-toast', () => ({
  toast: toastMock,
}));

vi.mock('@/components/discover/cover-privacy-provider', () => ({
  useCoverBlur: () => false,
}));

vi.mock('@/lib/use-wake-lock', () => ({
  useWakeLock: () => {},
}));

function makeManga(overrides: Partial<Manga> = {}): Manga {
  return {
    id: 'anime-1',
    slug: 'sample-anime',
    title: 'Sample Anime',
    authors: ['Studio Test'],
    artists: null,
    groups: null,
    source: 'aniyomi-test',
    chapters: 12,
    latestChapter: 'Episode 12',
    latestChapterNum: 12,
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: 'Ongoing',
    tags: ['Action', 'Sci-Fi'],
    color: 'linear-gradient(160deg, #111, #222)',
    accent: '#4f46e5',
    synopsis:
      'A long synopsis describing the journey of a wandering crew across distant star systems, uncovering ancient ruins, forging unlikely alliances, and racing against rival factions to protect a fragile homeworld.',
    rating: null,
    thumbnailUrl: 'https://img.example/poster.jpg',
    inLibrary: false,
    kind: 'anime',
    ...overrides,
  };
}

function makeEpisodes(count: number): MangaChapterRecord[] {
  return Array.from({ length: count }, (_, idx) => {
    const number = idx + 1;
    return {
      id: `ep-${number}`,
      manga_id: 'anime-1',
      source_chapter_key: `key-${number}`,
      chapter_number: number,
      name: `Episode ${number} Title`,
      is_read: number === 1,
      last_page_read: 0,
      last_position_sec: number === 2 ? 120 : 0,
      duration_sec: 1440,
      release_date: '2026-12-01T00:00:00.000Z',
    } as MangaChapterRecord;
  });
}

const PLAIN_STREAMS: EpisodeStreams = {
  streams: [
    { url: 'https://cdn-a.example/video-1080.mp4', type: 'mp4', quality: '1080p' },
    { url: 'https://cdn-b.example/video-1080.mp4', type: 'mp4', quality: '1080p' },
    { url: 'https://cdn-a.example/video-720.mp4', type: 'mp4', quality: '720p' },
  ],
  subtitles: [
    { url: 'https://subs.example/en.vtt', lang: 'English', format: 'vtt' },
    { url: 'https://subs.example/ja.vtt', lang: 'Japanese', format: 'vtt' },
  ],
};

const SUB_DUB_STREAMS: EpisodeStreams = {
  streams: [
    { url: 'https://cdn-a.example/sub-1080.mp4', type: 'mp4', quality: '1080p Sub' },
    { url: 'https://cdn-b.example/sub-720.mp4', type: 'mp4', quality: '720p Sub' },
    { url: 'https://cdn-c.example/dub-1080.mp4', type: 'mp4', quality: '1080p Dub' },
  ],
  subtitles: [{ url: 'https://subs.example/en.vtt', lang: 'English', format: 'vtt' }],
};

const ENGINE_STATUS: AnimeEngineStatus = {
  state: 'running',
  supported: true,
  external: false,
  version: '1.2.3',
  download: null,
  error: null,
  lastLines: ['Engine ready on :4568', 'Fetched streams for key-2'],
  diskBytes: 1024,
  startWithServer: true,
  repository: 'https://example.com/engine',
  licenses: [],
};

beforeEach(() => {
  actions.resetAll();
  queryClient.clear();
  queryClient.setQueryData(queryKeys.session, null);
  sessionStorage.clear();
  routerMock.replace.mockReset();
  routerMock.push.mockReset();
  routerMock.refresh.mockReset();
  routerMock.back.mockReset();
  searchParamsState.current = new URLSearchParams();
  apiMocks.getMangaChapters.mockReset();
  apiMocks.getEpisodeStreams.mockReset();
  apiMocks.getAnimeEngine.mockReset();
  apiMocks.getTitleMetadata.mockReset().mockResolvedValue(null);
  libraryMocks.setTitleInLibrary.mockReset().mockResolvedValue(undefined);
  toastMock.mockReset();

  // Stub HTMLMediaElement methods jsdom doesn't implement.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
  actions.resetAll();
  queryClient.clear();
});

describe('watch-helpers pure functions', () => {
  it('chunks episodes into pages of 50 and locates the playing episode chunk', () => {
    const eps = makeEpisodes(120);
    const chunks = chunkEpisodes(eps);
    expect(chunks.map((c) => c.label)).toEqual(['01–50', '51–100', '101–120']);
    expect(chunks[0]?.episodes).toHaveLength(50);
    expect(chunks[2]?.episodes).toHaveLength(20);
    expect(findChunkIndexForEpisode(chunks, 'ep-75')).toBe(1);
    expect(findChunkIndexForEpisode(chunks, 'ep-115')).toBe(2);
    expect(findChunkIndexForEpisode(chunks, 'missing')).toBe(0);
  });

  it('finds episodes by typed number with optional prefixes', () => {
    const eps = makeEpisodes(25);
    expect(findEpisodeByNumber(eps, '12')?.id).toBe('ep-12');
    expect(findEpisodeByNumber(eps, 'ep 5')?.id).toBe('ep-5');
    expect(findEpisodeByNumber(eps, '#20')?.id).toBe('ep-20');
    expect(findEpisodeByNumber(eps, '999')).toBeUndefined();
    expect(findEpisodeByNumber(eps, 'abc')).toBeUndefined();
  });

  it('detects sub/dub tracks only when present in quality labels and filters streams', () => {
    expect(detectStreamAudioTrack('1080p Sub')).toBe('sub');
    expect(detectStreamAudioTrack('720p (DUB)')).toBe('dub');
    expect(detectStreamAudioTrack('1080p')).toBeNull();
    expect(detectStreamAudioTrack('Subtitles included')).toBeNull();

    expect(availableAudioTracks(PLAIN_STREAMS.streams)).toEqual([]);
    expect(availableAudioTracks(SUB_DUB_STREAMS.streams)).toEqual(['sub', 'dub']);

    expect(filterStreamsByAudioTrack(SUB_DUB_STREAMS.streams, 'dub').map((e) => e.index)).toEqual([
      2,
    ]);
    expect(filterStreamsByAudioTrack(SUB_DUB_STREAMS.streams, 'sub').map((e) => e.index)).toEqual([
      0, 1,
    ]);
  });

  it('deduplicates stream labels by appending public upstream hosts and hides loopback proxy addresses', () => {
    const labeled = labelStreams(PLAIN_STREAMS.streams);
    expect(labeled.map((item) => item.label)).toEqual([
      '1080p (cdn-a.example)',
      '1080p (cdn-b.example)',
      '720p',
    ]);

    const loopbackLabeled = labelStreams([
      { url: 'http://127.0.0.1:4200/api/source/media-proxy?id=1', type: 'hls', quality: 'HD-1' },
      { url: 'http://127.0.0.1:4200/api/source/media-proxy?id=2', type: 'hls', quality: 'HD-1' },
    ]);
    expect(loopbackLabeled.map((item) => item.label)).toEqual(['HD-1 #1', 'HD-1 #2']);

    const ticket = (target: string) =>
      `http://127.0.0.1:4200/api/source/media-proxy?t=${btoa(JSON.stringify({ url: target }))}.sig`;
    const proxiedDistinct = labelStreams([
      { url: ticket('https://mirror-a.example/v.m3u8'), type: 'hls', quality: 'Auto' },
      { url: ticket('https://mirror-b.example/v.m3u8'), type: 'hls', quality: 'Auto' },
    ]);
    expect(proxiedDistinct.map((item) => item.label)).toEqual([
      'Auto (mirror-a.example)',
      'Auto (mirror-b.example)',
    ]);
  });

  it('identifies editable elements for keyboard shortcut suppression', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const button = document.createElement('button');

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(button)).toBe(false);
  });
});

describe('WatchPageClient §6 overhaul', () => {
  it('renders range picker for >50 episodes defaulting to the playing chunk and supports episode jump', async () => {
    const eps = makeEpisodes(120);
    searchParamsState.current = new URLSearchParams('ep=ep-75');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    render(<WatchPageClient manga={makeManga({ chapters: 120 })} />);

    const rangeTrigger = await screen.findByRole('button', { name: /Episode range: 51–100/i });
    expect(rangeTrigger).toBeInTheDocument();
    expect(screen.getByRole('link', { current: true })).toHaveAttribute(
      'href',
      '/watch/anime-1?ep=ep-75',
    );
    expect(screen.queryByRole('link', { name: /Episode 1 Title/i })).not.toBeInTheDocument();

    const jumpInput = screen.getByLabelText(/Jump to episode number/i);
    fireEvent.change(jumpInput, { target: { value: '105' } });
    fireEvent.submit(jumpInput.closest('form')!);
    expect(routerMock.replace).toHaveBeenCalledWith('/watch/anime-1?ep=ep-105');

    fireEvent.change(jumpInput, { target: { value: '999' } });
    fireEvent.submit(jumpInput.closest('form')!);
    expect(screen.getByRole('status')).toHaveTextContent(/not found/i);
  });

  it('persists episode rail view toggle across remounts (list / compact / grid)', async () => {
    const eps = makeEpisodes(10);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { unmount } = render(<WatchPageClient manga={makeManga()} />);
    await screen.findByRole('link', { current: true });

    // Range picker stays hidden when <= 50 episodes.
    expect(screen.queryByRole('button', { name: /Episode range/i })).not.toBeInTheDocument();

    // One button cycles List → Compact → Grid, naming the view in use and the next one.
    const viewBtn = screen.getByRole('button', { name: /^Episode view: List view/ });
    fireEvent.click(viewBtn);
    expect(viewBtn).toHaveAccessibleName('Episode view: Compact view. Switch to Grid view');

    unmount();

    render(<WatchPageClient manga={makeManga()} />);
    await screen.findByRole('link', { current: true });
    const remounted = screen.getByRole('button', { name: /^Episode view: Compact view/ });

    fireEvent.click(remounted);
    expect(remounted).toHaveAccessibleName('Episode view: Grid view. Switch to List view');
    expect(screen.getByText('EP 2')).toBeInTheDocument();
  });

  it('controls Up next countdown with the Auto next toggle', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    // Auto next starts ON -> ended triggers Up next countdown.
    fireEvent.ended(video);
    expect(screen.getByText(/Up next in 5s/i)).toBeInTheDocument();

    // Turning Auto next OFF cancels the active countdown and prevents future ones.
    fireEvent.click(screen.getByRole('button', { name: /Auto next/i }));
    expect(screen.queryByText(/Up next in/i)).not.toBeInTheDocument();

    fireEvent.ended(video);
    expect(screen.queryByText(/Up next in/i)).not.toBeInTheDocument();
  });

  it('toggles Dim lights and exits on Escape or backdrop click', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    render(<WatchPageClient manga={makeManga()} />);
    await screen.findByRole('link', { current: true });

    const dimBtn = screen.getByRole('button', { name: /Dim lights/i });
    fireEvent.click(dimBtn);
    expect(dimBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Exit dim lights/i })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: /Exit dim lights/i })).not.toBeInTheDocument();
    expect(dimBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.keyDown(window, { key: 'd' });
    const backdrop = screen.getByRole('button', { name: /Exit dim lights/i });
    fireEvent.click(backdrop);
    expect(screen.queryByRole('button', { name: /Exit dim lights/i })).not.toBeInTheDocument();
  });

  it('theater mode moves the episodes under a full-width player, from the button or T', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    render(<WatchPageClient manga={makeManga()} />);
    await screen.findByRole('link', { current: true });

    const rail = screen.getByRole('navigation', { name: 'Episodes' });
    // Panels: the rail shares a column with the AniList panels and scrolls with the page.
    const grid = rail.parentElement!.parentElement!;
    const theaterBtn = screen.getByRole('button', { name: /Theater/i });
    expect(grid.className).toContain('lg:grid-cols-');
    expect(rail.className).not.toContain('lg:sticky');
    expect(rail.className).toContain('lg:max-h-[38rem]');

    fireEvent.click(theaterBtn);
    expect(theaterBtn).toHaveAttribute('aria-pressed', 'true');
    expect(grid.className).not.toContain('lg:grid-cols-');
    expect(rail.className).toContain('max-h-[32rem]');

    fireEvent.keyDown(window, { key: 't' });
    expect(theaterBtn).toHaveAttribute('aria-pressed', 'false');
    expect(grid.className).toContain('lg:grid-cols-');
  });

  it('handles keyboard shortcuts and ignores them inside inputs and textareas', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container } = render(
      <div>
        <WatchPageClient manga={makeManga()} />
        <textarea aria-label="Scratch notes" />
      </div>,
    );
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    video.requestFullscreen = requestFullscreen;
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    video.currentTime = 50;

    // L seeks +10s, J seeks -10s
    fireEvent.keyDown(window, { key: 'l' });
    expect(video.currentTime).toBe(60);
    fireEvent.keyDown(window, { key: 'j' });
    expect(video.currentTime).toBe(50);

    // M toggles mute
    expect(video.muted).toBe(false);
    fireEvent.keyDown(window, { key: 'm' });
    expect(video.muted).toBe(true);

    // F toggles fullscreen
    fireEvent.keyDown(window, { key: 'f' });
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    // K / Space toggle play/pause
    const playSpy = vi.mocked(HTMLMediaElement.prototype.play);
    playSpy.mockClear();
    fireEvent.keyDown(window, { key: 'k' });
    expect(playSpy).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: ' ' });
    expect(playSpy).toHaveBeenCalledTimes(2);

    // N / P navigate episodes
    fireEvent.keyDown(window, { key: 'n' });
    expect(routerMock.replace).toHaveBeenCalledWith('/watch/anime-1?ep=ep-3');
    fireEvent.keyDown(window, { key: 'p' });
    expect(routerMock.replace).toHaveBeenCalledWith('/watch/anime-1?ep=ep-1');

    // ? toggles shortcuts popover
    fireEvent.keyDown(window, { key: '?' });
    expect(await screen.findByText(/Seek forward 10 seconds/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: '?' });

    // Ignored inside <input> and <textarea>
    routerMock.replace.mockClear();
    const jumpInput = screen.getByLabelText(/Jump to episode number/i);
    fireEvent.keyDown(jumpInput, { key: 'l' });
    fireEvent.keyDown(jumpInput, { key: 'n' });
    fireEvent.keyDown(jumpInput, { key: 'd' });
    expect(video.currentTime).toBe(50);
    expect(routerMock.replace).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Exit dim lights/i })).not.toBeInTheDocument();

    const textarea = screen.getByLabelText('Scratch notes');
    fireEvent.keyDown(textarea, { key: 'j' });
    fireEvent.keyDown(textarea, { key: 'm' });
    expect(video.currentTime).toBe(50);
    expect(video.muted).toBe(true);

    // Ignored when Ctrl/Meta/Alt held
    fireEvent.keyDown(window, { key: 'l', ctrlKey: true });
    expect(video.currentTime).toBe(50);
  });

  it('preserves playback time when switching servers and hides Sub/Dub when labels lack sub/dub', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    // No Sub/Dub picker because quality labels have neither sub nor dub.
    expect(screen.queryByRole('group', { name: 'Audio track' })).not.toBeInTheDocument();

    const server1 = screen.getByRole('button', { name: '1080p (cdn-a.example)' });
    const server2 = screen.getByRole('button', { name: '1080p (cdn-b.example)' });
    expect(server1).toHaveAttribute('aria-pressed', 'true');

    // Advance playback to 245s, switch to server 2, and confirm position is restored on loadedmetadata.
    video.currentTime = 245;
    fireEvent.click(server2);
    expect(server2).toHaveAttribute('aria-pressed', 'true');
    expect(video.src).toContain('cdn-b.example/video-1080.mp4');

    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(245);
  });

  it('shows Sub/Dub picker when stream labels contain sub/dub and switches track keeping time', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(SUB_DUB_STREAMS);

    const { container } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(screen.getByRole('group', { name: 'Audio track' })).toBeInTheDocument();
    const subBtn = screen.getByRole('button', { name: 'Sub' });
    const dubBtn = screen.getByRole('button', { name: 'Dub' });
    expect(subBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '1080p Sub' })).toBeInTheDocument();

    video.currentTime = 310;
    fireEvent.click(dubBtn);
    expect(dubBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '1080p Dub' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(video.src).toContain('cdn-c.example/dub-1080.mp4');

    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(310);
  });

  it('renders info block, toggles library membership, and shows Report problem diagnostics', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);
    apiMocks.getAnimeEngine.mockResolvedValue(ENGINE_STATUS);

    render(<WatchPageClient manga={makeManga()} />);
    await screen.findByRole('link', { current: true });

    // Info block
    const details = screen.getByRole('article', { name: 'Series details' });
    expect(details).toHaveTextContent('Sample Anime');
    expect(details).toHaveTextContent('Airing');
    expect(details).toHaveTextContent('Action');
    expect(details).toHaveTextContent('Sci-Fi');

    const showMoreBtn = screen.getByRole('button', { name: /Show more/i });
    fireEvent.click(showMoreBtn);
    expect(screen.getByRole('button', { name: /Show less/i })).toBeInTheDocument();

    // Add to library toggle
    const libraryBtn = screen.getByRole('button', { name: /Add to library/i });
    await act(async () => {
      fireEvent.click(libraryBtn);
    });
    expect(libraryMocks.setTitleInLibrary).toHaveBeenCalledWith('anime-1', true);
    expect(screen.getByRole('button', { name: /In library/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Report problem dialog fetches anime engine status
    fireEvent.click(screen.getByRole('button', { name: /Report problem/i }));
    expect(await screen.findByText(/Playback diagnostics/i)).toBeInTheDocument();
    expect(await screen.findByText(/Engine ready on :4568/i)).toBeInTheDocument();
  });
});

describe('Aniyomi player helpers', () => {
  it('parses shared player preferences with safe defaults', () => {
    expect(parseAutoFallback(false)).toBe(false);
    expect(parseAutoFallback('invalid')).toBe(true);

    expect(parsePlaybackRate(1.5)).toBe(1.5);
    expect(parsePlaybackRate(1.2)).toBe(1.25);
    expect(parsePlaybackRate(99)).toBe(1);
    expect(parsePlaybackRate('fast')).toBe(1);
    expect(stepPlaybackRate(1, 1)).toBe(1.25);
    expect(stepPlaybackRate(1, -1)).toBe(0.75);
    expect(stepPlaybackRate(2, 1)).toBe(2);
    expect(stepPlaybackRate(0.25, -1)).toBe(0.25);
    expect(formatPlaybackRate(1.25)).toBe('1.25x');

    expect(parseAspectMode('cover')).toBe('cover');
    expect(parseAspectMode('fill')).toBe('fill');
    expect(parseAspectMode('bogus')).toBe('contain');
    expect(nextAspectMode('contain')).toBe('cover');
    expect(nextAspectMode('cover')).toBe('fill');
    expect(nextAspectMode('fill')).toBe('contain');
    expect(aspectModeLabel('contain')).toBe('Fit');
    expect(aspectModeLabel('cover')).toBe('Fill');
    expect(aspectModeLabel('fill')).toBe('Stretch');
    expect(aspectModeClass('cover')).toBe('object-cover');

    expect(parseSkipIntroSec(90)).toBe(90);
    expect(parseSkipIntroSec(2)).toBe(85);
    expect(parseSkipIntroSec(500)).toBe(85);
    expect(parseSkipIntroSec(null)).toBe(85);

    expect(parseSubtitleSize('large')).toBe('large');
    expect(parseSubtitleSize('huge')).toBe('medium');
  });

  it('resolves anime preview vs library hrefs and preserves from=preview in watch URLs', () => {
    expect(
      resolveTitleHref({ id: 'a1', source: 'aniyomi-test', slug: 'my-anime', inLibrary: false }),
    ).toBe('/anime/discover/aniyomi-test/my-anime');
    expect(
      resolveTitleHref({ id: 'a1', source: 'aniyomi-test', slug: 'my-anime', inLibrary: true }),
    ).toBe('/anime/a1');

    expect(buildWatchHref('a1', 'ep-2', 'preview')).toBe('/watch/a1?ep=ep-2&from=preview');
    expect(buildWatchHref('a1', undefined, 'preview')).toBe('/watch/a1?from=preview');
    expect(buildWatchHref('a1', 'ep-2', null)).toBe('/watch/a1?ep=ep-2');
  });

  it('clamps subtitle delay and shifts cue timings relative to original timestamps without drift', () => {
    expect(clampSubtitleDelay(0.3)).toBe(0.25);
    expect(clampSubtitleDelay(-9)).toBe(-5);
    expect(clampSubtitleDelay(9)).toBe(5);
    expect(formatSubtitleDelay(0)).toBe('0s');
    expect(formatSubtitleDelay(0.75)).toBe('+0.75s');
    expect(formatSubtitleDelay(-1.5)).toBe('-1.5s');

    const cues = [
      { startTime: 10, endTime: 13 },
      { startTime: 0.5, endTime: 2.0 },
    ];
    const originals = new WeakMap<object, { startTime: number; endTime: number }>();

    applySubtitleDelayToCues(cues, originals, 1.25);
    expect(cues[0]).toEqual({ startTime: 11.25, endTime: 14.25 });
    expect(cues[1]).toEqual({ startTime: 1.75, endTime: 3.25 });

    // Changing delay again computes from original times, not shifted times.
    applySubtitleDelayToCues(cues, originals, -1);
    expect(cues[0]).toEqual({ startTime: 9, endTime: 12 });
    expect(cues[1]!.startTime).toBe(0);
    expect(cues[1]!.endTime).toBe(1);

    // Resetting to 0 restores original timings cleanly.
    applySubtitleDelayToCues(cues, originals, 0);
    expect(cues[0]).toEqual({ startTime: 10, endTime: 13 });
    expect(cues[1]).toEqual({ startTime: 0.5, endTime: 2.0 });
  });

  it('picks next untried fallback stream preferring same Sub/Dub track and stops when exhausted', () => {
    const tried = new Set<number>([0]);
    expect(pickNextFallbackStreamIndex(SUB_DUB_STREAMS.streams, tried, 'sub')).toBe(1);
    tried.add(1);
    // Falls back to remaining untried mirror once same-track mirrors are exhausted.
    expect(pickNextFallbackStreamIndex(SUB_DUB_STREAMS.streams, tried, 'sub')).toBe(2);
    tried.add(2);
    expect(pickNextFallbackStreamIndex(SUB_DUB_STREAMS.streams, tried, 'sub')).toBeNull();
  });

  it('determines next-episode prefetch window, formats timecodes, and normalizes HLS quality levels', () => {
    expect(shouldPrefetchNextEpisode(500, 1440)).toBe(false);
    expect(shouldPrefetchNextEpisode(1080, 1440)).toBe(true); // 75%
    expect(shouldPrefetchNextEpisode(1350, 1440)).toBe(true); // 90s remaining
    expect(shouldPrefetchNextEpisode(100, undefined)).toBe(false);

    expect(formatTimecode(65)).toBe('1:05');
    expect(formatTimecode(3661)).toBe('1:01:01');
    expect(formatTimecode(-5)).toBe('0:00');

    const levels = buildHlsQualityLevels([
      { height: 720, width: 1280, bitrate: 2_500_000 },
      { height: 1080, width: 1920, bitrate: 5_000_000 },
      { height: 1080, width: 1920, bitrate: 3_200_000 },
    ]);
    expect(levels.map((l) => l.label)).toEqual(['1080p (5.0 Mbps)', '1080p (3.2 Mbps)', '720p']);
    expect(levels[0]?.index).toBe(1);
  });
});

describe('WatchPageClient navigation & Aniyomi player overhaul', () => {
  it('links Back and title to anime preview when not in library and uses router.back() for from=preview or in-app history', async () => {
    const eps = makeEpisodes(5);
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    // 1. Direct entry (no from=preview, no in-app history) with inLibrary=false -> links to anime preview, NEVER /manga/[id].
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    const { unmount } = render(<WatchPageClient manga={makeManga({ inLibrary: false })} />);
    await screen.findByRole('link', { current: true });

    const backLink = screen.getByRole('link', { name: 'Back to Sample Anime' });
    expect(backLink).toHaveAttribute('href', '/anime/discover/aniyomi-test/sample-anime');
    const titleLinks = screen.getAllByRole('link', { name: 'Sample Anime' });
    expect(titleLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of titleLinks) {
      expect(link).toHaveAttribute('href', '/anime/discover/aniyomi-test/sample-anime');
    }
    unmount();

    // 2. Opened from anime preview (?from=preview) -> Back & title buttons call router.back(), episode switches preserve from=preview.
    searchParamsState.current = new URLSearchParams('ep=ep-2&from=preview');
    const { unmount: unmountPreview } = render(
      <WatchPageClient manga={makeManga({ inLibrary: false })} />,
    );
    await screen.findByRole('link', { current: true });

    const backBtn = screen.getByRole('button', { name: 'Back to Sample Anime' });
    fireEvent.click(backBtn);
    expect(routerMock.back).toHaveBeenCalledTimes(1);

    const titleButtons = screen.getAllByRole('button', { name: 'Sample Anime' });
    expect(titleButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(titleButtons[0]!);
    expect(routerMock.back).toHaveBeenCalledTimes(2);

    // Next episode and rail links preserve from=preview
    expect(screen.getByRole('link', { current: true })).toHaveAttribute(
      'href',
      '/watch/anime-1?ep=ep-2&from=preview',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Next episode' }));
    expect(routerMock.replace).toHaveBeenCalledWith('/watch/anime-1?ep=ep-3&from=preview');
    unmountPreview();

    // 3. In-app navigation without from=preview -> Back uses router.back(), title links to /manga/[id] when inLibrary=true.
    routerMock.back.mockReset();
    markNavigatedInApp();
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    render(<WatchPageClient manga={makeManga({ inLibrary: true })} />);
    await screen.findByRole('link', { current: true });

    fireEvent.click(screen.getByRole('button', { name: 'Back to Sample Anime' }));
    expect(routerMock.back).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('link', { name: 'Sample Anime' })[0]).toHaveAttribute(
      'href',
      '/anime/anime-1',
    );
  });

  it('supports Skip Intro (+85s & S), playback speed ([ / ]), aspect fit (A), and subtitle size & delay', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container, unmount } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    Object.defineProperty(video, 'duration', { value: 1440, configurable: true });
    video.currentTime = 10;

    // Skip Intro via keyboard 's' (+85s default)
    fireEvent.keyDown(window, { key: 's' });
    expect(video.currentTime).toBe(95);

    // Skip Intro via HUD button
    fireEvent.click(screen.getByRole('button', { name: /Skip intro \+85s/i }));
    expect(video.currentTime).toBe(180);

    // ArrowLeft / ArrowRight seek ±5s
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(video.currentTime).toBe(185);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(video.currentTime).toBe(180);

    // Playback speed via ']' and '[' persists in watch-playback-rate
    expect(video.playbackRate).toBe(1);
    fireEvent.keyDown(window, { key: ']' });
    expect(video.playbackRate).toBe(1.25);
    fireEvent.keyDown(window, { key: '[' });
    expect(video.playbackRate).toBe(1);
    fireEvent.keyDown(window, { key: ']' });
    expect(video.playbackRate).toBe(1.25);

    // Aspect mode cycles contain -> cover -> fill via 'a'
    expect(video.className).toContain('object-contain');
    fireEvent.keyDown(window, { key: 'a' });
    expect(video.className).toContain('object-cover');
    fireEvent.keyDown(window, { key: 'a' });
    expect(video.className).toContain('object-fill');

    // Subtitle size & delay via Player settings popover
    const cue = { startTime: 20, endTime: 24 };
    Object.defineProperty(video, 'textTracks', {
      value: [{ mode: 'showing', cues: [cue] }],
      configurable: true,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Player settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'large' }));
    expect(video).toHaveAttribute('data-subtitle-size', 'large');

    fireEvent.click(screen.getByRole('button', { name: /Subtitle later by 0\.25 seconds/i }));
    expect(cue.startTime).toBe(20.25);
    expect(cue.endTime).toBe(24.25);

    // Remount confirms playbackRate, aspectMode, and subtitleSize persisted in profile preferences.
    unmount();
    const { container: remountContainer } = render(<WatchPageClient manga={makeManga()} />);
    const remountVideo = await waitFor(() => {
      const el = remountContainer.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(remountVideo.playbackRate).toBe(1.25);
    expect(remountVideo.className).toContain('object-fill');
    expect(remountVideo).toHaveAttribute('data-subtitle-size', 'large');
  });

  it('auto-falls back to the next stream mirror on error preserving time and stops after all mirrors fail', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(video.src).toContain('cdn-a.example/video-1080.mp4');
    video.currentTime = 140;

    // Stream 0 errors -> auto-switches to stream 1 with toast notice
    fireEvent.error(video);
    await waitFor(() => {
      expect(video.src).toContain('cdn-b.example/video-1080.mp4');
    });
    expect(toastMock).toHaveBeenCalledWith({
      description: 'Switched to 1080p (cdn-b.example)',
    });

    // Position is preserved on loadedmetadata
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(140);

    // Stream 1 errors -> auto-switches to stream 2
    fireEvent.error(video);
    await waitFor(() => {
      expect(video.src).toContain('cdn-a.example/video-720.mp4');
    });

    // Stream 2 errors -> all mirrors tried, surfaces alert instead of looping
    fireEvent.error(video);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be played/i);
  });

  it('prefetches next episode streams once playback passes 75%', async () => {
    const eps = makeEpisodes(5);
    searchParamsState.current = new URLSearchParams('ep=ep-2');
    apiMocks.getMangaChapters.mockResolvedValue(eps);
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    const { container } = render(<WatchPageClient manga={makeManga()} />);
    const video = await waitFor(() => {
      const el = container.querySelector('video');
      expect(el).not.toBeNull();
      return el!;
    });

    // Two-phase progressive start for aniyomi sources: fast first hoster, then full list in background.
    await waitFor(() => {
      expect(apiMocks.getEpisodeStreams).toHaveBeenCalledTimes(2);
    });
    expect(apiMocks.getEpisodeStreams).toHaveBeenNthCalledWith(
      1,
      'aniyomi-test',
      'key-2',
      'sample-anime',
      expect.any(AbortSignal),
      { firstOnly: true },
    );
    expect(apiMocks.getEpisodeStreams).toHaveBeenNthCalledWith(
      2,
      'aniyomi-test',
      'key-2',
      'sample-anime',
      expect.any(AbortSignal),
    );

    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    video.currentTime = 400;
    fireEvent.timeUpdate(video);
    expect(apiMocks.getEpisodeStreams).toHaveBeenCalledTimes(2);

    // Crossing 75% prefetches ep-3 (key-3) quietly once
    video.currentTime = 780;
    fireEvent.timeUpdate(video);
    await waitFor(() => {
      expect(apiMocks.getEpisodeStreams).toHaveBeenCalledTimes(3);
    });
    expect(apiMocks.getEpisodeStreams).toHaveBeenLastCalledWith(
      'aniyomi-test',
      'key-3',
      'sample-anime',
    );

    // Further time updates do not duplicate the prefetch request
    video.currentTime = 820;
    fireEvent.timeUpdate(video);
    expect(apiMocks.getEpisodeStreams).toHaveBeenCalledTimes(3);
  });

  it('merges background full streams into fast-start streams without replacing active URLs', () => {
    const tokenFor = (rawUrl: string, exp: number) =>
      `${btoa(JSON.stringify({ url: rawUrl, expiresAt: exp }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')}.sig`;

    const fast: EpisodeStreams = {
      streams: [
        {
          url: `/api/source/media-proxy?t=${tokenFor('https://cdn1.example/ep1.m3u8', 1000)}`,
          type: 'hls',
          quality: '1080p',
        },
      ],
      subtitles: [],
    };
    const full: EpisodeStreams = {
      streams: [
        {
          url: `/api/source/media-proxy?t=${tokenFor('https://cdn1.example/ep1.m3u8', 2000)}`,
          type: 'hls',
          quality: '1080p',
        },
        {
          url: `/api/source/media-proxy?t=${tokenFor('https://cdn2.example/ep1.m3u8', 2000)}`,
          type: 'hls',
          quality: '720p',
        },
      ],
      subtitles: [{ url: 'https://sub.example/en.vtt', lang: 'English', format: 'vtt' }],
    };

    const merged = mergeEpisodeStreams(fast, full);
    expect(merged.streams).toHaveLength(2);
    // Active stream keeps its exact Phase 1 signed URL so <EpisodePlayer> never reloads.
    expect(merged.streams[0]!.url).toBe(fast.streams[0]!.url);
    expect(merged.streams[1]!.quality).toBe('720p');
    expect(merged.subtitles).toHaveLength(1);
  });

  it('treats a re-signed torrent stream of the same file as one server', () => {
    const torrent = (t: string): EpisodeStreams => ({
      streams: [
        {
          url: `http://h/api/torrents/stream/${'a'.repeat(40)}/2?t=${t}`,
          type: 'mp4',
          quality: 'Torrent',
        },
      ],
      subtitles: [],
    });
    expect(mergeEpisodeStreams(torrent('one'), torrent('two')).streams).toHaveLength(1);
  });

  it('surfaces HLS adaptive quality levels and embedded audio tracks in WatchServerRow', () => {
    const onSelectHlsLevel = vi.fn();
    const onSelectHlsAudioTrack = vi.fn();
    render(
      <WatchServerRow
        streams={PLAIN_STREAMS}
        selectedStreamIndex={0}
        onSelectStream={vi.fn()}
        audioTrack={null}
        onSelectAudioTrack={vi.fn()}
        selectedSubtitleUrl={null}
        onSelectSubtitle={vi.fn()}
        hlsLevels={[
          { index: 1, height: 1080, width: 1920, bitrate: 5_000_000, label: '1080p' },
          { index: 0, height: 720, width: 1280, bitrate: 2_500_000, label: '720p' },
        ]}
        selectedHlsLevel={-1}
        activeHlsLevel={1}
        onSelectHlsLevel={onSelectHlsLevel}
        hlsAudioTracks={[
          { id: 0, name: 'Japanese', lang: 'ja', default: true },
          { id: 1, name: 'English', lang: 'en', default: false },
        ]}
        selectedHlsAudioTrack={0}
        onSelectHlsAudioTrack={onSelectHlsAudioTrack}
      />,
    );

    expect(
      screen.getByRole('button', { name: /Stream quality: Auto \(1080p\)/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Embedded audio: Japanese/i })).toBeInTheDocument();
  });
});

describe('watch page layouts', () => {
  it('Panels, the default, shows AniList facts, links and when the next episode airs', async () => {
    apiMocks.getTitleMetadata.mockResolvedValue({
      anilistId: 154587,
      malId: 52991,
      titleRomaji: 'Sousou no Frieren',
      titleEnglish: 'Sample Anime',
      format: 'TV',
      averageScore: 89,
      duration: 24,
      season: 'FALL',
      seasonYear: 2023,
      studios: ['Madhouse'],
      genres: [],
      nextAiringEpisode: {
        episode: 6,
        airingAt: Math.floor(Date.now() / 1000) + 2 * 86_400 + 3_600 + 30,
      },
      trailer: null,
    });
    apiMocks.getMangaChapters.mockResolvedValue(makeEpisodes(5));
    apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

    render(<WatchPageClient manga={makeManga()} />);
    const details = await screen.findByRole('article', { name: 'Series details' });
    await waitFor(() => expect(details).toHaveTextContent('Rating89 / 100'));
    expect(details).toHaveTextContent('SeasonFall 2023');
    expect(details).toHaveTextContent('StudiosMadhouse');
    expect(screen.getByRole('link', { name: 'Open on AniList' })).toHaveAttribute(
      'href',
      'https://anilist.co/anime/154587',
    );
    expect(screen.getByRole('link', { name: 'Open on MyAnimeList' })).toHaveAttribute(
      'href',
      'https://myanimelist.net/anime/52991',
    );
    expect(screen.getByText('Episode 6 airs in 2d 1h')).toBeInTheDocument();
    expect(apiMocks.getTitleMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Sample Anime', kind: 'anime' }),
      expect.anything(),
    );
  });

  it('does not call window-scrolling scrollIntoView when opening /watch in theater mode', async () => {
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      actions.setSetting('profile:anonymous:watch-theater', true);
      apiMocks.getTitleMetadata.mockResolvedValue(null);
      apiMocks.getMangaChapters.mockResolvedValue(makeEpisodes(12));
      apiMocks.getEpisodeStreams.mockResolvedValue(PLAIN_STREAMS);

      render(<WatchPageClient manga={makeManga()} />);
      await screen.findByRole('link', { current: true });

      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
