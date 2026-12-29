import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { HTTPErrorResponse, HTTPSuccessResponse } from '../utils/responseHandlers.js';
import sourceService from '../services/source.service.js';
import sourceBrowserSessionService, {
  imageSessionHeaders,
} from '../services/sourceBrowserSession.service.js';
import { getSourceHealthSnapshot } from '../services/sourceHealth.service.js';
import type { FilterValue } from '@projekt-manga/types';
import type {
  SourceMangaQuery,
  SourceSearchQuery,
  SourceChapterPagesQuery,
  SourceEpisodeStreamsQuery,
  ImageProxyQuery,
  FetchMangaUpdatesBody,
  SourceCatalogueQuery,
  SourceSearchPageQuery,
  SourceBrowserSessionBody,
  SourceUrlKeysBody,
} from '@projekt-manga/schemas';
import { createImageRequestHeaders } from '../utils/userAgent.js';
import {
  RETRYABLE_UPSTREAM_STATUSES,
  UPSTREAM_RETRY_DELAY_MS,
  sourceReferer,
} from '../services/sourceImageRequest.service.js';
import {
  assertPublicHttpUrl,
  isDisallowedRedirectHost,
  guardedHttpAgent,
  guardedHttpsAgent,
  freshGuardedAgents,
} from '../utils/ssrfGuard.js';
import { HostLimiter } from '../utils/hostLimiter.js';
import { proxiedEpisodeStreams } from '../services/mediaProxy.service.js';
import { ValidationError } from '../utils/customErrors.js';
import { createByteLimitStream } from '../utils/byteLimitStream.js';
import { MAX_IMAGE_BYTES, detectRasterImageType } from '../utils/imageContent.js';
import { MAX_SVG_BYTES, looksLikeSvg, rasterizeSvg } from '../utils/svgRaster.js';
import {
  isSuwayomiImageUrl,
  openSuwayomiImage,
  SuwayomiError,
} from '../services/suwayomi/client.js';

/** Covers high-resolution manga covers without allowing the image proxy to become an
 * unbounded bandwidth relay. The streamed check below also covers chunked responses. */
export const MAX_PROXY_IMAGE_BYTES = MAX_IMAGE_BYTES;

function parseContentLength(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** Upstream answers worth one retry on a fresh connection (see the proxy below). */
// Not 429: that is an explicit "slow down" with its own Retry-After, passed on below.
/** Images the source answered 404/410 for, by URL → when the answer expires. A cover the
 * site deleted stays deleted; remembering that spares the site the browser's retries. */
const missingImages = new Map<string, number>();
const MISSING_IMAGE_TTL_MS = 60 * 60 * 1000;
/** An image host that could not be reached at all (refused TLS, DNS, reset) is asked
 * again after this, rather than on every retry of every cover it serves. */
const UNREACHABLE_IMAGE_TTL_MS = 10 * 60 * 1000;
const MISSING_IMAGE_LIMIT = 2000;
function rememberMissingImage(url: string) {
  missingImages.delete(url);
  missingImages.set(url, Date.now() + MISSING_IMAGE_TTL_MS);
  // Oldest first: a Map iterates in insertion order.
  while (missingImages.size > MISSING_IMAGE_LIMIT)
    missingImages.delete(missingImages.keys().next().value!);
}
function isKnownMissingImage(url: string) {
  const expires = missingImages.get(url);
  if (expires === undefined) return false;
  if (expires > Date.now()) return true;
  missingImages.delete(url);
  return false;
}
const MISSING_IMAGE_MESSAGE = 'The source no longer has this image';
const UNREACHABLE_IMAGE_MESSAGE = 'The image host could not be reached';
/** Image URL → when an "unreachable" answer expires. */
const unreachableImages = new Map<string, number>();
/** Concurrent image requests allowed per upstream host. */
const imageProxyLimiter = new HostLimiter(4);

/** A 1×1 transparent PNG: what an <img> receives when the proxy can't deliver a page. */
const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/**
 * Error answer for the image proxy. Browsers load it from <img>, and a JSON error body
 * there is blocked outright (ERR_BLOCKED_BY_ORB) instead of reaching onerror cleanly, so
 * image requests get an image body with the error status and the reason in a header.
 * API clients still get the JSON envelope.
 */
function proxyError(req: Request, res: Response, status: number, message: string) {
  if (req.get('sec-fetch-dest') === 'image') {
    res.setHeader('X-Proxy-Error', message);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(status).type('image/png').send(TRANSPARENT_PNG);
  }
  return HTTPErrorResponse(res, status, message);
}

const parseFilters = (raw: string | undefined): Record<string, FilterValue> => {
  if (!raw) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid filters query JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('Invalid filters query JSON');
  }

  return parsed as Record<string, FilterValue>;
};

