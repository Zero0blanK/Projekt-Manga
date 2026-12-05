import crypto from 'node:crypto';
import type { EpisodeStreams } from '@projekt-manga/types';
import { rewritePlaylistCodecsForCompat } from './audioTranscode.service.js';

/**
 * Signed tickets for the media proxy (`GET /api/source/media-proxy?t=`).
 *
 * The image proxy fetches any public URL because covers come from everywhere. Video can't
 * work that way: a stream is gigabytes, so an open relay would be a free bandwidth
 * service. Instead the proxy fetches only URLs this server signed, which are the stream and
 * subtitle URLs a source returned and the URIs inside playlists the proxy itself served.
 * The headers the source asked for (Referer, Origin) ride inside the ticket, so a browser
 * can neither see nor change them.
 *
 * shortcut: the key is per process, so tickets die with a restart and the player has to
 * re-request the episode's streams. Persist the key if that turns out to annoy anyone.
 */
const KEY = crypto.randomBytes(32);
/** Long enough to watch a long film with pauses; the player re-requests streams after. */
export const MEDIA_TICKET_TTL_MS = 8 * 60 * 60 * 1000;
/** The only source-provided headers forwarded upstream. Everything else is the server's own. */
const FORWARDED_HEADERS: Record<string, string> = {
  referer: 'Referer',
  origin: 'Origin',
  'user-agent': 'User-Agent',
};

export type MediaTicketKind = 'stream' | 'subtitle';

export interface MediaTicketAudioTrack {
  url: string;
  lang: string;
  headers?: Record<string, string>;
}

export interface MediaTicket {
  url: string;
  sourceId: string;
  kind: MediaTicketKind;
  headers: Record<string, string>;
  audio?: 'compat';
  /** Separate audio renditions paired with a video-only HLS playlist. */
  audioTracks?: MediaTicketAudioTrack[];
  /** Present on segment tickets when server-side AES-128 decryption is needed for compat audio. */
  aesKeyUrl?: string;
  aesIvHex?: string;
  expiresAt: number;
}

const sign = (payload: string) =>
  crypto.createHmac('sha256', KEY).update(payload).digest('base64url');

export function forwardedHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const canonical = FORWARDED_HEADERS[name.toLowerCase()];
    // Header values with line breaks or NUL bytes would split the upstream request.
    if (canonical && typeof value === 'string' && !/[\r\n\0]/.test(value)) {
      const trimmed = value.trim();
      if (trimmed) out[canonical] = trimmed;
    }
  }
  return out;
}

