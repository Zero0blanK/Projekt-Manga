import axios from 'axios';
import crypto from 'crypto';
import type { Readable } from 'node:stream';
import cacheRepository from '../repositories/cache.repository.js';
import mangaOverrideRepository from '../repositories/mangaOverride.repository.js';
import prisma from '../configs/prisma.config.js';
import sourceService from './source.service.js';
import storage from '../utils/storage.js';
import { prewarmThumbnailSizes } from '../utils/thumbnailResize.js';
import { createImageRequestHeaders } from '../utils/userAgent.js';
import {
  assertPublicHttpUrl,
  isDisallowedRedirectHost,
  guardedHttpAgent,
  guardedHttpsAgent,
  freshGuardedAgents,
} from '../utils/ssrfGuard.js';
import { imageSessionHeaders } from './sourceBrowserSession.service.js';
import {
  RETRYABLE_UPSTREAM_STATUSES,
  UPSTREAM_RETRY_DELAY_MS,
  sourceReferer,
} from './sourceImageRequest.service.js';
import { MAX_IMAGE_BYTES, detectRasterImageType } from '../utils/imageContent.js';
import { fetchSuwayomiImage, isSuwayomiImageUrl } from './suwayomi/client.js';
import {
  PayloadTooLargeError,
  UpstreamError,
  ValidationError,
  rethrowKnownOrWrap,
} from '../utils/customErrors.js';

/**
 * Fetches a cover the way the image proxy does, so a cover that shows also caches: with the
 * source's own image headers and saved session, and one retry on a fresh connection with
 * the source's site as Referer when the host refuses the first request.
 */
const downloadImage = async (url: string, sourceId?: string) => {
  // A cover on the connected Suwayomi server, usually a local address the guard refuses.
  if (isSuwayomiImageUrl(url)) {
    const { bytes, contentType } = await fetchSuwayomiImage(url);
    return { image: bytes, imageType: contentType };
  }
  await assertPublicHttpUrl(url);
  const source = sourceId?.trim().toLowerCase() ?? '';
  const sessionHeaders = source ? await imageSessionHeaders(source, new URL(url)) : {};
  const requestImage = (fresh: boolean, extraHeaders: Record<string, string> = {}) =>
    axios.get(url, {
      responseType: 'stream',
      timeout: 15000,
      headers: createImageRequestHeaders(
        source || undefined,
        { ...extraHeaders, ...sessionHeaders },
        url,
      ),
      validateStatus: () => true,
      // Validates the address every hop actually connects to, which beforeRedirect
      // (hostname only) and a pre-flight DNS check (TOCTOU) both miss.
      proxy: false,
      ...(fresh
        ? freshGuardedAgents()
        : { httpAgent: guardedHttpAgent, httpsAgent: guardedHttpsAgent }),
      beforeRedirect: (options) => {
        if (isDisallowedRedirectHost(String(options.hostname))) {
          throw new Error('Redirect target is disallowed');
        }
      },
    });
  let res = await requestImage(false);
  if (RETRYABLE_UPSTREAM_STATUSES.has(res.status)) {
    (res.data as Readable).destroy();
    await new Promise((resolve) => setTimeout(resolve, UPSTREAM_RETRY_DELAY_MS));
    res = await requestImage(true, await sourceReferer(source));
  }
  if (res.status < 200 || res.status >= 300) {
    (res.data as Readable).destroy();
    throw new UpstreamError(`The source answered ${res.status} for the cover`);
  }
  const stream = res.data as Readable;

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > MAX_IMAGE_BYTES) {
      stream.destroy();
      throw new PayloadTooLargeError('Image response is too large');
    }
    chunks.push(bytes);
  }
  const image = Buffer.concat(chunks, size);
  const imageType = detectRasterImageType(image);
  if (!imageType) {
    throw new UpstreamError('The source did not return a valid image');
  }
  return { image, imageType };
};

const computeSha = (buf: Buffer) => {
  return crypto.createHash('sha256').update(buf).digest('hex');
};

const extensionByType: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

async function resolveFreshSourceThumbnail(sourceId: string, slug: string): Promise<string | null> {
  try {
    const thumb = await sourceService.getMangaThumbnail(sourceId, slug);
    if (typeof thumb === 'string' && /^https?:\/\//i.test(thumb.trim())) {
      return thumb.trim();
    }
  } catch {
    // Fall back to full details below.
  }
  try {
    const details = await sourceService.getMangaDetails(sourceId, slug);
    const thumb = details?.thumbnail_url;
    if (typeof thumb === 'string' && /^https?:\/\//i.test(thumb.trim())) {
      return thumb.trim();
    }
  } catch {
    // Source unreachable or unavailable.
  }
  return null;
}