const getSources = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const sources = await sourceService.getSources();
    return HTTPSuccessResponse(res, 200, 'Sources retrieved successfully', sources);
  } catch (error) {
    next(error);
  }
};

const getSourceHealth = (_req: Request, res: Response) =>
  HTTPSuccessResponse(res, 200, 'Source health retrieved', getSourceHealthSnapshot());

const getAllCapabilities = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    return HTTPSuccessResponse(
      res,
      200,
      'Source capabilities retrieved',
      await sourceService.getAllCapabilities(),
    );
  } catch (error) {
    next(error);
  }
};

const getCapabilities = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    return HTTPSuccessResponse(
      res,
      200,
      'Source capabilities retrieved',
      await sourceService.getCapabilities(source_id),
    );
  } catch (error) {
    next(error);
  }
};

const cataloguePage =
  (search: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { source_id } = req.params as { source_id: string };
      const validated = req.validated as SourceCatalogueQuery & SourceSearchPageQuery;
      const page = await sourceService.getCataloguePage(
        {
          sourceId: source_id,
          category: validated.category ?? 'latest',
          query: validated.query ?? '',
          pagination: { cursor: validated.cursor, limit: validated.limit ?? 20 },
          filters: parseFilters(validated.filters),
        },
        search,
      );
      return HTTPSuccessResponse(res, 200, 'Source catalogue retrieved', page);
    } catch (error) {
      next(error);
    }
  };
const getCataloguePage = cataloguePage(false);
const searchMangaPage = cataloguePage(true);

const getManga = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const { category, limit, offset, filters } = req.validated as SourceMangaQuery;

    const manga = await sourceService.getManga({
      sourceId: source_id,
      category: category ?? 'latest',
      pagination: { limit: limit ?? 20, offset: offset ?? 0 },
      filters: parseFilters(filters),
    });
    return HTTPSuccessResponse(res, 200, 'Manga retrieved successfully', manga);
  } catch (error) {
    next(error);
  }
};

const searchManga = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const { query, limit, offset, filters } = req.validated as SourceSearchQuery;

    const results = await sourceService.searchManga({
      sourceId: source_id,
      query: query ?? '',
      pagination: { limit: limit ?? 20, offset: offset ?? 0 },
      filters: parseFilters(filters),
    });

    return HTTPSuccessResponse(res, 200, 'Manga search completed successfully', results);
  } catch (error) {
    next(error);
  }
};

const getMangaDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, manga_id } = req.params as { source_id: string; manga_id: string };
    const details = await sourceService.getMangaDetails(source_id, manga_id);
    return HTTPSuccessResponse(res, 200, 'Manga details retrieved successfully', details);
  } catch (error) {
    next(error);
  }
};

const getMangaThumbnail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, manga_id } = req.params as { source_id: string; manga_id: string };
    const thumbnail_url = await sourceService.getMangaThumbnail(source_id, manga_id);
    return HTTPSuccessResponse(res, 200, 'Manga thumbnail retrieved successfully', {
      thumbnail_url,
    });
  } catch (error) {
    next(error);
  }
};

