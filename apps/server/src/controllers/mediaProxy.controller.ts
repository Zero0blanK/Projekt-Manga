import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import axios, { type AxiosRequestConfig } from 'axios';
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
  synthesizeDemuxedMasterPlaylist,
  toWebVtt,
} from '../services/mediaProxy.service.js';
import {
  isAdtsAacBuffer,
  isIsoBmffBuffer,
  isMpegTsBuffer,
  isStandaloneMp4Buffer,
  transcodeAudioSegmentToMp3,
  transcodeStreamAudioToMp4Opus,
  transcodeTsSegmentAudioToMp3,
} from '../services/audioTranscode.service.js';
import { detectFfmpeg } from '../services/episodeDownload.service.js';

/** Playlists and subtitles are read whole to be rewritten; real ones are a few hundred KB. */
export const MAX_MEDIA_TEXT_BYTES = 4 * 1024 * 1024;
/** Maximum MPEG-TS / ADTS HLS segment buffered in memory for compat audio transcoding. */
const MAX_COMPAT_TS_BYTES = 64 * 1024 * 1024;
/** Caps concurrent 64 MiB compat-mode segment buffers in heap to prevent OOM under burst load. */
const MAX_CONCURRENT_COMPAT_BUFFERS = 4;
const MAX_COMPAT_BUFFER_WAITERS = 16;
const COMPAT_BUFFER_WAIT_MS = 10_000;
let activeCompatBuffers = 0;
const compatBufferWaiters: Array<{ grant: () => void; cancel: () => void }> = [];

async function acquireCompatBufferSlot(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (activeCompatBuffers < MAX_CONCURRENT_COMPAT_BUFFERS) {
    activeCompatBuffers++;
    return true;
  }
  if (compatBufferWaiters.length >= MAX_COMPAT_BUFFER_WAITERS) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (acquired: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const idx = compatBufferWaiters.indexOf(waiter);
      if (idx !== -1) compatBufferWaiters.splice(idx, 1);
      resolve(acquired);
    };
    const waiter = { grant: () => finish(true), cancel: () => finish(false) };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), COMPAT_BUFFER_WAIT_MS);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    compatBufferWaiters.push(waiter);
  });
}

function releaseCompatBufferSlot(): void {
  const next = compatBufferWaiters.shift();
  if (next) {
    next.grant();
    return;
  }
  activeCompatBuffers = Math.max(0, activeCompatBuffers - 1);
}
/** Bounded cache of 16-byte AES-128 HLS decryption keys for compat audio mode. */
const AES_KEY_CACHE_TTL_MS = 5 * 60_000;
const MAX_AES_KEY_CACHE_ENTRIES = 64;
const aesKeyCache = new Map<string, { at: number; key: Buffer }>();

async function fetchAes128Key(
  keyUrl: string,
  sourceId: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const cached = aesKeyCache.get(keyUrl);
  if (cached && Date.now() - cached.at < AES_KEY_CACHE_TTL_MS) {
    return cached.key;
  }
  try {
    const safeUrl = await assertPublicHttpUrl(keyUrl);
    const response = await axios.get<ArrayBuffer>(keyUrl, {
      timeout: 15_000,
      signal,
      responseType: 'arraybuffer',
      maxContentLength: 1024,
      validateStatus: () => true,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      proxy: false,
      headers: {
        'User-Agent': getServerUserAgent(),
        Accept: '*/*',
        ...headers,
        ...(await imageSessionHeaders(sourceId, safeUrl)),
      },
      beforeRedirect: (options) => {
        if (isDisallowedRedirectHost(String(options.hostname))) {
          throw new Error('Redirect target is disallowed');
        }
      },
    });
    if (response.status < 200 || response.status >= 300) return null;
    const keyBuf = Buffer.from(response.data);
    if (keyBuf.length !== 16) return null;
    aesKeyCache.delete(keyUrl);
    aesKeyCache.set(keyUrl, { at: Date.now(), key: keyBuf });
    while (aesKeyCache.size > MAX_AES_KEY_CACHE_ENTRIES) {
      const oldest = aesKeyCache.keys().next().value;
      if (oldest === undefined) break;
      aesKeyCache.delete(oldest);
    }
    return keyBuf;
  } catch {
    return null;
  }
}

