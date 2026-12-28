import type { MangaChapterRecord } from '@projekt-manga/api-client';
import type { EpisodeStream, EpisodeStreams } from '@projekt-manga/types';
import { KIND_META } from '@/lib/content-kinds';
import { watchHref } from '@/lib/watch';
import { stripNumberPrefix } from '@/components/manga-detail/chapter-row';

/** Maximum episodes per page in the watch rail before the range selector appears. */
export const EPISODE_CHUNK_SIZE = 50;

export type EpisodeViewMode = 'list' | 'compact' | 'grid';
export type EpisodeSortOrder = 'asc' | 'desc';
export type AudioTrack = 'sub' | 'dub';
export type AspectMode = 'contain' | 'cover' | 'fill';
export type SubtitleSize = 'small' | 'medium' | 'large';

export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const ASPECT_MODES: readonly AspectMode[] = ['contain', 'cover', 'fill'];
export const SUBTITLE_SIZES: readonly SubtitleSize[] = ['small', 'medium', 'large'];

export const DEFAULT_SKIP_INTRO_SEC = 85;
export const MIN_SKIP_INTRO_SEC = 5;
export const MAX_SKIP_INTRO_SEC = 300;

export const SUBTITLE_DELAY_MIN = -5;
export const SUBTITLE_DELAY_MAX = 5;
export const SUBTITLE_DELAY_STEP = 0.25;

export interface HlsQualityLevel {
  index: number;
  height: number;
  width: number;
  bitrate: number;
  label: string;
}

export interface HlsAudioTrackInfo {
  id: number;
  name: string;
  lang?: string;
  default?: boolean;
}

export interface EpisodeRangeChunk<T> {
  index: number;
  start: number;
  end: number;
  label: string;
  episodes: T[];
}

export interface LabeledStream {
  stream: EpisodeStream;
  /** Index inside the original `EpisodeStreams.streams` array. */
  index: number;
  label: string;
}

export interface WatchShortcut {
  keys: string;
  description: string;
}

export const WATCH_SHORTCUTS: readonly WatchShortcut[] = [
  { keys: 'Space / K', description: 'Play or pause' },
  { keys: 'J', description: 'Seek back 10 seconds' },
  { keys: 'L', description: 'Seek forward 10 seconds' },
  { keys: '← / →', description: 'Seek back / forward 5 seconds' },
  { keys: '↑ / ↓', description: 'Volume up / down 10%' },
  { keys: 'S', description: 'Skip intro / OP' },
  { keys: 'A', description: 'Cycle aspect fit' },
  { keys: '[ / ]', description: 'Decrease / increase speed' },
  { keys: 'F', description: 'Toggle fullscreen' },
  { keys: 'M', description: 'Mute or unmute' },
  { keys: 'N', description: 'Next episode' },
  { keys: 'P', description: 'Previous episode' },
  { keys: 'D', description: 'Toggle dim lights' },
  { keys: 'T', description: 'Toggle theater mode' },
  { keys: 'Esc', description: 'Exit dim lights' },
  { keys: '?', description: 'Toggle keyboard shortcuts' },
];

export function parseAutoPlay(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}

/** Theater mode: the player across the page, episodes below it. Off by default. */
export function parseTheater(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false;
}

export function parseAutoNext(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}

export function parseAutoFallback(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}

export function parsePlaybackRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  if (value < PLAYBACK_RATES[0] || value > PLAYBACK_RATES[PLAYBACK_RATES.length - 1]) return 1;
  let closest: number = PLAYBACK_RATES[0];
  let bestDiff = Math.abs(value - closest);
  for (const candidate of PLAYBACK_RATES) {
    const diff = Math.abs(value - candidate);
    if (diff < bestDiff) {
      closest = candidate;
      bestDiff = diff;
    }
  }
  return closest;
}

export function stepPlaybackRate(current: number, direction: -1 | 1): number {
  const normalized = parsePlaybackRate(current);
  const idx = PLAYBACK_RATES.indexOf(normalized as (typeof PLAYBACK_RATES)[number]);
  const safeIdx = idx >= 0 ? idx : PLAYBACK_RATES.indexOf(1);
  const nextIdx = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, safeIdx + direction));
  return PLAYBACK_RATES[nextIdx] ?? 1;
}

