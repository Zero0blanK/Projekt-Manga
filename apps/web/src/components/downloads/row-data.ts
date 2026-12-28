'use client';

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { subscribeToDownloadEvents, type DownloadSummary } from '@projekt-manga/api-client';
import { useMangaLibrary } from '@/lib/library-store';
import type { ContentKind } from '@projekt-manga/types';
import { getSetting } from '@/lib/app-store';
import { KIND_META, kindOf, metaOf, unitCounts } from '@/lib/content-kinds';
import { fetchDownloads } from '@/lib/shared-queries';
import { formatPlaybackTime } from '@/lib/watch';
import { toast } from '@/hooks/use-toast';
import {
  defaultDesktopNotificationsEnabled,
  showWindowNotification,
} from '@/lib/window-notification';
import { isQuietHours } from '@/lib/notification-preferences';

export type DownloadRowStatus = 'queued' | 'downloading' | 'paused' | 'done' | 'failed';

export type DownloadRow = {
  id: string;
  mangaId: string;
  kind: ContentKind;
  /** The chapter or episode this download belongs to. */
  chapterId: string;
  sourceId?: string;
  title: string;
  /** Real cover art, resolved from the library by manga id. Null when the title is no
   * longer in the library, in which case the row shows a neutral placeholder. */
  thumbnailUrl: string | null;
  /** "Chapter 12", or "Episode 3". */
  chapters: string;
  chapterNumber: number;
  /** Where the reader got to: a page for a chapter, seconds for an episode. */
  isRead: boolean;
  lastPage: number;
  pageCount: number;
  positionSec: number;
  durationSec: number | null;
  /** Where the chapter was written on disk, once the download has produced files. */
  folderPath: string | null;
  /** Size in pages, or what went wrong. Empty for an episode: its parts mean nothing to a viewer. */
  pages: string;
  status: DownloadRowStatus;
  /** True when the DB row is COMPLETED but the folder is absent/incomplete on disk. */
  missingFiles?: boolean;
  progress: number;
  addedAt: string;
};

const STATUS_MAP: Record<string, DownloadRowStatus> = {
  PENDING: 'queued',
  IN_PROGRESS: 'downloading',
  PAUSED: 'paused',
  COMPLETED: 'done',
  FAILED: 'failed',
};

const pagesLabel = (kind: ContentKind, total: number, done?: number) =>
  KIND_META[kind].progressMode !== 'pages'
    ? ''
    : done === undefined
      ? `${total} page${total === 1 ? '' : 's'}`
      : `${done} / ${total} pages`;

function toRow(d: DownloadSummary): DownloadRow {
  const kind = kindOf(d);
  // A completed DB record with no allowed existing chapter directory is stale. Present
  // it with failed downloads so the explicit cleanup action can remove the orphaned row.
  const missingFiles = d.status === 'COMPLETED' && !d.downloaded_path;
  const status = missingFiles ? 'failed' : (STATUS_MAP[d.status] ?? 'queued');
  return {
    id: d.id,
    mangaId: d.manga_id,
    kind,
    chapterId: d.chapter_id,
    sourceId: d.source_id,
    title: d.mangaTitle,
    thumbnailUrl: null,
    chapters: `${KIND_META[kind].unit} ${d.chapterNumber}`,
    chapterNumber: d.chapterNumber,
    isRead: d.is_read ?? false,
    lastPage: d.last_page_read ?? 0,
    pageCount: d.pages_total,
    positionSec: d.last_position_sec ?? 0,
    durationSec: d.duration_sec ?? null,
    folderPath: d.downloaded_path || d.filePath || null,
    pages: missingFiles
      ? 'Files missing from disk'
      : status === 'done'
        ? pagesLabel(kind, d.pages_total)
        : pagesLabel(kind, d.pages_total, d.pages_downloaded),
    status,
    missingFiles,
    progress: d.pages_total > 0 ? d.pages_downloaded / d.pages_total : 0,
    addedAt: d.createdAt,
  };
}

const started = (row: DownloadRow) => !row.isRead && (row.lastPage > 0 || row.positionSec > 0);

