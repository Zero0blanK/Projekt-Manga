import { Router, Request, Response } from 'express';
import downloadWorker from '../workers/download.worker.js';
import { StreamLimiter } from '../utils/streamLimiter.js';
import { HTTPErrorResponse } from '../utils/responseHandlers.js';

const router = Router();

/** Ceiling on simultaneous progress streams. Each one holds an open response plus three
 * worker listeners for as long as it lives, and nothing else bounds them. */
const MAX_EVENT_CLIENTS = 20;

const clientCleanups = new Set<() => void>();
const perClient = new StreamLimiter();

/**
 * Each connection adds one listener per event name, and Node warns past ten, which a few
 * browser tabs (or the desktop app alongside a browser) would exceed in normal use. The
 * listeners are removed on disconnect, so this raises a false alarm's threshold rather
 * than hiding a real leak.
 */
downloadWorker.setMaxListeners(MAX_EVENT_CLIENTS + 5);

router.get('/events', (_req: Request, res: Response) => {
  if (clientCleanups.size >= MAX_EVENT_CLIENTS || !perClient.acquire(_req.ip)) {
    HTTPErrorResponse(res, 503, 'Too many open download event streams');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  const safeWrite = (chunk: string) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
    } catch {
      cleanup();
    }
  };

  let cleaned = false;

  const onProgress = (data: unknown) => {
    safeWrite(`event: progress\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const onComplete = (downloadId: string) => {
    safeWrite(`event: complete\ndata: ${JSON.stringify({ downloadId })}\n\n`);
  };

  const onFailed = (downloadId: string) => {
    safeWrite(`event: failed\ndata: ${JSON.stringify({ downloadId })}\n\n`);
  };

  const heartbeat = setInterval(() => {
    safeWrite(': heartbeat\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    downloadWorker.off('progress', onProgress);
    downloadWorker.off('complete', onComplete);
    downloadWorker.off('failed', onFailed);
    clientCleanups.delete(cleanup);
    perClient.release(_req.ip);
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore errors while closing already-broken sockets.
      }
    }
  };

  clientCleanups.add(cleanup);
  downloadWorker.on('progress', onProgress);
  downloadWorker.on('complete', onComplete);
  downloadWorker.on('failed', onFailed);
  safeWrite(`event: connected\ndata: ${JSON.stringify(downloadWorker.getStatus())}\n\n`);

  _req.on('close', cleanup);
});

export function closeAllDownloadEventClients(): void {
  for (const cleanup of [...clientCleanups]) {
    cleanup();
  }
  clientCleanups.clear();
}

export default router;