export function formatPlaybackRate(rate: number): string {
  return `${Number(rate.toFixed(2))}x`;
}

export function parseAspectMode(value: unknown): AspectMode {
  return value === 'contain' || value === 'cover' || value === 'fill' ? value : 'contain';
}

export function nextAspectMode(current: AspectMode): AspectMode {
  const idx = ASPECT_MODES.indexOf(current);
  return ASPECT_MODES[(idx + 1) % ASPECT_MODES.length] ?? 'contain';
}

export function aspectModeLabel(mode: AspectMode): string {
  if (mode === 'cover') return 'Fill';
  if (mode === 'fill') return 'Stretch';
  return 'Fit';
}

export function aspectModeClass(mode: AspectMode): string {
  if (mode === 'cover') return 'object-cover';
  if (mode === 'fill') return 'object-fill';
  return 'object-contain';
}

export function parseSkipIntroSec(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SKIP_INTRO_SEC;
  const rounded = Math.round(value);
  if (rounded < MIN_SKIP_INTRO_SEC || rounded > MAX_SKIP_INTRO_SEC) return DEFAULT_SKIP_INTRO_SEC;
  return rounded;
}

export function parseSubtitleSize(value: unknown): SubtitleSize {
  return value === 'small' || value === 'medium' || value === 'large' ? value : 'medium';
}

export function clampSubtitleDelay(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0;
  const snapped = Math.round(seconds / SUBTITLE_DELAY_STEP) * SUBTITLE_DELAY_STEP;
  const clamped = Math.max(SUBTITLE_DELAY_MIN, Math.min(SUBTITLE_DELAY_MAX, snapped));
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function formatSubtitleDelay(seconds: number): string {
  const value = clampSubtitleDelay(seconds);
  if (value === 0) return '0s';
  return `${value > 0 ? '+' : ''}${Number(value.toFixed(2))}s`;
}

export interface CueLike {
  startTime: number;
  endTime: number;
}

/**
 * Applies a subtitle timing delay (in seconds) relative to each cue's original timing,
 * storing original start/end timestamps in `originals` so repeated adjustments never drift.
 */
export function applySubtitleDelayToCues(
  cues: ArrayLike<CueLike> | null | undefined,
  originals: WeakMap<object, { startTime: number; endTime: number }>,
  delaySec: number,
): void {
  if (!cues) return;
  const clampedDelay = clampSubtitleDelay(delaySec);
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (!cue || typeof cue !== 'object') continue;
    let base = originals.get(cue);
    if (!base) {
      base = { startTime: cue.startTime, endTime: cue.endTime };
      originals.set(cue, base);
    }
    const nextStart = Math.max(0, base.startTime + clampedDelay);
    const nextEnd = Math.max(nextStart + 0.05, base.endTime + clampedDelay);
    if (cue.startTime !== nextStart) cue.startTime = nextStart;
    if (cue.endTime !== nextEnd) cue.endTime = nextEnd;
  }
}

export function parseEpisodeViewMode(value: unknown): EpisodeViewMode {
  return value === 'list' || value === 'compact' || value === 'grid' ? value : 'list';
}

export function parseEpisodeSortOrder(value: unknown): EpisodeSortOrder {
  return value === 'asc' || value === 'desc' ? value : 'asc';
}

/** Builds the destination for the title link/fallback Back button on the watch page. */
export function resolveTitleHref(manga: {
  id: string;
  source: string;
  slug: string;
  inLibrary: boolean;
}): string {
  return manga.inLibrary
    ? KIND_META.anime.detailHref(manga.id)
    : KIND_META.anime.previewHref(manga.source, manga.slug);
}