const getChapterPages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, chapter_id } = req.params as { source_id: string; chapter_id: string };
    const { manga_slug, limit, offset } = req.validated as SourceChapterPagesQuery;

    const pages = await sourceService.getChapterPages(source_id, chapter_id, manga_slug, {
      limit: limit ?? 100,
      offset: offset ?? 0,
    });
    return HTTPSuccessResponse(res, 200, 'Chapter pages retrieved successfully', pages);
  } catch (error) {
    next(error);
  }
};

/** An episode's streams, with every URL already pointing at the signed media proxy. */
const getEpisodeStreams = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, episode_id } = req.params as { source_id: string; episode_id: string };
    const { manga_slug, first } = req.validated as SourceEpisodeStreamsQuery;
    const options = first === '1' || first === 'true' ? { firstOnly: true } : undefined;
    const streams = await sourceService.getEpisodeStreams(
      source_id,
      episode_id,
      manga_slug,
      options,
    );
    res.setHeader('Cache-Control', 'no-store');
    return HTTPSuccessResponse(
      res,
      200,
      'Episode streams retrieved successfully',
      proxiedEpisodeStreams(source_id, streams),
    );
  } catch (error) {
    next(error);
  }
};

const getFilters = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const filters = await sourceService.getFilters(source_id);
    return HTTPSuccessResponse(res, 200, 'Filters retrieved successfully', filters);
  } catch (error) {
    next(error);
  }
};

const fetchMangaUpdates = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, manga_slug } = req.params as { source_id: string; manga_slug: string };
    const { manga_id } = req.validated as FetchMangaUpdatesBody;
    const result = await sourceService.fetchMangaUpdates(source_id, manga_slug, manga_id);
    return HTTPSuccessResponse(
      res,
      200,
      result.failed ? 'Manga update check failed' : 'Manga updates fetched successfully',
      result,
    );
  } catch (error) {
    next(error);
  }
};

const keysFromUrls = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const result = await sourceService.keysFromUrls(source_id, req.validated as SourceUrlKeysBody);
    return HTTPSuccessResponse(res, 200, 'Source keys resolved', result);
  } catch (error) {
    next(error);
  }
};

const checkLibraryUpdates = (_req: Request, res: Response) => {
  const result = sourceService.startLibrarySweep();
  return HTTPSuccessResponse(
    res,
    202,
    result.started ? 'Library update started' : 'A library update is already running',
    result,
  );
};

const getLibraryUpdateStatus = (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  return HTTPSuccessResponse(
    res,
    200,
    'Library update status',
    sourceService.getLibrarySweepStatus(),
  );
};

const CLIENT_DISCONNECT_CODES = new Set([
  'ERR_STREAM_UNABLE_TO_PIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ECONNRESET',
  'EPIPE',
]);

function isClientDisconnected(res: Response, error?: unknown): boolean {
  if (res.writableEnded || res.destroyed) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CLIENT_DISCONNECT_CODES.has(code);
}

const proxySuwayomiImage = async (req: Request, res: Response, url: string) => {
  try {
    if (res.writableEnded || res.destroyed) return;
    const { stream, size } = await openSuwayomiImage(url);
    if (size !== null && size > MAX_PROXY_IMAGE_BYTES) {
      stream.destroy();
      return proxyError(req, res, 413, 'Image response is too large');
    }
    // Checked before anything is sent: only the first bytes say what this really is.
    const iterator = stream[Symbol.asyncIterator]();
    const head: Buffer[] = [];
    let headSize = 0;
    while (headSize < 32) {
      const part = await iterator.next();
      if (part.done) break;
      const bytes = Buffer.from(part.value as Uint8Array);
      head.push(bytes);
      headSize += bytes.length;
    }
    const contentType = detectRasterImageType(Buffer.concat(head, headSize));
    if (!contentType) {
      stream.destroy();
      return proxyError(req, res, 502, 'Suwayomi did not return an image');
    }
    const body = Readable.from(
      (async function* () {
        yield* head;
        for (;;) {
          const part = await iterator.next();
          if (part.done) break;
          yield part.value as Uint8Array;
        }
      })(),
    );
    if (res.writableEnded || res.destroyed) {
      stream.destroy();
      body.destroy();
      return;
    }
    res.setHeader('Content-Type', contentType);
    if (size !== null) res.setHeader('Content-Length', String(size));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    try {
      res.status(200);
      await pipeline(
        body,
        createByteLimitStream(MAX_PROXY_IMAGE_BYTES, 'Image response is too large'),
        res,
      );
    } catch (error) {
      if (isClientDisconnected(res, error)) {
        stream.destroy();
        body.destroy();
        return;
      }
      throw error;
    }
  } catch (error) {
    if (!(error instanceof SuwayomiError)) throw error;
    if (error.code === 'NOT_FOUND') return proxyError(req, res, 404, MISSING_IMAGE_MESSAGE);
    return proxyError(req, res, 502, error.message);
  }
};

