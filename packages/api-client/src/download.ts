import { fetchAllPages, request, buildApiUrl } from './client.js';
import { openEventStream } from './eventStream.js';
import type {
  InitiateDownloadChapter,
  InitiateDownloadInput,
  InitiateDownloadResult,
  DownloadStatusResponse,
  DownloadSummary,
  DownloadStats,
  OrphanedDownloadFolder,
  DownloadedPage,
  DownloadedEpisodeMedia,
  DownloadWorkerStatus,
  DownloadProgressEvent,
  DownloadRestoreScan,
  DownloadRestoreResult,
} from '@projekt-manga/types';
export type {
  InitiateDownloadChapter,
  InitiateDownloadInput,
  InitiateDownloadResult,
  DownloadStatusResponse,
  DownloadSummary,
  DownloadStats,
  OrphanedDownloadFolder,
  DownloadedPage,
  DownloadedEpisodeMedia,
  DownloadWorkerStatus,
  DownloadProgressEvent,
  DownloadRestoreScan,
  DownloadRestoreResult,
  RestorableTitle,
  RestorableTitleStatus,
} from '@projekt-manga/types';

export const initiateDownload = (input: InitiateDownloadInput, signal?: AbortSignal) =>
  request<InitiateDownloadResult>('/downloads/chapter', { method: 'POST', body: input, signal });

export const getDownloadStatus = (downloadId: string, signal?: AbortSignal) =>
  request<DownloadStatusResponse>(`/downloads/${encodeURIComponent(downloadId)}`, { signal });

export const getAllDownloads = (signal?: AbortSignal) =>
  fetchAllPages((page) => request<DownloadSummary[]>('/downloads', { signal, query: page }));

export const getDownloadDirectory = (signal?: AbortSignal) =>
  request<{ path: string }>('/downloads/directory', { signal });

export const setDownloadDirectory = (path?: string) =>
  request<{ path: string }>('/downloads/directory', { method: 'PATCH', body: { path } });

export const resetDownloadDirectory = () =>
  request<{ path: string }>('/downloads/directory', { method: 'PATCH', body: { path: '' } });

export const cancelDownload = (downloadId: string) =>
  request<{ id: string }>(`/downloads/${encodeURIComponent(downloadId)}`, { method: 'DELETE' });

export const pauseDownload = (downloadId: string) =>
  request<{ id: string }>(`/downloads/${encodeURIComponent(downloadId)}/pause`, {
    method: 'PATCH',
  });

export const resumeDownload = (downloadId: string) =>
  request<{ id: string }>(`/downloads/${encodeURIComponent(downloadId)}/resume`, {
    method: 'PATCH',
  });

export const getDownloadStats = (signal?: AbortSignal) =>
  request<DownloadStats>('/downloads/stats', { signal });

export const setDownloadStorageLimit = (bytes: number) =>
  request<{ bytes: number }>('/downloads/storage-limit', { method: 'PATCH', body: { bytes } });

export const setDownloadsAtOnce = (atOnce: number) =>
  request<{ atOnce: number }>('/downloads/at-once', { method: 'PATCH', body: { atOnce } });

export const getOrphanedDownloadFolders = (signal?: AbortSignal) =>
  request<OrphanedDownloadFolder[]>('/downloads/orphans', { signal });

export const cleanupOrphanedDownloadFolders = (ids: string[]) =>
  request<{ removed: number; freedBytes: number }>('/downloads/orphans/cleanup', {
    method: 'POST',
    body: { ids },
  });

export const scanForDownloadsToRestore = (root?: string, signal?: AbortSignal) =>
  request<DownloadRestoreScan>('/downloads/restore/scan', {
    signal,
    query: root ? { root } : undefined,
  });

export const restoreDownloads = (titles: string[], root?: string) =>
  request<DownloadRestoreResult>('/downloads/restore', {
    method: 'POST',
    body: { titles, ...(root ? { root } : {}) },
  });

