import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  torrentIndexerParamsSchema,
  torrentStreamParamsSchema,
  type CreateTorrentIndexerParsed,
  type ResolveTorrentBody,
  type TorrentStreamQuery,
  type UpdateTorrentIndexerBody,
  type UpdateTorrentSettingsBody,
} from '@projekt-manga/schemas';
import type { ResolvedTorrent } from '@projekt-manga/types';
import { safeMediaContentType } from '../services/mediaProxy.service.js';
import { transcodeStreamAudioToMp4Opus } from '../services/audioTranscode.service.js';
import { detectFfmpeg } from '../services/episodeDownload.service.js';
import {
  addTorrentToTorrServer,
  buildTorrentProxyStreamPath,
  createTorrentIndexer,
  decodeTorrentBuffer,
  deleteTorrentIndexer,
  downloadTorrentFile,
  getTorrentSettings,
  getTorrentStatus,
  listTorrentIndexers,
  openTorrServerStream,
  parseMagnetUri,
  readTorrServerConnection,
  readTorrentStreamToken,
  TorrServerError,
  updateTorrentIndexer,
  updateTorrentSettings,
  validateIndexerUrl,
} from '../services/torrent/index.js';
import {
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../utils/customErrors.js';
import { HTTPErrorResponse, HTTPSuccessResponse } from '../utils/responseHandlers.js';
import { UnsafeUrlError } from '../utils/ssrfGuard.js';

const PASSED_STREAM_HEADERS = [
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const;

function mapTorrServerHttpError(error: unknown): unknown {
  if (!(error instanceof TorrServerError)) return error;
  if (error.code === 'BLOCKED') return new UnauthorizedError(error.message);
  return new ServiceUnavailableError(error.message);
}

export const getSettings = (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    return HTTPSuccessResponse(res, 200, 'Torrent settings', getTorrentSettings());
  } catch (error) {
    return next(error);
  }
};

export const patchSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    const saved = await updateTorrentSettings(req.validated as UpdateTorrentSettingsBody);
    return HTTPSuccessResponse(res, 200, 'Torrent settings saved', saved);
  } catch (error) {
    return next(error);
  }
};

export const testEngine = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    const status = await getTorrentStatus();
    const message =
      status.engine === 'unconfigured'
        ? 'TorrServer is not configured'
        : status.connected
          ? 'TorrServer reachable'
          : status.error || 'Could not reach TorrServer';
    return HTTPSuccessResponse(res, 200, message, status);
  } catch (error) {
    return next(error);
  }
};

export const getStatus = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    const status = await getTorrentStatus();
    return HTTPSuccessResponse(res, 200, 'Torrent status', status);
  } catch (error) {
    return next(error);
  }
};

export const listIndexers = (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    return HTTPSuccessResponse(res, 200, 'Torrent indexers', listTorrentIndexers());
  } catch (error) {
    return next(error);
  }
};

export const createIndexer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.validated as CreateTorrentIndexerParsed;
    const settings = getTorrentSettings();
    try {
      await validateIndexerUrl(body.url, settings.allow_local_indexers);
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw new ValidationError(
          'Indexer URL resolves to a private or local address. Enable "Allow local indexers" to use a loopback Prowlarr or Jackett server.',
        );
      }
      throw error;
    }
    const created = await createTorrentIndexer(body);
    return HTTPSuccessResponse(res, 201, 'Torrent indexer created', created);
  } catch (error) {
    return next(error);
  }
};

export const patchIndexer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = torrentIndexerParamsSchema.safeParse(req.params);
    if (!params.success) throw new ValidationError('Invalid torrent indexer id');
    const body = req.validated as UpdateTorrentIndexerBody;
    if (body.url) {
      const settings = getTorrentSettings();
      try {
        await validateIndexerUrl(body.url, settings.allow_local_indexers);
      } catch (error) {
        if (error instanceof UnsafeUrlError) {
          throw new ValidationError(
            'Indexer URL resolves to a private or local address. Enable "Allow local indexers" to use a loopback Prowlarr or Jackett server.',
          );
        }
        throw error;
      }
    }
    const updated = await updateTorrentIndexer(params.data.id, body);
    return HTTPSuccessResponse(res, 200, 'Torrent indexer updated', updated);
  } catch (error) {
    return next(error);
  }
};

export const removeIndexer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = torrentIndexerParamsSchema.safeParse(req.params);
    if (!params.success) throw new ValidationError('Invalid torrent indexer id');
    await deleteTorrentIndexer(params.data.id);
    return HTTPSuccessResponse(res, 200, 'Torrent indexer removed', null);
  } catch (error) {
    return next(error);
  }
};

