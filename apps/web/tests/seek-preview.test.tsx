import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { PlayerControls, type PlayerControlsProps } from '@/components/player/player-controls';
import {
  pickLowestHlsLevel,
  previewBucket,
  useSeekPreview,
} from '@/components/player/use-seek-preview';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function makeControlsProps(overrides: Partial<PlayerControlsProps> = {}): PlayerControlsProps {
  return {
    visible: true,
    isPlaying: false,
    currentTime: 30,
    duration: 1200,
    bufferedEnd: 300,
    volume: 1,
    muted: false,
    isFullscreen: false,
    pipSupported: false,
    isPiP: false,
    playbackRate: 1,
    aspectMode: 'contain',
    skipIntroSec: 85,
    hasSubtitles: false,
    subtitleSize: 'medium',
    subtitleDelay: 0,
    hlsLevels: [],
    selectedHlsLevel: -1,
    activeHlsLevel: -1,
    hlsAudioTracks: [],
    selectedHlsAudioTrack: -1,
    onTogglePlay: vi.fn(),
    onSeekTo: vi.fn(),
    onSkipIntro: vi.fn(),
    onToggleMute: vi.fn(),
    onVolumeChange: vi.fn(),
    onPlaybackRateChange: vi.fn(),
    onCycleAspectMode: vi.fn(),
    onSubtitleSizeChange: vi.fn(),
    onSubtitleDelayChange: vi.fn(),
    onSelectHlsLevel: vi.fn(),
    onSelectHlsAudioTrack: vi.fn(),
    onScreenshot: vi.fn(),
    onTogglePiP: vi.fn(),
    onToggleFullscreen: vi.fn(),
    ...overrides,
  };
}

describe('seek preview helpers', () => {
  it('quantizes hover timestamps into stable buckets', () => {
    // 24-minute episode -> 2s steps
    expect(previewBucket(10.4, 1440)).toBe(10);
    expect(previewBucket(11.6, 1440)).toBe(12);
    expect(previewBucket(-5, 1440)).toBe(0);
    expect(previewBucket(1440, 1440)).toBeCloseTo(1439.9, 1);
    // 2-hour movie -> 8s steps
    expect(previewBucket(19, 7200)).toBe(16);
  });

  it('picks the lowest-resolution HLS level for fast thumbnail decoding', () => {
    expect(pickLowestHlsLevel([])).toBe(-1);
    expect(
      pickLowestHlsLevel([
        { height: 1080, bitrate: 5_000_000 },
        { height: 360, bitrate: 800_000 },
        { height: 720, bitrate: 2_500_000 },
      ]),
    ).toBe(1);
    expect(
      pickLowestHlsLevel([
        { height: 480, bitrate: 1_500_000 },
        { height: 480, bitrate: 900_000 },
      ]),
    ).toBe(1);
  });
});

describe('useSeekPreview', () => {
  it('stays idle until hovered, decodes and caches frames on seek, and reuses cached hits', () => {
    vi.useFakeTimers();

    let createdVideo: HTMLVideoElement | null = null;
    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,FRAME_1');
    const origCreateElement = document.createElement.bind(document);

    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName === 'video') {
        createdVideo = el as HTMLVideoElement;
        Object.defineProperty(el, 'videoWidth', { configurable: true, value: 1280 });
        Object.defineProperty(el, 'videoHeight', { configurable: true, value: 720 });
        Object.defineProperty(el, 'readyState', { configurable: true, value: 4 });
        (el as HTMLVideoElement).load = vi.fn();
        (el as HTMLVideoElement).pause = vi.fn();
      } else if (tagName === 'canvas') {
        (el as HTMLCanvasElement).getContext = vi.fn(
          () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
        );
        (el as HTMLCanvasElement).toDataURL = toDataURL;
      }
      return el;
    }) as typeof document.createElement);

    const { result, rerender } = renderHook(
      ({ hoverTime }: { hoverTime: number | null }) =>
        useSeekPreview({
          streamUrl: '/api/source/media-proxy?t=abc',
          streamType: 'mp4',
          duration: 1200,
          hoverTime,
        }),
      { initialProps: { hoverTime: null as number | null } },
    );

    // No offscreen video created before the user ever hovers the seek bar.
    expect(createdVideo).toBeNull();
    expect(result.current.available).toBe(true);
    expect(result.current.thumbnailUrl).toBeNull();

    // First hover activates the decoder and queues a seek.
    rerender({ hoverTime: 120 });
    expect(createdVideo).not.toBeNull();
    expect(result.current.loading).toBe(true);

    act(() => {
      createdVideo!.dispatchEvent(new Event('loadedmetadata'));
      vi.advanceTimersByTime(100);
    });
    expect(createdVideo!.currentTime).toBe(120);

    act(() => {
      createdVideo!.dispatchEvent(new Event('seeked'));
    });

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(result.current.thumbnailUrl).toBe('data:image/jpeg;base64,FRAME_1');
    expect(result.current.loading).toBe(false);

    // Leaving and hovering the same bucket hits the LRU cache without another seek.
    rerender({ hoverTime: null });
    rerender({ hoverTime: 120.4 });
    expect(result.current.loading).toBe(false);
    expect(result.current.thumbnailUrl).toBe('data:image/jpeg;base64,FRAME_1');
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully to unavailable when canvas frame extraction throws SecurityError', () => {
    vi.useFakeTimers();

    let createdVideo: HTMLVideoElement | null = null;
    const origCreateElement = document.createElement.bind(document);

    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName === 'video') {
        createdVideo = el as HTMLVideoElement;
        Object.defineProperty(el, 'videoWidth', { configurable: true, value: 1280 });
        Object.defineProperty(el, 'videoHeight', { configurable: true, value: 720 });
        Object.defineProperty(el, 'readyState', { configurable: true, value: 4 });
        (el as HTMLVideoElement).load = vi.fn();
        (el as HTMLVideoElement).pause = vi.fn();
      } else if (tagName === 'canvas') {
        (el as HTMLCanvasElement).getContext = vi.fn(
          () => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D,
        );
        (el as HTMLCanvasElement).toDataURL = vi.fn(() => {
          throw new DOMException('Tainted canvas', 'SecurityError');
        });
      }
      return el;
    }) as typeof document.createElement);

    const { result, rerender } = renderHook(
      ({ hoverTime }: { hoverTime: number | null }) =>
        useSeekPreview({
          streamUrl: 'https://third-party.example/video.mp4',
          streamType: 'mp4',
          duration: 600,
          hoverTime,
        }),
      { initialProps: { hoverTime: null as number | null } },
    );

    rerender({ hoverTime: 60 });
    act(() => {
      createdVideo!.dispatchEvent(new Event('loadedmetadata'));
      vi.advanceTimersByTime(100);
      createdVideo!.dispatchEvent(new Event('seeked'));
    });

    expect(result.current.available).toBe(false);
    expect(result.current.thumbnailUrl).toBeNull();
  });
});

