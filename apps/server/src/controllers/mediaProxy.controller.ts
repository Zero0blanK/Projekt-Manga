import type { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { MediaProxyQuery } from '@projekt-manga/schemas';
import { HTTPErrorResponse } from '../utils/responseHandlers.js';
import { imageSessionHeaders } from '../services/sourceBrowserSession.service.js';
import { getServerUserAgent } from '../utils/userAgent.js';
import {
  assertPublicHttpUrl,
  isDisallowedRedirectHost,
  guardedHttpAgent,
  guardedHttpsAgent,
} from '../utils/ssrfGuard.js';
import {
  isPlaylist,
  readMediaTicket,
  rewritePlaylist,
  safeMediaContentType,
  toWebVtt,
} from '../services/mediaProxy.service.js';

/** Playlists and subtitles are read whole to be rewritten; real ones are a few hundred KB. */
export const MAX_MEDIA_TEXT_BYTES = 4 * 1024 * 1024;
/** One or more byte ranges, the only Range syntax a player sends. */
const RANGE = /^bytes=\d*-\d*(,\s*\d*-\d*)*$/;
/** Upstream response headers repeated to the player for seeking and caching. */
const PASSED_HEADERS = [
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
];

async function readWhole(prefix: Buffer[], rest: AsyncIterator<unknown>): Promise<Buffer | null> {
  const chunks = [...prefix];
  let size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  for (;;) {
    const part = await rest.next();
    if (part.done) return Buffer.concat(chunks, size);
    const bytes = Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value as Uint8Array);
    size += bytes.length;
    if (size > MAX_MEDIA_TEXT_BYTES) return null;
    chunks.push(bytes);
  }
}

function noSniff(res: Response) {
  // The bytes come from a host the app doesn't control and are served on the API's origin.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
}

/**
 * Streams one signed URL (mediaProxy.service.ts) to the player: segments and MP4 files
 * pass through with Range support, HLS playlists come back with every URI pointing at
 * this route again, and subtitles come back as WebVTT.
 */
export const proxyMedia = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ticket = readMediaTicket((req.validated as MediaProxyQuery).t);
    if (!ticket)
      return HTTPErrorResponse(res, 403, 'This video link has expired. Reopen the episode.');
    try {
      await assertPublicHttpUrl(ticket.url);
    } catch {
      return HTTPErrorResponse(res, 400, 'Invalid or disallowed url');
    }

    const range = req.get('range');
    let upstream;
    try {
      upstream = await axios.get(ticket.url, {
        responseType: 'stream',
        timeout: 30000,
        headers: {
          'User-Agent': getServerUserAgent(),
          Accept: '*/*',
          ...ticket.headers,
          ...(await imageSessionHeaders(ticket.sourceId, new URL(ticket.url))),
          ...(range && RANGE.test(range) && ticket.kind === 'stream' ? { Range: range } : {}),
        },
        validateStatus: () => true,
        httpAgent: guardedHttpAgent,
        httpsAgent: guardedHttpsAgent,
        proxy: false,
        beforeRedirect: (options) => {
          if (isDisallowedRedirectHost(String(options.hostname))) {
            throw new Error('Redirect target is disallowed');
          }
        },
      });
    } catch {
      return HTTPErrorResponse(res, 502, 'The video host could not be reached');
    }

    const body = upstream.data as Readable;
    if (upstream.status === 416) {
      body.destroy();
      const contentRange = upstream.headers['content-range'];
      if (typeof contentRange === 'string') res.setHeader('Content-Range', contentRange);
      return res.status(416).end();
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      body.destroy();
      if (upstream.status === 404 || upstream.status === 410) {
        return HTTPErrorResponse(res, 404, 'The video host no longer has this file');
      }
      return HTTPErrorResponse(res, 502, `The video host answered ${upstream.status}`);
    }

    const iterator = body[Symbol.asyncIterator]();
    const prefix: Buffer[] = [];
    let prefixSize = 0;
    while (prefixSize < 16) {
      const part = await iterator.next();
      if (part.done) break;
      const bytes = Buffer.isBuffer(part.value)
        ? part.value
        : Buffer.from(part.value as Uint8Array);
      prefix.push(bytes);
      prefixSize += bytes.length;
    }
    noSniff(res);

    const playlist = ticket.kind === 'stream' && isPlaylist(Buffer.concat(prefix, prefixSize));
    if (ticket.kind === 'subtitle' || playlist) {
      const whole = await readWhole(prefix, iterator);
      if (!whole) {
        body.destroy();
        return HTTPErrorResponse(res, 413, 'The video host sent an oversized playlist');
      }
      const text = whole.toString('utf8');
      res.setHeader('Cache-Control', 'no-store');
      if (ticket.kind === 'subtitle') {
        return res.status(200).type('text/vtt; charset=utf-8').send(toWebVtt(text));
      }
      // Redirects move the playlist; its relative URIs resolve against where it really is.
      const finalUrl =
        (upstream.request as { res?: { responseUrl?: string } } | undefined)?.res?.responseUrl ??
        ticket.url;
      return res
        .status(200)
        .type('application/vnd.apple.mpegurl')
        .send(rewritePlaylist(text, finalUrl, ticket));
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', safeMediaContentType(upstream.headers['content-type']));
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers[name];
      if (typeof value === 'string') res.setHeader(name, value);
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    await pipeline(
      Readable.from(
        (async function* () {
          yield* prefix;
          for (;;) {
            const part = await iterator.next();
            if (part.done) return;
            yield part.value;
          }
        })(),
      ),
      res,
    ).catch(() => body.destroy());
  } catch (error) {
    next(error);
  }
};
