import type { download, chapter as Chapter, manga } from '@prisma/client';
import verifiedSource, { type SourceInfo } from '../services/verifiedSource.service.js';
import { announceLibraryChange, EVERYONE } from '../utils/libraryChanges.js';
import downloadService from '../services/download.service.js';
import { recordDiagnosticEvent } from '../utils/diagnosticLog.js';
import { withRequestId } from '../utils/requestContext.js';
import downloadRepository from '../repositories/download.repository.js';
import chapterRepository from '../repositories/chapter.repository.js';
import { NotFoundError, ValidationError, UpstreamError } from '../utils/customErrors.js';
import { writeChapterIdentity, writeTitleIdentity } from '../utils/downloadIdentity.js';
import { downloadEpisodeMedia } from '../services/episodeDownload.service.js';
import path from 'path';
import { promises as fsp } from 'fs';
import { EventEmitter } from 'events';

// ─── Types ───────────────────────────────────────────────────────────────────

type DownloadRecord = download & { manga: manga; chapter: Chapter };

interface DownloadProgress {
  downloadId: string;
  currentPage: number;
  totalPages: number;
  pagesDownloaded: number;
}

// ─── Rate Limiter ────────────────────────────────────────────────────────────

/**
 * Spaces outbound source requests by at least `minInterval`, across all concurrent
 * downloads.
 *
 * The slot is reserved synchronously, before any await. Reading the timestamp, awaiting,
 * then writing it back would let concurrent callers compute the same delay and fire
 * together, defeating the spacing.
 */
export class RateLimiter {
  /** When the next request is allowed to go out. Advanced synchronously as each caller
   * claims its slot, so concurrent callers queue behind one another instead of all
   * reading the same value. */
  private nextSlot = 0;
  private minInterval: number;

  constructor(minInterval = 200) {
    this.minInterval = minInterval;
  }

  async wait(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minInterval;

    const delay = slot - now;
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  setInterval(interval: number): void {
    this.minInterval = Math.max(100, interval);
  }
}

// ─── Download Worker ─────────────────────────────────────────────────────────

/** Exported for tests only — the app uses the singleton at the bottom of this file, because
 * the queue, the concurrency budget and the retry timers are process-wide state that two
 * instances would each keep their own copy of. */
export class DownloadWorker extends EventEmitter {
  private static readonly PAGE_BATCH_SIZE = 5000;
  private static readonly MAX_QUEUE_SIZE = 100;
  private static readonly MAX_RETRIES = 3;
  private static readonly RETRY_BASE_DELAY_MS = 5_000;
  private static readonly STALL_TIMEOUT_MS = 30 * 60_000; // 30 min
  private static readonly FALLBACK_INTERVAL_MS = 30_000;
  private static readonly PROGRESS_WRITE_INTERVAL_MS = 1_000;
  /** Refuse to start a chapter with less than this much room left. Overridable via
   * DOWNLOAD_MIN_FREE_BYTES. */
  private static readonly DEFAULT_MIN_FREE_BYTES = 500 * 1024 * 1024;

  private queue: string[] = [];
  private pausedDownloads = new Set<string>();
  private activeDownloads = new Map<string, AbortController>();
  private downloadThreads = new Map<string, Promise<void>>();
  private retryCounts = new Map<string, number>();
  /** Last time each download's page counter was persisted — see reportPageProgress. */
  private lastProgressWrite = new Map<string, number>();
  /** Pending backoff timers, so pausing or cancelling can call one off instead of having
   * it re-queue a download the reader has already stopped. */
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Abort-if-silent timers, re-armed as each page starts — see armStallTimer. */
  private stallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Downloads the stall guard failed, whose aborted run must not overwrite that. */
  private stalledDownloads = new Set<string>();
  private maxConcurrent = 3;
  private rateLimiter = new RateLimiter(200);
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private isShuttingDown = false;
  private lastStatsEvent = 0;

  constructor() {
    super();
    this.rateLimiter = new RateLimiter(200);
    this.registerShutdownHandlers();
    this.startFallbackTimer();
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  addToQueue(downloadId: string): boolean {
    if (this.isShuttingDown) return false;

    this.retryCounts.delete(downloadId);
    this.pausedDownloads.delete(downloadId);

    if (!this.queue.includes(downloadId)) {
      if (this.queue.length >= DownloadWorker.MAX_QUEUE_SIZE) {
        recordDiagnosticEvent({
          level: 'warn',
          area: 'download',
          event: 'download.queue_rejected',
          jobId: downloadId,
          code: 'QUEUE_FULL',
          counts: { capacity: DownloadWorker.MAX_QUEUE_SIZE },
        });
        return false;
      }
      this.queue.push(downloadId);
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.queued',
        jobId: downloadId,
        counts: { queueLength: this.queue.length },
      });
    }

