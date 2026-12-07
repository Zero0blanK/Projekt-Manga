import axios from 'axios';
import type { EpisodeAudioTrack, EpisodeStream } from '@projekt-manga/types';
import { getServerUserAgent } from '../utils/userAgent.js';
import {
  assertPublicHttpUrl,
  guardedHttpAgent,
  guardedHttpsAgent,
  isDisallowedRedirectHost,
} from '../utils/ssrfGuard.js';
import { forwardedHeaders } from './mediaProxy.service.js';
import { imageSessionHeaders } from './sourceBrowserSession.service.js';

/**
 * Recovers demuxed `#EXT-X-MEDIA:TYPE=AUDIO` tracks for HLS variant playlists when an
 * upstream source (such as projektmanga-anime-engine v0.1.0, whose `VideoDto` omits
 * `Video.audioTracks`) returns a video-only child playlist URL whose parent `master.m3u8`
 * carries the audio rendition(s).
 *
 * When a future engine version returns `audioTracks` directly on `VideoDto`, streams already
 * carry them and this helper performs zero extra network requests.
 */

const MASTER_PROBE_TIMEOUT_MS = 1_500;
const MAX_MASTER_PLAYLIST_BYTES = 512 * 1024;
const MASTER_CACHE_TTL_MS = 5 * 60_000;
const MAX_MASTER_CACHE_ENTRIES = 64;
const LEADING_BOM = /^\uFEFF/;

export interface ParsedMasterVariant {
  url: string;
  audioGroup?: string;
}

export interface ParsedMasterAudio {
  variants: ParsedMasterVariant[];
  audioGroups: Map<string, EpisodeAudioTrack[]>;
}

const masterCache = new Map<string, { at: number; parsed: ParsedMasterAudio | null }>();

export function clearHlsMasterAudioCache(): void {
  masterCache.clear();
}

function parseHlsAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && (input[i] === ' ' || input[i] === '\t' || input[i] === ',')) i++;
    if (i >= len) break;

    const eq = input.indexOf('=', i);
    if (eq === -1) break;

    const key = input.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    if (i >= len) break;

    let value: string;
    if (input[i] === '"') {
      i++;
      const start = i;
      while (i < len && input[i] !== '"') i++;
      value = input.slice(start, i);
      if (i < len && input[i] === '"') i++;
    } else {
      const start = i;
      while (i < len && input[i] !== ',') i++;
      value = input.slice(start, i).trim();
    }

    if (key) attrs[key] = value;
  }

  return attrs;
}

function resolveHttpUrl(uri: string, baseUrl: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Parses an HLS master playlist for `#EXT-X-MEDIA:TYPE=AUDIO` renditions and
 * `#EXT-X-STREAM-INF` variant links. Returns `null` if the playlist is not a master
 * playlist or has no external audio renditions.
 */
export function parseHlsMasterAudio(text: string, masterUrl: string): ParsedMasterAudio | null {
  const clean = text.replace(LEADING_BOM, '');
  if (!clean.startsWith('#EXTM3U')) return null;

  const lines = clean.split(/\r?\n/);
  const rawGroups = new Map<string, Array<{ track: EpisodeAudioTrack; isDefault: boolean }>>();
  const variants: ParsedMasterVariant[] = [];

  let pendingAudioGroup: string | undefined;
  let expectingVariantUri = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE?.toUpperCase() !== 'AUDIO') continue;
      const groupId = attrs['GROUP-ID'];
      const uri = attrs.URI ? resolveHttpUrl(attrs.URI, masterUrl) : null;
      if (!groupId || !uri) continue;
      const lang = attrs.NAME?.trim() || attrs.LANGUAGE?.trim() || 'Audio';
      const isDefault = attrs.DEFAULT?.toUpperCase() === 'YES';
      const list = rawGroups.get(groupId) ?? [];
      if (!list.some((entry) => entry.track.url === uri)) {
        list.push({ track: { url: uri, lang }, isDefault });
        rawGroups.set(groupId, list);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      pendingAudioGroup = attrs.AUDIO;
      expectingVariantUri = true;
      continue;
    }

    if (line.startsWith('#')) continue;

    if (expectingVariantUri) {
      expectingVariantUri = false;
      const resolved = resolveHttpUrl(line, masterUrl);
      if (resolved) {
        variants.push({
          url: resolved,
          ...(pendingAudioGroup ? { audioGroup: pendingAudioGroup } : {}),
        });
      }
      pendingAudioGroup = undefined;
    }
  }

  if (rawGroups.size === 0 || variants.length === 0) return null;

  const audioGroups = new Map<string, EpisodeAudioTrack[]>();
  for (const [groupId, entries] of rawGroups) {
    // Keep DEFAULT=YES tracks first so the synthesized master playlist selects the primary track.
    entries.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    audioGroups.set(
      groupId,
      entries.map((entry) => entry.track),
    );
  }

  return { variants, audioGroups };
}

/**
 * Candidate sibling/parent `master.m3u8` URLs for a child HLS variant playlist URL.
 * Returns `[]` when the URL already appears to be a master playlist.
 */