export const resolve = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.validated as ResolveTorrentBody;
    const settings = getTorrentSettings();

    let infoHash: string;
    let name: string;
    let magnet: string;
    let metainfoFiles: Array<{ index: number; path: string; length: number }> = [];
    let torrServerLink: string;

    if (body.magnet) {
      try {
        const parsed = parseMagnetUri(body.magnet);
        infoHash = parsed.infoHash;
        name = body.title?.trim() || parsed.name;
        magnet = parsed.raw;
        torrServerLink = parsed.raw;
      } catch (error) {
        throw new ValidationError(error instanceof Error ? error.message : 'Invalid magnet URI');
      }
    } else if (body.torrentUrl) {
      let buffer: Buffer;
      try {
        buffer = await downloadTorrentFile(body.torrentUrl, settings.allow_local_indexers);
      } catch (error) {
        if (error instanceof UnsafeUrlError) {
          throw new ValidationError('Torrent URL resolves to a disallowed address');
        }
        throw new ServiceUnavailableError(
          error instanceof Error ? error.message : 'Could not download torrent file',
        );
      }
      try {
        const decoded = decodeTorrentBuffer(buffer);
        infoHash = decoded.infoHash;
        name = body.title?.trim() || decoded.name;
        magnet = decoded.magnet;
        metainfoFiles = decoded.files;
        torrServerLink = decoded.magnet;
      } catch (error) {
        throw new ValidationError(error instanceof Error ? error.message : 'Invalid .torrent file');
      }
    } else {
      throw new ValidationError('Provide either a magnet URI or a torrentUrl');
    }

    const connection = readTorrServerConnection();
    if (!connection) {
      const payload: ResolvedTorrent = {
        info_hash: infoHash,
        name,
        magnet,
        files: metainfoFiles.map((file) => ({
          index: file.index,
          path: file.path,
          length: file.length,
          stream_url: null,
        })),
      };
      return HTTPSuccessResponse(res, 200, 'Torrent metadata resolved', payload);
    }

    const stat = await addTorrentToTorrServer(connection, torrServerLink, name);
    const files =
      stat.files.length > 0
        ? stat.files.map((file) => ({
            index: file.index,
            path: file.path,
            length: file.length,
            stream_url: buildTorrentProxyStreamPath(
              stat.hash,
              file.index,
              path.basename(file.path) || 'video.mp4',
            ),
          }))
        : metainfoFiles.map((file) => ({
            index: file.index + 1,
            path: file.path,
            length: file.length,
            stream_url: buildTorrentProxyStreamPath(
              stat.hash,
              file.index + 1,
              path.basename(file.path) || 'video.mp4',
            ),
          }));

    const payload: ResolvedTorrent = {
      info_hash: stat.hash,
      name: stat.title || name,
      magnet,
      files,
    };
    return HTTPSuccessResponse(res, 200, 'Torrent resolved via TorrServer', payload);
  } catch (error) {
    return next(mapTorrServerHttpError(error));
  }
};

/**
 * Proxies a single file from the admin-configured TorrServer instance with HTTP Range support,
 * server-side Basic Auth injection, nosniff headers, and client-disconnect abort cleanup.
 * Keeps `mediaProxy`'s public-only SSRF guard strict while allowing local TorrServer streaming.
 */
export const streamTorrentFile = async (req: Request, res: Response, next: NextFunction) => {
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
    const parsedParams = torrentStreamParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return HTTPErrorResponse(res, 400, 'Invalid torrent hash or file index');
    }
    const hash = parsedParams.data.hash.toLowerCase();
    const fileIndex = Number(parsedParams.data.index);

    const token = readTorrentStreamToken((req.validated as TorrentStreamQuery).t);
    if (!token || token.hash !== hash || token.index !== fileIndex) {
      return HTTPErrorResponse(res, 403, 'This torrent stream link has expired. Reopen the video.');
    }

    const connection = readTorrServerConnection();
    if (!connection) {
      return HTTPErrorResponse(res, 503, 'TorrServer is not configured');
    }

    const isHead = req.method === 'HEAD';
    const wantsCompatAudio = req.query.audio === 'compat' && !isHead;
    const useCompatTranscode = wantsCompatAudio && (await detectFfmpeg()) !== null;
    let upstream;
    try {
      upstream = await openTorrServerStream(connection, {
        hash,
        index: fileIndex,
        fileName: token.fileName,
        range: useCompatTranscode ? undefined : req.get('range'),
        method: isHead ? 'HEAD' : 'GET',
        signal: abortController.signal,
      });
    } catch {
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) return;
      return HTTPErrorResponse(res, 502, 'Could not reach TorrServer for streaming');
    }

    const body =
      upstream.data && typeof (upstream.data as Partial<Readable>).destroy === 'function'
        ? (upstream.data as Readable)
        : null;
    if (body) {
      upstreamBody = body;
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
        return HTTPErrorResponse(res, 404, 'Torrent file was not found on TorrServer');
      }
      return HTTPErrorResponse(res, 502, `TorrServer answered ${upstream.status}`);
    }

    if (useCompatTranscode && body) {
      const transcoded = await transcodeStreamAudioToMp4Opus(body, abortController.signal);
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
        transcoded?.cleanup();
        destroyUpstream();
        return;
      }
      if (transcoded) {
        cleanupTranscode = transcoded.cleanup;
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.status(200);
        try {
          await pipeline(transcoded.stream, res);
        } catch {
          destroyUpstream();
        } finally {
          transcoded.cleanup();
        }
        return;
      }
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Type', safeMediaContentType(upstream.headers['content-type']));
    for (const name of PASSED_STREAM_HEADERS) {
      const value = upstream.headers[name];
      if (typeof value === 'string' || typeof value === 'number') {
        res.setHeader(name, String(value));
      }
    }
    if (!res.getHeader('accept-ranges')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.status(upstream.status);

    if (isHead) {
      destroyUpstream();
      return res.end();
    }

    if (!body) {
      return HTTPErrorResponse(res, 502, 'TorrServer closed the stream early');
    }

    try {
      await pipeline(body, res);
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