export const isChapterDownloaded = (chapterId: string, signal?: AbortSignal) =>
  request<{ isDownloaded: boolean }>(`/downloads/chapter/${encodeURIComponent(chapterId)}/check`, {
    signal,
  });

export const getDownloadedChapterPages = (chapterId: string, signal?: AbortSignal) =>
  request<DownloadedPage[]>(`/downloads/chapter/${encodeURIComponent(chapterId)}/pages`, {
    signal,
  });

/** Builds a direct `<img>` URL for a downloaded chapter page at `index`. */
export const buildDownloadedPageUrl = (chapterId: string, index: number) =>
  buildApiUrl(`/downloads/chapter/${encodeURIComponent(chapterId)}/page/${index}`);

/** Builds a direct media URL for a downloaded episode file (`episode.mp4`, `playlist.m3u8`, etc.). */
export const buildDownloadedMediaFileUrl = (chapterId: string, filename: string) =>
  buildApiUrl(
    `/downloads/chapter/${encodeURIComponent(chapterId)}/file/${encodeURIComponent(filename)}`,
  );

/** Returns the offline playback manifest for a downloaded episode with resolved URLs, or null. */
export const getDownloadedEpisodeMedia = async (
  chapterId: string,
  signal?: AbortSignal,
): Promise<DownloadedEpisodeMedia | null> => {
  const media = await request<DownloadedEpisodeMedia | null>(
    `/downloads/chapter/${encodeURIComponent(chapterId)}/media`,
    { signal },
  );
  if (!media) return null;
  const resolveUrl = (url: string) => {
    if (url.startsWith('/api/')) return buildApiUrl(url.slice('/api'.length));
    if (url.startsWith('/downloads/')) return buildApiUrl(url);
    return url;
  };
  return {
    ...media,
    streams: media.streams.map((stream) => ({ ...stream, url: resolveUrl(stream.url) })),
    subtitles: media.subtitles.map((sub) => ({ ...sub, url: resolveUrl(sub.url) })),
  };
};

/** Builds a direct download URL for a chapter's CBZ archive. */
export const downloadedChapterCbzUrl = (chapterId: string) =>
  buildApiUrl(`/downloads/chapter/${encodeURIComponent(chapterId)}/cbz`);

export interface DownloadEventHandlers {
  onConnected?: (status: DownloadWorkerStatus) => void;
  onProgress?: (event: DownloadProgressEvent) => void;
  onComplete?: (downloadId: string) => void;
  onFailed?: (downloadId: string) => void;
  onError?: (error: Event) => void;
}

/** Subscribes to the download SSE stream (browser-only); returns an unsubscribe callback. */
export function subscribeToDownloadEvents(handlers: DownloadEventHandlers): () => void {
  return openEventStream(buildApiUrl('/downloads/events'), { withCredentials: true }, (source) => {
    const listen = <T>(event: string, handler?: (payload: T) => void) => {
      if (!handler) return;
      source.addEventListener(event, (e) => {
        // Ignore malformed SSE frames instead of throwing inside an EventSource listener.
        let payload: T;
        try {
          payload = JSON.parse((e as MessageEvent).data) as T;
        } catch {
          return;
        }
        if (payload === null || payload === undefined) return;
        handler(payload);
      });
    };

    listen<DownloadWorkerStatus>('connected', handlers.onConnected);
    listen<DownloadProgressEvent>('progress', handlers.onProgress);
    listen<{ downloadId?: string }>('complete', (payload) => {
      if (typeof payload.downloadId === 'string') handlers.onComplete?.(payload.downloadId);
    });
    listen<{ downloadId?: string }>('failed', (payload) => {
      if (typeof payload.downloadId === 'string') handlers.onFailed?.(payload.downloadId);
    });

    if (handlers.onError) {
      source.addEventListener('error', handlers.onError);
    }
  });
}