function decryptAes128Cbc(ciphertext: Buffer, key: Buffer, ivHex: string): Buffer | null {
  try {
    const iv = Buffer.from(ivHex, 'hex');
    if (iv.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

function isAacMimeType(safeType: string): boolean {
  return safeType === 'audio/aac' || safeType === 'audio/x-aac' || safeType === 'audio/aacp';
}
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

function isEbmlBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3
  );
}

async function readWhole(
  prefix: Buffer[],
  rest: AsyncIterator<unknown>,
  maxBytes = MAX_MEDIA_TEXT_BYTES,
): Promise<Buffer | null> {
  const chunks = [...prefix];
  let size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (size > maxBytes) return null;
  for (;;) {
    const part = await rest.next();
    if (part.done) return Buffer.concat(chunks, size);
    const bytes = Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value as Uint8Array);
    size += bytes.length;
    if (size > maxBytes) return null;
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
  const abortController = new AbortController();
  let upstreamBody: Readable | null = null;
  let cleanupTranscode: (() => void) | null = null;
  const destroyUpstream = () => {
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    if (cleanupTranscode) {
      const fn = cleanupTranscode;
      cleanupTranscode = null;
      fn();
    }
    if (upstreamBody && !upstreamBody.destroyed) {
      upstreamBody.destroy();
    }
  };
  const onClientClose = () => {
    if (!res.writableFinished) {
      destroyUpstream();
    }
  };
  res.once('close', onClientClose);

  try {
    const validatedQuery = req.validated as MediaProxyQuery;
    const ticket = readMediaTicket(validatedQuery.t);
    if (!ticket)
      return HTTPErrorResponse(res, 403, 'This video link has expired. Reopen the episode.');
    try {
      await assertPublicHttpUrl(ticket.url);
    } catch {
      return HTTPErrorResponse(res, 400, 'Invalid or disallowed url');
    }

    const audioCompat = (validatedQuery.audio ?? ticket.audio) === 'compat';
    const isHead = req.method === 'HEAD';

    // Demuxed HLS stream (video-only variant playlist + separate audio rendition(s)):
    // synthesize a standards-compliant HLS master playlist with signed child tickets so
    // hls.js plays synchronized video + audio on both web and desktop.
    if (ticket.kind === 'stream' && ticket.audioTracks && ticket.audioTracks.length > 0) {
      for (const track of ticket.audioTracks) {
        try {
          await assertPublicHttpUrl(track.url);
        } catch {
          return HTTPErrorResponse(res, 400, 'Invalid or disallowed url');
        }
      }
      noSniff(res);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      if (isHead) {
        return res.status(200).end();
      }
      return res.status(200).send(synthesizeDemuxedMasterPlaylist(ticket, audioCompat));
    }

    const range = req.get('range');
    // When audio compat transcoding is requested on a non-HEAD stream, omit Range so
    // non-TS containers (MP4/MKV) stream from byte 0 instead of mid-file slices.
    const forwardRange =
      Boolean(range && RANGE.test(range) && ticket.kind === 'stream') && !(audioCompat && !isHead);
    const requestConfig: AxiosRequestConfig = {
      timeout: 30000,
      signal: abortController.signal,
      headers: {
        'User-Agent': getServerUserAgent(),
        Accept: '*/*',
        ...ticket.headers,
        ...(await imageSessionHeaders(ticket.sourceId, new URL(ticket.url))),
        ...(forwardRange && range ? { Range: range } : {}),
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
    };
    let upstream;
    try {
      if (isHead && typeof axios.head === 'function') {
        upstream = await axios.head(ticket.url, requestConfig);
        if (upstream.status === 405 || upstream.status === 501) {
          upstream = await axios.get(ticket.url, { ...requestConfig, responseType: 'stream' });
        }
      } else {
        upstream = await axios.get(ticket.url, { ...requestConfig, responseType: 'stream' });
      }
    } catch {
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
      return HTTPErrorResponse(res, 502, 'The video host could not be reached');
    }

    const body =
      upstream.data && typeof (upstream.data as Partial<Readable>).destroy === 'function'
        ? (upstream.data as Readable)
        : null;
    if (body) {
      upstreamBody = body;
      // Prevent an upstream reset or mid-stream destroy() after a client abort from
      // surfacing as an uncaught 'error' event and crashing the server process.
      body.on('error', () => {});
    }

    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      destroyUpstream();
      return;
    }

    if (upstream.status === 416) {
      destroyUpstream();
      const contentRange = upstream.headers['content-range'];
      if (typeof contentRange === 'string') res.setHeader('Content-Range', contentRange);
      return res.status(416).end();
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      destroyUpstream();
      if (upstream.status === 404 || upstream.status === 410) {
        return HTTPErrorResponse(res, 404, 'The video host no longer has this file');
      }
      return HTTPErrorResponse(res, 502, `The video host answered ${upstream.status}`);
    }

    if (isHead) {
      destroyUpstream();
      noSniff(res);
      if (ticket.kind === 'subtitle') {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).end();
      }
      const safeType = safeMediaContentType(upstream.headers['content-type']);
      const isPlaylistType =
        safeType === 'application/vnd.apple.mpegurl' || safeType === 'application/x-mpegurl';
      res.status(upstream.status);
      res.setHeader('Content-Type', safeType);
      for (const name of PASSED_HEADERS) {
        if (isPlaylistType && name === 'content-length') continue;
        const value = upstream.headers[name];
        if (typeof value === 'string' || typeof value === 'number') {
          res.setHeader(name, String(value));
        }
      }
      if (!isPlaylistType && !res.getHeader('accept-ranges')) {
        res.setHeader('Accept-Ranges', 'bytes');
      }
      res.setHeader('Cache-Control', isPlaylistType ? 'no-store' : 'private, max-age=3600');
      return res.end();
    }

    if (!body) {
      return HTTPErrorResponse(res, 502, 'The video host closed the connection early');
    }

    const iterator = body[Symbol.asyncIterator]();
    const prefix: Buffer[] = [];
    let prefixSize = 0;
    // In compat mode read up to 704 bytes so we can detect MPEG-TS with up to 512 bytes
    // of leading ID3/disguised header (plus 188-byte sync pair) as well as ID3+ADTS AAC.
    const minPrefixBytes = audioCompat && ticket.kind === 'stream' ? 704 : 16;
    try {
      while (prefixSize < minPrefixBytes) {
        const part = await iterator.next();
        if (part.done) break;
        const bytes = Buffer.isBuffer(part.value)
          ? part.value
          : Buffer.from(part.value as Uint8Array);
        prefix.push(bytes);
        prefixSize += bytes.length;
      }
    } catch {
      destroyUpstream();
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
      return HTTPErrorResponse(res, 502, 'The video host closed the connection early');
    }
    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      destroyUpstream();
      return;
    }
    noSniff(res);

    const prefixBuf = Buffer.concat(prefix, prefixSize);
    const playlist = ticket.kind === 'stream' && isPlaylist(prefixBuf);
    if (ticket.kind === 'subtitle' || playlist) {
      let whole: Buffer | null;
      try {
        whole = await readWhole(prefix, iterator);
      } catch {
        destroyUpstream();
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
        return HTTPErrorResponse(res, 502, 'The video host closed the connection early');
      }
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
        destroyUpstream();
        return;
      }
      if (!whole) {
        destroyUpstream();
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
        .send(rewritePlaylist(text, finalUrl, ticket, audioCompat));
    }

    const safeType = safeMediaContentType(upstream.headers['content-type']);
    const createMediaStream = (closeUpstreamOnly = false) => {
      const stream = Readable.from(
        (async function* () {
          try {
            yield* prefix;
            for (;;) {
              const part = await iterator.next();
              if (part.done) return;
              yield part.value;
            }
          } finally {
            if (closeUpstreamOnly) {
              if (upstreamBody && !upstreamBody.destroyed) upstreamBody.destroy();
            } else {
              destroyUpstream();
            }
            await iterator.return?.().catch(() => undefined);
          }
        })(),
      );
      stream.on('error', () => {});
      return stream;
    };

    if (audioCompat && ticket.kind === 'stream') {
      const hasAes128 = Boolean(ticket.aesKeyUrl && ticket.aesIvHex);
      const isTs = !hasAes128 && isMpegTsBuffer(prefixBuf);
      const isAdts = !hasAes128 && !isTs && (isAdtsAacBuffer(prefixBuf) || isAacMimeType(safeType));

      if (hasAes128 || isTs || isAdts) {
        if (!(await acquireCompatBufferSlot(abortController.signal))) {
          destroyUpstream();
          if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
          return HTTPErrorResponse(
            res,
            503,
            'Audio compatibility transcoding is busy — please retry shortly',
          );
        }
        try {
          let whole: Buffer | null;
          try {
            whole = await readWhole(prefix, iterator, MAX_COMPAT_TS_BYTES);
          } catch {
            destroyUpstream();
            if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
            return HTTPErrorResponse(res, 502, 'The video host closed the connection early');
          }
          if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
            destroyUpstream();
            return;
          }
          if (!whole) {
            destroyUpstream();
            return HTTPErrorResponse(res, 413, 'The video segment is too large to transcode');
          }

          let payload = whole;
          if (hasAes128 && ticket.aesKeyUrl && ticket.aesIvHex) {
            const key = await fetchAes128Key(
              ticket.aesKeyUrl,
              ticket.sourceId,
              ticket.headers,
              abortController.signal,
            );
            if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
              destroyUpstream();
              return;
            }
            if (!key) {
              destroyUpstream();
              return HTTPErrorResponse(res, 502, 'The video decryption key could not be fetched');
            }
            const decrypted = decryptAes128Cbc(whole, key, ticket.aesIvHex);
            if (!decrypted) {
              destroyUpstream();
              return HTTPErrorResponse(res, 502, 'The video segment could not be decrypted');
            }
            payload = decrypted;
          }

          const payloadIsTs = isMpegTsBuffer(payload);
          const payloadIsAdts =
            !payloadIsTs && (isAdtsAacBuffer(payload) || isAacMimeType(safeType));

          let transcoded: Buffer | null = null;
          let transcodedContentType = safeType;
          if (payloadIsTs) {
            transcoded = await transcodeTsSegmentAudioToMp3(payload, abortController.signal);
            transcodedContentType = 'video/mp2t';
          } else if (payloadIsAdts) {
            transcoded = await transcodeAudioSegmentToMp3(payload, abortController.signal);
            transcodedContentType = 'audio/mpeg';
          }

          if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
            destroyUpstream();
            return;
          }
          destroyUpstream();
          res.setHeader('Cache-Control', 'private, max-age=3600');
          if (transcoded !== null) {
            res.status(200);
            res.setHeader('Content-Type', transcodedContentType);
            res.setHeader('Content-Length', String(transcoded.length));
            return res.send(transcoded);
          }
          res.status(200);
          res.setHeader('Content-Type', payloadIsTs ? 'video/mp2t' : safeType);
          res.setHeader('Content-Length', String(payload.length));
          return res.send(payload);
        } finally {
          releaseCompatBufferSlot();
        }
      }

      // Only pipe complete standalone video containers (MP4 with `ftyp`, MKV/WebM EBML, or
      // non-ISO-BMFF video/*) through ffmpeg; standalone fMP4 HLS fragments (`styp`/`moof`)
      // lack a `moov` header and would fail if piped alone.
      const isTranscodableVideo =
        isStandaloneMp4Buffer(prefixBuf) ||
        isEbmlBuffer(prefixBuf) ||
        (safeType.startsWith('video/') && !isIsoBmffBuffer(prefixBuf));
      if (isTranscodableVideo && (await detectFfmpeg())) {
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          destroyUpstream();
          return;
        }
        const sourceStream = createMediaStream(true);
        const transcoded = await transcodeStreamAudioToMp4Opus(
          sourceStream,
          abortController.signal,
        );
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          transcoded?.cleanup();
          destroyUpstream();
          return;
        }
        if (transcoded) {
          cleanupTranscode = transcoded.cleanup;
          res.status(200);
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Cache-Control', 'private, max-age=3600');
          try {
            await pipeline(transcoded.stream, res);
          } catch {
            destroyUpstream();
          } finally {
            transcoded.cleanup();
          }
          return;
        }
        // Fallback if ffmpeg spawn unexpectedly returned null before reading sourceStream.
        res.status(upstream.status);
        res.setHeader('Content-Type', safeType);
        for (const name of PASSED_HEADERS) {
          const value = upstream.headers[name];
          if (typeof value === 'string' || typeof value === 'number') {
            res.setHeader(name, String(value));
          }
        }
        if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        try {
          await pipeline(sourceStream, res);
        } catch {
          destroyUpstream();
        }
        return;
      }
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', safeType);
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers[name];
      if (typeof value === 'string' || typeof value === 'number') {
        res.setHeader(name, String(value));
      }
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const mediaStream = createMediaStream();

    try {
      await pipeline(mediaStream, res);
    } catch {
      destroyUpstream();
    }
  } catch (error) {
    destroyUpstream();
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      next(error);
    }
  } finally {
    res.off('close', onClientClose);
  }
};