export function createMediaTicket(
  ticket: Omit<MediaTicket, 'expiresAt'>,
  now = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({ ...ticket, expiresAt: now + MEDIA_TICKET_TTL_MS }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** The ticket, or null when it was not signed here, was altered or has expired. */
export function readMediaTicket(token: string, now = Date.now()): MediaTicket | null {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const ticket = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as MediaTicket;
    return ticket.expiresAt > now ? ticket : null;
  } catch {
    return null;
  }
}

/** The proxy's own path for a ticket, relative to the API root. */
export const mediaProxyPath = (token: string) => `/api/source/media-proxy?t=${token}`;

/** A source's streams with every URL replaced by a signed proxy path. */
export function proxiedEpisodeStreams(sourceId: string, result: EpisodeStreams): EpisodeStreams {
  let defaultSubtitleHeaders: Record<string, string> = {};
  for (const stream of result.streams) {
    const candidate = forwardedHeaders(stream.headers);
    if (Object.keys(candidate).length > 0) {
      defaultSubtitleHeaders = candidate;
      break;
    }
  }
  return {
    streams: result.streams.map(({ url, type, quality, headers, audioTracks }) => {
      // Signed local torrent proxy paths already enforce HMAC verification, TorrServer auth,
      // and Range streaming without exposing private URLs through the public-only media proxy.
      if (url.startsWith('/api/torrents/stream/')) {
        return {
          url,
          type,
          ...(quality ? { quality } : {}),
        };
      }
      const streamHeaders = forwardedHeaders(headers);
      const cleanAudioTracks =
        audioTracks && audioTracks.length > 0
          ? audioTracks
              .filter((track) => Boolean(track?.url))
              .map((track) => {
                const trackHeaders = forwardedHeaders(track.headers);
                return {
                  url: track.url,
                  lang: track.lang || 'Audio',
                  ...(Object.keys(trackHeaders).length > 0 ? { headers: trackHeaders } : {}),
                };
              })
          : undefined;
      return {
        url: mediaProxyPath(
          createMediaTicket({
            url,
            sourceId,
            kind: 'stream',
            headers: streamHeaders,
            ...(cleanAudioTracks && cleanAudioTracks.length > 0
              ? { audioTracks: cleanAudioTracks }
              : {}),
          }),
        ),
        type,
        ...(quality ? { quality } : {}),
      };
    }),
    subtitles: (result.subtitles ?? []).map(({ url, lang, headers }) => {
      const subtitleHeaders = forwardedHeaders(headers);
      return {
        url: mediaProxyPath(
          createMediaTicket({
            url,
            sourceId,
            kind: 'subtitle',
            headers:
              Object.keys(subtitleHeaders).length > 0 ? subtitleHeaders : defaultSubtitleHeaders,
          }),
        ),
        lang,
        // The proxy serves every subtitle as WebVTT, the only format <track> plays.
        format: 'vtt' as const,
      };
    }),
  };
}

// A byte-order mark some hosts put before the first line.
const LEADING_BOM = new RegExp('^' + String.fromCharCode(0xfeff));

export const isPlaylist = (prefix: Buffer) =>
  prefix.toString('utf8').replace(LEADING_BOM, '').startsWith('#EXTM3U');

function escapeHlsQuotedValue(value: string): string {
  return value.replace(/[\r\n"]/g, ' ').trim() || 'Audio';
}

/**
 * Builds an HLS master playlist that pairs a video-only variant playlist (`parent.url`)
 * with one or more external audio rendition playlists (`parent.audioTracks`). Each child
 * URI is a signed proxy ticket inheriting headers and `audio=compat` without `audioTracks`.
 */
export function synthesizeDemuxedMasterPlaylist(parent: MediaTicket, audioCompat = false): string {
  const compat = audioCompat || parent.audio === 'compat';
  const tracks = parent.audioTracks ?? [];
  const lines: string[] = ['#EXTM3U', '#EXT-X-VERSION:3'];

  tracks.forEach((track, index) => {
    const label = escapeHlsQuotedValue(track.lang || `Audio ${index + 1}`);
    const audioToken = createMediaTicket({
      url: track.url,
      sourceId: parent.sourceId,
      kind: 'stream',
      headers:
        track.headers && Object.keys(track.headers).length > 0 ? track.headers : parent.headers,
      ...(compat ? { audio: 'compat' as const } : {}),
    });
    const isDefault = index === 0 ? 'YES' : 'NO';
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${label}",LANGUAGE="${label}",DEFAULT=${isDefault},AUTOSELECT=YES,URI="media-proxy?t=${audioToken}"`,
    );
  });

  const videoToken = createMediaTicket({
    url: parent.url,
    sourceId: parent.sourceId,
    kind: 'stream',
    headers: parent.headers,
    ...(compat ? { audio: 'compat' as const } : {}),
  });
  lines.push('#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio"');
  lines.push(`media-proxy?t=${videoToken}`);
  return `${lines.join('\n')}\n`;
}

function parseHlsKeyAttributes(line: string): {
  method: string;
  uri?: string;
  iv?: string;
} {
  const body = line.slice('#EXT-X-KEY:'.length);
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && (body[i] === ' ' || body[i] === '\t' || body[i] === ',')) i++;
    if (i >= body.length) break;
    const eq = body.indexOf('=', i);
    if (eq === -1) break;
    const key = body.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    let value: string;
    if (body[i] === '"') {
      i++;
      const start = i;
      while (i < body.length && body[i] !== '"') i++;
      value = body.slice(start, i);
      if (i < body.length && body[i] === '"') i++;
    } else {
      const start = i;
      while (i < body.length && body[i] !== ',') i++;
      value = body.slice(start, i).trim();
    }
    if (key) attrs[key] = value;
  }
  return {
    method: (attrs.METHOD ?? 'NONE').toUpperCase(),
    uri: attrs.URI,
    iv: attrs.IV,
  };
}