/** Opens a download where its reader stopped, in the reader or player that saves progress. */
export const downloadHref = (row: DownloadRow) =>
  metaOf(row).openUnit(row.mangaId, {
    id: row.chapterId,
    number: row.chapterNumber,
    read: row.isRead,
    lastPage: row.lastPage,
  });

/** "Page 7 of 20", "12:05 of 24:00", or whether it's been read or watched at all. */
export function downloadPlace(row: DownloadRow): string {
  const meta = metaOf(row);
  if (row.isRead) return meta.pastVerb;
  if (!started(row)) return meta.unreadLabel;
  if (meta.progressMode === 'pages') return `Page ${row.lastPage} of ${row.pageCount}`;
  const at = formatPlaybackTime(row.positionSec);
  return row.durationSec ? `${at} of ${formatPlaybackTime(row.durationSec)}` : `${at} watched`;
}

/** How far into an unfinished download its reader is, 0–1. */
export function downloadFraction(row: DownloadRow): number {
  if (!started(row)) return 0;
  const [at, total] =
    metaOf(row).progressMode === 'pages'
      ? [row.lastPage, row.pageCount]
      : [row.positionSec, row.durationSec];
  return total ? Math.min(1, at / total) : 0;
}

/** What to open next in a title: the one in progress, else the first not read, else the newest.
 * `rows` run from the first chapter to the last. */
export function nextDownload(rows: DownloadRow[]): { row: DownloadRow; label: string } {
  const current = rows.find(started);
  const row = current ?? rows.find((r) => !r.isRead) ?? rows[rows.length - 1];
  const { verb, unitShort } = metaOf(row);
  return { row, label: `${current ? 'Continue' : verb} ${unitShort} ${row.chapterNumber}` };
}

/**
 * One shared download store for the whole app.
 *
 * Module-level rather than per-hook: the nav badge and the downloads page are mounted
 * together, and separate stores would each open an EventSource and announce the same
 * "Download finished" toast twice. The SSE subscription is opened when the first consumer
 * mounts and closed when the last unmounts.
 */
let rows: DownloadRow[] = [];
let loading = true;
let error = false;
let refreshId = 0;
const listeners = new Set<() => void>();
let unsubscribeEvents: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** The download stream reports progress, completion and failure — but nothing for a
 * download merely being *queued*. A slow poll alongside it catches queue additions made
 * from another tab or directly against the API. */
const POLL_INTERVAL_MS = 20_000;

const emit = () => listeners.forEach((l) => l());

function setRows(next: DownloadRow[]) {
  rows = next;
  emit();
}

function refresh() {
  const id = ++refreshId;
  fetchDownloads()
    .then((all) => {
      if (id !== refreshId) return;
      loading = false;
      error = false;
      setRows(all.map(toRow));
    })
    .catch(() => {
      if (id !== refreshId) return;
      loading = false;
      error = true;
      emit();
    });
}

function startPolling() {
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, POLL_INTERVAL_MS);
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') refresh();
}