/** Builds a `/watch/[id]` URL while preserving `from` (e.g. `from=preview`) across episode switches. */
export function buildWatchHref(mangaId: string, episodeId?: string, from?: string | null): string {
  const base = watchHref(mangaId, episodeId);
  if (!from) return base;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}from=${encodeURIComponent(from)}`;
}

/** Formats playback timestamps as `M:SS` or `H:MM:SS` for scrubbing and HUD display. */
export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

/**
 * Picks the next untried stream mirror index for auto-fallback.
 * Prefers untried mirrors on the same Sub/Dub track first, then any remaining mirror.
 */
export function pickNextFallbackStreamIndex(
  streams: readonly EpisodeStream[],
  triedIndices: ReadonlySet<number>,
  preferredTrack?: AudioTrack | null,
): number | null {
  if (streams.length === 0) return null;
  if (preferredTrack) {
    const preferred = filterStreamsByAudioTrack(streams, preferredTrack);
    const sameTrackCandidate = preferred.find(({ index }) => !triedIndices.has(index));
    if (sameTrackCandidate) return sameTrackCandidate.index;
  }
  for (let i = 0; i < streams.length; i += 1) {
    if (!triedIndices.has(i)) return i;
  }
  return null;
}

/** True when playback is far enough along (≥75% or ≤120s left) to prefetch the next episode. */
export function shouldPrefetchNextEpisode(
  currentTime: number,
  duration: number | undefined,
): boolean {
  if (!Number.isFinite(currentTime) || !duration || !Number.isFinite(duration) || duration <= 0) {
    return false;
  }
  return currentTime / duration >= 0.75 || duration - currentTime <= 120;
}

/** Normalizes hls.js levels into user-friendly quality labels sorted highest-first. */
export function buildHlsQualityLevels(
  rawLevels: ReadonlyArray<{
    height?: number;
    width?: number;
    bitrate?: number;
    name?: string;
  }>,
): HlsQualityLevel[] {
  if (rawLevels.length === 0) return [];
  const baseLabels = rawLevels.map((level, index) => {
    if (level.height && level.height > 0) return `${level.height}p`;
    if (level.name && level.name.trim()) return level.name.trim();
    if (level.bitrate && level.bitrate > 0) {
      return `${Math.round(level.bitrate / 1000)} kbps`;
    }
    return `Level ${index + 1}`;
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const items: HlsQualityLevel[] = rawLevels.map((level, index) => {
    const base = baseLabels[index]!;
    let label = base;
    if ((counts.get(base) ?? 0) > 1 && level.bitrate && level.bitrate > 0) {
      const mbps = (level.bitrate / 1_000_000).toFixed(1);
      label = `${base} (${mbps} Mbps)`;
    }
    return {
      index,
      height: level.height ?? 0,
      width: level.width ?? 0,
      bitrate: level.bitrate ?? 0,
      label,
    };
  });
  return items.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate || a.index - b.index);
}

export function episodeLabel(episode: Pick<MangaChapterRecord, 'chapter_number'>): string {
  return `Episode ${episode.chapter_number}`;
}

export function extraEpisodeName(
  episode: Pick<MangaChapterRecord, 'chapter_number' | 'name'>,
): string | null {
  // "Episode 3 : Name" is just "Name"; "Episode 3" alone has no name of its own.
  const name = episode.name ? stripNumberPrefix(episode.name, episode.chapter_number) : '';
  return name || null;
}

/** How far through an episode is, 0..1, from its saved position and length. */
export function episodeProgress(
  episode: Pick<MangaChapterRecord, 'is_read' | 'duration_sec' | 'last_position_sec'>,
): number {
  if (episode.is_read) return 1;
  if (episode.duration_sec && episode.last_position_sec) {
    return Math.min(1, Math.max(0, episode.last_position_sec / episode.duration_sec));
  }
  return 0;
}

function formatRangeNumber(value: number): string {
  if (Number.isInteger(value) && value >= 0 && value < 10) {
    return String(value).padStart(2, '0');
  }
  return String(value);
}

/**
 * Splits an episode list into fixed-size pages (default 50) for the range picker.
 * Labels use the first and last episode numbers in each chunk (e.g. `01–50`, `51–100`).
 */
export function chunkEpisodes<T extends { id: string; chapter_number: number }>(
  episodes: readonly T[],
  chunkSize = EPISODE_CHUNK_SIZE,
): EpisodeRangeChunk<T>[] {
  if (episodes.length === 0) return [];
  const size = Math.max(1, Math.trunc(chunkSize));
  const chunks: EpisodeRangeChunk<T>[] = [];
  for (let start = 0; start < episodes.length; start += size) {
    const slice = episodes.slice(start, start + size);
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const firstText = formatRangeNumber(first.chapter_number);
    const lastText = formatRangeNumber(last.chapter_number);
    const label =
      slice.length === 1 || firstText === lastText ? firstText : `${firstText}–${lastText}`;
    chunks.push({
      index: chunks.length,
      start,
      end: start + slice.length,
      label,
      episodes: slice,
    });
  }
  return chunks;
}

/** Index of the chunk containing `episodeId`, or `0` when absent. */
export function findChunkIndexForEpisode<T extends { id: string }>(
  chunks: readonly EpisodeRangeChunk<T>[],
  episodeId: string | undefined,
): number {
  if (!episodeId || chunks.length === 0) return 0;
  const found = chunks.findIndex((chunk) => chunk.episodes.some((ep) => ep.id === episodeId));
  return found >= 0 ? found : 0;
}

/** Matches a user-typed episode number (e.g. `"12"`, `"ep 12"`, `"#12.5"`) against the list. */
export function findEpisodeByNumber<T extends { chapter_number: number }>(
  episodes: readonly T[],
  query: string,
): T | undefined {
  const cleaned = query
    .trim()
    .replace(/^(?:episode|ep\.?|#)\s*/i, '')
    .trim();
  if (!cleaned) return undefined;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return undefined;
  return (
    episodes.find((ep) => ep.chapter_number === parsed) ??
    episodes.find((ep) => String(ep.chapter_number) === cleaned)
  );
}

const SUB_RE = /(?:^|[^a-z])sub(?:[^a-z]|$)/i;
const DUB_RE = /(?:^|[^a-z])dub(?:[^a-z]|$)/i;

/** Detects Sub/Dub from a stream's quality label without relying on extra API fields. */
export function detectStreamAudioTrack(quality: string | undefined | null): AudioTrack | null {
  if (!quality) return null;
  const isSub = SUB_RE.test(quality);
  const isDub = DUB_RE.test(quality);
  if (isSub && !isDub) return 'sub';
  if (isDub && !isSub) return 'dub';
  return null;
}

/** Audio tracks present in the episode's stream labels, in display order (`sub`, `dub`). */
export function availableAudioTracks(streams: readonly EpisodeStream[]): AudioTrack[] {
  let hasSub = false;
  let hasDub = false;
  for (const stream of streams) {
    const track = detectStreamAudioTrack(stream.quality);
    if (track === 'sub') hasSub = true;
    else if (track === 'dub') hasDub = true;
  }
  const tracks: AudioTrack[] = [];
  if (hasSub) tracks.push('sub');
  if (hasDub) tracks.push('dub');
  return tracks;
}

/** Filters streams to those matching `track`, keeping their original indices in `streams`. */
export function filterStreamsByAudioTrack(
  streams: readonly EpisodeStream[],
  track: AudioTrack | null,
): Array<{ stream: EpisodeStream; index: number }> {
  const all = streams.map((stream, index) => ({ stream, index }));
  if (!track) return all;
  const tracks = availableAudioTracks(streams);
  const matching =
    tracks.length <= 1
      ? all.filter(({ stream }) => {
          const detected = detectStreamAudioTrack(stream.quality);
          return detected === track || detected === null;
        })
      : all.filter(({ stream }) => detectStreamAudioTrack(stream.quality) === track);
  return matching.length > 0 ? matching : all;
}

function isInternalStreamHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.startsWith('127.') ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.invalid')
  ) {
    return true;
  }
  return false;
}

function publicHostOf(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.host || isInternalStreamHost(parsed.hostname)) return null;
    return parsed.host;
  } catch {
    return null;
  }
}

/** Extracts a public upstream host for disambiguating duplicate stream labels; hides loopback proxies. */
export function extractStreamHost(url: string): string | null {
  const ticketTarget = decodeProxyTicketUrl(url);
  if (ticketTarget) {
    const nestedHost = publicHostOf(ticketTarget);
    if (nestedHost) return nestedHost;
  }
  try {
    const parsed = new URL(url, 'http://relative.invalid');
    const proxiedTarget = parsed.searchParams.get('url');
    if (proxiedTarget) {
      const nestedHost = publicHostOf(proxiedTarget);
      if (nestedHost) return nestedHost;
    }
    return isInternalStreamHost(parsed.hostname) ? null : parsed.host || null;
  } catch {
    return null;
  }
}

/**
 * Labels stream entries by `stream.quality`, appending the stream URL's public upstream host
 * in parentheses only when multiple streams share a base label and have distinct public hosts.
 */
export function labelStreamEntries(
  entries: ReadonlyArray<{ stream: EpisodeStream; index: number }>,
): LabeledStream[] {
  const bases = entries.map(({ stream, index }) => stream.quality?.trim() || `Stream ${index + 1}`);
  const hosts = entries.map(({ stream }) => extractStreamHost(stream.url));
  const baseCounts = new Map<string, number>();
  const distinctHostsByBase = new Map<string, Set<string>>();
  for (let idx = 0; idx < bases.length; idx++) {
    const base = bases[idx]!;
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    const host = hosts[idx];
    if (host) {
      let set = distinctHostsByBase.get(base);
      if (!set) {
        set = new Set<string>();
        distinctHostsByBase.set(base, set);
      }
      set.add(host);
    }
  }

  const candidates = entries.map((_, idx) => {
    const base = bases[idx]!;
    if ((baseCounts.get(base) ?? 0) <= 1) return base;
    const host = hosts[idx];
    const hasDistinctHosts = (distinctHostsByBase.get(base)?.size ?? 0) > 1;
    return host && hasDistinctHosts ? `${base} (${host})` : base;
  });

  const candidateCounts = new Map<string, number>();
  for (const candidate of candidates) {
    candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  return entries.map(({ stream, index }, idx) => {
    const candidate = candidates[idx]!;
    if ((candidateCounts.get(candidate) ?? 0) <= 1) {
      return { stream, index, label: candidate };
    }
    const ordinal = (seen.get(candidate) ?? 0) + 1;
    seen.set(candidate, ordinal);
    return { stream, index, label: `${candidate} #${ordinal}` };
  });
}

