import { resizedThumbnail, thumbnailWidth } from '../utils/thumbnailResize.js';
import { Request, Response, NextFunction } from 'express';
import fs from 'node:fs/promises';
import { HTTPSuccessResponse } from '../utils/responseHandlers.js';
import mangaRepository from '../repositories/manga.repository.js';
import cacheRepository from '../repositories/cache.repository.js';
import cacheService from '../services/cache.service.js';
import storage from '../utils/storage.js';
import { MangaNotFoundError, NotFoundError } from '../utils/customErrors.js';
import sourceService from '../services/source.service.js';
import mangaOverrideService from '../services/mangaOverride.service.js';
import thumbnailQueue from '../workers/thumbnailSync.js';

const triggerSync = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { manga_id } = req.params as { manga_id: string };

    const manga = await mangaRepository.getMangaById(manga_id);
    if (!manga) throw new MangaNotFoundError('Manga not found');

    // Always refresh from the title's stored catalog thumbnail URL — never trust a
    // caller-supplied URL, which would let unauthenticated clients poison shared covers.
    const result = await cacheService.syncThumbnail(manga.id, manga.thumbnail_url, {
      initiatedByUser: true,
      force: true,
      sourceId: manga.source,
      slug: manga.slug,
    });

    return HTTPSuccessResponse(res, 200, 'Cache sync triggered', result);
  } catch (error) {
    return next(error);
  }
};

const getStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { manga_id } = req.params as { manga_id: string };
    const cache = await cacheRepository.findByMangaId(manga_id);

    return HTTPSuccessResponse(res, 200, 'Cache status retrieved', {
      exists: !!cache,
      manga_id,
      thumbnail_url: cache?.thumbnail_url
        ? `/api/cache/thumbnail/${encodeURIComponent(manga_id)}`
        : '',
      sha256_url: cache?.sha256_url ?? '',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * A cover is kept by the browser only when the URL's version names exactly the image being
 * sent: the custom cover's `custom-<updated_at>`, or the cached source cover's hash. Such a
 * URL never shows another image (an edit or a new cover changes the version), so it is kept
 * for good and the app shows it without asking again, also when the server can't be
 * reached. An unversioned URL (History, Recents), a stale version or one naming the other
 * kind is revalidated every time, which is a cheap 304 when nothing changed (sendFile sends
 * ETag/Last-Modified).
 */
export function coverCacheControl(req: Pick<Request, 'query'>, servedVersion: string): string {
  const version = typeof req.query.v === 'string' ? req.query.v : '';
  return version && version === servedVersion
    ? 'private, max-age=31536000, immutable'
    : 'private, no-cache';
}

const getThumbnail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { manga_id } = req.params as { manga_id: string };
    const width = thumbnailWidth(req.query.w);
    // This identity's custom cover wins over the cached source one.
    let customCover: { path: string; version: string } | null = null;
    try {
      customCover = await mangaOverrideService.getCoverFile(manga_id, req.user?.id);
      if (customCover) await fs.access(customCover.path);
    } catch {
      if (customCover) console.warn('Custom cover unavailable; using source cover', manga_id);
      customCover = null;
    }
    if (customCover) {
      res.setHeader('Cache-Control', coverCacheControl(req, customCover.version));
      const sized = width ? await resizedThumbnail(customCover.path, width) : customCover.path;
      return res.sendFile(sized, { dotfiles: 'allow' }, (error) => {
        if (error) next(error);
      });
    }
    const cache = await cacheRepository.findByMangaId(manga_id);
    let cachedFileMissing = false;
    if (cache?.thumbnail_url) {
      let file: string | null = null;
      try {
        file = storage.resolveCachedThumbnail(cache.thumbnail_url);
        await fs.access(file);
      } catch {
        file = null;
        cachedFileMissing = true;
        // A stale cache row must not turn an otherwise valid source cover into a 404.
        console.warn('Cached thumbnail unavailable; using source cover', manga_id);
      }
      if (file) {
        res.setHeader('Cache-Control', coverCacheControl(req, cache.sha256_url ?? ''));
        const sized = width ? await resizedThumbnail(file, width) : file;
        return res.sendFile(sized, { dotfiles: 'allow' }, (error) => {
          if (error) next(error);
        });
      }
    }

    const manga = await mangaRepository.getMangaById(manga_id);
    if (!manga) {
      throw new NotFoundError('Thumbnail not found');
    }
    let sourceUrl = manga.thumbnail_url;
    // Old releases stored a public-folder path in the manga row. Those files are no longer
    // shipped with the server, so recover the cover from the installed source on demand.
    if (!sourceUrl || sourceUrl.startsWith('/extension/thumbnails/')) {
      sourceUrl = await sourceService.getMangaThumbnail(manga.source, manga.slug);
    }
    if (!/^https?:\/\//i.test(sourceUrl)) throw new NotFoundError('Thumbnail not found');
    // Shown from the source this once; cached in the background so the next time it comes
    // from disk. Titles restored, imported or added before covers were cached have none.
    thumbnailQueue.cacheWhenShown(manga.id, sourceUrl, {
      sourceId: manga.source,
      slug: manga.slug,
      force: cachedFileMissing,
    });
    const query = new URLSearchParams({ url: sourceUrl, source_id: manga.source });
    return res.redirect(302, `/api/source/image-proxy?${query}`);
  } catch (error) {
    return next(error);
  }
};

const getHistoryThumbnail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, manga_slug } = req.params as { source_id: string; manga_slug: string };
    if (!source_id || !manga_slug || source_id.length > 128 || manga_slug.length > 512) {
      throw new NotFoundError('Thumbnail not found');
    }
    const file = await cacheService.getOrCacheHistoryThumbnail(source_id, manga_slug);
    if (!file) throw new NotFoundError('Thumbnail not found');
    const width = thumbnailWidth(req.query.w);
    res.setHeader('Cache-Control', 'private, no-cache');
    const sized = width ? await resizedThumbnail(file, width) : file;
    return res.sendFile(sized, { dotfiles: 'allow' }, (error) => {
      if (error) next(error);
    });
  } catch (error) {
    return next(error);
  }
};

const getLegacyThumbnail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { source_id, manga_id } = req.params as { source_id: string; manga_id: string };
    if (!source_id || !manga_id || source_id.length > 128 || manga_id.length > 512) {
      throw new NotFoundError('Thumbnail not found');
    }
    const sourceUrl = await sourceService.getMangaThumbnail(source_id, manga_id);
    if (!/^https?:\/\//i.test(sourceUrl)) throw new NotFoundError('Thumbnail not found');
    const query = new URLSearchParams({ url: sourceUrl, source_id });
    return res.redirect(302, `/api/source/image-proxy?${query}`);
  } catch (error) {
    return next(error);
  }
};

const cacheController = {
  triggerSync,
  getStatus,
  getThumbnail,
  getHistoryThumbnail,
  getLegacyThumbnail,
};

export default cacheController;
