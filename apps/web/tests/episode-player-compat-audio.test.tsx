import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { EpisodeStreams } from '@projekt-manga/types';

type HlsHandler = (event: string, data?: Record<string, unknown>) => void;

const hlsMocks = vi.hoisted(() => {
  const instances: Array<{
    loadSource: ReturnType<typeof vi.fn>;
    attachMedia: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    emit: (event: string, data?: Record<string, unknown>) => void;
  }> = [];

  class MockHls {
    static Events = {
      MANIFEST_PARSED: 'hlsManifestParsed',
      LEVEL_SWITCHED: 'hlsLevelSwitched',
      AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
      AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
      FRAG_LOADED: 'hlsFragLoaded',
      ERROR: 'hlsError',
    };
    static ErrorTypes = {
      NETWORK_ERROR: 'networkError',
      MEDIA_ERROR: 'mediaError',
    };
    static ErrorDetails = {
      BUFFER_ADD_CODEC_ERROR: 'bufferAddCodecError',
    };
    static isSupported = () => true;

    handlers = new Map<string, HlsHandler[]>();
    levels: unknown[] = [];
    audioTracks: unknown[] = [];
    currentLevel = -1;
    audioTrack = -1;
    loadSource = vi.fn();
    attachMedia = vi.fn();
    startLoad = vi.fn();
    recoverMediaError = vi.fn();
    destroy = vi.fn();

    constructor() {
      instances.push({
        loadSource: this.loadSource,
        attachMedia: this.attachMedia,
        destroy: this.destroy,
        emit: (event, data) => {
          for (const handler of this.handlers.get(event) ?? []) {
            handler(event, data);
          }
        },
      });
    }

    on(event: string, handler: HlsHandler) {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    }
  }

  return { MockHls, instances };
});

vi.mock('hls.js', () => ({ default: hlsMocks.MockHls }));
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }));

const { EpisodePlayer, supportsNativeAacAudio, withCompatAudioUrl } =
  await import('@/components/player/episode-player');

const originalMediaSource = globalThis.MediaSource;