describe('PlayerControls hover preview', () => {
  it('renders the thumbnail preview card with timestamp on hover and notifies parent', () => {
    const onHoverTimeChange = vi.fn();
    render(
      <PlayerControls
        {...makeControlsProps({
          previewAvailable: true,
          previewThumbnail: 'data:image/jpeg;base64,PREVIEW',
          onHoverTimeChange,
        })}
      />,
    );

    const slider = screen.getByRole('slider', { name: 'Seek timeline' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 20,
      width: 400,
      height: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerMove(slider, { clientX: 200 });
    expect(onHoverTimeChange).toHaveBeenCalledWith(600);

    const preview = screen.getByTestId('seek-preview');
    expect(preview).toHaveTextContent('10:00');
    const img = preview.querySelector('img');
    expect(img).toHaveAttribute('src', 'data:image/jpeg;base64,PREVIEW');

    // Near the left edge, pixel clamping prevents overflow past 0px.
    fireEvent.pointerMove(slider, { clientX: 10 });
    expect(preview.style.left).toBe('80px');

    fireEvent.pointerLeave(slider);
    expect(onHoverTimeChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('seek-preview')).toBeNull();
  });

  it('falls back to the compact timecode pill when preview is unavailable', () => {
    render(<PlayerControls {...makeControlsProps({ previewAvailable: false })} />);

    const slider = screen.getByRole('slider', { name: 'Seek timeline' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 20,
      width: 400,
      height: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerMove(slider, { clientX: 200 });
    expect(screen.queryByTestId('seek-preview')).toBeNull();
    expect(screen.getByText('10:00')).toBeInTheDocument();
  });

  it('renders buffered segments accurately for both single bufferedEnd and multi-range buffers', () => {
    const { rerender } = render(
      <PlayerControls
        {...makeControlsProps({ duration: 1000, currentTime: 50, bufferedEnd: 250 })}
      />,
    );
    const single = screen.getAllByTestId('player-buffer-bar');
    expect(single).toHaveLength(1);
    expect(single[0]).toHaveStyle({ left: '0%', width: '25%' });

    rerender(
      <PlayerControls
        {...makeControlsProps({
          duration: 1000,
          currentTime: 600,
          bufferedEnd: 700,
          bufferedRanges: [
            { start: 0, end: 100 },
            { start: 550, end: 700 },
          ],
        })}
      />,
    );
    const segments = screen.getAllByTestId('player-buffer-bar');
    expect(segments).toHaveLength(2);
    expect(segments[0]).toHaveStyle({ left: '0%', width: '10%' });
    expect(segments[1]).toHaveStyle({ left: '55%', width: '15%' });

    // Unbuffered track is dark (never white), and an explicit empty bufferedRanges array
    // renders no white buffer segments even if currentTime or bufferedEnd is non-zero.
    const track = screen.getByTestId('player-progress-track');
    expect(track.className).not.toMatch(/bg-white|ring-white/);
    expect(track.style.backgroundColor).toBe('rgba(38, 38, 43, 0.92)');

    rerender(
      <PlayerControls
        {...makeControlsProps({
          duration: 1000,
          currentTime: 200,
          bufferedEnd: 500,
          bufferedRanges: [],
        })}
      />,
    );
    expect(screen.queryAllByTestId('player-buffer-bar')).toHaveLength(0);
  });
});