export function labelStreams(streams: readonly EpisodeStream[]): LabeledStream[] {
  return labelStreamEntries(streams.map((stream, index) => ({ stream, index })));
}

function decodeProxyTicketUrl(url: string): string | null {
  try {
    const parsed = new URL(url, 'http://ticket.invalid');
    const token = parsed.searchParams.get('t');
    if (!token) return null;
    const payload = token.split('.')[0];
    if (!payload) return null;
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as { url?: unknown };
    return typeof decoded.url === 'string' && decoded.url ? decoded.url : null;
  } catch {
    return null;
  }
}

function canonicalStreamKey(stream: EpisodeStream): string {
  // A torrent stream is re-signed on every fetch, so only its path names the file.
  const rawUrl = (decodeProxyTicketUrl(stream.url) ?? stream.url).replace(
    /(\/api\/torrents\/stream\/[^?]+)\?t=[^&]*/,
    '$1',
  );
  return `${rawUrl}\0${stream.quality ?? ''}`;
}

/**
 * Merges a background full-mirror fetch into an already-playing fast-start stream list
 * without changing existing entries or indices (so `<EpisodePlayer>` keeps playing without
 * reloading, while new servers and subtitles appear in the server selector).
 */
export function mergeEpisodeStreams(
  current: EpisodeStreams,
  incoming: EpisodeStreams,
): EpisodeStreams {
  const seenStreams = new Set(current.streams.map(canonicalStreamKey));
  const mergedStreams = [...current.streams];
  for (const stream of incoming.streams) {
    const key = canonicalStreamKey(stream);
    if (seenStreams.has(key)) continue;
    seenStreams.add(key);
    mergedStreams.push(stream);
  }

  const existingSubs = current.subtitles ?? [];
  const incomingSubs = incoming.subtitles ?? [];
  const seenSubs = new Set(
    existingSubs.map((sub) => `${decodeProxyTicketUrl(sub.url) ?? sub.url}\0${sub.lang}`),
  );
  const mergedSubs = [...existingSubs];
  for (const sub of incomingSubs) {
    const key = `${decodeProxyTicketUrl(sub.url) ?? sub.url}\0${sub.lang}`;
    if (seenSubs.has(key)) continue;
    seenSubs.add(key);
    mergedSubs.push(sub);
  }

  return {
    streams: mergedStreams,
    subtitles: mergedSubs,
  };
}

/** True when keyboard shortcuts should be ignored because the user is typing in a field. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (element.isContentEditable) return true;
  const contentEditable = element.getAttribute?.('contenteditable');
  if (contentEditable === '' || contentEditable === 'true') return true;
  if (
    element.closest?.(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]',
    )
  ) {
    return true;
  }
  return false;
}