function setMockMediaSource(isTypeSupported: ((mime: string) => boolean) | undefined) {
  if (isTypeSupported === undefined) {
    Object.defineProperty(globalThis, 'MediaSource', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    return;
  }
  Object.defineProperty(globalThis, 'MediaSource', {
    configurable: true,
    writable: true,
    value: { isTypeSupported },
  });
}

beforeEach(() => {
  hlsMocks.instances.length = 0;
  setMockMediaSource(undefined);
});

afterEach(() => {
  cleanup();
  Object.defineProperty(globalThis, 'MediaSource', {
    configurable: true,
    writable: true,
    value: originalMediaSource,
  });
});

describe('supportsNativeAacAudio & withCompatAudioUrl', () => {
  it('returns true safely when MediaSource is absent (SSR / jsdom)', () => {
    setMockMediaSource(undefined);
    expect(supportsNativeAacAudio()).toBe(true);
  });

  it('detects AAC support via MediaSource.isTypeSupported', () => {
    setMockMediaSource((mime) => mime === 'audio/mp4;codecs="mp4a.40.2"');
    expect(supportsNativeAacAudio()).toBe(true);

    setMockMediaSource((mime) => mime === 'audio/mp4;codecs="mp4a.40.5"');
    expect(supportsNativeAacAudio()).toBe(true);

    setMockMediaSource(() => false);
    expect(supportsNativeAacAudio()).toBe(false);
  });

  it('appends audio=compat only to API media routes and avoids duplicates', () => {
    expect(withCompatAudioUrl('/api/source/media-proxy?t=abc')).toBe(
      '/api/source/media-proxy?t=abc&audio=compat',
    );
    expect(withCompatAudioUrl('/api/source/media-proxy?t=abc&audio=compat')).toBe(
      '/api/source/media-proxy?t=abc&audio=compat',
    );
    expect(withCompatAudioUrl('http://localhost:4000/api/source/media-proxy?t=abc')).toBe(
      'http://localhost:4000/api/source/media-proxy?t=abc&audio=compat',
    );
    expect(withCompatAudioUrl('/api/downloads/chapter/ch-1/file/playlist.m3u8')).toBe(
      '/api/downloads/chapter/ch-1/file/playlist.m3u8?audio=compat',
    );
    expect(
      withCompatAudioUrl('/api/torrents/stream/0123456789abcdef0123456789abcdef01234567/0?t=tok'),
    ).toBe('/api/torrents/stream/0123456789abcdef0123456789abcdef01234567/0?t=tok&audio=compat');

    // External URLs must not be rewritten.
    expect(withCompatAudioUrl('https://cdn.example/video.m3u8')).toBe(
      'https://cdn.example/video.m3u8',
    );
  });
});

describe('EpisodePlayer desktop compat audio handling', () => {
  const hlsStreams: EpisodeStreams = {
    streams: [{ url: '/api/source/media-proxy?t=signed-ticket', type: 'hls', quality: '1080p' }],
    subtitles: [],
  };

  it('automatically appends audio=compat when MediaSource lacks AAC support', async () => {
    setMockMediaSource(() => false);

    render(
      <EpisodePlayer
        streams={hlsStreams}
        startAt={0}
        autoPlay={false}
        onTime={() => {}}
        onEnded={() => {}}
      />,
    );

    await waitFor(() => expect(hlsMocks.instances).toHaveLength(1));
    expect(hlsMocks.instances[0].loadSource).toHaveBeenCalledWith(
      '/api/source/media-proxy?t=signed-ticket&audio=compat',
    );
  });

  it('flips to compat audio mode on non-fatal audio BUFFER_ADD_CODEC_ERROR and warns if it persists', async () => {
    setMockMediaSource(() => true);

    render(
      <EpisodePlayer
        streams={hlsStreams}
        startAt={0}
        autoPlay={false}
        onTime={() => {}}
        onEnded={() => {}}
      />,
    );

    await waitFor(() => expect(hlsMocks.instances).toHaveLength(1));
    expect(hlsMocks.instances[0].loadSource).toHaveBeenCalledWith(
      '/api/source/media-proxy?t=signed-ticket',
    );

    act(() => {
      hlsMocks.instances[0].emit(hlsMocks.MockHls.Events.ERROR, {
        fatal: false,
        details: hlsMocks.MockHls.ErrorDetails.BUFFER_ADD_CODEC_ERROR,
        sourceBufferName: 'audio',
      });
    });

    await waitFor(() => expect(hlsMocks.instances).toHaveLength(2));
    expect(hlsMocks.instances[1].loadSource).toHaveBeenCalledWith(
      '/api/source/media-proxy?t=signed-ticket&audio=compat',
    );

    // If audio codec still fails even in compat mode (e.g. ffmpeg not installed), show OSD notice.
    act(() => {
      hlsMocks.instances[1].emit(hlsMocks.MockHls.Events.ERROR, {
        fatal: false,
        details: hlsMocks.MockHls.ErrorDetails.BUFFER_ADD_CODEC_ERROR,
        sourceBufferName: 'audio',
      });
    });

    expect(
      await screen.findByText('Audio codec unsupported — install ffmpeg for desktop audio'),
    ).toBeInTheDocument();
  });

  it('prefers hls.js over native HLS even when video.canPlayType reports maybe', async () => {
    setMockMediaSource(() => true);
    const canPlaySpy = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');

    try {
      render(
        <EpisodePlayer
          streams={hlsStreams}
          startAt={0}
          autoPlay={false}
          onTime={() => {}}
          onEnded={() => {}}
        />,
      );

      await waitFor(() => expect(hlsMocks.instances).toHaveLength(1));
      expect(hlsMocks.instances[0]!.loadSource).toHaveBeenCalledWith(
        '/api/source/media-proxy?t=signed-ticket',
      );
    } finally {
      canPlaySpy.mockRestore();
    }
  });
});