export function deriveCandidateMasterUrls(variantUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(variantUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];

  const fileName = parsed.pathname.split('/').pop()?.toLowerCase() ?? '';
  if (fileName === 'master.m3u8') return [];

  const candidates: string[] = [];
  const add = (relative: string, keepSearch: boolean) => {
    try {
      const target = new URL(relative, parsed);
      if (keepSearch && parsed.search) {
        target.search = parsed.search;
      } else {
        target.search = '';
      }
      if (target.href !== parsed.href && !candidates.includes(target.href)) {
        candidates.push(target.href);
      }
    } catch {
      // Ignore unresolvable relative hops.
    }
  };

  // Same directory first (e.g. hls.krussdomi.com/manifest/<id>/1080.m3u8 -> .../master.m3u8),
  // then parent and grandparent directories (e.g. .../video/1080p/index.m3u8 -> .../master.m3u8).
  if (parsed.search) {
    add('master.m3u8', true);
  }
  add('master.m3u8', false);

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length >= 2) {
    if (parsed.search) add('../master.m3u8', true);
    add('../master.m3u8', false);
  }
  if (segments.length >= 3) {
    if (parsed.search) add('../../master.m3u8', true);
    add('../../master.m3u8', false);
  }

  return candidates;
}

function urlWithoutQuery(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return rawUrl;
  }
}

export function matchVariantAudioTracks(
  variantUrl: string,
  parsed: ParsedMasterAudio,
  headers?: Record<string, string>,
): EpisodeAudioTrack[] | null {
  const exact = parsed.variants.find((v) => v.url === variantUrl);
  const byPath =
    exact ?? parsed.variants.find((v) => urlWithoutQuery(v.url) === urlWithoutQuery(variantUrl));

  const groupId = byPath?.audioGroup;
  if (!groupId && !byPath) {
    // Only attach when this variant actually came from the discovered master playlist.
    return null;
  }
  if (!groupId) {
    // Matched a variant line that omitted AUDIO="..." (meaning audio is muxed into the variant).
    return null;
  }

  const tracks = parsed.audioGroups.get(groupId);
  if (!tracks || tracks.length === 0) return null;

  const cleanHeaders = headers && Object.keys(headers).length > 0 ? headers : undefined;
  return tracks.map((track) => ({
    ...track,
    ...(cleanHeaders ? { headers: cleanHeaders } : {}),
  }));
}

async function fetchMasterAudio(
  sourceId: string,
  candidateUrl: string,
  streamHeaders?: Record<string, string>,
): Promise<ParsedMasterAudio | null> {
  const cached = masterCache.get(candidateUrl);
  if (cached && Date.now() - cached.at < MASTER_CACHE_TTL_MS) {
    return cached.parsed;
  }

  let parsedResult: ParsedMasterAudio | null = null;
  try {
    const safeUrl = await assertPublicHttpUrl(candidateUrl);
    const response = await axios.get<string>(candidateUrl, {
      timeout: MASTER_PROBE_TIMEOUT_MS,
      responseType: 'text',
      maxContentLength: MAX_MASTER_PLAYLIST_BYTES,
      validateStatus: () => true,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      proxy: false,
      headers: {
        'User-Agent': getServerUserAgent(),
        Accept: '*/*',
        ...forwardedHeaders(streamHeaders),
        ...(await imageSessionHeaders(sourceId, safeUrl)),
      },
      beforeRedirect: (options) => {
        if (isDisallowedRedirectHost(String(options.hostname))) {
          throw new Error('Redirect target is disallowed');
        }
      },
    });

    if (response.status >= 200 && response.status < 300 && typeof response.data === 'string') {
      const finalUrl =
        (response.request as { res?: { responseUrl?: string } } | undefined)?.res?.responseUrl ??
        candidateUrl;
      parsedResult = parseHlsMasterAudio(response.data, finalUrl);
    }
  } catch {
    parsedResult = null;
  }

  masterCache.delete(candidateUrl);
  masterCache.set(candidateUrl, { at: Date.now(), parsed: parsedResult });
  while (masterCache.size > MAX_MASTER_CACHE_ENTRIES) {
    const oldest = masterCache.keys().next().value;
    if (oldest === undefined) break;
    masterCache.delete(oldest);
  }
  return parsedResult;
}

/**
 * Inspects HLS streams lacking explicit `audioTracks` and, when a sibling/parent
 * `master.m3u8` declares demuxed `#EXT-X-MEDIA:TYPE=AUDIO` tracks for that variant,
 * attaches those `audioTracks` so the media proxy can serve a synchronized master playlist.
 */
export async function recoverDemuxedHlsAudioTracks(
  sourceId: string,
  streams: EpisodeStream[],
): Promise<EpisodeStream[]> {
  if (streams.length === 0) return streams;

  // Deduplicate in-flight master probes across all quality variants returned for the episode.
  const inflight = new Map<string, Promise<ParsedMasterAudio | null>>();
  const probe = (url: string, headers?: Record<string, string>) => {
    let task = inflight.get(url);
    if (!task) {
      task = fetchMasterAudio(sourceId, url, headers);
      inflight.set(url, task);
    }
    return task;
  };

  return Promise.all(
    streams.map(async (stream) => {
      if (stream.type !== 'hls' || (stream.audioTracks && stream.audioTracks.length > 0)) {
        return stream;
      }
      const candidates = deriveCandidateMasterUrls(stream.url);
      if (candidates.length === 0) return stream;
      // Probe the same-directory master.m3u8 first (commonest hit, 1 request); only fan out
      // in parallel across parent directories if it misses.
      const firstParsed = await probe(candidates[0]!, stream.headers);
      if (firstParsed) {
        const matched = matchVariantAudioTracks(stream.url, firstParsed, stream.headers);
        if (matched && matched.length > 0) {
          return { ...stream, audioTracks: matched };
        }
      }
      if (candidates.length === 1) return stream;
      const restProbed = await Promise.all(
        candidates.slice(1).map((candidate) => probe(candidate, stream.headers)),
      );
      for (const parsed of restProbed) {
        if (!parsed) continue;
        const matched = matchVariantAudioTracks(stream.url, parsed, stream.headers);
        if (matched && matched.length > 0) {
          return { ...stream, audioTracks: matched };
        }
      }
      return stream;
    }),
  );
}
