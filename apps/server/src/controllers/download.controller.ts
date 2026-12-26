import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Request, Response, NextFunction } from 'express';
import { HTTPSuccessResponse, HTTPErrorResponse } from '../utils/responseHandlers.js';
import downloadService from '../services/download.service.js';
import {
  restoreDownloads as restoreFoundDownloads,
  scanForDownloadsToRestore,
} from '../services/downloadRestore.service.js';
import {
  rewritePlaylistCodecsForCompat,
  transcodeFileAudioToMp4Opus,
  transcodeTsSegmentAudioToMp3,
} from '../services/audioTranscode.service.js';
import { NotFoundError } from '../utils/customErrors.js';
import { writeStoredZip } from '../utils/storedZip.js';
import type {
  CleanupOrphanedDownloadsBody,
  InitiateDownloadBody,
  ListPageQuery,
  RestoreDownloadsBody,
  ScanDownloadsQuery,
  UpdateDownloadDirectoryBody,
  UpdateDownloadStorageLimitBody,
  UpdateDownloadsAtOnceBody,
} from '@projekt-manga/schemas';

const initiateDownload = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { sourceId, mangaSlug, mangaTitle, chapter } = req.validated as InitiateDownloadBody;

    const result = await downloadService.initiateDownload({
      sourceId,
      mangaSlug,
      chapterId: chapter.id,
      mangaTitle,
      chapterTitle: chapter.name || `Chapter ${chapter.chapter_number}`,
      chapterNumber: chapter.chapter_number,
    });
    return HTTPSuccessResponse(res, 200, 'Download initiated successfully', result);
  } catch (error) {
    next(error);
  }
};

const getDownloadStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { downloadId } = req.params as { downloadId: string };

    const status = await downloadService.getDownloadStatus(downloadId);
    return HTTPSuccessResponse(res, 200, 'Download status retrieved successfully', status);
  } catch (error) {
    next(error);
  }
};

const getAllDownloads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const downloads = await downloadService.getAllDownloads(
      req.validated as ListPageQuery,
      req.user?.id,
    );
    return HTTPSuccessResponse(res, 200, 'Downloads retrieved successfully', downloads);
  } catch (error) {
    next(error);
  }
};

const getDownloadDirectory = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const directory = downloadService.getDownloadDir();
    return HTTPSuccessResponse(res, 200, 'Download directory retrieved', { path: directory });
  } catch (error) {
    next(error);
  }
};

const updateDownloadDirectory = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { path } = req.validated as UpdateDownloadDirectoryBody;
    const requestedPath = path?.trim() ?? '';
    const directory = requestedPath
      ? downloadService.setDownloadDir(requestedPath)
      : downloadService.resetDownloadDir();

    return HTTPSuccessResponse(res, 200, 'Download directory updated', { path: directory });
  } catch (error) {
    next(error);
  }
};

const cancelDownload = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { downloadId } = req.params as { downloadId: string };

    await downloadService.cancelDownload(downloadId);
    return HTTPSuccessResponse(res, 200, 'Download cancelled successfully', { id: downloadId });
  } catch (error) {
    next(error);
  }
};

const updateDownloadStorageLimit = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { bytes } = req.validated as UpdateDownloadStorageLimitBody;
    await downloadService.setDownloadStorageLimitBytes(bytes);
    return HTTPSuccessResponse(res, 200, 'Download storage limit updated', { bytes });
  } catch (error) {
    next(error);
  }
};

const pauseDownload = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { downloadId } = req.params as { downloadId: string };

    await downloadService.pauseDownload(downloadId);
    return HTTPSuccessResponse(res, 200, 'Download paused successfully', { id: downloadId });
  } catch (error) {
    next(error);
  }
};

const resumeDownload = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { downloadId } = req.params as { downloadId: string };

    await downloadService.resumeDownload(downloadId);
    return HTTPSuccessResponse(res, 200, 'Download resumed successfully', { id: downloadId });
  } catch (error) {
    next(error);
  }
};

const updateDownloadsAtOnce = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { atOnce } = req.validated as UpdateDownloadsAtOnceBody;
    await downloadService.setDownloadsAtOnce(atOnce);
    return HTTPSuccessResponse(res, 200, 'Downloads at once updated', { atOnce });
  } catch (error) {
    next(error);
  }
};

const getDownloadStats = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const stats = await downloadService.getDownloadStats();
    return HTTPSuccessResponse(res, 200, 'Download statistics retrieved successfully', stats);
  } catch (error) {
    next(error);
  }
};

const getOrphanedDownloadFolders = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const folders = await downloadService.getOrphanedDownloadFolders();
    return HTTPSuccessResponse(res, 200, 'Orphaned download folders retrieved', folders);
  } catch (error) {
    next(error);
  }
};