function connect() {
  if (unsubscribeEvents) return;
  refresh();
  startPolling();
  document.addEventListener('visibilitychange', onVisibilityChange);
  unsubscribeEvents = subscribeToDownloadEvents({
    onProgress: (event) => {
      setRows(
        rows.map((r) =>
          r.id === event.downloadId
            ? {
                ...r,
                status: 'downloading',
                progress: event.totalPages > 0 ? event.pagesDownloaded / event.totalPages : 0,
                pages: pagesLabel(r.kind, event.totalPages, event.pagesDownloaded),
              }
            : r,
        ),
      );
    },
    onComplete: (downloadId) => {
      // Settings > Notifications > Download finished. Read at fire time rather than
      // captured, so toggling it mid-download takes effect immediately.
      if (getSetting('notifyDownloadComplete', true) === true) {
        const row = rows.find((r) => r.id === downloadId);
        const description = row ? `${row.title}, ${row.chapters}` : 'It is ready to open offline.';
        toast({
          title: 'Download finished',
          description,
        });
        const quiet =
          getSetting('quietHoursEnabled', false) === true &&
          isQuietHours(
            new Date(),
            String(getSetting('quietHoursStart', '22:00')),
            String(getSetting('quietHoursEnd', '07:00')),
          );
        if (getSetting('notifyDesktop', defaultDesktopNotificationsEnabled()) === true && !quiet) {
          showWindowNotification({
            title: 'Download finished',
            body: description,
            tag: 'download-complete',
            destination: '/downloads',
          });
        }
      }
      refresh();
    },
    onFailed: () => {
      refresh();
    },
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

const EMPTY: DownloadRow[] = [];

function useRawRows() {
  const data = useSyncExternalStore(
    subscribe,
    () => rows,
    () => EMPTY,
  );
  const isLoading = useSyncExternalStore(
    subscribe,
    () => loading,
    () => true,
  );
  const hasError = useSyncExternalStore(
    subscribe,
    () => error,
    () => false,
  );
  return { data, loading: isLoading, error: hasError };
}

/** Just the number of downloads still needing to finish — for the nav badge, which
 * doesn't need cover art or the library join. */
export function useDownloadQueueCount(): number {
  const { data } = useRawRows();
  return data.filter((r) => r.status !== 'done' && r.status !== 'failed').length;
}

/** Downloaded (finished) chapters per title, for the count on library covers. */
export function useDownloadCounts(): ReadonlyMap<string, number> {
  const { data } = useRawRows();
  // Keyed on the finished downloads alone: progress events replace the rows several times
  // a second, and a new map each time would redraw every cover in the library.
  const doneKey = data
    .filter((row) => row.status === 'done')
    .map((row) => row.mangaId)
    .join('\n');
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const mangaId of doneKey ? doneKey.split('\n') : []) {
      counts.set(mangaId, (counts.get(mangaId) ?? 0) + 1);
    }
    return counts;
  }, [doneKey]);
}

/**
 * How far the download queue has got, 0–1, across chapters still queued or downloading
 * (each counts the same), or null when nothing is. For the taskbar button.
 */
export function useDownloadQueueProgress(): number | null {
  const { data } = useRawRows();
  const working = data.filter((r) => r.status === 'queued' || r.status === 'downloading');
  if (working.length === 0) return null;
  return working.reduce((sum, r) => sum + r.progress, 0) / working.length;
}

/** The running queue for the corner dial: its overall progress, and what's being fetched. */
export function useDownloadQueueSummary() {
  const { data } = useRawRows();
  const working = data.filter((r) => r.status === 'queued' || r.status === 'downloading');
  if (working.length === 0) return null;
  const current = working.find((r) => r.status === 'downloading') ?? working[0];
  return {
    fraction: working.reduce((sum, r) => sum + r.progress, 0) / working.length,
    remaining: working.length,
    // "2 chapters and 1 episode": a queue can hold both kinds.
    units: unitCounts(working),
    title: current.title,
  };
}

export function useDownloadRows() {
  const { data, loading: isLoading, error: hasError } = useRawRows();
  // Downloads don't carry cover art themselves — resolve it from the library by manga id.
  const { manga: library } = useMangaLibrary();

  const coverById = useMemo(
    () => new Map(library.map((m) => [m.id, m.thumbnailUrl] as const)),
    [library],
  );
  const { active, completed } = useMemo(() => {
    const withCovers = data.map((r) =>
      coverById.has(r.mangaId) ? { ...r, thumbnailUrl: coverById.get(r.mangaId) ?? null } : r,
    );
    return {
      // Failed downloads land here too — they still need a user action (remove/retry),
      // unlike completed ones which are just sitting there ready to read.
      active: withCovers.filter((r) => r.status !== 'done'),
      completed: withCovers.filter((r) => r.status === 'done'),
    };
  }, [data, coverById]);

  return { active, completed, loading: isLoading, error: hasError, refresh };
}

/** Re-reads the download list — for callers that changed it through another path
 * (cancel, pause, remove) and can't wait for the next server event. */
export function refreshDownloads() {
  refresh();
}

/** Keeps the store connected for as long as the component is mounted, without reading
 * any of it. Used by the nav so the badge is live on every page. */
export function useDownloadsConnection() {
  useEffect(() => subscribe(() => {}), []);
}