    this.processQueue();
    return true;
  }

  async pauseDownload(downloadId: string): Promise<void> {
    this.pausedDownloads.add(downloadId);
    this.clearRetryTimer(downloadId);
    const ctrl = this.activeDownloads.get(downloadId);
    if (ctrl) {
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.paused',
        jobId: downloadId,
      });
      ctrl.abort();
      this.activeDownloads.delete(downloadId);
    }
    this.queue = this.queue.filter((id) => id !== downloadId);
  }

  async resumeDownload(downloadId: string): Promise<void> {
    this.pausedDownloads.delete(downloadId);
    this.retryCounts.delete(downloadId);
    // A run that was paused is unwinding, not running: it left activeDownloads when it was
    // aborted, though its thread is still settling. processQueue holds the id until then.
    if (!this.queue.includes(downloadId) && !this.activeDownloads.has(downloadId)) {
      this.queue.push(downloadId);
    }
    this.processQueue();
  }

  async cancelDownload(downloadId: string): Promise<void> {
    this.pausedDownloads.delete(downloadId);
    this.retryCounts.delete(downloadId);
    this.clearRetryTimer(downloadId);
    const ctrl = this.activeDownloads.get(downloadId);
    const thread = this.downloadThreads.get(downloadId);
    if (ctrl) {
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.cancelled',
        jobId: downloadId,
      });
      ctrl.abort();
      this.activeDownloads.delete(downloadId);
    }
    this.queue = this.queue.filter((id) => id !== downloadId);
    if (thread) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        thread.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }

  private clearRetryTimer(downloadId: string): void {
    const timer = this.retryTimers.get(downloadId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(downloadId);
    }
  }

  /**
   * Returns downloads a previous run left unfinished to the queue.
   *
   * The queue, retry counts and abort controllers live in memory, so after a restart or
   * crash a row left at IN_PROGRESS or waiting at PENDING would otherwise never advance,
   * and a paused one couldn't be told from a queued one. Called once at startup, after
   * sources are loaded. Pushed past MAX_QUEUE_SIZE on purpose: that cap turns away new
   * requests, and these were already accepted.
   */
  async recoverInterruptedDownloads(): Promise<number> {
    try {
      const paused = await downloadRepository.getDownloadsByStatus('PAUSED');
      for (const download of paused) this.pausedDownloads.add(download.id);

      const interrupted = await downloadRepository.getDownloadsByStatus('IN_PROGRESS');
      for (const download of interrupted) {
        await downloadRepository.updateDownloadStatus(download.id, 'PENDING');
      }
      const waiting = await downloadRepository.getDownloadsByStatus('PENDING');
      const stranded = [...interrupted, ...waiting.filter((d) => !interrupted.includes(d))];
      const ids = [...new Set(stranded.map((download) => download.id))];
      for (const id of ids) {
        if (!this.queue.includes(id)) this.queue.push(id);
      }
      this.processQueue();
      if (ids.length > 0) {
        recordDiagnosticEvent({
          level: 'info',
          area: 'download',
          event: 'download.jobs_recovered',
          counts: { recovered: ids.length },
        });
      }
      return ids.length;
    } catch {
      // Never fatal to startup: downloads are a background feature, and failing to
      // recover them must not stop the server coming up.
      recordDiagnosticEvent({
        level: 'error',
        area: 'download',
        event: 'download.recovery_failed',
        code: 'RECOVERY_FAILED',
      });
      return 0;
    }
  }

  isPaused(downloadId: string): boolean {
    return this.pausedDownloads.has(downloadId);
  }

  getStatus() {
    return {
      queueLength: this.queue.length,
      activeDownloads: this.activeDownloads.size,
      pausedDownloads: this.pausedDownloads.size,
      maxConcurrent: this.maxConcurrent,
      threadCount: this.downloadThreads.size,
    };
  }

  // ─── Queue Processing ────────────────────────────────────────────────────

  private processQueue(): void {
    if (this.isShuttingDown) return;

    Promise.resolve()
      .then(async () => {
        const available = this.maxConcurrent - this.activeDownloads.size;
        if (available <= 0) return;

        /**
         * Counts *launches*, not loop iterations.
         *
         * Skipped entries must not consume a free slot. `addToQueue` does not filter paused
         * ids, so skippable entries can sit at the head; if skips counted toward the bound,
         * a pass could start nothing, and the only re-entry point (the `finally` of a
         * launched download) would never fire, leaving real work stalled behind them.
         */
        let launched = 0;
        // Entries that are still unwinding from a previous run. Collected rather than pushed
        // back inside the loop: re-queueing mid-loop while the exit condition counts launches
        // would keep handing the same id back to itself, which never terminates.
        const stillFinishing: string[] = [];

        while (launched < available && this.queue.length > 0) {
          const downloadId = this.queue.shift();
          if (!downloadId) break;

          // Dropped outright — a paused download is not waiting for a slot, and resume()
          // re-queues it.
          if (this.pausedDownloads.has(downloadId)) continue;
          if (this.downloadThreads.has(downloadId)) {
            stillFinishing.push(downloadId);
            continue;
          }

          this.launchDownload(downloadId);
          launched++;
        }

        // Back at the front, in their original order: they were ahead of whatever is left in
        // the queue, and a download that is merely finishing should not lose its place.
        if (stillFinishing.length > 0) {
          this.queue.unshift(...stillFinishing);
        }

        this.logStatsIfActive();
      })
      .catch(() =>
        recordDiagnosticEvent({
          level: 'error',
          area: 'download',
          event: 'download.queue_processing_failed',
          code: 'QUEUE_PROCESSING_FAILED',
        }),
      );
  }

  // ─── Download Lifecycle ──────────────────────────────────────────────────

  private launchDownload(downloadId: string): void {
    if (this.pausedDownloads.has(downloadId)) return;
    if (this.downloadThreads.has(downloadId)) return;

    const promise = this.executeDownload(downloadId);
    this.downloadThreads.set(downloadId, promise);

    this.armStallTimer(downloadId);

    promise
      .then(() =>
        recordDiagnosticEvent({
          level: 'info',
          area: 'download',
          event: 'download.completed',
          jobId: downloadId,
        }),
      )
      .catch(() =>
        recordDiagnosticEvent({
          level: 'error',
          area: 'download',
          event: 'download.execution_failed',
          jobId: downloadId,
          code: 'DOWNLOAD_FAILED',
        }),
      )
      .finally(() => {
        this.clearStallTimer(downloadId);
        this.stalledDownloads.delete(downloadId);
        this.downloadThreads.delete(downloadId);
        this.lastProgressWrite.delete(downloadId);
        this.processQueue();
      });
  }

  private clearStallTimer(downloadId: string): void {
    const timer = this.stallTimers.get(downloadId);
    if (timer) {
      clearTimeout(timer);
      this.stallTimers.delete(downloadId);
    }
  }

  /**
   * Stall guard: fails a download that makes no progress for STALL_TIMEOUT_MS. Re-armed as
   * each page starts, so a long chapter that keeps moving is left alone.
   *
   * Deliberately does NOT delete the downloadThreads entry — launchDownload treats that
   * map as "is this id already running", so releasing it here while the promise was
   * still unwinding let a re-queue start a second executeDownload for the same id, with
   * two writers on one file_path. The entry is released when the promise has settled.
   */
  private armStallTimer(downloadId: string): void {
    this.clearStallTimer(downloadId);
    const timer = setTimeout(() => {
      this.stallTimers.delete(downloadId);
      if (!this.downloadThreads.has(downloadId)) return;
      recordDiagnosticEvent({
        level: 'error',
        area: 'download',
        event: 'download.stall_timeout',
        jobId: downloadId,
        code: 'STALL_TIMEOUT',
      });
      this.stalledDownloads.add(downloadId);
      const ctrl = this.activeDownloads.get(downloadId);
      if (ctrl) {
        ctrl.abort();
        this.activeDownloads.delete(downloadId);
      }
      this.emit('failed', downloadId);
      downloadRepository.updateDownloadStatus(downloadId, 'FAILED').catch(() => {
        recordDiagnosticEvent({
          level: 'error',
          area: 'download',
          event: 'download.status_persist_failed',
          jobId: downloadId,
          code: 'DATABASE_ERROR',
        });
      });
    }, DownloadWorker.STALL_TIMEOUT_MS);
    timer.unref?.();
    this.stallTimers.set(downloadId, timer);
  }

  private async executeDownload(downloadId: string): Promise<void> {
    const download = await downloadRepository.getDownloadById(downloadId);
    if (!download) throw new NotFoundError('Download record not found');
    // Resumed while it was finishing: the queued repeat finds the work already done.
    if (download.status === 'COMPLETED') return;

    const chapter = await chapterRepository.getChapterWithMangaById(download.chapter_id);
    if (!chapter?.manga) throw new NotFoundError('Chapter or manga not found');

    const sourceId = download.source_id;
    if (!sourceId) throw new ValidationError('Source ID not set');

    // Resolved fresh rather than from a snapshot taken at server boot: an installed
    // extension can be added, updated or removed at any time, and a download queued
    // against one installed five minutes ago must see that change, not a stale reference
    // to a process that may already have been torn down.
    const source = await verifiedSource.requireSource(sourceId);
    const sourceKind =
      (source as SourceInfo & { kind?: string }).kind ??
      (typeof verifiedSource.kindOf === 'function'
        ? await verifiedSource.kindOf(sourceId)
        : undefined);
    const isAnime = chapter.manga.kind === 'anime' || sourceKind === 'anime';

    const run = () =>
      isAnime
        ? this.downloadEpisode(
            downloadId,
            download,
            chapter as DownloadRecord['chapter'] & { manga: manga },
            source,
          )
        : this.downloadChapterPages(
            downloadId,
            download,
            chapter as DownloadRecord['chapter'] & { manga: manga },
            source,
          );
    if (download.request_id) await withRequestId(download.request_id, run);
    else await run();
  }

  // ─── Core Download Logic ─────────────────────────────────────────────────

  /**
   * Persists how far a download has got, at most once every PROGRESS_WRITE_INTERVAL_MS.
   *
   * Throttled because the counter only drives a progress bar. The last page always writes
   * so the finished state is exact.
   */
  private async reportPageProgress(
    downloadId: string,
    currentPage: number,
    totalPages: number,
    pagesDownloaded: number,
  ): Promise<void> {
    const now = Date.now();
    const lastWrite = this.lastProgressWrite.get(downloadId) ?? 0;
    const isLastPage = currentPage >= totalPages;

    if (!isLastPage && now - lastWrite < DownloadWorker.PROGRESS_WRITE_INTERVAL_MS) {
      return;
    }

    this.lastProgressWrite.set(downloadId, now);
    await downloadRepository.updateDownloadProgress(downloadId, {
      current_page: currentPage,
      pages_downloaded: pagesDownloaded,
    });
  }

  /**
   * Refuses to start a chapter when the disk is nearly full.
   *
   * Without this, a full disk surfaces as per-page write failures and retries with partial
   * files left behind. One check before the chapter turns that into a single clear failure.
   *
   * Deliberately not a quota on the library's own size; that is a reader policy decision,
   * whereas "no room left on the device" is a fact worth acting on.
   */
  private async assertDiskSpaceAvailable(): Promise<void> {
    const minFree =
      Number(process.env.DOWNLOAD_MIN_FREE_BYTES) || DownloadWorker.DEFAULT_MIN_FREE_BYTES;
    try {
      const stats = await fsp.statfs(downloadService.getDownloadDir());
      const free = stats.bavail * stats.bsize;
      if (free < minFree) {
        throw new ValidationError(
          `Not enough free disk space to download (${Math.round(free / 1_048_576)}MB available, ${Math.round(minFree / 1_048_576)}MB required)`,
        );
      }
    } catch (error) {
      // A platform or filesystem where statfs isn't supported must not block downloads —
      // only a real shortage should.
      if (error instanceof ValidationError) throw error;
      recordDiagnosticEvent({
        level: 'warn',
        area: 'download',
        event: 'download.disk_space_check_unavailable',
        code: 'FILESYSTEM_UNAVAILABLE',
      });
    }
  }

  /**
   * Records beside the pages which source, title and chapter they are, so the download can
   * be restored if the database that knew is ever lost (utils/downloadIdentity.ts).
   *
   * The chapter is already downloaded and readable; failing to write these must not undo
   * that, so a failure is noted and left.
   */
  private async writeIdentityFiles(
    downloadId: string,
    chapterDir: string,
    chapter: Chapter & { manga: manga },
    pageCount: number,
  ): Promise<void> {
    try {
      await writeChapterIdentity(chapterDir, {
        source: chapter.manga.source,
        mangaSlug: chapter.manga.slug,
        mangaTitle: chapter.manga.title,
        chapterKey: chapter.source_chapter_key,
        chapterNumber: chapter.chapter_number,
        chapterName: chapter.name,
        scanlator: chapter.scanlator,
        pageCount,
      });
      await writeTitleIdentity(path.dirname(chapterDir), {
        source: chapter.manga.source,
        slug: chapter.manga.slug,
        title: chapter.manga.title,
        author: chapter.manga.author,
        thumbnailUrl: chapter.manga.thumbnail_url || null,
      });
    } catch {
      recordDiagnosticEvent({
        level: 'warn',
        area: 'download',
        event: 'download.identity_not_written',
        jobId: downloadId,
        code: 'FILESYSTEM_UNAVAILABLE',
      });
    }
  }

  private async downloadEpisode(
    downloadId: string,
    download: DownloadRecord,
    chapter: Chapter & { manga: manga },
    source: SourceInfo,
  ): Promise<void> {
    await this.assertDiskSpaceAvailable();
    await downloadRepository.updateDownloadStatus(downloadId, 'IN_PROGRESS');

    const abortController = new AbortController();
    this.activeDownloads.set(downloadId, abortController);
    const jobDownloadRoot = path.resolve(downloadService.getDownloadDir());
    let validatedDownloadPath: string | null = null;

    try {
      await this.rateLimiter.wait();

      const episodeStreams = await Promise.race([
        verifiedSource.getEpisodeStreams(source.id, chapter.source_chapter_key, chapter.manga.slug),
        new Promise<never>((_, reject) => {
          abortController.signal.addEventListener('abort', () => reject(new Error('Cancelled')), {
            once: true,
          });
        }),
      ]);

      if (!episodeStreams.streams || episodeStreams.streams.length === 0) {
        throw new UpstreamError('No streams found');
      }

      const downloadedPath = path.resolve(jobDownloadRoot, download.file_path);
      const relPath = path.relative(jobDownloadRoot, downloadedPath);
      if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
        throw new ValidationError('Resolved path escapes the download directory');
      }
      validatedDownloadPath = downloadedPath;

      let lastTotal = 0;
      const result = await downloadEpisodeMedia({
        sourceId: source.id,
        streams: episodeStreams,
        chapterDir: downloadedPath,
        signal: abortController.signal,
        checkStorageQuota: (bytes) => downloadService.assertStorageCapacity(bytes),
        onProgress: async (current, total, succeeded) => {
          this.armStallTimer(downloadId);
          const safeTotal = Math.max(total, 1);
          if (safeTotal !== lastTotal) {
            lastTotal = safeTotal;
            await downloadRepository.updateDownloadProgress(downloadId, {
              pages_total: safeTotal,
            });
          }
          await this.reportPageProgress(downloadId, current, safeTotal, succeeded);
          this.emit('progress', {
            downloadId,
            currentPage: current,
            totalPages: safeTotal,
            pagesDownloaded: succeeded,
          } satisfies DownloadProgress);
        },
      });

      const totalUnits = Math.max(result.totalUnits, 1);
      await downloadRepository.updateDownloadProgress(downloadId, {
        downloaded_path: downloadedPath,
        pages_total: totalUnits,
        current_page: totalUnits,
        pages_downloaded: totalUnits,
      });
      await downloadRepository.updateDownloadStatus(downloadId, 'COMPLETED');
      downloadService.invalidateDownloadStorageUsage();
      await this.writeIdentityFiles(downloadId, downloadedPath, chapter, totalUnits);

      this.retryCounts.delete(downloadId);

      this.emit('complete', downloadId);
      announceLibraryChange(EVERYONE, 'library');
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.episode_finished',
        jobId: downloadId,
        counts: {
          segments: result.manifest.segmentCount ?? 1,
          remuxed: result.manifest.remuxed ? 1 : 0,
          subtitles: result.manifest.subtitles.length,
        },
      });
    } catch (error) {
      const msg = (error as Error).message;

      if (abortController.signal.aborted || msg === 'Cancelled' || msg === 'Download cancelled') {
        if (this.stalledDownloads.has(downloadId)) return;
        const status = this.pausedDownloads.has(downloadId) ? 'PAUSED' : 'PENDING';
        await downloadRepository.updateDownloadStatus(downloadId, status).catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
        return;
      }

      if (error instanceof ValidationError && msg.startsWith('Download storage limit reached')) {
        this.pausedDownloads.add(downloadId);
        await downloadRepository.updateDownloadStatus(downloadId, 'PAUSED').catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
        return;
      }

      recordDiagnosticEvent({
        level: 'error',
        area: 'download',
        event: 'download.attempt_failed',
        jobId: downloadId,
        code:
          error instanceof ValidationError
            ? 'VALIDATION_ERROR'
            : error instanceof UpstreamError
              ? 'UPSTREAM_ERROR'
              : 'DOWNLOAD_FAILED',
      });

      if (validatedDownloadPath) {
        try {
          await fsp.rm(validatedDownloadPath, { recursive: true, force: true });
          downloadService.invalidateDownloadStorageUsage();
        } catch {
          recordDiagnosticEvent({
            level: 'warn',
            area: 'download',
            event: 'download.partial_files_cleanup_failed',
            jobId: downloadId,
            code: 'FILESYSTEM_ERROR',
          });
        }
      }

      const retries = (this.retryCounts.get(downloadId) ?? 0) + 1;
      this.retryCounts.set(downloadId, retries);

      if (retries <= DownloadWorker.MAX_RETRIES) {
        const delay = DownloadWorker.RETRY_BASE_DELAY_MS * Math.pow(2, retries - 1);
        recordDiagnosticEvent({
          level: 'warn',
          area: 'download',
          event: 'download.retry_scheduled',
          jobId: downloadId,
          counts: { attempt: retries, delayMs: delay },
        });
        const retryTimer = setTimeout(() => {
          this.retryTimers.delete(downloadId);
          if (!this.pausedDownloads.has(downloadId) && !this.isShuttingDown) {
            this.queue.push(downloadId);
            this.processQueue();
          }
        }, delay);
        retryTimer.unref?.();
        this.retryTimers.set(downloadId, retryTimer);
      } else {
        recordDiagnosticEvent({
          level: 'error',
          area: 'download',
          event: 'download.retries_exhausted',
          jobId: downloadId,
          code: 'RETRIES_EXHAUSTED',
          counts: { attempts: retries },
        });
        this.emit('failed', downloadId);
        await downloadRepository.updateDownloadStatus(downloadId, 'FAILED').catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
      }
    } finally {
      this.activeDownloads.delete(downloadId);
    }
  }

  private async downloadChapterPages(
    downloadId: string,
    download: DownloadRecord,
    chapter: Chapter & { manga: manga },
    source: SourceInfo,
  ): Promise<void> {
    // Before anything is written, so a full disk fails once and clearly rather than as
    // a page-by-page write error with partial files left behind.
    await this.assertDiskSpaceAvailable();

    await downloadRepository.updateDownloadStatus(downloadId, 'IN_PROGRESS');

    const abortController = new AbortController();
    this.activeDownloads.set(downloadId, abortController);
    const jobDownloadRoot = path.resolve(downloadService.getDownloadDir());
    let validatedDownloadPath: string | null = null;

    try {
      // ── Fetch page list from source ──
      await this.rateLimiter.wait();

      const result = await Promise.race([
        // Through the same checks as the reader's page list: a source's output is not
        // trusted here either, and a download that fails shows in the source's health.
        verifiedSource.getChapterPages(source.id, chapter.source_chapter_key, chapter.manga.slug, {
          limit: DownloadWorker.PAGE_BATCH_SIZE,
          offset: 0,
        }),
        new Promise<never>((_, reject) => {
          abortController.signal.addEventListener('abort', () => reject(new Error('Cancelled')));
        }),
      ]);

      const pages = (result.items || []).filter((p: { image_url?: string }) => !!p?.image_url);
      if (pages.length === 0) throw new UpstreamError('No pages found');

      await downloadRepository.updateDownloadProgress(downloadId, { pages_total: pages.length });
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.pages_discovered',
        jobId: downloadId,
        counts: { pages: pages.length },
      });

      // ── Download each page ──
      let successCount = 0;
      let failureCount = 0;

      for (let i = 0; i < pages.length; i++) {
        if (abortController.signal.aborted) throw new Error('Cancelled');

        try {
          this.armStallTimer(downloadId);
          await this.reportPageProgress(downloadId, i + 1, pages.length, successCount);
          await this.rateLimiter.wait();

          const pageUrl = this.normalizePageUrl(pages[i].image_url, source.base_url, chapter.url);
          if (!pageUrl) throw new UpstreamError(`Invalid URL for page ${i + 1}`);

          await downloadService.downloadPageWithRetry(
            pageUrl,
            i + 1,
            download.file_path,
            abortController.signal,
            3,
            { headers: this.buildPageRequestHeaders(pageUrl, chapter.url, source.base_url) },
          );

          successCount++;

          this.emit('progress', {
            downloadId,
            currentPage: i + 1,
            totalPages: pages.length,
            pagesDownloaded: successCount,
          } satisfies DownloadProgress);
        } catch (error) {
          if (
            abortController.signal.aborted ||
            error instanceof ValidationError ||
            (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC'
          ) {
            throw error;
          }
          failureCount++;
          if (failureCount > pages.length * 0.5) {
            throw new UpstreamError(`Too many failures (${failureCount}/${pages.length})`);
          }
        }
      }

      if (successCount === 0) throw new UpstreamError('No pages downloaded');

      // ── Finalize ──
      const downloadDir = downloadService.getDownloadDir();
      const downloadedPath = path.join(downloadDir, download.file_path);
      await downloadRepository.updateDownloadProgress(downloadId, {
        downloaded_path: downloadedPath,
        current_page: pages.length,
        pages_downloaded: successCount,
      });
      await downloadRepository.updateDownloadStatus(downloadId, 'COMPLETED');
      await this.writeIdentityFiles(downloadId, downloadedPath, chapter, pages.length);

      this.retryCounts.delete(downloadId);

      this.emit('complete', downloadId);
      announceLibraryChange(EVERYONE, 'library');
      recordDiagnosticEvent({
        level: failureCount > 0 ? 'warn' : 'info',
        area: 'download',
        event: 'download.pages_finished',
        jobId: downloadId,
        counts: { succeeded: successCount, failed: failureCount, total: pages.length },
      });
    } catch (error) {
      const msg = (error as Error).message;

      if (msg === 'Cancelled') {
        // The stall guard already recorded its outcome, and a paused download has to read
        // as paused after a restart.
        if (this.stalledDownloads.has(downloadId)) return;
        const status = this.pausedDownloads.has(downloadId) ? 'PAUSED' : 'PENDING';
        await downloadRepository.updateDownloadStatus(downloadId, status).catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
        return;
      }

      if (error instanceof ValidationError && msg.startsWith('Download storage limit reached')) {
        // Keep the partial chapter intact and wait for the reader to free space, then use
        // the existing Resume action. Retrying or cleaning it would waste source requests
        // and discard data simply because the quota did its job.
        this.pausedDownloads.add(downloadId);
        await downloadRepository.updateDownloadStatus(downloadId, 'PAUSED').catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
        return;
      }

      recordDiagnosticEvent({
        level: 'error',
        area: 'download',
        event: 'download.attempt_failed',
        jobId: downloadId,
        code:
          error instanceof ValidationError
            ? 'VALIDATION_ERROR'
            : error instanceof UpstreamError
              ? 'UPSTREAM_ERROR'
              : 'DOWNLOAD_FAILED',
      });

      const candidateCleanup = path.resolve(jobDownloadRoot, download.file_path);
      const cleanupRel = path.relative(jobDownloadRoot, candidateCleanup);
      if (cleanupRel && !cleanupRel.startsWith('..') && !path.isAbsolute(cleanupRel)) {
        validatedDownloadPath = candidateCleanup;
      }
      if (validatedDownloadPath) {
        try {
          await fsp.rm(validatedDownloadPath, { recursive: true, force: true });
          downloadService.invalidateDownloadStorageUsage();
        } catch {
          recordDiagnosticEvent({
            level: 'warn',
            area: 'download',
            event: 'download.partial_files_cleanup_failed',
            jobId: downloadId,
            code: 'FILESYSTEM_ERROR',
          });
        }
      }

      // Retry with exponential backoff
      const retries = (this.retryCounts.get(downloadId) ?? 0) + 1;
      this.retryCounts.set(downloadId, retries);

      if (retries <= DownloadWorker.MAX_RETRIES) {
        const delay = DownloadWorker.RETRY_BASE_DELAY_MS * Math.pow(2, retries - 1);
        recordDiagnosticEvent({
          level: 'warn',
          area: 'download',
          event: 'download.retry_scheduled',
          jobId: downloadId,
          counts: { attempt: retries, delayMs: delay },
        });
        // Scheduled rather than awaited: awaiting kept this download's thread alive for
        // the whole backoff (up to 20s at the third attempt), holding one of only
        // maxConcurrent slots while doing nothing at all. Unref'd so a pending retry can
        // never keep the process alive past shutdown.
        const retryTimer = setTimeout(() => {
          this.retryTimers.delete(downloadId);
          if (!this.pausedDownloads.has(downloadId) && !this.isShuttingDown) {
            this.queue.push(downloadId);
            this.processQueue();
          }
        }, delay);
        retryTimer.unref?.();
        this.retryTimers.set(downloadId, retryTimer);
      } else {
        recordDiagnosticEvent({
          level: 'error',
          area: 'download',
          event: 'download.retries_exhausted',
          jobId: downloadId,
          code: 'RETRIES_EXHAUSTED',
          counts: { attempts: retries },
        });
        this.emit('failed', downloadId);
        await downloadRepository.updateDownloadStatus(downloadId, 'FAILED').catch(() => {
          recordDiagnosticEvent({
            level: 'error',
            area: 'download',
            event: 'download.status_persist_failed',
            jobId: downloadId,
            code: 'DATABASE_ERROR',
          });
        });
      }
    } finally {
      this.activeDownloads.delete(downloadId);
    }
  }

  // ─── URL & Headers ───────────────────────────────────────────────────────

  private normalizePageUrl(
    imageUrl?: string,
    baseUrl?: string,
    chapterUrl?: string,
  ): string | null {
    const raw = imageUrl?.trim();
    if (!raw) return null;
    if (raw.startsWith('//')) return `https:${raw}`;
    try {
      return new URL(raw).href;
    } catch {
      /* fall through */
    }

    for (const base of [chapterUrl, baseUrl]) {
      if (!base) continue;
      try {
        return new URL(raw, base).href;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  private buildPageRequestHeaders(
    pageUrl: string,
    chapterUrl?: string,
    sourceBaseUrl?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    const base = sourceBaseUrl || '';

    for (const candidate of [chapterUrl, sourceBaseUrl]) {
      if (!candidate) continue;
      try {
        headers.Referer = new URL(candidate, base).href;
        break;
      } catch {
        /* try next */
      }
    }
    headers.Referer ||= base;

    try {
      headers.Origin = new URL(base).origin;
    } catch {
      try {
        headers.Origin = new URL(pageUrl).origin;
      } catch {
        /* ignore */
      }
    }
    return headers;
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────

  private startFallbackTimer(): void {
    // Safety net: periodically drain the queue in case an event is missed
    this.fallbackTimer = setInterval(() => {
      if (this.queue.length > 0 && !this.isShuttingDown) {
        this.processQueue();
      }
    }, DownloadWorker.FALLBACK_INTERVAL_MS);
    this.fallbackTimer.unref?.();
  }

  private registerShutdownHandlers(): void {
    const shutdown = (signal: string) => {
      if (this.isShuttingDown) return;
      this.isShuttingDown = true;
      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.worker_shutdown',
        code: signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT',
        counts: { active: this.activeDownloads.size, queued: this.queue.length },
      });

      for (const [id, ctrl] of this.activeDownloads) {
        recordDiagnosticEvent({
          level: 'info',
          area: 'download',
          event: 'download.cancelled_on_shutdown',
          jobId: id,
        });
        ctrl.abort();
      }
      this.activeDownloads.clear();
      this.queue = [];

      if (this.fallbackTimer) {
        clearInterval(this.fallbackTimer);
        this.fallbackTimer = null;
      }

      recordDiagnosticEvent({
        level: 'info',
        area: 'download',
        event: 'download.worker_shutdown_complete',
      });
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  private logStatsIfActive(): void {
    const now = Date.now();
    if (now - this.lastStatsEvent < 30_000) return;
    this.lastStatsEvent = now;
    const status = this.getStatus();
    recordDiagnosticEvent({
      level: 'info',
      area: 'download',
      event: 'download.worker_status',
      counts: {
        queueLength: status.queueLength,
        active: status.activeDownloads,
        maxConcurrent: status.maxConcurrent,
      },
    });
  }
}

export default new DownloadWorker();
