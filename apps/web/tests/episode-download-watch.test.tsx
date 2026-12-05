import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  DownloadedEpisodeMedia,
  DownloadSummary,
  MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { EpisodeStreams } from '@projekt-manga/types';
import { WatchPageClient } from '@/app/watch/[id]/client';
import type { Manga } from '@/lib/manga-data';
import { queryClient } from '@/lib/query-client';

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
  getDownloadedEpisodeMedia: vi.fn(),
  getAllDownloads: vi.fn(),
  initiateDownload: vi.fn(),
  getAnimeEngine: vi.fn(),
  saveEpisodePosition: vi.fn().mockResolvedValue({ count: 1 }),
  addHistory: vi.fn().mockResolvedValue(undefined),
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
    getDownloadedEpisodeMedia: apiMocks.getDownloadedEpisodeMedia,
    getAllDownloads: apiMocks.getAllDownloads,
    initiateDownload: apiMocks.initiateDownload,
    getAnimeEngine: apiMocks.getAnimeEngine,
    saveEpisodePosition: apiMocks.saveEpisodePosition,
    addHistory: apiMocks.addHistory,
  };
});

vi.mock('@/lib/library-store', () => ({
  setTitleInLibrary: vi.fn().mockResolvedValue(undefined),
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

vi.mock('@/components/downloads/row-data', () => ({
  refreshDownloads: vi.fn(),
}));

function makeAnime(): Manga {
  return {
    id: 'anime-1',
    slug: 'frieren',
    title: 'Frieren',
    authors: ['Madhouse'],
    artists: null,
    groups: null,
    source: 'aniyomi-test',
    chapters: 2,
    latestChapter: 'Episode 2',
    latestChapterNum: 2,
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: 'Ongoing',
    tags: ['Fantasy'],
    color: 'linear-gradient(160deg, #111, #222)',
    accent: '#4f46e5',
    synopsis: 'A fantasy journey.',
    rating: null,
    thumbnailUrl: 'https://img.example/poster.jpg',
    inLibrary: true,
    kind: 'anime',
  };
}

const EPISODES: MangaChapterRecord[] = [
  {
    id: 'ep-1',
    manga_id: 'anime-1',
    source_chapter_key: 'key-1',
    chapter_number: 1,
    name: 'Episode 1',
    is_read: false,
    last_page_read: 0,
    last_position_sec: 0,
    duration_sec: 1440,
    release_date: '2026-12-01T00:00:00.000Z',
  } as MangaChapterRecord,
];

const OFFLINE_MEDIA: DownloadedEpisodeMedia = {
  chapterId: 'ep-1',
  offline: true,
  remuxed: true,
  streams: [
    {
      url: 'http://localhost:4000/api/downloads/chapter/ep-1/file/episode.mp4',
      type: 'mp4',
      quality: '1080p',
    },
  ],
  subtitles: [
    {
      url: 'http://localhost:4000/api/downloads/chapter/ep-1/file/sub_0.vtt',
      lang: 'English',
      format: 'vtt',
    },
  ],
};

const LIVE_STREAMS: EpisodeStreams = {
  streams: [{ url: 'https://live.example/ep1.mp4', type: 'mp4', quality: '1080p' }],
  subtitles: [],
};

beforeEach(() => {
  queryClient.clear();
  searchParamsState.current = new URLSearchParams('ep=ep-1');
  vi.clearAllMocks();
  apiMocks.getMangaChapters.mockResolvedValue(EPISODES);
  apiMocks.getEpisodeStreams.mockResolvedValue(LIVE_STREAMS);
  apiMocks.getDownloadedEpisodeMedia.mockResolvedValue(null);
  apiMocks.getAllDownloads.mockResolvedValue([]);
  apiMocks.initiateDownload.mockResolvedValue({
    id: 'dl-new',
    status: 'PENDING',
    progress: 0,
    message: 'Download queued successfully',
  });
});

afterEach(() => {
  cleanup();
});

describe('WatchPageClient offline playback & download button', () => {
  it('prefers offline downloaded media, shows Offline badge, and allows switching to live stream', async () => {
    const completedDownload = {
      id: 'dl-1',
      manga_id: 'anime-1',
      chapter_id: 'ep-1',
      source_chapter_key: 'key-1',
      status: 'COMPLETED',
      pages_total: 10,
      pages_downloaded: 10,
    } as DownloadSummary;
    apiMocks.getDownloadedEpisodeMedia.mockResolvedValue(OFFLINE_MEDIA);
    apiMocks.getAllDownloads.mockResolvedValue([completedDownload]);

    render(<WatchPageClient manga={makeAnime()} />);

    expect(await screen.findByText('Offline')).toBeTruthy();
    expect(apiMocks.getDownloadedEpisodeMedia).toHaveBeenCalledWith(
      'ep-1',
      expect.any(AbortSignal),
    );
    expect(apiMocks.getEpisodeStreams).not.toHaveBeenCalled();

    const downloadedBtn = screen.getByRole('button', { name: 'Downloaded' });
    expect((downloadedBtn as HTMLButtonElement).disabled).toBe(true);

    // Switch to live stream.
    fireEvent.click(screen.getByRole('button', { name: 'Switch to live stream' }));

    await waitFor(() => {
      expect(apiMocks.getEpisodeStreams).toHaveBeenCalledWith(
        'aniyomi-test',
        'key-1',
        'frieren',
        expect.any(AbortSignal),
      );
    });
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.getByRole('button', { name: 'Play offline copy' })).toBeTruthy();
  });

  it('falls back to live streams when episode is not downloaded and queues download from WatchToolbar', async () => {
    apiMocks.getDownloadedEpisodeMedia.mockResolvedValue(null);
    apiMocks.getAllDownloads.mockResolvedValue([]);

    render(<WatchPageClient manga={makeAnime()} />);

    await waitFor(() => {
      expect(apiMocks.getEpisodeStreams).toHaveBeenCalledWith(
        'aniyomi-test',
        'key-1',
        'frieren',
        expect.any(AbortSignal),
      );
    });
    expect(screen.queryByText('Offline')).toBeNull();

    const downloadBtn = screen.getByRole('button', { name: 'Download' });
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(apiMocks.initiateDownload).toHaveBeenCalledWith({
        sourceId: 'aniyomi-test',
        mangaSlug: 'frieren',
        mangaTitle: 'Frieren',
        chapter: {
          id: 'key-1',
          name: 'Episode 1',
          chapter_number: 1,
        },
      });
    });

    expect(screen.getByRole('button', { name: 'Downloading…' })).toBeTruthy();
  });
});