const cleanupOrphanedDownloadFolders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { ids } = req.validated as CleanupOrphanedDownloadsBody;
    const result = await downloadService.cleanupOrphanedDownloadFolders(ids);
    return HTTPSuccessResponse(res, 200, 'Orphaned download folders cleaned', result);
  } catch (error) {
    next(error);
  }
};

const scanForDownloads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { root } = req.validated as ScanDownloadsQuery;
    const scan = await scanForDownloadsToRestore(root);
    return HTTPSuccessResponse(res, 200, 'Download folders scanned', scan);
  } catch (error) {
    next(error);
  }
};

const restoreDownloads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { titles, root } = req.validated as RestoreDownloadsBody;
    const result = await restoreFoundDownloads(titles, root);
    return HTTPSuccessResponse(res, 200, 'Downloads restored', result);
  } catch (error) {
    next(error);
  }
};

const isChapterDownloaded = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { chapterId } = req.params as { chapterId: string };

    const isDownloaded = await downloadService.isChapterDownloaded(chapterId);
    return HTTPSuccessResponse(res, 200, 'Check completed', { isDownloaded });
  } catch (error) {
    next(error);
  }
};

const getDownloadedChapterPages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { chapterId } = req.params as { chapterId: string };

    const pages = await downloadService.getDownloadedChapterPages(chapterId);
    return HTTPSuccessResponse(res, 200, 'Downloaded chapter pages retrieved', pages);
  } catch (error) {
    // The reader asks this for every chapter it opens, and "not downloaded" is the normal
    // answer, not a failure: an empty list tells it to read from the source without a 404
    // in the browser console on every chapter.
    if (error instanceof NotFoundError) {
      return HTTPSuccessResponse(res, 200, 'Chapter is not downloaded', []);
    }
    next(error);
  }
};

/**
 * Streams one page of a downloaded chapter. Unlike every other handler here the body is
 * the image itself, not a JSON envelope — it's consumed directly by an <img src> in the
 * reader, which is what makes offline reading work.
 */
const getDownloadedPageFile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { chapterId, index } = req.params as { chapterId: string; index: string };

    const pageIndex = Number(index);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      return HTTPErrorResponse(res, 400, 'Invalid page index');
    }

    const filePath = await downloadService.getDownloadedPageFile(chapterId, pageIndex);

    // Local files that only change when the chapter is re-downloaded, and the URL is keyed
    // by chapter id + index — safe to let the browser hold on to them while reading.
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.sendFile(filePath, { dotfiles: 'allow' });
  } catch (error) {
    next(error);
  }
};

/**
 * Returns the offline playback manifest for a downloaded episode, or `null` when the
 * episode is not downloaded (so `/watch` checks quietly without triggering browser 404s).
 */
const getDownloadedEpisodeMedia = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { chapterId } = req.params as { chapterId: string };
    const media = await downloadService.getDownloadedEpisodeMedia(chapterId);
    return HTTPSuccessResponse(res, 200, 'Downloaded episode media retrieved', media);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return HTTPSuccessResponse(res, 200, 'Episode is not downloaded', null);
    }
    next(error);
  }
};

function parseSingleByteRange(header: string, size: number): { start: number; end: number } | null {
  if (size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;

  let start: number;
  let end: number;

  if (!match[1]) {
    const suffix = Number.parseInt(match[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] ? Math.min(Number.parseInt(match[2], 10), size - 1) : size - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return null;
  }
  return { start, end };
}

function appendCompatAudioQuery(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed || /[?&]audio=compat(?:&|$)/.test(trimmed)) return trimmed;
  return trimmed.includes('?') ? `${trimmed}&audio=compat` : `${trimmed}?audio=compat`;
}

function rewriteOfflinePlaylistForCompat(playlistText: string): string {
  const withCompatUris = playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(
          /URI="([^"]*)"/g,
          (_match, uri: string) => `URI="${appendCompatAudioQuery(uri)}"`,
        );
      }
      return appendCompatAudioQuery(trimmed);
    })
    .join('\n');
  return rewritePlaylistCodecsForCompat(withCompatUris);
}

/**
 * Streams one file belonging to a downloaded episode (`episode.mp4`, `playlist.m3u8`,
 * `seg_*.ts`, `seg_*.m4s`, `init.mp4`, `sub_*.vtt`) with HTTP `Range` (206 Partial Content)
 * support for seeking, plus optional `?audio=compat` transcoding for Electron playback.
 */
