import crypto from 'node:crypto';
import type { EpisodeStreams } from '@projekt-manga/types';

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
const FORWARDED_HEADERS = ['referer', 'origin'];

export type MediaTicketKind = 'stream' | 'subtitle';

export interface MediaTicket {
  url: string;
  sourceId: string;
  kind: MediaTicketKind;
  headers: Record<string, string>;
  expiresAt: number;
}

const sign = (payload: string) =>
  crypto.createHmac('sha256', KEY).update(payload).digest('base64url');

export function forwardedHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    // Header values with line breaks would split the upstream request.
    if (FORWARDED_HEADERS.includes(lower) && !/[\r\n]/.test(value)) {
      out[lower === 'referer' ? 'Referer' : 'Origin'] = value;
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
  return {
    streams: result.streams.map(({ url, type, quality, headers }) => ({
      url: mediaProxyPath(
        createMediaTicket({ url, sourceId, kind: 'stream', headers: forwardedHeaders(headers) }),
      ),
      type,
      ...(quality ? { quality } : {}),
    })),
    subtitles: (result.subtitles ?? []).map(({ url, lang }) => ({
      url: mediaProxyPath(createMediaTicket({ url, sourceId, kind: 'subtitle', headers: {} })),
      lang,
      // The proxy serves every subtitle as WebVTT, the only format <track> plays.
      format: 'vtt' as const,
    })),
  };
}

// A byte-order mark some hosts put before the first line.
const LEADING_BOM = new RegExp('^' + String.fromCharCode(0xfeff));

export const isPlaylist = (prefix: Buffer) =>
  prefix.toString('utf8').replace(LEADING_BOM, '').startsWith('#EXTM3U');

/**
 * Points every URI in an HLS playlist back at the proxy: plain URI lines (variants,
 * segments) and `URI="..."` attributes (keys, init maps, alternate renditions). Each gets
 * its own ticket carrying the parent's source and headers. The paths are relative to the
 * playlist's own proxy URL, so they resolve whatever origin the API is served from.
 */
export function rewritePlaylist(text: string, baseUrl: string, parent: MediaTicket): string {
  const proxied = (uri: string): string => {
    let absolute: string;
    try {
      absolute = new URL(uri.trim(), baseUrl).href;
    } catch {
      return uri;
    }
    if (!/^https?:/i.test(absolute)) return uri;
    const token = createMediaTicket({
      url: absolute,
      sourceId: parent.sourceId,
      kind: 'stream',
      headers: parent.headers,
    });
    return `media-proxy?t=${token}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${proxied(uri)}"`);
      }
      return proxied(trimmed);
    })
    .join('\n');
}

/** WebVTT from either format: SRT differs only in its header and the decimal comma. */
export function toWebVtt(text: string): string {
  const body = text.replace(LEADING_BOM, '').replace(/\r\n?/g, '\n');
  if (body.startsWith('WEBVTT')) return body;
  return `WEBVTT\n\n${body.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`;
}

/** Upstream content types the proxy repeats; anything else is served as opaque bytes so a
 * hostile host can't get HTML or script rendered on the API's origin. */
export function safeMediaContentType(value: unknown): string {
  const type = typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
  if (/^(video|audio)\/[a-z0-9.+-]+$/.test(type)) return type;
  if (type === 'application/mp4') return type;
  return 'application/octet-stream';
}
