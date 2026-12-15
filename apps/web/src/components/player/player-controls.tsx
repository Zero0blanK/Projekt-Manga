'use client';

import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  Camera,
  Captions,
  FastForward,
  Gauge,
  Maximize,
  RectangleHorizontal,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  Scan,
  Settings2,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import {
  PLAYBACK_RATES,
  SUBTITLE_DELAY_MAX,
  SUBTITLE_DELAY_MIN,
  SUBTITLE_DELAY_STEP,
  SUBTITLE_SIZES,
  aspectModeLabel,
  clampSubtitleDelay,
  formatPlaybackRate,
  formatSubtitleDelay,
  formatTimecode,
  type AspectMode,
  type HlsAudioTrackInfo,
  type HlsQualityLevel,
  type SubtitleSize,
} from './watch-helpers';

export interface BufferedRange {
  start: number;
  end: number;
}

export interface PlayerControlsProps {
  visible: boolean;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  /** Exact buffered time ranges from `video.buffered`; falls back to `0..bufferedEnd`. */
  bufferedRanges?: readonly BufferedRange[];
  volume: number;
  muted: boolean;
  isFullscreen: boolean;
  pipSupported: boolean;
  isPiP: boolean;
  playbackRate: number;
  aspectMode: AspectMode;
  skipIntroSec: number;
  hasSubtitles: boolean;
  subtitleSize: SubtitleSize;
  subtitleDelay: number;
  hlsLevels: readonly HlsQualityLevel[];
  selectedHlsLevel: number;
  activeHlsLevel: number;
  hlsAudioTracks: readonly HlsAudioTrackInfo[];
  selectedHlsAudioTrack: number;
  onTogglePlay: () => void;
  onSeekTo: (seconds: number) => void;
  onSkipIntro: () => void;
  onToggleMute: () => void;
  onVolumeChange: (volume: number) => void;
  onPlaybackRateChange: (rate: number) => void;
  onCycleAspectMode: () => void;
  onSubtitleSizeChange: (size: SubtitleSize) => void;
  onSubtitleDelayChange: (delay: number) => void;
  onSelectHlsLevel: (level: number) => void;
  onSelectHlsAudioTrack: (trackId: number) => void;
  onScreenshot: () => void;
  onTogglePiP: () => void;
  onToggleFullscreen: () => void;
  /** Theater mode (player across the page); leave out to hide the button. */
  theater?: boolean;
  onToggleTheater?: () => void;
  /** Decoded hover preview frame data URL for the hovered timeline timestamp. */
  previewThumbnail?: string | null;
  /** True while a seek preview frame is being decoded. */
  previewLoading?: boolean;
  /** Whether thumbnail preview cards are supported for the active stream. */
  previewAvailable?: boolean;
  /** Fires whenever the user hovers or drags across the timeline (or leaves with `null`). */
  onHoverTimeChange?: (seconds: number | null) => void;
  onMenuOpenChange?: (open: boolean) => void;
  onWakeHud?: () => void;
  /** Portal container for popovers so menus render visibly inside fullscreen elements. */
  portalContainer?: HTMLElement | null;
}

const HUD_ICON_BTN =
  'inline-flex h-9 w-9 items-center justify-center rounded-lg text-white/90 transition hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-40';

const HUD_PILL_BTN =
  'inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-white/90 transition hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