const proxyImage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { url, source_id } = req.validated as ImageProxyQuery;
    const targetUrl = url.trim();
    const sourceId = source_id?.trim().toLowerCase() ?? '';

    // The connected Suwayomi server is usually on this machine or the LAN, which the public
    // guard below refuses; its own image paths go through its own pinned client instead.
    if (isSuwayomiImageUrl(targetUrl)) return await proxySuwayomiImage(req, res, targetUrl);

    try {
      await assertPublicHttpUrl(targetUrl);
    } catch {
      return proxyError(req, res, 400, 'Invalid or disallowed url');
    }

    if (isKnownMissingImage(targetUrl)) return proxyError(req, res, 404, MISSING_IMAGE_MESSAGE);
    const unreachableUntil = unreachableImages.get(targetUrl);
    if (unreachableUntil !== undefined) {
      if (unreachableUntil > Date.now())
        return proxyError(req, res, 502, UNREACHABLE_IMAGE_MESSAGE);
      unreachableImages.delete(targetUrl);
    }

    // A source behind Cloudflare serves its images behind the same check: send the
    // session saved for it, only to its own hosts.
    const sessionHeaders = sourceId ? await imageSessionHeaders(sourceId, new URL(targetUrl)) : {};

    // Held until the image has been streamed out, so the cap covers the whole transfer.
    return await imageProxyLimiter.run(new URL(targetUrl).hostname, async () => {
      if (res.writableEnded || res.destroyed) return;
      const requestUpstream = (fresh: boolean, extraHeaders: Record<string, string> = {}) =>
        axios.get(targetUrl, {
          responseType: 'stream',
          timeout: 30000,
          headers: createImageRequestHeaders(
            sourceId,
            { ...extraHeaders, ...sessionHeaders },
            targetUrl,
          ),
          validateStatus: () => true,
          // Validates the address every hop actually connects to, which beforeRedirect
          // (hostname only) and a pre-flight DNS check (TOCTOU) both miss.
          ...(fresh
            ? freshGuardedAgents()
            : { httpAgent: guardedHttpAgent, httpsAgent: guardedHttpsAgent }),
          proxy: false,
          beforeRedirect: (options) => {
            if (isDisallowedRedirectHost(String(options.hostname))) {
              throw new Error('Redirect target is disallowed');
            }
          },
        });

      const fetchUpstream = async (fresh: boolean, extraHeaders?: Record<string, string>) => {
        try {
          return await requestUpstream(fresh, extraHeaders);
        } catch (error) {
          // No HTTP answer at all: the host refused the connection or its TLS handshake.
          if (!axios.isAxiosError(error) || error.response) throw error;
          unreachableImages.delete(targetUrl);
          unreachableImages.set(targetUrl, Date.now() + UNREACHABLE_IMAGE_TTL_MS);
          while (unreachableImages.size > MISSING_IMAGE_LIMIT)
            unreachableImages.delete(unreachableImages.keys().next().value!);
          return null;
        }
      };

      let upstream = await fetchUpstream(false);
      if (!upstream) {
        return proxyError(req, res, 502, UNREACHABLE_IMAGE_MESSAGE);
      }
      // A CDN that has started refusing the pooled connection keeps refusing it; one retry
      // on a brand-new connection, after a short pause, is usually accepted.
      if (RETRYABLE_UPSTREAM_STATUSES.has(upstream.status)) {
        (upstream.data as Readable).destroy();
        await new Promise((resolve) => setTimeout(resolve, UPSTREAM_RETRY_DELAY_MS));
        // Many image CDNs only serve hotlinks that come from their own site, so the retry
        // also presents the installed source's site as the Referer when the server has no
        // hand-tuned Referer for it.
        upstream = await fetchUpstream(true, await sourceReferer(sourceId));
        if (!upstream) {
          return proxyError(req, res, 502, UNREACHABLE_IMAGE_MESSAGE);
        }
      }

      const contentLength = upstream.headers['content-length'];
      const cacheControl = upstream.headers['cache-control'];
      const etag = upstream.headers.etag;
      const lastModified = upstream.headers['last-modified'];

      if (upstream.status < 200 || upstream.status >= 300) {
        upstream.data.destroy();
        if (upstream.status === 429) {
          const retryAfter = upstream.headers['retry-after'];
          if (typeof retryAfter === 'string' && /^\d{1,3}$/.test(retryAfter)) {
            res.setHeader('Retry-After', retryAfter);
          }
          return proxyError(
            req,
            res,
            429,
            'The image source is temporarily rate-limiting requests',
          );
        }
        if (upstream.status === 404 || upstream.status === 410) {
          rememberMissingImage(targetUrl);
          return proxyError(req, res, 404, MISSING_IMAGE_MESSAGE);
        }
        return proxyError(req, res, 502, 'The source did not return a supported image');
      }

      if ((parseContentLength(contentLength) ?? 0) > MAX_PROXY_IMAGE_BYTES) {
        upstream.data.destroy();
        return proxyError(req, res, 413, 'Image response is too large');
      }

      // Verify the bytes before responding: the upstream Content-Type is attacker-controlled.
      const upstreamStream = upstream.data as Readable;
      const iterator = upstreamStream[Symbol.asyncIterator]();
      const prefixChunks: Buffer[] = [];
      let prefixSize = 0;
      while (prefixSize < 32) {
        const part = await iterator.next();
        if (part.done) break;
        const bytes = Buffer.isBuffer(part.value)
          ? part.value
          : Buffer.from(part.value as Uint8Array);
        prefixSize += bytes.length;
        if (prefixSize > MAX_PROXY_IMAGE_BYTES) {
          upstreamStream.destroy();
          return proxyError(req, res, 413, 'Image response is too large');
        }
        prefixChunks.push(bytes);
      }
      const hasPrivateAuth = Boolean(sessionHeaders?.Cookie ?? sessionHeaders?.cookie);
      const contentType = detectRasterImageType(Buffer.concat(prefixChunks, prefixSize));
      if (!contentType) {
        // An SVG (some sources' icons) is drawn to a PNG rather than refused: the SVG itself
        // is never served from this origin (utils/svgRaster.ts).
        if (looksLikeSvg(Buffer.concat(prefixChunks, prefixSize))) {
          const chunks = [...prefixChunks];
          let size = prefixSize;
          if (size > MAX_SVG_BYTES) {
            upstreamStream.destroy();
            return proxyError(req, res, 413, 'Image response is too large');
          }
          for (;;) {
            const part = await iterator.next();
            if (part.done) break;
            const bytes = Buffer.isBuffer(part.value)
              ? part.value
              : Buffer.from(part.value as Uint8Array);
            size += bytes.length;
            if (size > MAX_SVG_BYTES) {
              upstreamStream.destroy();
              return proxyError(req, res, 413, 'Image response is too large');
            }
            chunks.push(bytes);
          }
          const png = await rasterizeSvg(Buffer.concat(chunks, size));
          if (png) {
            res.setHeader('Content-Type', 'image/png');
            res.setHeader(
              'Cache-Control',
              hasPrivateAuth ? 'private, no-store' : 'public, max-age=86400',
            );
            return res.status(200).send(png);
          }
        }
        upstreamStream.destroy();
        return proxyError(req, res, 502, 'The source did not return a valid image');
      }

      const imageBody = Readable.from(
        (async function* () {
          try {
            yield* prefixChunks;
            for (;;) {
              const part = await iterator.next();
              if (part.done) break;
              yield part.value;
            }
          } finally {
            await iterator.return?.();
          }
        })(),
      );

      if (res.writableEnded || res.destroyed) {
        upstreamStream.destroy();
        imageBody.destroy();
        return;
      }

      // Never reflect a remote HTML/SVG response onto the API's authenticated origin.
      res.setHeader('Content-Type', contentType);
      const isCompressedUpstream = Boolean(upstream.headers['content-encoding']);
      if (
        !isCompressedUpstream &&
        (typeof contentLength === 'string' ||
          typeof contentLength === 'number' ||
          Array.isArray(contentLength))
      ) {
        res.setHeader('Content-Length', contentLength);
      }
      if (hasPrivateAuth) {
        res.setHeader('Cache-Control', 'private, max-age=3600');
      } else if (
        typeof cacheControl === 'string' ||
        typeof cacheControl === 'number' ||
        Array.isArray(cacheControl)
      ) {
        const normalized = Array.isArray(cacheControl)
          ? cacheControl.join(', ')
          : String(cacheControl);
        res.setHeader(
          'Cache-Control',
          /no-store/i.test(normalized) ? 'private, max-age=3600' : normalized,
        );
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
      if (typeof etag === 'string' || typeof etag === 'number' || Array.isArray(etag)) {
        res.setHeader('ETag', etag);
      }
      if (
        typeof lastModified === 'string' ||
        typeof lastModified === 'number' ||
        Array.isArray(lastModified)
      ) {
        res.setHeader('Last-Modified', lastModified);
      }

      const onClientClose = () => {
        if (!res.writableEnded) {
          upstreamStream.destroy();
          imageBody.destroy();
        }
      };
      res.once('close', onClientClose);
      try {
        if (res.writableEnded || res.destroyed) {
          upstreamStream.destroy();
          imageBody.destroy();
          return;
        }
        res.status(upstream.status);
        await pipeline(
          imageBody,
          createByteLimitStream(MAX_PROXY_IMAGE_BYTES, 'Image response is too large'),
          res,
        );
      } catch (error) {
        if (isClientDisconnected(res, error)) {
          upstreamStream.destroy();
          imageBody.destroy();
          return;
        }
        throw error;
      } finally {
        res.off('close', onClientClose);
      }
    });
  } catch (error) {
    next(error);
  }
};

const getBrowserSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const status = await sourceBrowserSessionService.getStatus(source_id);
    return HTTPSuccessResponse(res, 200, 'Browser session retrieved', status);
  } catch (error) {
    next(error);
  }
};

/** Stores the cookies the desktop app's source window earned. The response describes the
 * stored session but never echoes a cookie. */
const saveBrowserSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    const status = await sourceBrowserSessionService.saveSession(
      source_id,
      req.validated as SourceBrowserSessionBody,
    );
    return HTTPSuccessResponse(res, 200, 'Browser session saved', status);
  } catch (error) {
    next(error);
  }
};

const clearBrowserSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id } = req.params as { source_id: string };
    await sourceBrowserSessionService.clearSession(source_id);
    return HTTPSuccessResponse(res, 200, 'Browser session cleared');
  } catch (error) {
    next(error);
  }
};

const sourceController = {
  getCapabilities,
  getAllCapabilities,
  getCataloguePage,
  searchMangaPage,
  getSources,
  getSourceHealth,
  getManga,
  searchManga,
  getMangaDetails,
  getMangaThumbnail,
  getChapterPages,
  getEpisodeStreams,
  getFilters,
  fetchMangaUpdates,
  keysFromUrls,
  checkLibraryUpdates,
  getLibraryUpdateStatus,
  proxyImage,
  getBrowserSession,
  saveBrowserSession,
  clearBrowserSession,
};

export default sourceController;