function formatHlsIvHex(explicitIv: string | undefined, sequence: number): string {
  if (explicitIv) {
    const cleaned = explicitIv.replace(/^0x/i, '').replace(/[^0-9a-f]/gi, '');
    if (cleaned.length > 0 && cleaned.length <= 32) {
      return cleaned.padStart(32, '0').toLowerCase();
    }
  }
  return BigInt(Math.max(0, sequence)).toString(16).padStart(32, '0');
}

/**
 * Points every URI in an HLS playlist back at the proxy: plain URI lines (variants,
 * segments) and `URI="..."` attributes (keys, init maps, alternate renditions). Each gets
 * its own ticket carrying the parent's source and headers. The paths are relative to the
 * playlist's own proxy URL, so they resolve whatever origin the API is served from.
 *
 * When `audioCompat` is enabled on an AES-128 media playlist, the server decrypts each
 * segment before transcoding its audio to MP3, embedding `aesKeyUrl`/`aesIvHex` inside
 * each segment's signed ticket and stripping `#EXT-X-KEY:METHOD=AES-128`.
 */
export function rewritePlaylist(
  text: string,
  baseUrl: string,
  parent: MediaTicket,
  audioCompat = false,
): string {
  const compat = audioCompat || parent.audio === 'compat';
  const resolveHttp = (uri: string): string | null => {
    try {
      const absolute = new URL(uri.trim(), baseUrl).href;
      return /^https?:/i.test(absolute) ? absolute : null;
    } catch {
      return null;
    }
  };
  const proxied = (uri: string, extra?: { aesKeyUrl?: string; aesIvHex?: string }): string => {
    const absolute = resolveHttp(uri);
    if (!absolute) return uri;
    const token = createMediaTicket({
      url: absolute,
      sourceId: parent.sourceId,
      kind: 'stream',
      headers: parent.headers,
      ...(compat ? { audio: 'compat' as const } : {}),
      ...(extra?.aesKeyUrl && extra.aesIvHex
        ? { aesKeyUrl: extra.aesKeyUrl, aesIvHex: extra.aesIvHex }
        : {}),
    });
    return `media-proxy?t=${token}`;
  };

  let mediaSequence = 0;
  let segmentIndex = 0;
  let activeAesKey: { keyUrl: string; iv?: string } | null = null;
  let hasUnsupportedEncryption = false;

  const outLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      outLines.push(line);
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const parsed = Number.parseInt(trimmed.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        mediaSequence = parsed;
      }
      outLines.push(line);
      continue;
    }
    if (trimmed.startsWith('#EXT-X-KEY:')) {
      const key = parseHlsKeyAttributes(trimmed);
      if (compat && key.method === 'AES-128' && key.uri) {
        const resolvedKey = resolveHttp(key.uri);
        if (resolvedKey) {
          activeAesKey = { keyUrl: resolvedKey, iv: key.iv };
          // Server will decrypt and transcode segments, so drop the client-side key directive.
          continue;
        }
      }
      if (key.method === 'NONE') {
        activeAesKey = null;
      } else if (key.method !== 'AES-128') {
        activeAesKey = null;
        hasUnsupportedEncryption = true;
      }
      outLines.push(
        line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${proxied(uri)}"`),
      );
      continue;
    }
    if (trimmed.startsWith('#')) {
      outLines.push(
        line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${proxied(uri)}"`),
      );
      continue;
    }
    const aesExtra =
      compat && activeAesKey
        ? {
            aesKeyUrl: activeAesKey.keyUrl,
            aesIvHex: formatHlsIvHex(activeAesKey.iv, mediaSequence + segmentIndex),
          }
        : undefined;
    segmentIndex += 1;
    outLines.push(proxied(trimmed, aesExtra));
  }

  const rewritten = outLines.join('\n');
  return compat && !hasUnsupportedEncryption
    ? rewritePlaylistCodecsForCompat(rewritten)
    : rewritten;
}

