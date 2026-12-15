'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import type { EpisodeStreams } from '@projekt-manga/types';
import { FastForward, Loader2, Play, RotateCcw, RotateCw } from 'lucide-react';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { PlayerControls, type BufferedRange } from './player-controls';
import { useSeekPreview } from './use-seek-preview';
import {
  DEFAULT_SKIP_INTRO_SEC,
  applySubtitleDelayToCues,
  aspectModeClass,
  aspectModeLabel,
  buildHlsQualityLevels,
  clampSubtitleDelay,
  formatPlaybackRate,
  formatTimecode,
  nextAspectMode,
  parseAspectMode,
  parsePlaybackRate,
  parseSkipIntroSec,
  parseSubtitleSize,
  stepPlaybackRate,
  type AspectMode,
  type HlsAudioTrackInfo,
  type HlsQualityLevel,
  type SubtitleSize,
} from './watch-helpers';
import './episode-player.css';

const HUD_HIDE_DELAY_MS = 3000;
const DOUBLE_TAP_WINDOW_MS = 300;
const HOLD_2X_DELAY_MS = 400;
const MAX_HLS_NETWORK_RETRIES = 2;
const MAX_HLS_MEDIA_RETRIES = 2;
const BUFFERING_SHOW_DELAY_MS = 250;

const COMPAT_AUDIO_API_PATHS = [
  '/api/source/media-proxy',
  '/api/downloads/chapter/',
  '/api/torrents/stream/',
] as const;

/** Returns whether MSE natively decodes AAC audio (stock Electron omits it and needs server transcoding). */
export function supportsNativeAacAudio(): boolean {
  if (typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
    return true;
  }
  return (
    MediaSource.isTypeSupported('audio/mp4;codecs="mp4a.40.2"') ||
    MediaSource.isTypeSupported('audio/mp4;codecs="mp4a.40.5"')
  );
}

