import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { queryClient, queryKeys } from '@/lib/query-client';
import { EpisodePlayer } from '@/components/player/episode-player';

const { getMangaChapters, getEpisodeStreams, getDownloadedEpisodeMedia } = vi.hoisted(() => ({
  getMangaChapters: vi.fn(),
  getEpisodeStreams: vi.fn(),
  getDownloadedEpisodeMedia: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@projekt-manga/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@projekt-manga/api-client')>();
  return {
    ...actual,
    getMangaChapters,
    getEpisodeStreams,
    getDownloadedEpisodeMedia,
    saveEpisodePosition: vi.fn().mockResolvedValue({}),
    addHistory: vi.fn().mockResolvedValue({}),
  };
});
vi.mock('@/lib/shared-queries', () => ({
  useDownloads: () => ({ data: [] }),
  invalidateDownloads: vi.fn(),
}));
vi.mock('@/lib/use-wake-lock', () => ({ useWakeLock: vi.fn() }));
vi.mock('@/lib/nav-history', () => ({ hasNavigatedInApp: () => false }));

const { WatchPageClient, clearEpisodeStreamCache } = await import('@/app/watch/[id]/client');

describe('watch player stability and skip popup removal', () => {
  beforeEach(() => {
    queryClient.clear();
    clearEpisodeStreamCache();
    vi.clearAllMocks();
  });

  afterEach(() => {
    queryClient.clear();
    clearEpisodeStreamCache();
  });

  it('does not show a floating Skip OP popup during the opening minutes', () => {
    const { container } = render(
      <EpisodePlayer
        streams={{
          streams: [{ url: 'https://cdn.example.com/ep1.mp4', type: 'mp4', quality: '1080p' }],
          subtitles: [],
        }}
        startAt={0}
        onTime={vi.fn()}
        onEnded={vi.fn()}
      />,
    );

    const video = container.querySelector('video')!;
    Object.defineProperty(video, 'duration', { value: 1440, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 15, writable: true, configurable: true });
    fireEvent.durationChange(video);
    fireEvent.timeUpdate(video);

    expect(screen.queryByText(/Skip OP/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss skip intro' })).not.toBeInTheDocument();
  });

  it('does not clear streams or reload the player when chaptersQuery refreshes with updated progress', async () => {
    const baseEpisode = {
      id: 'ep-1',
      manga_id: 'anime-1',
      source_chapter_key: 'ep-key-1',
      chapter_number: 1,
      name: 'Episode 1',
      url: '/ep/1',
      is_read: false,
      last_page_read: 0,
      last_position_sec: 0,
      duration_sec: 1440,
      release_date: null,
      scanlator: null,
      page_count: 0,
    };

    getMangaChapters.mockResolvedValue([baseEpisode]);
    getDownloadedEpisodeMedia.mockResolvedValue(null);
    getEpisodeStreams.mockResolvedValue({
      streams: [{ url: 'https://cdn.example.com/ep1.mp4', type: 'mp4', quality: '1080p' }],
      subtitles: [],
    });

    const { container } = render(
      <WatchPageClient
        manga={{
          id: 'anime-1',
          slug: 'test-anime',
          source: 'anime-engine:1',
          kind: 'anime',
          title: 'Test Anime',
          synopsis: '',
          tags: [],
          authors: [],
          artists: [],
          scanlators: [],
          status: 'Ongoing',
          rating: 0,
          chapters: 1,
          latestChapter: 'Episode 1',
          latestChapterNum: 1,
          updatedAt: new Date().toISOString(),
          thumbnailUrl: '',
          accent: '#7fb1ff',
          inLibrary: true,
        }}
      />,
    );

    await waitFor(() => expect(container.querySelector('video')).toBeTruthy());
    const initialVideo = container.querySelector('video');
    expect(getEpisodeStreams).toHaveBeenCalledTimes(1);

    // Simulate a background chaptersQuery refresh with a new array/object reference (e.g. saved progress)
    act(() => {
      queryClient.setQueryData(queryKeys.mangaChapters('anime-1'), [
        { ...baseEpisode, last_position_sec: 42 },
      ]);
    });

    await waitFor(() => expect(container.querySelector('video')).toBe(initialVideo));
    expect(getEpisodeStreams).toHaveBeenCalledTimes(1);
    expect(getDownloadedEpisodeMedia).toHaveBeenCalledTimes(1);
  });
});