export function PlayerControls({
  visible,
  isPlaying,
  currentTime,
  duration,
  bufferedEnd,
  bufferedRanges,
  volume,
  muted,
  isFullscreen,
  pipSupported,
  isPiP,
  playbackRate,
  aspectMode,
  skipIntroSec,
  hasSubtitles,
  subtitleSize,
  subtitleDelay,
  hlsLevels,
  selectedHlsLevel,
  activeHlsLevel,
  hlsAudioTracks,
  selectedHlsAudioTrack,
  onTogglePlay,
  onSeekTo,
  onSkipIntro,
  onToggleMute,
  onVolumeChange,
  onPlaybackRateChange,
  onCycleAspectMode,
  onSubtitleSizeChange,
  onSubtitleDelayChange,
  onSelectHlsLevel,
  onSelectHlsAudioTrack,
  onScreenshot,
  onTogglePiP,
  onToggleFullscreen,
  theater,
  onToggleTheater,
  previewThumbnail = null,
  previewLoading = false,
  previewAvailable = false,
  onHoverTimeChange,
  onMenuOpenChange,
  onWakeHud,
  portalContainer,
}: PlayerControlsProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverPercent, setHoverPercent] = useState<number | null>(null);
  const [trackWidth, setTrackWidth] = useState(0);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const clampedCurrent = safeDuration > 0 ? Math.min(safeDuration, Math.max(0, currentTime)) : 0;
  const playedPct = safeDuration > 0 ? (clampedCurrent / safeDuration) * 100 : 0;
  const normalizedBufferRanges: BufferedRange[] =
    safeDuration <= 0
      ? []
      : bufferedRanges !== undefined
        ? bufferedRanges
            .map((range) => ({
              start: Math.min(safeDuration, Math.max(0, range.start)),
              end: Math.min(safeDuration, Math.max(0, range.end)),
            }))
            .filter((range) => range.end > range.start)
        : bufferedEnd > 0
          ? [{ start: 0, end: Math.min(safeDuration, bufferedEnd) }]
          : [];

  const updateMenus = useCallback(
    (nextSpeed: boolean, nextSettings: boolean) => {
      setSpeedOpen(nextSpeed);
      setSettingsOpen(nextSettings);
      onMenuOpenChange?.(nextSpeed || nextSettings);
    },
    [onMenuOpenChange],
  );

  const fractionFromPointer = useCallback((clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    setTrackWidth(rect.width);
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }, []);

  const updateHover = useCallback(
    (fraction: number | null) => {
      if (fraction === null || safeDuration <= 0) {
        setHoverPercent(null);
        onHoverTimeChange?.(null);
        return;
      }
      setHoverPercent(fraction * 100);
      onHoverTimeChange?.(fraction * safeDuration);
    },
    [onHoverTimeChange, safeDuration],
  );

  const handleTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || safeDuration <= 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    const fraction = fractionFromPointer(event.clientX);
    updateHover(fraction);
    onSeekTo(fraction * safeDuration);
  };

  const handleTrackPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (safeDuration <= 0) return;
    const fraction = fractionFromPointer(event.clientX);
    updateHover(fraction);
    if (dragging) {
      onSeekTo(fraction * safeDuration);
    }
  };

  const handleTrackPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.stopPropagation();
    setDragging(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const rect = trackRef.current?.getBoundingClientRect();
    if (
      rect &&
      (event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom)
    ) {
      updateHover(null);
    }
  };

  const handleTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (safeDuration <= 0) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(Math.min(safeDuration, clampedCurrent + 5));
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(Math.max(0, clampedCurrent - 5));
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      onSeekTo(safeDuration);
    }
  };

  const hoverTime =
    hoverPercent !== null && safeDuration > 0 ? (hoverPercent / 100) * safeDuration : null;
  const showPreviewCard = previewAvailable && (Boolean(previewThumbnail) || previewLoading);
  const previewCardHalfWidth = 80;
  const previewLeft =
    hoverPercent === null
      ? '0%'
      : trackWidth > previewCardHalfWidth * 2
        ? `${Math.min(
            trackWidth - previewCardHalfWidth,
            Math.max(previewCardHalfWidth, (hoverPercent / 100) * trackWidth),
          )}px`
        : `${Math.min(92, Math.max(8, hoverPercent))}%`;
  const effectiveVolume = muted ? 0 : volume;

  const activeLevelObj =
    selectedHlsLevel >= 0
      ? hlsLevels.find((lvl) => lvl.index === selectedHlsLevel)
      : hlsLevels.find((lvl) => lvl.index === activeHlsLevel);

  const VolumeIcon = effectiveVolume === 0 ? VolumeX : effectiveVolume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      data-testid="player-hud"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onFocusCapture={onWakeHud}
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-3 pb-2.5 pt-10 text-white transition-opacity duration-200',
        visible ? 'opacity-100' : 'opacity-0',
      )}
    >
      <div className={cn(visible ? 'pointer-events-auto' : 'pointer-events-none')}>
        {/* Interactive timeline scrub bar */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="Seek timeline"
          aria-valuemin={0}
          aria-valuemax={Math.round(safeDuration)}
          aria-valuenow={Math.round(clampedCurrent)}
          aria-valuetext={`${formatTimecode(clampedCurrent)} of ${formatTimecode(safeDuration)}`}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerUp}
          onPointerCancel={handleTrackPointerUp}
          onPointerLeave={() => {
            if (!dragging) updateHover(null);
          }}
          onKeyDown={handleTrackKeyDown}
          className="group relative flex h-5 cursor-pointer touch-none items-center focus-visible:outline-none"
        >
          {hoverTime !== null &&
            hoverPercent !== null &&
            (showPreviewCard ? (
              <div
                aria-hidden
                data-testid="seek-preview"
                style={{ left: previewLeft }}
                className="pointer-events-none absolute bottom-full mb-2.5 w-40 -translate-x-1/2 overflow-hidden rounded-lg bg-black/95 shadow-2xl ring-1 ring-white/20"
              >
                <div className="relative aspect-video w-full overflow-hidden bg-black">
                  {previewThumbnail ? (
                    // eslint-disable-next-line @next/next/no-img-element -- canvas data URL frame preview
                    <img src={previewThumbnail} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <div className="h-full w-full animate-pulse bg-white/10" />
                  )}
                  <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent px-1.5 pb-1 pt-3 text-center text-[11px] font-medium tabular-nums text-white">
                    {formatTimecode(hoverTime)}
                  </span>
                </div>
              </div>
            ) : (
              <span
                aria-hidden
                style={{ left: `${Math.min(96, Math.max(4, hoverPercent))}%` }}
                className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded-md bg-black/90 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white shadow ring-1 ring-white/15"
              >
                {formatTimecode(hoverTime)}
              </span>
            ))}
          <div
            data-testid="player-progress-track"
            style={{ backgroundColor: 'rgba(38, 38, 43, 0.92)' }}
            className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-800/95 transition-all group-hover:h-2 group-focus-visible:ring-2 group-focus-visible:ring-primary"
          >
            {normalizedBufferRanges.map((range, idx) => {
              const leftPct = (range.start / safeDuration) * 100;
              const widthPct = Math.max(0, ((range.end - range.start) / safeDuration) * 100);
              return (
                <div
                  key={`${idx}-${range.start}`}
                  data-testid="player-buffer-bar"
                  className="absolute inset-y-0 transition-[width] duration-150"
                  style={{
                    left: `${leftPct}%`,
                    width: `${widthPct}%`,
                    backgroundColor: 'rgba(255, 255, 255, 0.6)',
                  }}
                />
              );
            })}
            <div
              data-testid="player-played-bar"
              className="absolute inset-y-0 left-0 z-10 bg-primary"
              style={{ width: `${playedPct}%` }}
            />
          </div>
          <span
            aria-hidden
            style={{ left: `${playedPct}%` }}
            className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 scale-0 rounded-full bg-primary shadow ring-2 ring-white transition-transform group-hover:scale-100 group-focus-visible:scale-100"
          />
        </div>

        {/* Controls row */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-1">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onTogglePlay}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              title={isPlaying ? 'Pause (K)' : 'Play (K)'}
              className={HUD_ICON_BTN}
            >
              {isPlaying ? (
                <Pause className="h-4 w-4 fill-current" aria-hidden />
              ) : (
                <Play className="h-4 w-4 fill-current" aria-hidden />
              )}
            </button>

            <button
              type="button"
              onClick={onSkipIntro}
              aria-label={`Skip intro +${skipIntroSec}s`}
              title={`Skip intro +${skipIntroSec}s (S)`}
              className="inline-flex h-8 items-center gap-1 rounded-full border border-white/20 bg-white/10 px-2.5 text-xs font-medium text-white transition hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden />
              <span className="tabular-nums">+{skipIntroSec}s</span>
            </button>

            <div className="group/vol flex items-center gap-1">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={effectiveVolume === 0 ? 'Unmute' : 'Mute'}
                title={effectiveVolume === 0 ? 'Unmute (M)' : 'Mute (M)'}
                className={HUD_ICON_BTN}
              >
                <VolumeIcon className="h-4 w-4" aria-hidden />
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={effectiveVolume}
                aria-label="Volume"
                onChange={(event) => onVolumeChange(Number(event.target.value))}
                className="h-1 w-16 cursor-pointer accent-primary sm:w-20"
              />
            </div>

            <span className="ml-1 select-none text-xs tabular-nums text-white/85">
              {formatTimecode(clampedCurrent)}
              <span className="mx-1 text-white/45">/</span>
              {formatTimecode(safeDuration)}
            </span>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1">
            {/* Playback speed picker */}
            <Popover
              open={speedOpen}
              onOpenChange={(open) => updateMenus(open, open ? false : settingsOpen)}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={`Playback speed: ${formatPlaybackRate(playbackRate)}`}
                  title="Playback speed ([ / ])"
                  className={cn(
                    HUD_PILL_BTN,
                    playbackRate !== 1 && 'bg-primary/30 text-white ring-1 ring-primary/60',
                  )}
                >
                  <Gauge className="h-3.5 w-3.5" aria-hidden />
                  <span className="tabular-nums">{formatPlaybackRate(playbackRate)}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent
                container={portalContainer}
                align="end"
                side="top"
                className="w-36 border-border/60 bg-card/95 p-1.5 backdrop-blur"
              >
                <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Speed
                </p>
                <div className="grid grid-cols-2 gap-1">
                  {PLAYBACK_RATES.map((rate) => {
                    const active = rate === playbackRate;
                    return (
                      <button
                        key={rate}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          onPlaybackRateChange(rate);
                          updateMenus(false, false);
                        }}
                        className={cn(
                          'rounded-lg px-2 py-1.5 text-xs font-medium tabular-nums transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                          active
                            ? 'bg-primary text-primary-foreground'
                            : 'text-foreground hover:bg-accent',
                        )}
                      >
                        {formatPlaybackRate(rate)}
                      </button>
                    );
                  })}
                </div>
              </PopoverContent>
            </Popover>

            {/* Aspect fit toggle */}
            <button
              type="button"
              onClick={onCycleAspectMode}
              aria-label={`Aspect fit: ${aspectModeLabel(aspectMode)}`}
              title={`Aspect fit: ${aspectModeLabel(aspectMode)} (A)`}
              className={HUD_PILL_BTN}
            >
              <Scan className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:inline">{aspectModeLabel(aspectMode)}</span>
            </button>

            {/* Player settings popover: subtitles + HLS quality/audio */}
            <Popover
              open={settingsOpen}
              onOpenChange={(open) => updateMenus(open ? false : speedOpen, open)}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label="Player settings"
                  title="Subtitles, sync, and stream quality"
                  className={cn(
                    HUD_ICON_BTN,
                    (subtitleDelay !== 0 || selectedHlsLevel >= 0) && 'text-primary',
                  )}
                >
                  <Settings2 className="h-4 w-4" aria-hidden />
                </button>
              </PopoverTrigger>
              <PopoverContent
                container={portalContainer}
                align="end"
                side="top"
                className="w-72 space-y-3 border-border/60 bg-card/95 p-3 backdrop-blur"
              >
                {/* HLS Quality levels */}
                {hlsLevels.length > 1 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-foreground">Stream quality</span>
                      {selectedHlsLevel === -1 && activeLevelObj && (
                        <span className="text-[11px] text-muted-foreground">
                          Auto ({activeLevelObj.label})
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        aria-pressed={selectedHlsLevel === -1}
                        onClick={() => onSelectHlsLevel(-1)}
                        className={cn(
                          'rounded-lg border px-2 py-1 text-xs font-medium transition',
                          selectedHlsLevel === -1
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                        )}
                      >
                        Auto
                      </button>
                      {hlsLevels.map((lvl) => (
                        <button
                          key={lvl.index}
                          type="button"
                          aria-pressed={selectedHlsLevel === lvl.index}
                          onClick={() => onSelectHlsLevel(lvl.index)}
                          className={cn(
                            'rounded-lg border px-2 py-1 text-xs font-medium transition',
                            selectedHlsLevel === lvl.index
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                          )}
                        >
                          {lvl.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* HLS Embedded audio tracks */}
                {hlsAudioTracks.length > 1 && (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-semibold text-foreground">
                      Embedded audio
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {hlsAudioTracks.map((track) => (
                        <button
                          key={track.id}
                          type="button"
                          aria-pressed={selectedHlsAudioTrack === track.id}
                          onClick={() => onSelectHlsAudioTrack(track.id)}
                          className={cn(
                            'rounded-lg border px-2 py-1 text-xs font-medium transition',
                            selectedHlsAudioTrack === track.id
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                          )}
                        >
                          {track.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Subtitle size */}
                <div className="space-y-1.5">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Captions className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                    Subtitle size
                  </span>
                  <div className="grid grid-cols-3 gap-1">
                    {SUBTITLE_SIZES.map((size) => (
                      <button
                        key={size}
                        type="button"
                        aria-pressed={subtitleSize === size}
                        onClick={() => onSubtitleSizeChange(size)}
                        className={cn(
                          'rounded-lg border px-2 py-1.5 text-xs font-medium capitalize transition',
                          subtitleSize === size
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                        )}
                      >
                        {size}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Subtitle timing delay */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-foreground">Subtitle sync</span>
                    <span className="tabular-nums text-muted-foreground">
                      {formatSubtitleDelay(subtitleDelay)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={!hasSubtitles || subtitleDelay <= SUBTITLE_DELAY_MIN}
                      onClick={() =>
                        onSubtitleDelayChange(
                          clampSubtitleDelay(subtitleDelay - SUBTITLE_DELAY_STEP),
                        )
                      }
                      aria-label="Subtitle earlier by 0.25 seconds"
                      className="flex-1 rounded-lg border border-border/60 bg-background/60 px-2 py-1.5 text-xs font-medium tabular-nums text-foreground transition hover:bg-accent disabled:opacity-40"
                    >
                      −0.25s
                    </button>
                    <button
                      type="button"
                      disabled={!hasSubtitles || subtitleDelay === 0}
                      onClick={() => onSubtitleDelayChange(0)}
                      aria-label="Reset subtitle sync"
                      title="Reset subtitle sync"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border/60 bg-background/60 text-foreground transition hover:bg-accent disabled:opacity-40"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                    </button>
                    <button
                      type="button"
                      disabled={!hasSubtitles || subtitleDelay >= SUBTITLE_DELAY_MAX}
                      onClick={() =>
                        onSubtitleDelayChange(
                          clampSubtitleDelay(subtitleDelay + SUBTITLE_DELAY_STEP),
                        )
                      }
                      aria-label="Subtitle later by 0.25 seconds"
                      className="flex-1 rounded-lg border border-border/60 bg-background/60 px-2 py-1.5 text-xs font-medium tabular-nums text-foreground transition hover:bg-accent disabled:opacity-40"
                    >
                      +0.25s
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <FastForward className="h-3 w-3" aria-hidden />
                    Hold player for 2x
                  </span>
                  <span>Double-tap ±10s</span>
                </div>
              </PopoverContent>
            </Popover>

            {/* Screenshot capture */}
            <button
              type="button"
              onClick={onScreenshot}
              aria-label="Capture screenshot"
              title="Capture screenshot"
              className={HUD_ICON_BTN}
            >
              <Camera className="h-4 w-4" aria-hidden />
            </button>

            {/* Picture-in-Picture */}
            {pipSupported && (
              <button
                type="button"
                onClick={onTogglePiP}
                aria-label={isPiP ? 'Exit Picture-in-Picture' : 'Picture-in-Picture'}
                aria-pressed={isPiP}
                title="Picture-in-Picture"
                className={cn(HUD_ICON_BTN, isPiP && 'text-primary')}
              >
                <PictureInPicture2 className="h-4 w-4" aria-hidden />
              </button>
            )}

            {/* Only wide screens put the episodes beside the player in the first place. */}
            {onToggleTheater && !isFullscreen && (
              <button
                type="button"
                onClick={onToggleTheater}
                aria-label="Theater mode"
                aria-pressed={theater}
                title="Theater mode (T)"
                className={cn(HUD_ICON_BTN, 'hidden lg:inline-flex', theater && 'text-primary')}
              >
                <RectangleHorizontal className="h-4 w-4" aria-hidden />
              </button>
            )}

            {/* Fullscreen */}
            <button
              type="button"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
              className={HUD_ICON_BTN}
            >
              {isFullscreen ? (
                <Minimize className="h-4 w-4" aria-hidden />
              ) : (
                <Maximize className="h-4 w-4" aria-hidden />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