const ASS_HEADER_RE = /^\s*\[(?:Script Info|Events|V4\+?\s*Styles)\]/im;
const ASS_DIALOGUE_RE = /^\s*Dialogue\s*:/im;
const ASS_TIMESTAMP_RE = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

function formatAssTimestamp(raw: string): string | null {
  const match = ASS_TIMESTAMP_RE.exec(raw.trim());
  if (!match) return null;
  const [, hours, minutes, seconds, frac] = match;
  const ms = (frac ?? '0').padEnd(3, '0').slice(0, 3);
  return `${hours.padStart(2, '0')}:${minutes}:${seconds}.${ms}`;
}

function assToWebVtt(body: string): string {
  const lines = body.split('\n');
  const hasEventsSection = /^\s*\[Events\]/im.test(body);
  let inEvents = !hasEventsSection;
  let startIdx = 1;
  let endIdx = 2;
  let textIdx = 9;
  let fieldCount = 10;

  const cues: Array<{ start: string; end: string; text: string }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = /^\[Events\]$/i.test(line);
      continue;
    }
    if (!inEvents) continue;

    const formatMatch = /^Format\s*:(.*)$/i.exec(line);
    if (formatMatch) {
      const cols = formatMatch[1].split(',').map((col) => col.trim().toLowerCase());
      const start = cols.indexOf('start');
      const end = cols.indexOf('end');
      const text = cols.indexOf('text');
      if (start >= 0 && end >= 0 && text >= 0) {
        startIdx = start;
        endIdx = end;
        textIdx = text;
        fieldCount = cols.length;
      }
      continue;
    }

    const dialogueMatch = /^Dialogue\s*:(.*)$/i.exec(line);
    if (!dialogueMatch) continue;

    // Split up to fieldCount fields so commas inside the final Text column stay intact.
    const rest = dialogueMatch[1];
    const parts: string[] = [];
    let cursor = 0;
    for (let i = 0; i < fieldCount - 1; i++) {
      const comma = rest.indexOf(',', cursor);
      if (comma === -1) break;
      parts.push(rest.slice(cursor, comma));
      cursor = comma + 1;
    }
    parts.push(rest.slice(cursor));

    if (parts.length <= Math.max(startIdx, endIdx, textIdx)) continue;
    const start = formatAssTimestamp(parts[startIdx]);
    const end = formatAssTimestamp(parts[endIdx]);
    if (!start || !end) continue;

    const text = parts[textIdx]
      // Drop ASS vector drawing commands (`{\p1}...{\p0}`) before stripping override tags.
      .replace(/\{[^}]*\\p[1-9]\b[^}]*\}[\s\S]*?(?:\{[^}]*\\p0\b[^}]*\}|$)/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nn]/g, '\n')
      .replace(/\\h/g, ' ')
      .split('\n')
      .map((part) => part.trim())
      .filter(Boolean)
      .join('\n');

    if (!text) continue;
    cues.push({ start, end, text });
  }

  cues.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  if (cues.length === 0) return 'WEBVTT\n';
  return `WEBVTT\n\n${cues.map((cue) => `${cue.start} --> ${cue.end}\n${cue.text}`).join('\n\n')}`;
}

/** WebVTT from WebVTT, SRT, or ASS/SSA subtitles. */
export function toWebVtt(text: string): string {
  const body = text.replace(LEADING_BOM, '').replace(/\r\n?/g, '\n');
  if (body.startsWith('WEBVTT')) return body;
  if (ASS_HEADER_RE.test(body) || ASS_DIALOGUE_RE.test(body)) {
    return assToWebVtt(body);
  }
  return `WEBVTT\n\n${body.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`;
}

const SAFE_MEDIA_TYPES = new Set([
  'application/mp4',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'text/vtt',
]);

/** Upstream content types the proxy repeats; anything else is served as opaque bytes so a
 * hostile host can't get HTML or script rendered on the API's origin. */
export function safeMediaContentType(value: unknown): string {
  const type = typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
  if (/^(video|audio)\/[a-z0-9.+-]+$/.test(type)) return type;
  if (SAFE_MEDIA_TYPES.has(type)) return type;
  return 'application/octet-stream';
}