type SyncThumbnailOptions = {
  initiatedByUser?: boolean;
  force?: boolean;
  sourceId?: string;
  slug?: string;
};

const syncThumbnailUnlocked = async (
  manga_id: string,
  source_url?: string | null,
  options?: SyncThumbnailOptions,
) => {
  const hasStoredUrl = Boolean(source_url && /^https?:\/\//i.test(source_url));
  const canRefreshFromSource = Boolean(options?.sourceId && options?.slug);
  // Only an absolute http(s) source can be fetched unless we can ask the source for a fresh URL.
  if (!hasStoredUrl && !canRefreshFromSource) {
    if (options?.initiatedByUser) throw new ValidationError('A source thumbnail URL is required');
    return { updated: false };
  }
  try {
    const existing = await cacheRepository.findByMangaId(manga_id);

    if (existing && !options?.force) {
      return { updated: false, sha256: existing.sha256_url ?? undefined };
    }

    let fetched: { image: Buffer; imageType: string } | null = null;
    let firstError: unknown = null;
    let refreshedUrl: string | null = null;

    if (hasStoredUrl && source_url) {
      try {
        fetched = await downloadImage(source_url, options?.sourceId);
      } catch (error) {
        firstError = error;
      }
    }

    if (!fetched && canRefreshFromSource && options?.sourceId && options?.slug) {
      const candidate = await resolveFreshSourceThumbnail(options.sourceId, options.slug);
      if (candidate && (!hasStoredUrl || candidate !== source_url)) {
        try {
          fetched = await downloadImage(candidate, options.sourceId);
          refreshedUrl = candidate;
        } catch (error) {
          if (!firstError) firstError = error;
        }
      }
    }

    if (!fetched) {
      throw firstError ?? new ValidationError('A source thumbnail URL is required');
    }

    const { image, imageType } = fetched;
    const sha = computeSha(image);

    if (refreshedUrl) {
      await prisma.manga
        .update({
          where: { id: manga_id },
          data: { thumbnail_url: refreshedUrl },
        })
        .catch(() => undefined);
    }

    // Double-check: if cache already exists with same SHA (race condition), skip
    if (existing?.sha256_url === sha) {
      return { updated: false, sha256: sha };
    }

    const ext = extensionByType[imageType];
    const key = `${crypto.randomUUID()}.${ext}`;
    const hostedUrl = await storage.uploadBuffer(image, key);

    try {
      await cacheRepository.upsertByMangaId(manga_id, hostedUrl, sha);
    } catch (error) {
      await storage.removeCachedThumbnail(hostedUrl).catch((cleanupError) => {
        console.error('Failed to clean up unused thumbnail', cleanupError);
      });
      throw error;
    }
    if (existing?.thumbnail_url) {
      await storage.removeCachedThumbnail(existing.thumbnail_url).catch((error) => {
        console.error('Failed to clean up replaced thumbnail', error);
      });
    }
    // The grid's sizes made now rather than on first view, so even the first time a cover
    // is shown it comes straight off disk. Never fails: a cover without them is served whole.
    await prewarmThumbnailSizes(storage.resolveCachedThumbnail(hostedUrl));

    return {
      updated: true,
      hostedUrl: `/api/cache/thumbnail/${encodeURIComponent(manga_id)}`,
      sha256: sha,
    };
  } catch (error) {
    console.error('cache.service.syncThumbnail error', error);
    if (options?.initiatedByUser) {
      rethrowKnownOrWrap(error, new UpstreamError('Thumbnail cache refresh failed'));
    }
    return { updated: false };
  }
};

const pendingByManga = new Map<string, Promise<void>>();
const pendingByHistoryKey = new Map<string, Promise<string | null>>();

type HistoryThumbnailOptions = {
  hintUrl?: string | null;
  hintSourceMangaId?: string | null;
};

/**
 * Resolves a non-library history title's cover on disk, fetching and persisting it from the
 * stored thumbnail URL or a fresh source lookup on first miss so subsequent app launches
 * (including offline or before an extension engine finishes starting) show it immediately.
 */
const resolveOrCacheHistoryThumbnailUnlocked = async (
  sourceId: string,
  mangaSlug: string,
  options?: HistoryThumbnailOptions,
): Promise<string | null> => {
  const existing = await storage.findHistoryThumbnail(sourceId, mangaSlug);
  if (existing) return existing;

  // If a manga row exists for (source, slug) and already has a cached cover, copy it straight over.
  const manga = await prisma.manga
    .findUnique({
      where: { source_slug: { source: sourceId, slug: mangaSlug } },
      select: { id: true, thumbnail_url: true },
    })
    .catch(() => null);
  if (manga) {
    const mangaCache = await cacheRepository.findByMangaId(manga.id).catch(() => null);
    if (mangaCache?.thumbnail_url) {
      try {
        const cachedFile = storage.resolveCachedThumbnail(mangaCache.thumbnail_url);
        const bytes = await (await import('node:fs/promises')).readFile(cachedFile);
        const imageType = detectRasterImageType(bytes);
        if (imageType) {
          const saved = await storage.saveHistoryThumbnail(
            sourceId,
            mangaSlug,
            bytes,
            extensionByType[imageType],
          );
          await prewarmThumbnailSizes(saved);
          return saved;
        }
      } catch {
        // Fall through to live fetch.
      }
    }
  }

  const latestHistory = await prisma.history
    .findFirst({
      where: {
        source: sourceId,
        manga_slug: mangaSlug,
        deleted_at: null,
      },
      orderBy: [{ last_read: 'desc' }, { id: 'desc' }],
      select: { thumbnail_url: true, source_manga_id: true },
    })
    .catch(() => null);

  const storedCandidates = [options?.hintUrl, latestHistory?.thumbnail_url, manga?.thumbnail_url]
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => /^https?:\/\//i.test(u));
  const storedUrl = storedCandidates[0] ?? null;

  let fetched: { image: Buffer; imageType: string } | null = null;
  if (storedUrl) {
    try {
      fetched = await downloadImage(storedUrl, sourceId);
    } catch {
      fetched = null;
    }
  }

  let refreshedUrl: string | null = null;
  if (!fetched) {
    const lookupPrimary =
      options?.hintSourceMangaId?.trim() || latestHistory?.source_manga_id?.trim() || mangaSlug;
    let candidate = await resolveFreshSourceThumbnail(sourceId, lookupPrimary);
    if (!candidate && lookupPrimary !== mangaSlug) {
      candidate = await resolveFreshSourceThumbnail(sourceId, mangaSlug);
    }
    if (candidate) {
      try {
        fetched = await downloadImage(candidate, sourceId);
        refreshedUrl = candidate;
      } catch {
        fetched = null;
      }
    }
  }

  if (!fetched) return null;

  const saved = await storage.saveHistoryThumbnail(
    sourceId,
    mangaSlug,
    fetched.image,
    extensionByType[fetched.imageType],
  );
  await prewarmThumbnailSizes(saved);

  if (refreshedUrl && refreshedUrl !== storedUrl) {
    await prisma.history
      .updateMany({
        where: { source: sourceId, manga_slug: mangaSlug },
        data: { thumbnail_url: refreshedUrl },
      })
      .catch(() => undefined);
  }

  return saved;
};

const getOrCacheHistoryThumbnail = async (
  sourceId: string,
  mangaSlug: string,
  options?: HistoryThumbnailOptions,
): Promise<string | null> => {
  const existing = await storage.findHistoryThumbnail(sourceId, mangaSlug);
  if (existing) return existing;

  const key = `${sourceId}\0${mangaSlug}`;
  const inFlight = pendingByHistoryKey.get(key);
  if (inFlight) return inFlight;

  const work = resolveOrCacheHistoryThumbnailUnlocked(sourceId, mangaSlug, options).finally(() => {
    if (pendingByHistoryKey.get(key) === work) pendingByHistoryKey.delete(key);
  });
  pendingByHistoryKey.set(key, work);
  return work;
};

const warmHistoryThumbnail = (
  sourceId: string,
  mangaSlug: string,
  options?: HistoryThumbnailOptions,
): void => {
  if (!sourceId || !mangaSlug || sourceId === 'local') return;
  void getOrCacheHistoryThumbnail(sourceId, mangaSlug, options).catch(() => undefined);
};

/** Custom covers share the thumbnails folder, so they count as referenced too. */
const pruneOrphanedThumbnails = async (): Promise<number> => {
  const [cached, covers] = await Promise.all([
    cacheRepository.listPrivateUrls(),
    mangaOverrideRepository.listCoverPaths(),
  ]);
  return storage.pruneOrphanedThumbnails(new Set([...cached, ...covers]));
};

const syncThumbnail = async (
  manga_id: string,
  source_url?: string | null,
  options?: SyncThumbnailOptions,
) => {
  const previous = pendingByManga.get(manga_id);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  pendingByManga.set(manga_id, pending);
  if (previous) await previous;
  try {
    return await syncThumbnailUnlocked(manga_id, source_url, options);
  } finally {
    release();
    if (pendingByManga.get(manga_id) === pending) pendingByManga.delete(manga_id);
  }
};

const cacheService = {
  syncThumbnail,
  pruneOrphanedThumbnails,
  getOrCacheHistoryThumbnail,
  warmHistoryThumbnail,
};

export default cacheService;