/** Appends `audio=compat` to API-proxied media URLs when not already present; leaves external URLs untouched. */
export function withCompatAudioUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, 'http://compat.local');
  } catch {
    return url;
  }
  const isApiMediaUrl = COMPAT_AUDIO_API_PATHS.some(
    (prefix) => parsed.pathname === prefix || parsed.pathname.startsWith(prefix),
  );
  if (!isApiMediaUrl) return url;
  if (parsed.searchParams.get('audio') === 'compat') return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx === -1 ? url : url.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx);
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}audio=compat${hash}`;
}

type TapZone = 'left' | 'center' | 'right';

interface FullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface FullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface WebkitFullscreenVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
}

function getNativeFullscreenElement(): Element | null {
  if (typeof document === 'undefined') return null;
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

interface HlsInstanceLike {
  currentLevel: number;
  audioTrack: number;
  levels?: Array<{ height?: number; width?: number; bitrate?: number; name?: string }>;
  audioTracks?: Array<{ id: number; name?: string; lang?: string; default?: boolean }>;
  startLoad: (startPosition?: number) => void;
  recoverMediaError: () => void;
  destroy: () => void;
}

export interface EpisodePlayerHandle {
  togglePlay: () => void;
  seekBy: (deltaSeconds: number) => void;
  toggleMute: () => void;
  toggleFullscreen: () => void;
  getVideoElement: () => HTMLVideoElement | null;
  skipIntro: () => void;
  cycleAspectMode: () => void;
  adjustPlaybackRate: (direction: -1 | 1) => void;
  adjustVolume: (delta: number) => void;
  togglePiP: () => void;
}

export interface EpisodePlayerProps {
  streams: EpisodeStreams;
  streamIndex?: number;
  autoPlay?: boolean;
  /** Active subtitle URL, `null` for Off, or `undefined` to default to the first track. */
  selectedSubtitleUrl?: string | null;
  startAt: number;
  /** Fires on time updates; `now` marks moments that should flush immediately. */
  onTime: (position: number, duration: number | undefined, now?: boolean) => void;
  onEnded: () => void;
  onErrorChange?: (error: string | null) => void;
  playbackRate?: number;
  onPlaybackRateChange?: (rate: number) => void;
  aspectMode?: AspectMode;
  onAspectModeChange?: (mode: AspectMode) => void;
  skipIntroSec?: number;
  subtitleSize?: SubtitleSize;
  onSubtitleSizeChange?: (size: SubtitleSize) => void;
  /** Selected HLS quality level (`-1` = Auto). */
  selectedHlsLevel?: number;
  onSelectHlsLevel?: (level: number) => void;
  onHlsLevelsChange?: (levels: HlsQualityLevel[], activeLevel: number) => void;
  selectedHlsAudioTrack?: number;
  onSelectHlsAudioTrack?: (trackId: number) => void;
  onHlsAudioTracksChange?: (tracks: HlsAudioTrackInfo[], activeTrackId: number) => void;
  /** Called after HLS retries exhaust or a direct stream errors; return `true` if handled. */
  onStreamFatalError?: (failedIndex: number, reason: string) => boolean;
  screenshotLabel?: string;
  osdNotice?: string | null;
  theater?: boolean;
  onToggleTheater?: () => void;
  volume?: number;
  onVolumeChange?: (volume: number) => void;
  muted?: boolean;
  onMutedChange?: (muted: boolean) => void;
}

/** Episode video player with resilient hls.js streaming, adaptive quality/audio, and custom HUD. */
export const EpisodePlayer = forwardRef<EpisodePlayerHandle, EpisodePlayerProps>(
  function EpisodePlayer(
    {
      streams,
      streamIndex = 0,
      autoPlay = true,
      selectedSubtitleUrl,
      startAt,
      onTime,
      onEnded,
      onErrorChange,
      playbackRate: playbackRateProp,
      onPlaybackRateChange,
      aspectMode: aspectModeProp,
      onAspectModeChange,
      skipIntroSec: skipIntroSecProp = DEFAULT_SKIP_INTRO_SEC,
      subtitleSize: subtitleSizeProp,
      onSubtitleSizeChange,
      selectedHlsLevel: selectedHlsLevelProp,
      onSelectHlsLevel,
      onHlsLevelsChange,
      selectedHlsAudioTrack: selectedHlsAudioTrackProp,
      onSelectHlsAudioTrack,
      onHlsAudioTracksChange,
      onStreamFatalError,
      screenshotLabel,
      osdNotice,
      theater,
      onToggleTheater,
      volume: volumeProp,
      onVolumeChange,
      muted: mutedProp,
      onMutedChange,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
    const setContainerNode = useCallback((node: HTMLDivElement | null) => {
      containerRef.current = node;
      setContainerEl(node);
    }, []);
    const video = useRef<HTMLVideoElement>(null);
    const hlsRef = useRef<HlsInstanceLike | null>(null);
    const initialSeekPendingRef = useRef<() => boolean>(() => false);

    const [failed, setFailed] = useState<string | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [isBuffering, setIsBuffering] = useState(false);
    const [currentTime, setCurrentTime] = useState(startAt > 0 ? startAt : 0);
    const [duration, setDuration] = useState(0);
    const [bufferedEnd, setBufferedEnd] = useState(0);
    const [bufferedRanges, setBufferedRanges] = useState<BufferedRange[]>([]);
    const [internalVolume, setInternalVolume] = useState(1);
    const [internalMuted, setInternalMuted] = useState(false);
    const volume =
      volumeProp !== undefined && Number.isFinite(volumeProp)
        ? Math.min(1, Math.max(0, volumeProp))
        : internalVolume;
    const muted = mutedProp !== undefined ? mutedProp : internalMuted;
    const [nativeFullscreen, setNativeFullscreen] = useState(false);
    const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
    const isFullscreen = nativeFullscreen || pseudoFullscreen;
    const pseudoFullscreenRef = useRef(pseudoFullscreen);
    pseudoFullscreenRef.current = pseudoFullscreen;
    const [pipSupported, setPipSupported] = useState(false);
    const [isPiP, setIsPiP] = useState(false);
    const [hudVisible, setHudVisible] = useState(true);
    const [menuOpen, setMenuOpen] = useState(false);
    const [holding2x, setHolding2x] = useState(false);
    const [hoverSeekTime, setHoverSeekTime] = useState<number | null>(null);
    const [subtitleDelay, setSubtitleDelay] = useState(0);
    const [compatAudioUrl, setCompatAudioUrl] = useState<string | null>(null);

    const [internalRate, setInternalRate] = useState(1);
    const [internalAspect, setInternalAspect] = useState<AspectMode>('contain');
    const [internalSubSize, setInternalSubSize] = useState<SubtitleSize>('medium');
    const [hlsLevels, setHlsLevels] = useState<HlsQualityLevel[]>([]);
    const [activeHlsLevel, setActiveHlsLevel] = useState(-1);
    const [internalHlsLevel, setInternalHlsLevel] = useState(-1);
    const [hlsAudioTracks, setHlsAudioTracks] = useState<HlsAudioTrackInfo[]>([]);
    const [internalHlsAudioTrack, setInternalHlsAudioTrack] = useState(-1);

    const [osd, setOsd] = useState<{ text: string; key: number } | null>(null);
    const [seekRipple, setSeekRipple] = useState<{
      side: 'left' | 'right';
      total: number;
      key: number;
    } | null>(null);

    const playbackRate = parsePlaybackRate(playbackRateProp ?? internalRate);
    const aspectMode = parseAspectMode(aspectModeProp ?? internalAspect);
    const subtitleSize = parseSubtitleSize(subtitleSizeProp ?? internalSubSize);
    const skipIntroSec = parseSkipIntroSec(skipIntroSecProp);
    const selectedHlsLevel = selectedHlsLevelProp ?? internalHlsLevel;
    const selectedHlsAudioTrack = selectedHlsAudioTrackProp ?? internalHlsAudioTrack;

    const clampedIndex = Math.max(
      0,
      Math.min(streamIndex, Math.max(0, streams.streams.length - 1)),
    );
    const stream = streams.streams[clampedIndex];
    const subtitles = useMemo(() => streams.subtitles ?? [], [streams.subtitles]);
    const activeSubtitleUrl =
      selectedSubtitleUrl === undefined ? (subtitles[0]?.url ?? null) : selectedSubtitleUrl;

    // A stream switch keeps the current position; the first load starts at the saved position.
    const resumeFrom = useRef(startAt);
    const switchedRef = useRef(false);
    const wasPlayingRef = useRef(autoPlay);
    const autoPlayRef = useRef(autoPlay);
    autoPlayRef.current = autoPlay;

    const playbackRateRef = useRef(playbackRate);
    playbackRateRef.current = playbackRate;
    const aspectModeRef = useRef(aspectMode);
    aspectModeRef.current = aspectMode;
    const skipIntroSecRef = useRef(skipIntroSec);
    skipIntroSecRef.current = skipIntroSec;
    const subtitleDelayRef = useRef(subtitleDelay);
    subtitleDelayRef.current = subtitleDelay;
    const selectedHlsLevelRef = useRef(selectedHlsLevel);
    selectedHlsLevelRef.current = selectedHlsLevel;
    const selectedHlsAudioTrackRef = useRef(selectedHlsAudioTrack);
    selectedHlsAudioTrackRef.current = selectedHlsAudioTrack;
    const volumeRef = useRef(volume);
    volumeRef.current = volume;
    const mutedRef = useRef(muted);
    mutedRef.current = muted;
    const onVolumeChangeRef = useRef(onVolumeChange);
    onVolumeChangeRef.current = onVolumeChange;
    const onMutedChangeRef = useRef(onMutedChange);
    onMutedChangeRef.current = onMutedChange;

    const commitVolume = useCallback((nextVolume: number) => {
      const clamped = Math.min(1, Math.max(0, Number(nextVolume.toFixed(2))));
      if (onVolumeChangeRef.current) onVolumeChangeRef.current(clamped);
      else setInternalVolume(clamped);
    }, []);

    const commitMuted = useCallback((nextMuted: boolean) => {
      if (onMutedChangeRef.current) onMutedChangeRef.current(nextMuted);
      else setInternalMuted(nextMuted);
    }, []);

    const onErrorChangeRef = useRef(onErrorChange);
    onErrorChangeRef.current = onErrorChange;
    const onStreamFatalErrorRef = useRef(onStreamFatalError);
    onStreamFatalErrorRef.current = onStreamFatalError;
    const onPlaybackRateChangeRef = useRef(onPlaybackRateChange);
    onPlaybackRateChangeRef.current = onPlaybackRateChange;
    const onAspectModeChangeRef = useRef(onAspectModeChange);
    onAspectModeChangeRef.current = onAspectModeChange;
    const onHlsLevelsChangeRef = useRef(onHlsLevelsChange);
    onHlsLevelsChangeRef.current = onHlsLevelsChange;
    const onHlsAudioTracksChangeRef = useRef(onHlsAudioTracksChange);
    onHlsAudioTracksChangeRef.current = onHlsAudioTracksChange;

    const cueOriginalsRef = useRef(new WeakMap<object, { startTime: number; endTime: number }>());
    const hudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const rippleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const bufferingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hold2xRef = useRef(false);
    const suppressClickRef = useRef(false);
    const lastTapRef = useRef<{ time: number; zone: TapZone } | null>(null);
    const isPlayingRef = useRef(isPlaying);
    isPlayingRef.current = isPlaying;
    const menuOpenRef = useRef(menuOpen);
    menuOpenRef.current = menuOpen;

    const showOsd = useCallback((text: string, durationMs = 1100) => {
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
      setOsd({ text, key: Date.now() });
      osdTimerRef.current = setTimeout(() => setOsd(null), durationMs);
    }, []);
    const showOsdRef = useRef(showOsd);
    showOsdRef.current = showOsd;

    const showSeekRipple = useCallback((side: 'left' | 'right', delta: number) => {
      if (rippleTimerRef.current) clearTimeout(rippleTimerRef.current);
      setSeekRipple((prev) => ({
        side,
        total: prev && prev.side === side ? prev.total + delta : delta,
        key: Date.now(),
      }));
      rippleTimerRef.current = setTimeout(() => setSeekRipple(null), 700);
    }, []);

    const wakeHud = useCallback(() => {
      setHudVisible(true);
      if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
      if (isPlayingRef.current && !menuOpenRef.current) {
        hudTimerRef.current = setTimeout(() => {
          if (isPlayingRef.current && !menuOpenRef.current) {
            setHudVisible(false);
          }
        }, HUD_HIDE_DELAY_MS);
      }
    }, []);

    useEffect(() => {
      if (!isPlaying || menuOpen) {
        if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
        setHudVisible(true);
      } else {
        wakeHud();
      }
    }, [isPlaying, menuOpen, wakeHud]);

    useEffect(() => {
      if (osdNotice) showOsd(osdNotice);
    }, [osdNotice, showOsd]);

    useEffect(() => {
      setPipSupported(typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled));
      const onFullscreenChange = () => {
        const active = Boolean(getNativeFullscreenElement());
        setNativeFullscreen(active);
        if (active) {
          setPseudoFullscreen(false);
        }
      };
      const element = video.current;
      const onWebkitBeginFullscreen = () => {
        setNativeFullscreen(true);
        setPseudoFullscreen(false);
      };
      const onWebkitEndFullscreen = () => {
        setNativeFullscreen(false);
      };
      const onEnterPiP = () => setIsPiP(true);
      const onLeavePiP = () => setIsPiP(false);
      document.addEventListener('fullscreenchange', onFullscreenChange);
      document.addEventListener('webkitfullscreenchange', onFullscreenChange);
      element?.addEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen);
      element?.addEventListener('webkitendfullscreen', onWebkitEndFullscreen);
      element?.addEventListener('enterpictureinpicture', onEnterPiP);
      element?.addEventListener('leavepictureinpicture', onLeavePiP);
      return () => {
        document.removeEventListener('fullscreenchange', onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
        element?.removeEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen);
        element?.removeEventListener('webkitendfullscreen', onWebkitEndFullscreen);
        element?.removeEventListener('enterpictureinpicture', onEnterPiP);
        element?.removeEventListener('leavepictureinpicture', onLeavePiP);
      };
    }, []);

    useEffect(() => {
      if (!pseudoFullscreen) return;
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setPseudoFullscreen(false);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => {
        document.body.style.overflow = prevOverflow;
        window.removeEventListener('keydown', onKeyDown);
      };
    }, [pseudoFullscreen]);

    const scheduleBuffering = useCallback(() => {
      if (bufferingTimerRef.current) return;
      bufferingTimerRef.current = setTimeout(() => {
        bufferingTimerRef.current = null;
        setIsBuffering(true);
      }, BUFFERING_SHOW_DELAY_MS);
    }, []);

    const clearBuffering = useCallback(() => {
      if (bufferingTimerRef.current) {
        clearTimeout(bufferingTimerRef.current);
        bufferingTimerRef.current = null;
      }
      setIsBuffering(false);
    }, []);

    useEffect(() => {
      return () => {
        if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
        if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
        if (rippleTimerRef.current) clearTimeout(rippleTimerRef.current);
        if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
        if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
        if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
      };
    }, []);

    const applyDelayToShowingTracks = useCallback(
      (element: HTMLVideoElement | null, delay: number) => {
        if (!element || !element.textTracks) return;
        for (let i = 0; i < element.textTracks.length; i += 1) {
          const track = element.textTracks[i];
          if (!track || track.mode !== 'showing') continue;
          applySubtitleDelayToCues(track.cues, cueOriginalsRef.current, delay);
        }
      },
      [],
    );

    const syncTextTracks = useCallback(
      (element: HTMLVideoElement | null) => {
        if (!element) return;
        const trackEls = Array.from(element.querySelectorAll('track'));
        const hasElementTracks = trackEls.some((el) => Boolean(el.track));
        if (hasElementTracks) {
          const matched = new Set<TextTrack>();
          for (const trackEl of trackEls) {
            const track = trackEl.track;
            if (!track) continue;
            const shouldShow = Boolean(
              activeSubtitleUrl && trackEl.getAttribute('src') === activeSubtitleUrl,
            );
            track.mode = shouldShow ? 'showing' : 'disabled';
            matched.add(track);
            if (shouldShow) {
              applySubtitleDelayToCues(
                track.cues,
                cueOriginalsRef.current,
                subtitleDelayRef.current,
              );
            }
          }
          if (element.textTracks) {
            for (let i = 0; i < element.textTracks.length; i += 1) {
              const track = element.textTracks[i];
              if (!track || matched.has(track)) continue;
              track.mode = 'disabled';
            }
          }
          return;
        }
        if (!element.textTracks) return;
        for (let i = 0; i < element.textTracks.length; i += 1) {
          const track = element.textTracks[i];
          const src = trackEls[i]?.getAttribute('src') ?? subtitles[i]?.url ?? null;
          if (!track) continue;
          const shouldShow = Boolean(activeSubtitleUrl && src === activeSubtitleUrl);
          track.mode = shouldShow ? 'showing' : 'disabled';
          if (shouldShow) {
            applySubtitleDelayToCues(track.cues, cueOriginalsRef.current, subtitleDelayRef.current);
          }
        }
      },
      [activeSubtitleUrl, subtitles],
    );
    const syncTextTracksRef = useRef(syncTextTracks);
    syncTextTracksRef.current = syncTextTracks;

    useEffect(() => {
      onErrorChangeRef.current?.(failed);
    }, [failed]);

    useEffect(() => {
      syncTextTracks(video.current);
    }, [syncTextTracks]);

    useEffect(() => {
      applyDelayToShowingTracks(video.current, subtitleDelay);
    }, [subtitleDelay, applyDelayToShowingTracks]);

    useEffect(() => {
      const element = video.current;
      if (!element) return;
      if (element.volume !== volume) element.volume = volume;
      if (element.muted !== muted) element.muted = muted;
    }, [volume, muted]);

    useEffect(() => {
      const element = video.current;
      if (!element || hold2xRef.current) return;
      element.playbackRate = playbackRate;
    }, [playbackRate]);

    useEffect(() => {
      const hls = hlsRef.current;
      if (!hls) return;
      hls.currentLevel = selectedHlsLevel;
    }, [selectedHlsLevel]);

    useEffect(() => {
      const hls = hlsRef.current;
      if (!hls || selectedHlsAudioTrack < 0) return;
      hls.audioTrack = selectedHlsAudioTrack;
    }, [selectedHlsAudioTrack]);

    const handleSetPlaybackRate = useCallback(
      (rate: number) => {
        const parsed = parsePlaybackRate(rate);
        if (onPlaybackRateChangeRef.current) {
          onPlaybackRateChangeRef.current(parsed);
        } else {
          setInternalRate(parsed);
        }
        if (video.current && !hold2xRef.current) {
          video.current.playbackRate = parsed;
        }
        showOsd(formatPlaybackRate(parsed));
      },
      [showOsd],
    );

    const handleCycleAspectMode = useCallback(() => {
      const next = nextAspectMode(aspectModeRef.current);
      if (onAspectModeChangeRef.current) {
        onAspectModeChangeRef.current(next);
      } else {
        setInternalAspect(next);
      }
      showOsd(`Aspect: ${aspectModeLabel(next)}`);
    }, [showOsd]);

    const handleSetSubtitleSize = useCallback(
      (size: SubtitleSize) => {
        if (onSubtitleSizeChange) {
          onSubtitleSizeChange(size);
        } else {
          setInternalSubSize(size);
        }
        showOsd(`Subtitles: ${size}`);
      },
      [onSubtitleSizeChange, showOsd],
    );

    const handleSetSubtitleDelay = useCallback(
      (nextDelay: number) => {
        const clamped = clampSubtitleDelay(nextDelay);
        setSubtitleDelay(clamped);
        applyDelayToShowingTracks(video.current, clamped);
      },
      [applyDelayToShowingTracks],
    );

    const handleSelectHlsLevel = useCallback(
      (level: number) => {
        if (onSelectHlsLevel) {
          onSelectHlsLevel(level);
        } else {
          setInternalHlsLevel(level);
        }
        if (hlsRef.current) {
          hlsRef.current.currentLevel = level;
        }
        const label =
          level === -1 ? 'Auto' : (hlsLevels.find((item) => item.index === level)?.label ?? 'Auto');
        showOsd(`Quality: ${label}`);
      },
      [hlsLevels, onSelectHlsLevel, showOsd],
    );

    const handleSelectHlsAudioTrack = useCallback(
      (trackId: number) => {
        if (onSelectHlsAudioTrack) {
          onSelectHlsAudioTrack(trackId);
        } else {
          setInternalHlsAudioTrack(trackId);
        }
        if (hlsRef.current) {
          hlsRef.current.audioTrack = trackId;
        }
        const label = hlsAudioTracks.find((t) => t.id === trackId)?.name;
        if (label) showOsd(`Audio: ${label}`);
      },
      [hlsAudioTracks, onSelectHlsAudioTrack, showOsd],
    );

    const togglePlay = useCallback(() => {
      const element = video.current;
      if (!element) return;
      wakeHud();
      if (element.paused) {
        void Promise.resolve(element.play?.()).catch(() => {});
      } else {
        element.pause?.();
      }
    }, [wakeHud]);

    const seekTo = useCallback(
      (targetSeconds: number) => {
        const element = video.current;
        if (!element) return;
        const maxTime =
          Number.isFinite(element.duration) && element.duration > 0 ? element.duration : Infinity;
        const clamped = Math.min(maxTime, Math.max(0, targetSeconds));
        element.currentTime = clamped;
        setCurrentTime(clamped);
        wakeHud();
      },
      [wakeHud],
    );

    const seekBy = useCallback(
      (deltaSeconds: number) => {
        const element = video.current;
        if (!element) return;
        const maxTime =
          Number.isFinite(element.duration) && element.duration > 0 ? element.duration : Infinity;
        const nextTime = Math.min(maxTime, Math.max(0, element.currentTime + deltaSeconds));
        element.currentTime = nextTime;
        setCurrentTime(nextTime);
        wakeHud();
      },
      [wakeHud],
    );

    const skipIntro = useCallback(() => {
      const step = skipIntroSecRef.current;
      seekBy(step);
      showOsd(`+${step}s`);
    }, [seekBy, showOsd]);

    const toggleMute = useCallback(() => {
      const element = video.current;
      if (!element) return;
      element.muted = !element.muted;
      commitMuted(element.muted);
      showOsd(element.muted ? 'Muted' : `Volume ${Math.round(element.volume * 100)}%`);
      wakeHud();
    }, [commitMuted, showOsd, wakeHud]);

    const setPlayerVolume = useCallback(
      (nextVolume: number) => {
        const element = video.current;
        if (!element) return;
        const clamped = Math.min(1, Math.max(0, Number(nextVolume.toFixed(2))));
        element.volume = clamped;
        element.muted = clamped === 0;
        commitVolume(clamped);
        commitMuted(clamped === 0);
        wakeHud();
      },
      [commitMuted, commitVolume, wakeHud],
    );

    const adjustVolume = useCallback(
      (delta: number) => {
        const element = video.current;
        if (!element) return;
        const base = element.muted ? 0 : element.volume;
        const clamped = Math.min(1, Math.max(0, Number((base + delta).toFixed(2))));
        element.volume = clamped;
        element.muted = clamped === 0;
        commitVolume(clamped);
        commitMuted(clamped === 0);
        showOsd(clamped === 0 ? 'Muted' : `Volume ${Math.round(clamped * 100)}%`);
        wakeHud();
      },
      [commitMuted, commitVolume, showOsd, wakeHud],
    );

    const togglePiP = useCallback(() => {
      const element = video.current;
      if (!element || typeof document === 'undefined' || !document.pictureInPictureEnabled) return;
      if (document.pictureInPictureElement) {
        void Promise.resolve(document.exitPictureInPicture?.()).catch(() => {});
      } else if (typeof element.requestPictureInPicture === 'function') {
        void Promise.resolve(element.requestPictureInPicture()).catch(() => {
          toast({
            variant: 'destructive',
            description: 'Picture-in-Picture is unavailable for this video.',
          });
        });
      }
    }, []);

    const toggleFullscreen = useCallback(() => {
      const element = video.current as WebkitFullscreenVideo | null;
      const container = containerRef.current as FullscreenElement | null;
      if (!element && !container) return;
      wakeHud();

      if (pseudoFullscreenRef.current) {
        setPseudoFullscreen(false);
        return;
      }

      const doc = document as FullscreenDocument;
      if (getNativeFullscreenElement()) {
        const exit =
          typeof doc.exitFullscreen === 'function'
            ? doc.exitFullscreen()
            : typeof doc.webkitExitFullscreen === 'function'
              ? doc.webkitExitFullscreen()
              : undefined;
        void Promise.resolve(exit).catch(() => {
          setNativeFullscreen(false);
        });
        return;
      }

      if (
        element?.webkitDisplayingFullscreen &&
        typeof element.webkitExitFullscreen === 'function'
      ) {
        try {
          element.webkitExitFullscreen();
        } catch {
          setNativeFullscreen(false);
        }
        return;
      }

      const activateFallback = () => {
        setPseudoFullscreen(true);
      };

      const tryNative = (fn: () => Promise<void> | void): boolean => {
        try {
          const result = fn();
          if (result && typeof (result as Promise<void>).then === 'function') {
            void (result as Promise<void>).catch(() => {
              activateFallback();
            });
          }
          return true;
        } catch {
          return false;
        }
      };

      if (container && typeof container.requestFullscreen === 'function') {
        if (tryNative(() => container.requestFullscreen())) return;
      }
      if (container && typeof container.webkitRequestFullscreen === 'function') {
        if (tryNative(() => container.webkitRequestFullscreen!())) return;
      }
      if (element && typeof element.requestFullscreen === 'function') {
        if (tryNative(() => element.requestFullscreen())) return;
      }
      if (element && typeof element.webkitEnterFullscreen === 'function') {
        if (tryNative(() => element.webkitEnterFullscreen!())) return;
      }

      activateFallback();
    }, [wakeHud]);

    const handleScreenshot = useCallback(() => {
      const element = video.current;
      if (!element || element.videoWidth <= 0 || element.videoHeight <= 0) {
        toast({ description: 'Wait for the video to load first.' });
        return;
      }
      try {
        const canvas = document.createElement('canvas');
        canvas.width = element.videoWidth;
        canvas.height = element.videoHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Canvas unavailable');
        }
        ctx.drawImage(element, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/png');
        const safePrefix = (screenshotLabel || 'episode')
          .toLowerCase()
          .replace(/[^a-z0-9-_]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const timestamp = formatTimecode(element.currentTime).replace(/:/g, '-');
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = `${safePrefix || 'episode'}-${timestamp}.png`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        showOsd('Screenshot saved');
        toast({ description: 'Screenshot saved' });
      } catch {
        toast({
          variant: 'destructive',
          description: "This stream doesn't allow screenshots.",
        });
      }
    }, [screenshotLabel, showOsd]);

    const adjustPlaybackRate = useCallback(
      (direction: -1 | 1) => {
        const next = stepPlaybackRate(playbackRateRef.current, direction);
        handleSetPlaybackRate(next);
      },
      [handleSetPlaybackRate],
    );

    useImperativeHandle(
      ref,
      () => ({
        togglePlay,
        seekBy,
        toggleMute,
        toggleFullscreen,
        getVideoElement: () => video.current,
        skipIntro,
        cycleAspectMode: handleCycleAspectMode,
        adjustPlaybackRate,
        adjustVolume,
        togglePiP,
      }),
      [
        togglePlay,
        seekBy,
        toggleMute,
        toggleFullscreen,
        skipIntro,
        handleCycleAspectMode,
        adjustPlaybackRate,
        adjustVolume,
        togglePiP,
      ],
    );

    const streamUrl = stream?.url ?? null;
    const streamType = stream?.type ?? null;
    const seekPreview = useSeekPreview({
      streamUrl,
      streamType,
      duration,
      hoverTime: hoverSeekTime,
    });

    // Keyed on primitive streamUrl/streamType so parent re-renders never tear down the session.
    useEffect(() => {
      const element = video.current;
      if (!element || !streamUrl || !streamType) return;
      setFailed(null);
      setBufferedEnd(0);
      setBufferedRanges([]);
      clearBuffering();
      setHlsLevels([]);
      setActiveHlsLevel(-1);
      setInternalHlsLevel(-1);
      setHlsAudioTracks([]);
      setInternalHlsAudioTrack(-1);
      onHlsLevelsChangeRef.current?.([], -1);
      onHlsAudioTracksChangeRef.current?.([], -1);

      let destroyed = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let detach = () => {};
      const compatAudio = compatAudioUrl === streamUrl || !supportsNativeAacAudio();
      const effectiveStreamUrl = compatAudio ? withCompatAudioUrl(streamUrl) : streamUrl;
      let audioCodecNoticeShown = false;
      element.volume = volumeRef.current;
      element.muted = mutedRef.current;

      const handleFatalStreamFailure = (message: string) => {
        if (destroyed) return;
        const handled = onStreamFatalErrorRef.current?.(clampedIndex, message) ?? false;
        if (!handled) {
          setFailed(message);
        }
      };

      const initialSeekPending = resumeFrom.current > 0;
      let seekApplied = !initialSeekPending;
      let playbackStarted = false;
      const markStarted = () => {
        playbackStarted = true;
      };
      element.addEventListener('play', markStarted);

      const onMetadata = () => {
        if (resumeFrom.current > 0) {
          element.currentTime = resumeFrom.current;
        }
        seekApplied = true;
        if (!hold2xRef.current) {
          element.playbackRate = playbackRateRef.current;
        }
        if (Number.isFinite(element.duration) && element.duration > 0) {
          setDuration(element.duration);
        }
        updateBufferedRef.current(element);
        syncTextTracksRef.current(element);
        const shouldPlay = switchedRef.current ? wasPlayingRef.current : autoPlayRef.current;
        if (shouldPlay) {
          void Promise.resolve(element.play?.()).catch(() => {});
        }
      };
      element.addEventListener('loadedmetadata', onMetadata, { once: true });
      initialSeekPendingRef.current = () => !seekApplied;

      // Prefer hls.js (MSE) whenever supported — even on browsers where `canPlayType` returns
      // `"maybe"` for `application/vnd.apple.mpegurl` (modern Chromium/Electron's built-in HLS
      // player reports `video.buffered` as `0..duration` immediately and bypasses HLS quality,
      // audio-track, and compat-audio controls). Fall back to native HLS only when MSE / hls.js
      // is unavailable (e.g. iOS Safari).
      if (streamType === 'hls') {
        void import('hls.js')
          .then(({ default: Hls }) => {
            if (destroyed) return;
            if (!Hls.isSupported()) {
              if (element.canPlayType('application/vnd.apple.mpegurl')) {
                element.src = effectiveStreamUrl;
                detach = () => {
                  element.removeAttribute('src');
                  element.load();
                };
                return;
              }
              handleFatalStreamFailure("This browser can't play this video.");
              return;
            }

            let networkRetries = 0;
            let mediaRetries = 0;

            const hls = new Hls({
              enableWorker: true,
              startPosition: resumeFrom.current > 0 ? resumeFrom.current : -1,
              maxBufferLength: 60,
              maxMaxBufferLength: 180,
              startFragPrefetch: true,
              fragLoadingMaxRetry: 4,
              manifestLoadingMaxRetry: 3,
              levelLoadingMaxRetry: 3,
            });
            hlsRef.current = hls as unknown as HlsInstanceLike;

            const publishLevels = () => {
              if (destroyed) return;
              const normalized = buildHlsQualityLevels(hls.levels ?? []);
              const currentLvl = typeof hls.currentLevel === 'number' ? hls.currentLevel : -1;
              setHlsLevels(normalized);
              setActiveHlsLevel(currentLvl);
              onHlsLevelsChangeRef.current?.(normalized, currentLvl);
            };

            const publishAudioTracks = () => {
              if (destroyed) return;
              const tracks: HlsAudioTrackInfo[] = (hls.audioTracks ?? []).map((track, idx) => ({
                id: typeof track.id === 'number' ? track.id : idx,
                name: track.name?.trim() || track.lang?.trim() || `Audio ${idx + 1}`,
                lang: track.lang,
                default: track.default,
              }));
              const currentAudio = typeof hls.audioTrack === 'number' ? hls.audioTrack : -1;
              setHlsAudioTracks(tracks);
              setInternalHlsAudioTrack(currentAudio);
              onHlsAudioTracksChangeRef.current?.(tracks, currentAudio);
            };

            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              const desiredLevel = selectedHlsLevelRef.current;
              if (desiredLevel >= 0 && desiredLevel < (hls.levels?.length ?? 0)) {
                hls.currentLevel = desiredLevel;
              }
              const desiredAudio = selectedHlsAudioTrackRef.current;
              const tracks = hls.audioTracks ?? [];
              if (
                desiredAudio >= 0 &&
                tracks.some(
                  (track, idx) => (typeof track.id === 'number' ? track.id : idx) === desiredAudio,
                )
              ) {
                hls.audioTrack = desiredAudio;
              }
              publishLevels();
              publishAudioTracks();
            });

            hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
              if (destroyed) return;
              const lvl = typeof data?.level === 'number' ? data.level : -1;
              setActiveHlsLevel(lvl);
              const normalized = buildHlsQualityLevels(hls.levels ?? []);
              onHlsLevelsChangeRef.current?.(normalized, lvl);
            });

            hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
              publishAudioTracks();
            });

            hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
              if (destroyed) return;
              const trackId = typeof data?.id === 'number' ? data.id : -1;
              setInternalHlsAudioTrack(trackId);
              const tracks: HlsAudioTrackInfo[] = (hls.audioTracks ?? []).map((track, idx) => ({
                id: typeof track.id === 'number' ? track.id : idx,
                name: track.name?.trim() || track.lang?.trim() || `Audio ${idx + 1}`,
                lang: track.lang,
                default: track.default,
              }));
              onHlsAudioTracksChangeRef.current?.(tracks, trackId);
            });

            hls.on(Hls.Events.FRAG_LOADED, () => {
              networkRetries = 0;
              mediaRetries = 0;
            });

            hls.on(Hls.Events.FRAG_BUFFERED, () => {
              if (!destroyed) updateBufferedRef.current(element);
            });

            hls.on(Hls.Events.BUFFER_APPENDED, () => {
              if (!destroyed) updateBufferedRef.current(element);
            });

            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (destroyed) return;

              // Stock Electron omits proprietary AAC decoders, so hls.js emits a non-fatal
              // BUFFER_ADD_CODEC_ERROR for the audio SourceBuffer and drops audio silently.
              // Switch into server compat-audio mode automatically, or notify if already active.
              const audioCodecDetail =
                Hls.ErrorDetails?.BUFFER_ADD_CODEC_ERROR ?? 'bufferAddCodecError';
              const sourceBufferName = (data as { sourceBufferName?: string } | undefined)
                ?.sourceBufferName;
              if (data?.details === audioCodecDetail && sourceBufferName === 'audio') {
                const compatUrl = withCompatAudioUrl(streamUrl);
                if (!compatAudio && compatUrl !== streamUrl) {
                  if (element.currentTime > 0) {
                    resumeFrom.current = element.currentTime;
                  }
                  setCompatAudioUrl(streamUrl);
                } else if (!audioCodecNoticeShown) {
                  audioCodecNoticeShown = true;
                  showOsdRef.current(
                    'Audio codec unsupported — install ffmpeg for desktop audio',
                    5000,
                  );
                }
                return;
              }

              if (!data?.fatal) return;

              if (
                data.type === Hls.ErrorTypes.NETWORK_ERROR &&
                networkRetries < MAX_HLS_NETWORK_RETRIES
              ) {
                networkRetries += 1;
                const backoffMs = 500 * networkRetries;
                if (retryTimer) clearTimeout(retryTimer);
                retryTimer = setTimeout(() => {
                  if (!destroyed) hls.startLoad();
                }, backoffMs);
                return;
              }

              if (
                data.type === Hls.ErrorTypes.MEDIA_ERROR &&
                mediaRetries < MAX_HLS_MEDIA_RETRIES
              ) {
                mediaRetries += 1;
                hls.recoverMediaError();
                return;
              }

              hls.destroy();
              hlsRef.current = null;
              handleFatalStreamFailure(
                'The video stopped loading. Try another server or reopen it.',
              );
            });

            hls.loadSource(effectiveStreamUrl);
            hls.attachMedia(element);
            detach = () => {
              hlsRef.current = null;
              hls.destroy();
            };
          })
          .catch(() => {
            if (!destroyed) {
              handleFatalStreamFailure("This browser can't play this video.");
            }
          });
      } else {
        element.src = effectiveStreamUrl;
        detach = () => {
          element.removeAttribute('src');
          element.load();
        };
      }

      return () => {
        destroyed = true;
        if (retryTimer) clearTimeout(retryTimer);
        if (element.currentTime > 0) {
          resumeFrom.current = element.currentTime;
        }
        wasPlayingRef.current = playbackStarted ? !element.paused : autoPlayRef.current;
        switchedRef.current = true;
        element.removeEventListener('play', markStarted);
        element.removeEventListener('loadedmetadata', onMetadata);
        detach();
      };
    }, [streamUrl, streamType, clampedIndex, compatAudioUrl, clearBuffering]);

    // End hold-to-2x safely if window loses focus while holding.
    const endHold2x = useCallback(() => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (hold2xRef.current) {
        hold2xRef.current = false;
        setHolding2x(false);
        if (video.current) {
          video.current.playbackRate = playbackRateRef.current;
        }
      }
    }, []);

    useEffect(() => {
      window.addEventListener('blur', endHold2x);
      return () => window.removeEventListener('blur', endHold2x);
    }, [endHold2x]);

    const handleSurfacePointerDown = (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      wakeHud();
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        const element = video.current;
        if (!element) return;
        hold2xRef.current = true;
        suppressClickRef.current = true;
        setHolding2x(true);
        element.playbackRate = 2;
      }, HOLD_2X_DELAY_MS);
    };

    const handleSurfacePointerUp = () => {
      endHold2x();
    };

    const handleSurfaceClick = (event: MouseEvent<HTMLDivElement>) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      wakeHud();
      const rect = event.currentTarget.getBoundingClientRect();
      const fraction = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      const zone: TapZone = fraction < 1 / 3 ? 'left' : fraction > 2 / 3 ? 'right' : 'center';
      const now = Date.now();
      const previousTap = lastTapRef.current;

      if (
        previousTap &&
        previousTap.zone === zone &&
        now - previousTap.time <= DOUBLE_TAP_WINDOW_MS
      ) {
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapRef.current = null;
        if (zone === 'left') {
          seekBy(-10);
          showSeekRipple('left', -10);
        } else if (zone === 'right') {
          seekBy(10);
          showSeekRipple('right', 10);
        } else {
          toggleFullscreen();
        }
        return;
      }

      lastTapRef.current = { time: now, zone };
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        togglePlay();
      }, 220);
    };

    const updateBuffered = useCallback((element: HTMLVideoElement) => {
      try {
        if (Number.isFinite(element.duration) && element.duration > 0) {
          setDuration(element.duration);
        }
        const ranges: BufferedRange[] = [];
        const time = Number.isFinite(element.currentTime) ? element.currentTime : 0;
        let activeEnd = 0;
        if (element.buffered && element.buffered.length > 0) {
          for (let i = 0; i < element.buffered.length; i += 1) {
            const start = element.buffered.start(i);
            const end = element.buffered.end(i);
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
            ranges.push({ start, end });
            if (time >= start - 0.5 && time <= end + 0.5) {
              activeEnd = Math.max(activeEnd, end);
            }
          }
          if (activeEnd === 0 && ranges.length > 0) {
            activeEnd = ranges[ranges.length - 1]!.end;
          }
        }
        setBufferedRanges(ranges);
        setBufferedEnd(activeEnd);
      } catch {
        // Ignore invalid range reads while reloading.
      }
    }, []);
    const updateBufferedRef = useRef(updateBuffered);
    updateBufferedRef.current = updateBuffered;

    const report = (now = false) => {
      const element = video.current;
      if (!element) return;
      setCurrentTime(element.currentTime);
      if (Number.isFinite(element.duration) && element.duration > 0) {
        setDuration(element.duration);
      }
      updateBuffered(element);
      // Do not overwrite saved resume progress with 0 while waiting for initial seek.
      if (initialSeekPendingRef.current() && element.currentTime === 0) return;
      onTime(element.currentTime, element.duration || undefined, now);
    };

    return (
      <div
        ref={setContainerNode}
        data-fullscreen={isFullscreen ? (pseudoFullscreen ? 'pseudo' : 'native') : undefined}
        onPointerMove={wakeHud}
        onPointerLeave={() => {
          endHold2x();
          if (isPlaying && !menuOpen) setHudVisible(false);
        }}
        className={cn(
          'relative select-none overflow-hidden bg-black',
          pseudoFullscreen
            ? 'fixed inset-0 z-[100] flex h-screen w-screen items-center justify-center rounded-none'
            : nativeFullscreen
              ? 'flex h-full w-full items-center justify-center rounded-none'
              : 'aspect-video w-full',
        )}
      >
        <video
          ref={video}
          playsInline
          autoPlay={autoPlay}
          crossOrigin="anonymous"
          data-subtitle-size={subtitleSize}
          className={cn(
            'episode-player-video block h-full w-full bg-black',
            aspectModeClass(aspectMode),
          )}
          onTimeUpdate={() => report()}
          onProgress={(event) => updateBuffered(event.currentTarget)}
          onDurationChange={(event) => {
            const d = event.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
            updateBuffered(event.currentTarget);
          }}
          onPlay={(event) => {
            setIsPlaying(true);
            clearBuffering();
            updateBuffered(event.currentTarget);
            if (video.current && !hold2xRef.current) {
              video.current.playbackRate = playbackRateRef.current;
            }
          }}
          onPlaying={(event) => {
            setIsPlaying(true);
            clearBuffering();
            updateBuffered(event.currentTarget);
          }}
          onPause={() => {
            setIsPlaying(false);
            clearBuffering();
            report(true);
          }}
          onWaiting={scheduleBuffering}
          onLoadedData={(event) => updateBuffered(event.currentTarget)}
          onCanPlay={(event) => {
            clearBuffering();
            updateBuffered(event.currentTarget);
          }}
          onSeeked={(event) => {
            clearBuffering();
            updateBuffered(event.currentTarget);
            report(true);
          }}
          onVolumeChange={(event) => {
            commitVolume(event.currentTarget.volume);
            commitMuted(event.currentTarget.muted);
          }}
          onEnded={() => {
            setIsPlaying(false);
            report(true);
            onEnded();
          }}
          onError={(event) => {
            const element = event.currentTarget;
            // When hls.js is attached, Hls.Events.ERROR manages retries and fatal failover;
            // firing native <video onError> here would prematurely abort hls.js recovery.
            if (hlsRef.current || !element.getAttribute('src')) return;
            const message = 'The video could not be played. Try another server.';
            const handled = onStreamFatalErrorRef.current?.(clampedIndex, message) ?? false;
            if (!handled) {
              setFailed(message);
            }
          }}
        >
          {subtitles.map((track) => (
            <track
              key={track.url}
              kind="subtitles"
              src={track.url}
              srcLang={track.lang}
              label={track.lang}
              default={activeSubtitleUrl === track.url}
              onLoad={() => applyDelayToShowingTracks(video.current, subtitleDelayRef.current)}
            />
          ))}
        </video>

        <div
          data-testid="player-gesture-surface"
          onPointerDown={handleSurfacePointerDown}
          onPointerUp={handleSurfacePointerUp}
          onPointerCancel={handleSurfacePointerUp}
          onClick={handleSurfaceClick}
          className={cn(
            'absolute inset-0 z-10',
            isFullscreen && !hudVisible && isPlaying && !menuOpen
              ? 'cursor-none'
              : 'cursor-pointer',
          )}
        />

        {holding2x && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute left-1/2 top-4 z-30 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/80 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg ring-1 ring-white/15 backdrop-blur"
          >
            <FastForward className="h-3.5 w-3.5 text-primary" aria-hidden />
            <span>2x »</span>
          </div>
        )}

        {osd && !holding2x && (
          <div
            key={osd.key}
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute left-1/2 top-4 z-30 -translate-x-1/2 rounded-full bg-black/80 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg ring-1 ring-white/15 backdrop-blur"
          >
            {osd.text}
          </div>
        )}

        {seekRipple && (
          <div
            key={seekRipple.key}
            aria-hidden
            className={cn(
              'pointer-events-none absolute top-1/2 z-30 flex -translate-y-1/2 flex-col items-center justify-center rounded-full bg-black/65 px-5 py-4 text-white shadow-lg ring-1 ring-white/15 backdrop-blur-sm',
              seekRipple.side === 'left' ? 'left-[14%]' : 'right-[14%]',
            )}
          >
            {seekRipple.side === 'left' ? (
              <RotateCcw className="h-6 w-6" />
            ) : (
              <RotateCw className="h-6 w-6" />
            )}
            <span className="mt-1 text-xs font-semibold tabular-nums">
              {seekRipple.total > 0 ? `+${seekRipple.total}s` : `${seekRipple.total}s`}
            </span>
          </div>
        )}

        {isBuffering && !failed && (
          <div
            aria-label="Buffering"
            className="pointer-events-none absolute inset-0 z-20 grid place-items-center"
          >
            <span className="grid h-14 w-14 place-items-center rounded-full bg-black/60 text-white backdrop-blur-sm">
              <Loader2 className="h-7 w-7 animate-spin" aria-hidden />
            </span>
          </div>
        )}

        {!isPlaying && !isBuffering && !failed && (
          <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
            <span className="grid h-16 w-16 place-items-center rounded-full bg-black/55 text-white shadow-xl ring-1 ring-white/20 backdrop-blur-sm transition">
              <Play className="ml-1 h-7 w-7 fill-current" aria-hidden />
            </span>
          </div>
        )}

        <PlayerControls
          visible={hudVisible || !isPlaying || menuOpen}
          isPlaying={isPlaying}
          currentTime={currentTime}
          duration={duration}
          bufferedEnd={bufferedEnd}
          bufferedRanges={bufferedRanges}
          volume={volume}
          muted={muted}
          isFullscreen={isFullscreen}
          pipSupported={pipSupported}
          isPiP={isPiP}
          playbackRate={playbackRate}
          aspectMode={aspectMode}
          skipIntroSec={skipIntroSec}
          hasSubtitles={Boolean(activeSubtitleUrl)}
          subtitleSize={subtitleSize}
          subtitleDelay={subtitleDelay}
          hlsLevels={hlsLevels}
          selectedHlsLevel={selectedHlsLevel}
          activeHlsLevel={activeHlsLevel}
          hlsAudioTracks={hlsAudioTracks}
          selectedHlsAudioTrack={selectedHlsAudioTrack}
          onTogglePlay={togglePlay}
          onSeekTo={seekTo}
          onSkipIntro={skipIntro}
          onToggleMute={toggleMute}
          onVolumeChange={setPlayerVolume}
          onPlaybackRateChange={handleSetPlaybackRate}
          onCycleAspectMode={handleCycleAspectMode}
          onSubtitleSizeChange={handleSetSubtitleSize}
          onSubtitleDelayChange={handleSetSubtitleDelay}
          onSelectHlsLevel={handleSelectHlsLevel}
          onSelectHlsAudioTrack={handleSelectHlsAudioTrack}
          onScreenshot={handleScreenshot}
          onTogglePiP={togglePiP}
          onToggleFullscreen={toggleFullscreen}
          theater={theater}
          onToggleTheater={onToggleTheater}
          previewThumbnail={seekPreview.thumbnailUrl}
          previewLoading={seekPreview.loading}
          previewAvailable={seekPreview.available}
          onHoverTimeChange={setHoverSeekTime}
          onMenuOpenChange={setMenuOpen}
          onWakeHud={wakeHud}
          portalContainer={containerEl}
        />

        {failed && (
          <p
            role="alert"
            className="absolute inset-x-4 top-4 z-30 rounded-xl bg-black/80 px-3 py-2 text-sm text-white backdrop-blur"
          >
            {failed}
          </p>
        )}
      </div>
    );
  },
);
