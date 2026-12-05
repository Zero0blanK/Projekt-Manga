'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import {
  getDownloadedEpisodeMedia,
  getEpisodeStreams,
  getMangaChapters,
  initiateDownload,
  type MangaChapterRecord,
} from '@projekt-manga/api-client';
import type { EpisodeStreams } from '@projekt-manga/types';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Film,
  HardDrive,
  Play,
  Radio,
  X,
} from 'lucide-react';
import { Cover } from '@/components/cover';
import { refreshDownloads as refreshDownloadStore } from '@/components/downloads/row-data';
import {
  EmptyState,
  ErrorState,
  GenrePillList,
  StatusPill,
  formatNextAiringCountdown,
} from '@/components/media';
import { EpisodePlayer, type EpisodePlayerHandle } from '@/components/player/episode-player';
import { useEpisodeProgress } from '@/components/player/use-episode-progress';
import { WatchEpisodeRail } from '@/components/player/watch-episode-rail';
import { WatchServerRow } from '@/components/player/watch-server-row';
import { WatchToolbar, type EpisodeDownloadState } from '@/components/player/watch-toolbar';
import {
  DEFAULT_SKIP_INTRO_SEC,
  availableAudioTracks,
  buildWatchHref,
  detectStreamAudioTrack,
  episodeLabel,
  extraEpisodeName,
  filterStreamsByAudioTrack,
  isEditableTarget,
  labelStreams,
  parseAspectMode,
  parseAutoFallback,
  parseAutoNext,
  parseTheater,
  parseAutoPlay,
  parsePlaybackRate,
  parseSkipIntroSec,
  parseSubtitleSize,
  pickNextFallbackStreamIndex,
  resolveTitleHref,
  shouldPrefetchNextEpisode,
  WATCH_LAYOUT_SETTING,
  type AspectMode,
  type AudioTrack,
  type HlsAudioTrackInfo,
  type HlsQualityLevel,
  type SubtitleSize,
} from '@/components/player/watch-helpers';
import { WatchTitleDetails } from '@/components/player/watch-title-details';
import { WatchRelatedPanels } from '@/components/player/watch-related-panels';
import { toast } from '@/hooks/use-toast';
import { useSetting } from '@/lib/app-store';
import { kindOf } from '@/lib/content-kinds';
import { setTitleInLibrary } from '@/lib/library-store';
import type { Manga } from '@/lib/manga-data';
import { hasNavigatedInApp } from '@/lib/nav-history';
import { useProfilePreference } from '@/lib/profile-preferences';
import { onQueryClientClear, queryClient, queryKeys } from '@/lib/query-client';
import { invalidateDownloads, useDownloads } from '@/lib/shared-queries';
import { useTitleMetadata } from '@/lib/use-anime-metadata';
import { useWakeLock } from '@/lib/use-wake-lock';
import { cn } from '@/lib/utils';
import { pickEpisode, resumeAt } from '@/lib/watch';

/** Seconds the "Up next" card waits before playing the next episode. */
const UP_NEXT_SECONDS = 5;

/** Character threshold above which the synopsis shows a "Show more / Show less" toggle. */
const SYNOPSIS_CLAMP_THRESHOLD = 160;

/** Maximum resolved episode stream responses kept across watch visits. */
const MAX_STREAM_CACHE = 24;

/** Stream URLs expire upstream, so cached resolutions stay warm for 20 minutes. */
const STREAM_CACHE_TTL_MS = 20 * 60_000;

interface CachedEpisodeStreams {
  value: EpisodeStreams;
  cachedAt: number;
}

const episodeStreamCache = new Map<string, CachedEpisodeStreams>();
const inflightStreamPrefetches = new Map<string, Promise<EpisodeStreams>>();

function readCachedStreams(key: string): EpisodeStreams | null {
  const entry = episodeStreamCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > STREAM_CACHE_TTL_MS) {
    episodeStreamCache.delete(key);
    return null;
  }
  // Refresh LRU recency on hit.
  episodeStreamCache.delete(key);
  episodeStreamCache.set(key, entry);
  return entry.value;
}

function writeCachedStreams(key: string, value: EpisodeStreams): void {
  if (episodeStreamCache.has(key)) {
    episodeStreamCache.delete(key);
  } else if (episodeStreamCache.size >= MAX_STREAM_CACHE) {
    const oldest = episodeStreamCache.keys().next().value;
    if (oldest !== undefined) episodeStreamCache.delete(oldest);
  }
  episodeStreamCache.set(key, { value, cachedAt: Date.now() });
}

export function clearEpisodeStreamCache(): void {
  episodeStreamCache.clear();
  inflightStreamPrefetches.clear();
}

onQueryClientClear(clearEpisodeStreamCache);