const getDownloadedMediaFile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { chapterId, filename } = req.params as { chapterId: string; filename: string };
    const file = await downloadService.getDownloadedMediaFile(chapterId, filename);
    const audioCompat = req.query.audio === 'compat' && req.method !== 'HEAD';
    const lowerName = filename.toLowerCase();

    if (audioCompat && lowerName.endsWith('.m3u8')) {
      const raw = await fsp.readFile(file.filePath, 'utf8');
      const rewritten = rewriteOfflinePlaylistForCompat(raw);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(Buffer.byteLength(rewritten)));
      return res.status(200).send(rewritten);
    }

    const MAX_COMPAT_TS_BYTES = 64 * 1024 * 1024;
    if (audioCompat && lowerName.endsWith('.ts') && file.size <= MAX_COMPAT_TS_BYTES) {
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) abortController.abort();
      };
      res.once('close', onClose);
      try {
        const input = await fsp.readFile(file.filePath);
        const transcoded = await transcodeTsSegmentAudioToMp3(input, abortController.signal);
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
        if (transcoded !== null) {
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Type', 'video/mp2t');
          res.setHeader('Cache-Control', 'private, max-age=86400');
          res.setHeader('Content-Length', String(transcoded.length));
          return res.status(200).send(transcoded);
        }
      } finally {
        res.off('close', onClose);
      }
    }

    if (audioCompat && lowerName.endsWith('.mp4') && !lowerName.startsWith('init.')) {
      const abortController = new AbortController();
      let cleanupTranscode: (() => void) | null = null;
      const onClose = () => {
        if (!res.writableFinished) {
          abortController.abort();
          cleanupTranscode?.();
        }
      };
      res.once('close', onClose);
      try {
        const transcoded = await transcodeFileAudioToMp4Opus(file.filePath, abortController.signal);
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          transcoded?.cleanup();
          return;
        }
        if (transcoded) {
          cleanupTranscode = transcoded.cleanup;
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Cache-Control', 'private, max-age=86400');
          res.status(200);
          try {
            await pipeline(transcoded.stream, res);
          } catch {
            transcoded.cleanup();
          } finally {
            transcoded.cleanup();
          }
          return;
        }
      } finally {
        res.off('close', onClose);
      }
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=86400');

    const rangeHeader = req.get('range');
    let streamOptions: { start?: number; end?: number } | undefined;

    if (rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, file.size);
      if (!parsed) {
        res.setHeader('Content-Range', `bytes */${file.size}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${file.size}`);
      res.setHeader('Content-Length', String(parsed.end - parsed.start + 1));
      streamOptions = parsed;
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(file.size));
    }

    if (req.method === 'HEAD') {
      return res.end();
    }

    const stream = fs.createReadStream(file.filePath, streamOptions);
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };
    res.once('close', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
};

/** A file name safe on every desktop OS, for the Content-Disposition header. */
function safeFileName(name: string): string {
  const cleaned = name
    .split('')
    .map((char) => (char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  return cleaned || 'chapter.cbz';
}

/**
 * A downloaded chapter as a CBZ, for "Export as CBZ". Streamed as it is built; a failure
 * once bytes have gone out can only cut the response short, so the client sees a broken
 * download rather than a corrupt file that looks complete.
 */
const getDownloadedChapterCbz = async (req: Request, res: Response, next: NextFunction) => {
  let archive: Awaited<ReturnType<typeof downloadService.getDownloadedChapterArchive>>;
  try {
    const { chapterId } = req.params as { chapterId: string };
    archive = await downloadService.getDownloadedChapterArchive(chapterId);
  } catch (error) {
    return next(error);
  }
  const fileName = safeFileName(archive.fileName);
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  res.setHeader('Content-Type', 'application/vnd.comicbook+zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  );
  res.setHeader('Cache-Control', 'no-store');
  try {
    await writeStoredZip(archive.entries, res);
    res.end();
  } catch (error) {
    console.error('[downloads] CBZ export failed:', error instanceof Error ? error.message : error);
    res.destroy();
  }
};

const downloadController = {
  initiateDownload,
  getDownloadDirectory,
  updateDownloadDirectory,
  updateDownloadStorageLimit,
  updateDownloadsAtOnce,
  getDownloadStatus,
  getAllDownloads,
  cancelDownload,
  pauseDownload,
  resumeDownload,
  getDownloadStats,
  getOrphanedDownloadFolders,
  cleanupOrphanedDownloadFolders,
  scanForDownloads,
  restoreDownloads,
  isChapterDownloaded,
  getDownloadedChapterPages,
  getDownloadedPageFile,
  getDownloadedEpisodeMedia,
  getDownloadedMediaFile,
  getDownloadedChapterCbz,
};

export default downloadController;