export function WatchPageClient({ manga }: { manga: Manga }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requested = searchParams.get('ep');
  // From a source preview: the source's own key, before the episode's row id is known.
  const requestedKey = searchParams.get('key');
  const from = searchParams.get('from');

  const [canGoBackInApp, setCanGoBackInApp] = useState(false);
  const [retry, setRetry] = useState(0);
  const [streams, setStreams] = useState<EpisodeStreams | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [selectedStreamIndex, setSelectedStreamIndex] = useState(0);
  const [audioTrack, setAudioTrack] = useState<AudioTrack | null>(null);
  const [selectedSubtitleUrl, setSelectedSubtitleUrl] = useState<string | null>(null);
  const [hlsLevels, setHlsLevels] = useState<HlsQualityLevel[]>([]);
  const [activeHlsLevel, setActiveHlsLevel] = useState(-1);
  const [selectedHlsLevel, setSelectedHlsLevel] = useState(-1);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<HlsAudioTrackInfo[]>([]);
  const [selectedHlsAudioTrack, setSelectedHlsAudioTrack] = useState(-1);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [upNext, setUpNext] = useState<number | null>(null);
  const [dimLights, setDimLights] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [inLibrary, setInLibrary] = useState(manga.inLibrary);
  const [libraryPending, setLibraryPending] = useState(false);
  const [synopsisExpanded, setSynopsisExpanded] = useState(false);
  const [playingOffline, setPlayingOffline] = useState(false);
  const [preferLive, setPreferLive] = useState(false);
  const [downloadQueuedLocal, setDownloadQueuedLocal] = useState(false);

  const { data: allDownloads } = useDownloads();

  // Shared player preferences (matching Settings › Player keys and defaults).
  const [autoPlay, setAutoPlay] = useProfilePreference('watch-auto-play', parseAutoPlay, true);
  const [autoNext, setAutoNext] = useProfilePreference('watch-auto-next', parseAutoNext, true);
  const [theater, setTheater] = useProfilePreference('watch-theater', parseTheater, false);
  const [autoFallback, setAutoFallback] = useProfilePreference(
    'watch-auto-fallback',
    parseAutoFallback,
    true,
  );
  const [playbackRate, setPlaybackRate] = useProfilePreference(
    'watch-playback-rate',
    parsePlaybackRate,
    1,
  );
  const [aspectMode, setAspectMode] = useProfilePreference<AspectMode>(
    'watch-aspect-mode',
    parseAspectMode,
    'contain',
  );
  const [skipIntroSec] = useProfilePreference(
    'watch-skip-intro-sec',
    parseSkipIntroSec,
    DEFAULT_SKIP_INTRO_SEC,
  );
  const [subtitleSize, setSubtitleSize] = useProfilePreference<SubtitleSize>(
    'watch-subtitle-size',
    parseSubtitleSize,
    'medium',
  );

  const panels = useSetting(WATCH_LAYOUT_SETTING, 'Panels') === 'Panels';
  const { data: metadata } = useTitleMetadata(
    { title: manga.title, kind: kindOf(manga), mangaId: manga.inLibrary ? manga.id : undefined },
    panels,
  );

  const playerRef = useRef<EpisodePlayerHandle>(null);
  const audioTrackRef = useRef<AudioTrack | null>(audioTrack);
  audioTrackRef.current = audioTrack;
  const autoFallbackRef = useRef(autoFallback);
  autoFallbackRef.current = autoFallback;
  const playingOfflineRef = useRef(playingOffline);
  playingOfflineRef.current = playingOffline;
  const streamsRef = useRef<EpisodeStreams | null>(streams);
  streamsRef.current = streams;

  const triedStreamsRef = useRef<Set<number>>(new Set());

  useWakeLock(true);

  useEffect(() => {
    setCanGoBackInApp(hasNavigatedInApp());
  }, []);

  useEffect(() => {
    setInLibrary(manga.inLibrary);
  }, [manga.inLibrary]);

  const chaptersQuery = useQuery(
    {
      queryKey: queryKeys.mangaChapters(manga.id),
      queryFn: ({ signal }) => getMangaChapters(manga.id, manga.slug, manga.source, signal),
      staleTime: 60_000,
      retry: false,
    },
    queryClient,
  );

  const episodes = useMemo<MangaChapterRecord[] | null>(() => {
    if (!chaptersQuery.data) return null;
    return chaptersQuery.data
      .filter((row) => row.manga_id === null || row.manga_id === manga.id)
      .sort((a, b) => a.chapter_number - b.chapter_number);
  }, [chaptersQuery.data, manga.id]);
  const listFailed = chaptersQuery.isError && !chaptersQuery.data;

  const episode = useMemo(
    () =>
      episodes
        ? pickEpisode(
            episodes,
            requested ??
              episodes.find((item) => item.source_chapter_key === requestedKey)?.id ??
              null,
          )
        : undefined,
    [episodes, requested, requestedKey],
  );
  const episodeId = episode?.id ?? null;
  const episodeKey = episode?.source_chapter_key ?? null;
  const initialStartRef = useRef<{ id: string; startAt: number } | null>(null);
  if (episode && initialStartRef.current?.id !== episode.id) {
    initialStartRef.current = {
      id: episode.id,
      startAt: resumeAt(episode.last_position_sec, episode.duration_sec),
    };
  }
  const initialStartAt =
    episode && initialStartRef.current?.id === episode.id ? initialStartRef.current.startAt : 0;
  const index = episodes && episode ? episodes.indexOf(episode) : -1;
  const previous = index > 0 ? episodes![index - 1] : undefined;
  const next = episodes && index >= 0 ? episodes[index + 1] : undefined;
  const nextRef = useRef(next);
  nextRef.current = next;

  const applyEpisodeStreams = useCallback((result: EpisodeStreams) => {
    const tracks = availableAudioTracks(result.streams);
    const preferred = audioTrackRef.current;
    const nextTrack = preferred && tracks.includes(preferred) ? preferred : (tracks[0] ?? null);
    const filtered = filterStreamsByAudioTrack(result.streams, nextTrack);
    const initialIndex = filtered[0]?.index ?? 0;
    triedStreamsRef.current = new Set([initialIndex]);
    setAudioTrack(nextTrack);
    setSelectedStreamIndex(initialIndex);
    setSelectedSubtitleUrl(result.subtitles?.[0]?.url ?? null);
    setHlsLevels([]);
    setActiveHlsLevel(-1);
    setSelectedHlsLevel(-1);
    setHlsAudioTracks([]);
    setSelectedHlsAudioTrack(-1);
    setFallbackNotice(null);
    setStreams(result);
  }, []);

  useEffect(() => {
    setRetry(0);
    setPreferLive(false);
    setDownloadQueuedLocal(false);
  }, [episodeId]);

  useEffect(() => {
    if (!episodeId || !episodeKey) return;
    const controller = new AbortController();
    const cacheKey = `${manga.source}\0${manga.slug}\0${episodeKey}`;

    setStreamError(null);
    setPlaybackError(null);
    setUpNext(null);
    triedStreamsRef.current = new Set();

    const loadLive = () => {
      setPlayingOffline(false);
      if (retry === 0) {
        const cached = readCachedStreams(cacheKey);
        if (cached) {
          applyEpisodeStreams(cached);
          return;
        }
      } else {
        episodeStreamCache.delete(cacheKey);
      }

      setStreams(null);
      const pending = retry === 0 ? inflightStreamPrefetches.get(cacheKey) : undefined;
      const requestPromise =
        pending ?? getEpisodeStreams(manga.source, episodeKey, manga.slug, controller.signal);

      requestPromise
        .then((result) => {
          if (controller.signal.aborted) return;
          writeCachedStreams(cacheKey, result);
          applyEpisodeStreams(result);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setStreamError(
            error instanceof Error && error.message
              ? error.message
              : "This episode's video couldn't be found.",
          );
        });
    };

    if (preferLive || typeof getDownloadedEpisodeMedia !== 'function') {
      loadLive();
      return () => controller.abort();
    }

    setStreams(null);
    setPlayingOffline(false);

    getDownloadedEpisodeMedia(episodeId, controller.signal)
      .then((offlineMedia) => {
        if (controller.signal.aborted) return;
        if (offlineMedia && offlineMedia.streams.length > 0) {
          setPlayingOffline(true);
          applyEpisodeStreams({
            streams: offlineMedia.streams,
            subtitles: offlineMedia.subtitles,
          });
          return;
        }
        loadLive();
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        loadLive();
      });

    return () => controller.abort();
  }, [episodeId, episodeKey, manga.source, manga.slug, retry, preferLive, applyEpisodeStreams]);

  const go = useCallback(
    (target: MangaChapterRecord) => router.replace(buildWatchHref(manga.id, target.id, from)),
    [manga.id, from, router],
  );

  // Turning Auto next off cancels any active countdown immediately.
  useEffect(() => {
    if (!autoNext) setUpNext(null);
  }, [autoNext]);

  // "Up next": counts down after an episode ends, then plays the next one.
  useEffect(() => {
    if (upNext === null || !autoNext) return;
    if (upNext <= 0) {
      if (nextRef.current) go(nextRef.current);
      return;
    }
    const timer = setTimeout(() => setUpNext((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [upNext, autoNext, go]);

  const { report } = useEpisodeProgress(
    episode
      ? {
          source: manga.source,
          mangaSlug: manga.slug,
          mangaId: manga.id,
          title: manga.title,
          sourceChapterKey: episode.source_chapter_key,
          chapterNumber: episode.chapter_number,
        }
      : null,
  );

  const handlePlayerTime = useCallback(
    (position: number, duration: number | undefined, now?: boolean) => {
      report(position, duration, now);
      const upcoming = nextRef.current;
      if (!upcoming || !shouldPrefetchNextEpisode(position, duration)) return;
      const cacheKey = `${manga.source}\0${manga.slug}\0${upcoming.source_chapter_key}`;
      if (readCachedStreams(cacheKey) || inflightStreamPrefetches.has(cacheKey)) {
        return;
      }
      const prefetch = getEpisodeStreams(manga.source, upcoming.source_chapter_key, manga.slug)
        .then((result) => {
          writeCachedStreams(cacheKey, result);
          return result;
        })
        .finally(() => {
          inflightStreamPrefetches.delete(cacheKey);
        });
      // Prevent unhandled rejection if prefetch fails quietly in the background.
      prefetch.catch(() => {});
      inflightStreamPrefetches.set(cacheKey, prefetch);
    },
    [report, manga.source, manga.slug],
  );

  const handleSelectStream = useCallback((streamIdx: number) => {
    triedStreamsRef.current.add(streamIdx);
    setSelectedStreamIndex(streamIdx);
    setPlaybackError(null);
    setHlsLevels([]);
    setActiveHlsLevel(-1);
    setSelectedHlsLevel(-1);
    setHlsAudioTracks([]);
    setSelectedHlsAudioTrack(-1);
  }, []);

  const handleStreamFatalError = useCallback((failedIndex: number): boolean => {
    if (playingOfflineRef.current && autoFallbackRef.current) {
      setPreferLive(true);
      const notice = 'Offline playback failed — switched to live stream';
      setFallbackNotice(notice);
      toast({ description: notice });
      return true;
    }

    triedStreamsRef.current.add(failedIndex);
    const currentStreams = streamsRef.current;
    if (!autoFallbackRef.current || !currentStreams) return false;

    const nextIndex = pickNextFallbackStreamIndex(
      currentStreams.streams,
      triedStreamsRef.current,
      audioTrackRef.current,
    );
    if (nextIndex === null) return false;

    triedStreamsRef.current.add(nextIndex);
    const nextStream = currentStreams.streams[nextIndex];
    const nextTrack = detectStreamAudioTrack(nextStream?.quality);
    if (nextTrack && nextTrack !== audioTrackRef.current) {
      setAudioTrack(nextTrack);
    }

    const label =
      labelStreams(currentStreams.streams).find((item) => item.index === nextIndex)?.label ??
      `Stream ${nextIndex + 1}`;
    const notice = `Switched to ${label}`;
    setSelectedStreamIndex(nextIndex);
    setPlaybackError(null);
    setHlsLevels([]);
    setActiveHlsLevel(-1);
    setSelectedHlsLevel(-1);
    setHlsAudioTracks([]);
    setSelectedHlsAudioTrack(-1);
    setFallbackNotice(notice);
    toast({ description: notice });
    return true;
  }, []);

  // Global keyboard shortcuts (ignored inside editable fields or with modifier keys).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;

      if (event.key === 'Escape') {
        if (dimLights && !event.defaultPrevented) {
          event.preventDefault();
          setDimLights(false);
        }
        return;
      }

      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (event.key === ' ') {
        const target = event.target as Partial<HTMLElement> | null;
        if (target?.closest?.('button, a')) return;
        event.preventDefault();
        playerRef.current?.togglePlay();
        return;
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        playerRef.current?.seekBy(-5);
        return;
      }

      if (event.key === 'ArrowRight') {
        event.preventDefault();
        playerRef.current?.seekBy(5);
        return;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        playerRef.current?.adjustVolume(0.1);
        return;
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        playerRef.current?.adjustVolume(-0.1);
        return;
      }

      if (event.key === '[') {
        event.preventDefault();
        playerRef.current?.adjustPlaybackRate(-1);
        return;
      }

      if (event.key === ']') {
        event.preventDefault();
        playerRef.current?.adjustPlaybackRate(1);
        return;
      }

      switch (event.key.toLowerCase()) {
        case 'k':
          event.preventDefault();
          playerRef.current?.togglePlay();
          break;
        case 'j':
          event.preventDefault();
          playerRef.current?.seekBy(-10);
          break;
        case 'l':
          event.preventDefault();
          playerRef.current?.seekBy(10);
          break;
        case 's':
          event.preventDefault();
          playerRef.current?.skipIntro();
          break;
        case 'a':
          event.preventDefault();
          playerRef.current?.cycleAspectMode();
          break;
        case 'f':
          event.preventDefault();
          playerRef.current?.toggleFullscreen();
          break;
        case 'm':
          event.preventDefault();
          playerRef.current?.toggleMute();
          break;
        case 'n':
          if (next) {
            event.preventDefault();
            go(next);
          }
          break;
        case 'p':
          if (previous) {
            event.preventDefault();
            go(previous);
          }
          break;
        case 'd':
          event.preventDefault();
          setDimLights((value) => !value);
          break;
        case 't':
          event.preventDefault();
          setTheater((value) => !value);
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dimLights, go, next, previous, setTheater]);

  const handleSelectAudioTrack = useCallback(
    (track: AudioTrack) => {
      setAudioTrack(track);
      if (!streams) return;
      const filtered = filterStreamsByAudioTrack(streams.streams, track);
      if (filtered[0]) handleSelectStream(filtered[0].index);
    },
    [streams, handleSelectStream],
  );

  const handleHlsLevelsChange = useCallback((levels: HlsQualityLevel[], currentLevel: number) => {
    setHlsLevels(levels);
    setActiveHlsLevel(currentLevel);
  }, []);

  const handleHlsAudioTracksChange = useCallback(
    (tracks: HlsAudioTrackInfo[], currentTrackId: number) => {
      setHlsAudioTracks(tracks);
      setSelectedHlsAudioTrack(currentTrackId);
    },
    [],
  );

  const handleToggleLibrary = useCallback(() => {
    if (libraryPending) return;
    const target = !inLibrary;
    setLibraryPending(true);
    setInLibrary(target);
    setTitleInLibrary(manga.id, target)
      .then(() => {
        toast({
          description: target
            ? `Added ${manga.title} to your library`
            : `Removed ${manga.title} from your library`,
        });
      })
      .catch(() => {
        setInLibrary(!target);
        toast({
          variant: 'destructive',
          description: target
            ? "Couldn't add to library — try again"
            : "Couldn't remove from library — try again",
        });
      })
      .finally(() => setLibraryPending(false));
  }, [inLibrary, libraryPending, manga.id, manga.title]);

  const episodeDownload = useMemo(() => {
    if (!episode || !allDownloads) return null;
    return (
      allDownloads.find(
        (d) =>
          d.chapter_id === episode.id ||
          (d.manga_id === manga.id && d.source_chapter_key === episode.source_chapter_key),
      ) ?? null
    );
  }, [allDownloads, episode, manga.id]);

  const downloadState: EpisodeDownloadState = useMemo(() => {
    if (playingOffline || episodeDownload?.status === 'COMPLETED') return 'downloaded';
    if (
      downloadQueuedLocal ||
      episodeDownload?.status === 'PENDING' ||
      episodeDownload?.status === 'IN_PROGRESS'
    ) {
      return 'downloading';
    }
    return 'idle';
  }, [downloadQueuedLocal, episodeDownload?.status, playingOffline]);

  const downloadProgress = useMemo(() => {
    if (episodeDownload?.status !== 'IN_PROGRESS' || !episodeDownload.pages_total) return null;
    return Math.min(
      100,
      Math.max(
        0,
        Math.round((episodeDownload.pages_downloaded / episodeDownload.pages_total) * 100),
      ),
    );
  }, [episodeDownload]);

  const handleDownloadEpisode = useCallback(() => {
    if (!episode || downloadState !== 'idle') return;
    setDownloadQueuedLocal(true);
    initiateDownload({
      sourceId: manga.source,
      mangaSlug: manga.slug,
      mangaTitle: manga.title,
      chapter: {
        id: episode.source_chapter_key,
        name: episode.name ?? undefined,
        chapter_number: episode.chapter_number,
      },
    })
      .then(() => {
        toast({ description: `Queued ${episodeLabel(episode)} for download` });
        void invalidateDownloads();
        refreshDownloadStore();
      })
      .catch(() => {
        setDownloadQueuedLocal(false);
        toast({
          variant: 'destructive',
          description: "Couldn't queue episode for download — try again",
        });
      });
  }, [downloadState, episode, manga.slug, manga.source, manga.title]);

  const activeStreamLabel = useMemo(() => {
    if (!streams) return null;
    const labeled = labelStreams(streams.streams);
    return labeled.find((item) => item.index === selectedStreamIndex)?.label ?? null;
  }, [streams, selectedStreamIndex]);

  const titleHref = useMemo(
    () =>
      resolveTitleHref({
        id: manga.id,
        source: manga.source,
        slug: manga.slug,
        inLibrary,
      }),
    [manga.id, manga.source, manga.slug, inLibrary],
  );

  const useHistoryBack = from === 'preview' || canGoBackInApp;
  const usePreviewBackForTitle = from === 'preview' && !inLibrary;

  const episodeExtra = episode ? extraEpisodeName(episode) : null;
  const currentEpisodeText = episode
    ? episodeExtra
      ? `${episodeLabel(episode)} · ${episodeExtra}`
      : episodeLabel(episode)
    : null;

  const trimmedSynopsis = manga.synopsis.trim();
  const canClampSynopsis =
    trimmedSynopsis.length > SYNOPSIS_CLAMP_THRESHOLD || trimmedSynopsis.includes('\n');

  const latestError =
    playbackError ?? streamError ?? (listFailed ? "Couldn't load the episode list." : null);

  const titleLink = (className: string) =>
    usePreviewBackForTitle ? (
      <button
        type="button"
        onClick={() => router.back()}
        className={cn(
          'text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
          className,
        )}
      >
        {manga.title}
      </button>
    ) : (
      <Link href={titleHref} className={className}>
        {manga.title}
      </Link>
    );

  const backButtonClass =
    'mt-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-full bg-background/60 backdrop-blur transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
  const backButton = useHistoryBack ? (
    <button
      type="button"
      onClick={() => router.back()}
      aria-label={`Back to ${manga.title}`}
      className={backButtonClass}
    >
      <ChevronLeft className="h-5 w-5" aria-hidden />
    </button>
  ) : (
    <Link href={titleHref} aria-label={`Back to ${manga.title}`} className={backButtonClass}>
      <ChevronLeft className="h-5 w-5" aria-hidden />
    </Link>
  );

  const offlineChips = (
    <>
      {playingOffline && (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-medium text-primary">
          <HardDrive className="h-3 w-3" aria-hidden />
          Offline
        </span>
      )}
      {playingOffline ? (
        <button
          type="button"
          onClick={() => setPreferLive(true)}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-background/60 px-2.5 py-0.5 text-xs font-medium text-foreground transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <Radio className="h-3 w-3" aria-hidden />
          Switch to live stream
        </button>
      ) : (
        preferLive &&
        episodeDownload?.status === 'COMPLETED' && (
          <button
            type="button"
            onClick={() => setPreferLive(false)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary transition hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <HardDrive className="h-3 w-3" aria-hidden />
            Play offline copy
          </button>
        )
      )}
    </>
  );

  /** The video itself, its error and loading states, and the up-next card over it. */
  const playerBox = (frameClass: string) => (
    <div
      className={cn(
        'overflow-hidden bg-black',
        frameClass,
        dimLights ? 'relative z-40' : 'relative',
      )}
    >
      {streams && episode ? (
        <EpisodePlayer
          ref={playerRef}
          key={`${episode.id}-${playingOffline ? 'offline' : 'live'}`}
          streams={streams}
          streamIndex={selectedStreamIndex}
          autoPlay={autoPlay}
          selectedSubtitleUrl={selectedSubtitleUrl}
          startAt={initialStartAt}
          playbackRate={playbackRate}
          onPlaybackRateChange={setPlaybackRate}
          aspectMode={aspectMode}
          onAspectModeChange={setAspectMode}
          skipIntroSec={skipIntroSec}
          subtitleSize={subtitleSize}
          onSubtitleSizeChange={setSubtitleSize}
          selectedHlsLevel={selectedHlsLevel}
          onSelectHlsLevel={setSelectedHlsLevel}
          onHlsLevelsChange={handleHlsLevelsChange}
          selectedHlsAudioTrack={selectedHlsAudioTrack}
          onSelectHlsAudioTrack={setSelectedHlsAudioTrack}
          onHlsAudioTracksChange={handleHlsAudioTracksChange}
          onStreamFatalError={handleStreamFatalError}
          screenshotLabel={`${manga.slug}-ep-${episode.chapter_number}`}
          osdNotice={fallbackNotice}
          theater={theater}
          onToggleTheater={() => setTheater((value) => !value)}
          onTime={handlePlayerTime}
          onEnded={() => {
            if (next && autoNext) setUpNext(UP_NEXT_SECONDS);
          }}
          onErrorChange={setPlaybackError}
        />
      ) : listFailed || streamError ? (
        <div className="flex aspect-video items-center justify-center bg-card/95 p-4">
          <ErrorState
            message={listFailed ? "Couldn't load the episode list." : streamError}
            onRetry={() => {
              if (listFailed) void chaptersQuery.refetch();
              setRetry((value) => value + 1);
            }}
            className="w-full max-w-md border-0 bg-transparent py-6"
          />
        </div>
      ) : episodes?.length === 0 ? (
        <div className="flex aspect-video items-center justify-center bg-card/95 p-4">
          <EmptyState
            icon={Film}
            description="No episodes yet."
            className="w-full max-w-md border-0 py-6"
          />
        </div>
      ) : (
        <div
          className="aspect-video animate-pulse bg-white/5"
          aria-busy
          aria-label="Loading video"
        />
      )}

      {upNext !== null && next && (
        <div className="absolute bottom-20 right-4 z-30 w-72 rounded-2xl bg-black/80 p-4 text-white shadow-xl backdrop-blur">
          <p className="text-xs uppercase tracking-wide text-white/60">Up next in {upNext}s</p>
          <p className="mt-1 truncate font-medium">
            {episodeLabel(next)}
            {extraEpisodeName(next) && (
              <span className="text-white/70"> · {extraEpisodeName(next)}</span>
            )}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => go(next)}
              className="inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-sm font-medium text-black"
            >
              <Play className="h-4 w-4 fill-current" aria-hidden /> Play now
            </button>
            <button
              type="button"
              onClick={() => setUpNext(null)}
              aria-label="Cancel up next"
              className="grid h-10 w-10 place-items-center rounded-full bg-white/10 hover:bg-white/20"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const toolbar = (variant: 'bar' | 'strip') => (
    <WatchToolbar
      variant={variant}
      autoPlay={autoPlay}
      onToggleAutoPlay={() => setAutoPlay((value) => !value)}
      autoNext={autoNext}
      onToggleAutoNext={() => setAutoNext((value) => !value)}
      autoFallback={autoFallback}
      onToggleAutoFallback={() => setAutoFallback((value) => !value)}
      dimLights={dimLights}
      onToggleDimLights={() => setDimLights((value) => !value)}
      hasPrevious={Boolean(previous)}
      hasNext={Boolean(next)}
      onPrevious={() => previous && go(previous)}
      onNext={() => next && go(next)}
      inLibrary={inLibrary}
      libraryPending={libraryPending}
      onToggleLibrary={handleToggleLibrary}
      downloadState={downloadState}
      downloadProgress={downloadProgress}
      onDownloadEpisode={episode ? handleDownloadEpisode : undefined}
      shortcutsOpen={shortcutsOpen}
      onShortcutsOpenChange={setShortcutsOpen}
      reportContext={{
        title: manga.title,
        source: manga.source,
        episodeLabel: currentEpisodeText,
        streamLabel: activeStreamLabel,
        latestError,
      }}
    />
  );

  const serverRow = streams && (
    <WatchServerRow
      streams={streams}
      selectedStreamIndex={selectedStreamIndex}
      onSelectStream={handleSelectStream}
      audioTrack={audioTrack}
      onSelectAudioTrack={handleSelectAudioTrack}
      selectedSubtitleUrl={selectedSubtitleUrl}
      onSelectSubtitle={setSelectedSubtitleUrl}
      hlsLevels={hlsLevels}
      selectedHlsLevel={selectedHlsLevel}
      activeHlsLevel={activeHlsLevel}
      onSelectHlsLevel={setSelectedHlsLevel}
      hlsAudioTracks={hlsAudioTracks}
      selectedHlsAudioTrack={selectedHlsAudioTrack}
      onSelectHlsAudioTrack={setSelectedHlsAudioTrack}
    />
  );

  const nextAiring = panels ? metadata?.nextAiringEpisode : null;
  const nextAiringIn = nextAiring
    ? formatNextAiringCountdown(nextAiring.airingAt, Date.now())
    : null;
  const rail = (
    <WatchEpisodeRail
      manga={manga}
      episodes={episodes}
      currentEpisodeId={episode?.id}
      onJumpToEpisode={go}
      from={from}
      below={theater}
      unpinned={panels}
      footer={
        nextAiring && nextAiringIn ? `Episode ${nextAiring.episode} airs in ${nextAiringIn}` : null
      }
    />
  );

  const dimOverlay = dimLights && (
    <button
      type="button"
      aria-label="Exit dim lights"
      onClick={() => setDimLights(false)}
      className="fixed inset-0 z-30 cursor-default bg-black/80"
    />
  );

  const releaseDate = episode?.release_date ? new Date(episode.release_date) : null;

  if (panels) {
    return (
      <main className="relative min-h-screen">
        {dimOverlay}
        <div
          className={cn(
            'mx-auto grid w-full max-w-[110rem] grid-cols-1 gap-4 px-4 py-5 lg:px-6',
            !theater && 'lg:grid-cols-[minmax(0,1fr)_24rem]',
          )}
        >
          <div className="col-span-full flex min-w-0 items-center gap-3">
            {backButton}
            <p className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
              {titleLink('truncate font-medium text-foreground transition hover:text-primary')}
              {episode && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="shrink-0">{episodeLabel(episode)}</span>
                </>
              )}
            </p>
          </div>

          <section className="flex min-w-0 flex-col gap-4" aria-label="Player">
            <div
              className={cn(
                'overflow-hidden rounded-2xl border border-border/50 bg-card/60',
                // Frost gives card surfaces a backdrop-filter, which makes this a stacking
                // context: the player's own z-40 can't climb out of it over the dim overlay.
                dimLights && 'relative z-40',
              )}
            >
              {playerBox('')}
              {toolbar('strip')}
            </div>

            <div className="space-y-3 rounded-2xl border border-border/50 bg-card/60 p-4">
              <header>
                <div className="min-w-0">
                  <h1 className="truncate text-lg font-semibold leading-tight md:text-xl">
                    {episode ? (episodeExtra ?? episodeLabel(episode)) : 'Loading…'}
                  </h1>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    {episodes && episode && (
                      <span className="tabular-nums">
                        {episodeExtra ? `${episodeLabel(episode)} · ` : ''}
                        {index + 1} of {episodes.length}
                      </span>
                    )}
                    {releaseDate && !Number.isNaN(releaseDate.getTime()) && (
                      <time dateTime={episode?.release_date ?? undefined}>
                        {releaseDate.toLocaleDateString(undefined, {
                          year: 'numeric',
                          month: 'short',
                          day: 'numeric',
                        })}
                      </time>
                    )}
                    {offlineChips}
                  </div>
                </div>
              </header>
              {serverRow}
            </div>

            <WatchTitleDetails
              manga={manga}
              metadata={metadata}
              episodeCount={episodes?.length ?? null}
              titleHref={titleHref}
              onBackToTitle={usePreviewBackForTitle ? () => router.back() : undefined}
            />
          </section>

          <div className="flex min-w-0 flex-col gap-4">
            {rail}
            <WatchRelatedPanels anilistId={metadata?.anilistId} />
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="relative min-h-screen">
      {dimOverlay}

      <div
        className={cn(
          'mx-auto grid w-full max-w-[96rem] grid-cols-1 gap-6 px-4 py-5 lg:px-6',
          !theater && 'lg:grid-cols-[minmax(0,1fr)_22rem]',
        )}
      >
        <section className="flex min-w-0 flex-col gap-4" aria-label="Player">
          <header className="flex items-start gap-3">
            {backButton}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-muted-foreground">
                {titleLink('truncate transition hover:text-foreground')}
                {episodes && episode && (
                  <span className="shrink-0 tabular-nums text-xs">
                    ({index + 1} / {episodes.length})
                  </span>
                )}
                {offlineChips}
              </div>
              <h1 className="truncate text-xl font-semibold leading-tight md:text-2xl">
                {episode ? episodeLabel(episode) : 'Loading…'}
                {episodeExtra && (
                  <span className="ml-2 font-normal text-muted-foreground">· {episodeExtra}</span>
                )}
              </h1>
            </div>
          </header>

          {playerBox('rounded-2xl shadow-2xl ring-1 ring-white/10')}

          {toolbar('bar')}

          {serverRow}

          <article
            aria-label="Series details"
            className="flex flex-col gap-4 rounded-2xl border border-border/50 bg-card/60 p-4 backdrop-blur sm:flex-row sm:p-5"
          >
            {usePreviewBackForTitle ? (
              <button
                type="button"
                onClick={() => router.back()}
                className="hidden shrink-0 self-start sm:block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                aria-label={`View ${manga.title}`}
              >
                <Cover
                  src={manga.thumbnailUrl}
                  alt={manga.title}
                  sourceId={manga.source}
                  mangaId={manga.id}
                  className="aspect-[2/3] w-20"
                  rounded="rounded-xl"
                />
              </button>
            ) : (
              <Link
                href={titleHref}
                className="hidden shrink-0 self-start sm:block"
                aria-label={`View ${manga.title}`}
              >
                <Cover
                  src={manga.thumbnailUrl}
                  alt={manga.title}
                  sourceId={manga.source}
                  mangaId={manga.id}
                  className="aspect-[2/3] w-20"
                  rounded="rounded-xl"
                />
              </Link>
            )}

            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-lg font-semibold leading-snug text-foreground">
                    {titleLink(
                      'transition hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    )}
                  </h2>
                  {currentEpisodeText && (
                    <p className="mt-0.5 text-sm text-muted-foreground">{currentEpisodeText}</p>
                  )}
                </div>
                <StatusPill status={manga.status} kind="anime" />
              </div>

              {trimmedSynopsis && (
                <div className="space-y-1.5">
                  <p
                    className={cn(
                      'whitespace-pre-line text-sm leading-relaxed text-muted-foreground',
                      !synopsisExpanded && canClampSynopsis && 'line-clamp-3',
                    )}
                  >
                    {trimmedSynopsis}
                  </p>
                  {canClampSynopsis && (
                    <button
                      type="button"
                      onClick={() => setSynopsisExpanded((expanded) => !expanded)}
                      aria-expanded={synopsisExpanded}
                      className="inline-flex min-h-10 items-center gap-1 rounded-lg px-2 text-xs font-medium text-primary transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      {synopsisExpanded ? (
                        <>
                          <span>Show less</span>
                          <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                        </>
                      ) : (
                        <>
                          <span>Show more</span>
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}

              <GenrePillList genres={manga.tags} />
            </div>
          </article>
        </section>

        {rail}
      </div>
    </main>
  );
}
