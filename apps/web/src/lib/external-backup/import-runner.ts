'use client';

import { useSyncExternalStore } from 'react';
import {
  ApiError,
  addManga,
  getReplaceRestore,
  getSourceKeysFromUrls,
  getSourceMangaDetails,
  hasLocalDataBridge,
  localInvoke,
  markChapterByLastPage,
  markPreviousChaptersAsRead,
  searchSourceMangaPage,
  startReplaceRestore,
  triggerCacheSync,
} from '@projekt-manga/api-client';
import { replaceBackupBodySchema, RESTORE_UPLOAD_LIMIT_BYTES } from '@projekt-manga/schemas';
import { isRestoreActive, type Chapters, type MangaDetails } from '@projekt-manga/types';
import { toast } from '@/hooks/use-toast';
import { queryClient, queryKeys } from '@/lib/query-client';
import type { ExternalBackup, ExternalManga } from './decode';
import { applyExternalExtrasDirect } from './extras';
import {
  clearPersistedImportJob,
  loadPersistedImportJob,
  savePersistedImportJob,
  type PersistedImportJob,
} from './import-persistence';
import { resolveExternalKeys } from './keys';
import { mapStatus, type InstalledSource } from './mapping';
import { buildExternalImport, guessSlug, unmatchedSourceName, type SourceKeys } from './payload';
import { findTitlesInSources, needsLiveSuwayomiSearch, type FoundTitle } from './search';
import { UNMATCHED_SOURCE_PREFIX } from './stored-names';

export type UnmatchedImportPolicy = 'ask' | 'import' | 'skip';

export interface ExternalImportProgress {
  phase: 'resolving' | 'fetching' | 'searching' | 'importing';
  done: number;
  total: number;
  added: number;
  currentTitle: string;
  fileName: string;
}

export interface UnresolvedImportState {
  fileName: string;
  backup: ExternalBackup;
  installed: InstalledSource[];
  choices: Map<string, string | null>;
  keys: Map<string, SourceKeys>;
  /** Backup manga indexes (`favorite: true`) that were not added to the library. */
  unresolvedIndexes: number[];
  failedSources: string[];
  defaultOrder: string[];
  owner: string;
  expectedUserId: string | null;
  addedCount: number;
  cancelled: boolean;
}

export interface StartExternalImportInput {
  fileName: string;
  backup: ExternalBackup;
  installed: InstalledSource[];
  choices: Map<string, string | null>;
  defaultOrder: string[];
  customOrders: Map<string, string[]>;
  unmatched: UnmatchedImportPolicy;
  owner: string;
  expectedUserId: string | null;
}

interface RunnerSnapshot {
  progress: ExternalImportProgress | null;
  unresolved: UnresolvedImportState | null;
}

const DETAILS_CONCURRENCY = 3;
const MAX_CHAPTERS_PER_ADD = 10_000;
const BULK_READ_CHUNK_SIZE = 500;

let activeRun: { controller: AbortController; promise: Promise<void> } | null = null;
let resumeAttemptedOwner: string | null = null;
let snapshot: RunnerSnapshot = { progress: null, unresolved: null };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setProgress(progress: ExternalImportProgress | null) {
  snapshot = { ...snapshot, progress };
  emit();
}

function setUnresolved(unresolved: UnresolvedImportState | null) {
  snapshot = { ...snapshot, unresolved };
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useExternalImportProgress(): ExternalImportProgress | null {
  return useSyncExternalStore(
    subscribe,
    () => snapshot.progress,
    () => null,
  );
}

export function useUnresolvedExternalImport(): UnresolvedImportState | null {
  return useSyncExternalStore(
    subscribe,
    () => snapshot.unresolved,
    () => null,
  );
}

export function isExternalImportRunning(): boolean {
  return activeRun !== null;
}

export function cancelExternalImport(): void {
  activeRun?.controller.abort();
}

export function dismissUnresolvedExternalImport(): void {
  const owner = snapshot.unresolved?.owner;
  setUnresolved(null);
  if (owner) void clearPersistedImportJob(owner);
}

/** Test-only reset helper so module-level runner state does not leak across specs. */
export function resetExternalImportRunnerForTests(): void {
  activeRun?.controller.abort();
  activeRun = null;
  resumeAttemptedOwner = null;
  snapshot = { progress: null, unresolved: null };
  emit();
}

function newJobId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const searchInSource = (sourceId: string, query: string, signal?: AbortSignal) =>
  searchSourceMangaPage(sourceId, { query, limit: 20 }, signal).then((page) => page.items);

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof ApiError && error.kind === 'aborted')
  );
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createLibraryRefresher() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  const invalidateNow = () => {
    dirty = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
  };
  return {
    schedule() {
      dirty = true;
      if (timer) return;
      timer = setTimeout(invalidateNow, 750);
    },
    flush() {
      if (dirty || timer) invalidateNow();
    },
  };
}

/**
 * Runs a merge restore job quietly in the background (used for reading history entries that
 * don't have a standalone bulk endpoint), waiting until the server commits.
 */
async function runQuietMergeRestore(
  payload: ReturnType<typeof buildExternalImport>['payload'],
  owner: string,
  expectedUserId: string | null,
  signal?: AbortSignal,
): Promise<boolean> {
  if (payload.manga.length === 0 && payload.history.length === 0) return false;
  const jobId = newJobId();
  const parsed = replaceBackupBodySchema.safeParse({
    ...payload,
    jobId,
    mode: 'merge',
    expectedUserId,
  });
  if (!parsed.success) {
    throw new Error('This backup could not be validated for import.');
  }
  if (new Blob([JSON.stringify(parsed.data)]).size > RESTORE_UPLOAD_LIMIT_BYTES) {
    const limitMiB = Math.round(RESTORE_UPLOAD_LIMIT_BYTES / (1024 * 1024));
    throw new Error(`The import exceeds the ${limitMiB} MiB limit.`);
  }
  const startedAt = Date.now();
  await startReplaceRestore(parsed.data);

  for (;;) {
    signal?.throwIfAborted();
    const job = await getReplaceRestore(jobId, owner, signal);
    if (!isRestoreActive(job.state)) {
      if (job.state === 'failed') {
        throw new Error('The server could not finish merging this batch.');
      }
      if (job.state === 'cancelled') return false;
      break;
    }
    await delayAbortable(1000, signal);
  }

  if (hasLocalDataBridge()) {
    await localInvoke('sync', 'reconcileRestore', {
      userId: owner === 'anonymous' ? null : owner,
      mode: 'merge',
      startedAt,
    }).catch(() => undefined);
  }
  await queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
  await queryClient.invalidateQueries({ queryKey: queryKeys.libraryState });
  return true;
}

/** Fetches full manga metadata + chapter list from the source, retrying once on transient failure. */
async function fetchSourceDetailsWithRetry(
  sourceId: string,
  slug: string,
  signal?: AbortSignal,
): Promise<MangaDetails | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await getSourceMangaDetails(sourceId, slug, signal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (attempt === 0) {
        await delayAbortable(400, signal);
      }
    }
  }
  return null;
}

/** Normalizes live source chapters so every item satisfies `addMangaBodySchema`. */
function sanitizeSourceChapters(raw: readonly Chapters[] | undefined): Chapters[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: Chapters[] = [];
  for (const ch of raw) {
    const id = typeof ch.id === 'string' ? ch.id.trim().slice(0, 512) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const num = Number.isFinite(ch.chapter_number) ? ch.chapter_number : 0;
    const item: Chapters = {
      id,
      url: typeof ch.url === 'string' ? ch.url.slice(0, 2048) : '',
      name: typeof ch.name === 'string' ? ch.name.slice(0, 500) : '',
      chapter_number: num,
      last_page_read:
        typeof ch.last_page_read === 'number' &&
        Number.isFinite(ch.last_page_read) &&
        ch.last_page_read > 0
          ? Math.trunc(ch.last_page_read)
          : 0,
      release_date: typeof ch.release_date === 'string' ? ch.release_date.slice(0, 100) : '',
      pages: [],
    };
    if (typeof ch.scanlator === 'string' && ch.scanlator.trim()) {
      item.scanlator = ch.scanlator.trim().slice(0, 255);
    }
    if (typeof ch.page_count === 'number' && Number.isFinite(ch.page_count) && ch.page_count >= 0) {
      item.page_count = Math.trunc(ch.page_count);
    }
    if (typeof ch.language === 'string' && ch.language.trim()) {
      item.language = ch.language.trim().slice(0, 32);
    }
    out.push(item);
    if (out.length >= MAX_CHAPTERS_PER_ADD) break;
  }
  return out;
}

/** Fallback chapters from the backup itself when keys were resolved but the source temporarily failed. */
function resolvedBackupChapters(title: ExternalManga, keys?: SourceKeys): Chapters[] {
  if (!keys?.supported) return [];
  const seen = new Set<string>();
  const out: Chapters[] = [];
  for (const ch of title.chapters) {
    const key = keys.chapters.get(ch.url)?.trim().slice(0, 512);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const num = Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0 ? ch.chapterNumber : 0;
    const item: Chapters = {
      id: key,
      url: ch.url.slice(0, 2048),
      name: (ch.name.trim() || key).slice(0, 500),
      chapter_number: num,
      last_page_read:
        Number.isFinite(ch.lastPageRead) && ch.lastPageRead > 0 ? Math.trunc(ch.lastPageRead) : 0,
      release_date:
        Number.isFinite(ch.dateUpload) && ch.dateUpload > 0
          ? new Date(ch.dateUpload).toISOString()
          : '',
      pages: [],
    };
    if (ch.scanlator?.trim()) item.scanlator = ch.scanlator.trim().slice(0, 255);
    out.push(item);
    if (out.length >= MAX_CHAPTERS_PER_ADD) break;
  }
  return out;
}

/**
 * Applies backup read & last-page-read progress to freshly added chapters immediately so the
 * title lands in the Library with accurate read/unread counts right away.
 */
async function applyBackupReadStateImmediate(
  title: ExternalManga,
  target: { mangaId: string; source: string; slug: string },
  chapters: readonly Chapters[],
  resolvedKeys?: SourceKeys,
): Promise<boolean> {
  if (chapters.length === 0 || title.chapters.length === 0) return false;

  const readKeys = new Set<string>();
  const readNumbers = new Set<number>();
  const partialByKey = new Map<string, number>();
  const partialByNumber = new Map<number, number>();

  for (const ch of title.chapters) {
    const key = resolvedKeys?.supported ? (resolvedKeys.chapters.get(ch.url) ?? null) : null;
    const num =
      Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0 ? ch.chapterNumber : null;
    if (ch.read) {
      if (key) readKeys.add(key);
      if (num !== null) readNumbers.add(num);
    } else if (Number.isFinite(ch.lastPageRead) && ch.lastPageRead > 0) {
      const page = Math.trunc(ch.lastPageRead);
      if (key) partialByKey.set(key, Math.max(partialByKey.get(key) ?? 0, page));
      if (num !== null) partialByNumber.set(num, Math.max(partialByNumber.get(num) ?? 0, page));
    }
  }

  const toRead = chapters.filter((ch) => readKeys.has(ch.id) || readNumbers.has(ch.chapter_number));
  for (let i = 0; i < toRead.length; i += BULK_READ_CHUNK_SIZE) {
    const chunk = toRead.slice(i, i + BULK_READ_CHUNK_SIZE).map((ch) => ({
      chapterKey: ch.id,
      source: target.source,
      chapter_number: ch.chapter_number,
      name: ch.name,
      url: ch.url,
    }));
    await markPreviousChaptersAsRead(target.slug, chunk, { manga_id: target.mangaId }).catch(
      () => undefined,
    );
  }

  const readIdSet = new Set(toRead.map((ch) => ch.id));
  for (const ch of chapters) {
    if (readIdSet.has(ch.id)) continue;
    const page = partialByKey.get(ch.id) ?? partialByNumber.get(ch.chapter_number);
    if (!page || page <= 0) continue;
    await markChapterByLastPage(target.slug, ch.id, page, {
      source: target.source,
      chapter_number: ch.chapter_number,
      name: ch.name,
      url: ch.url,
    }).catch(() => undefined);
  }

  return true;
}

/**
 * Fetches full source details (metadata, fresh cover, and complete chapter list) BEFORE adding
 * a title to the library so titles never land with 0 chapters or `UNKNOWN` status, then
 * immediately applies the backup's read/page progress.
 */
async function hydrateAndAddTitle(
  backup: ExternalBackup,
  index: number,
  target: {
    source: string;
    slug: string;
    fallbackThumbnailUrl?: string | null;
    resolvedKeys?: SourceKeys;
  },
  knownIds: Map<string, string>,
  signal?: AbortSignal,
): Promise<{ added: boolean; appliedReadState: boolean; failedSource?: string }> {
  const title = backup.manga[index];
  if (!title) return { added: false, appliedReadState: false };
  const slug = target.slug.slice(0, 512);

  const details = await fetchSourceDetailsWithRetry(target.source, slug, signal);
  const chapters = details
    ? sanitizeSourceChapters(details.chapters)
    : resolvedBackupChapters(title, target.resolvedKeys);

  // Never pollute the library with an incomplete 0-chapter stub when fetching details failed
  // and the backup has no resolved chapters of its own: surface it in the unresolved dialog.
  if (!details && chapters.length === 0) {
    return { added: false, appliedReadState: false, failedSource: target.source };
  }

  const detailAuthors = details?.author?.map((a) => a.trim()).filter(Boolean) ?? [];
  const detailArtists = details?.artist?.map((a) => a.trim()).filter(Boolean) ?? [];
  const detailGenres = details?.genres?.map((g) => g.trim()).filter(Boolean) ?? [];
  const backupGenres = title.genres.map((g) => g.trim()).filter(Boolean);
  const detailStatus = details?.status?.trim();
  const status =
    detailStatus && detailStatus.toUpperCase() !== 'UNKNOWN'
      ? detailStatus
      : mapStatus(title.status);
  const thumb =
    details?.thumbnail_url?.trim() ||
    target.fallbackThumbnailUrl?.trim() ||
    title.thumbnailUrl?.trim() ||
    'none';

  let mangaId: string;
  try {
    const created = await addManga({
      source: target.source,
      slug,
      title: (details?.title?.trim() || title.title.trim() || slug).slice(0, 255),
      author: (detailAuthors.join(', ') || title.author?.trim() || 'Unknown').slice(0, 255),
      artist: (detailArtists.join(', ') || title.artist?.trim() || undefined)?.slice(0, 255),
      thumbnail_url: thumb,
      description: (details?.description?.trim() || title.description || '').slice(0, 50_000),
      genres: (detailGenres.length > 0 ? detailGenres : backupGenres).join(', ').slice(0, 5_000),
      status: status.slice(0, 64),
      in_library: true,
      chapters,
    });
    mangaId = created.id;
    knownIds.set(`${target.source}\0${slug}`, created.id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      return { added: true, appliedReadState: false };
    }
    return { added: false, appliedReadState: false, failedSource: target.source };
  }

  const [appliedReadState] = await Promise.all([
    applyBackupReadStateImmediate(
      title,
      { mangaId, source: target.source, slug },
      chapters,
      target.resolvedKeys,
    ),
    // Cache the single cover file on disk BEFORE the Library refreshes so imported titles
    // arrive with `?v=<sha>` already populated (no shimmer, no live re-fetch, no double-fetch).
    thumb !== 'none' ? triggerCacheSync(mangaId).catch(() => undefined) : Promise.resolve(),
  ]);

  return { added: true, appliedReadState };
}

/** Direct lightweight add for `imported:<SourceName>` migration placeholders (no live source). */
async function addMigrationPlaceholder(
  backup: ExternalBackup,
  index: number,
  knownIds: Map<string, string>,
): Promise<boolean> {
  const title = backup.manga[index];
  if (!title || !title.url) return false;
  const source = `${UNMATCHED_SOURCE_PREFIX}${unmatchedSourceName(backup, title.source)}`;
  const slug = title.url.slice(0, 512);
  try {
    const created = await addManga({
      source,
      slug,
      title: (title.title.trim() || slug).slice(0, 255),
      author: (title.author?.trim() || 'Unknown').slice(0, 255),
      artist: title.artist?.trim() || undefined,
      thumbnail_url: title.thumbnailUrl?.trim() || 'none',
      description: title.description ?? '',
      genres: title.genres
        .map((genre) => genre.trim())
        .filter(Boolean)
        .join(', '),
      status: mapStatus(title.status),
      in_library: true,
      chapters: [],
    });
    knownIds.set(`${source}\0${slug}`, created.id);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return true;
    return false;
  }
}

function buildPersistedJob(params: {
  owner: string;
  expectedUserId: string | null;
  status: 'running' | 'unresolved';
  fileName: string;
  backup: ExternalBackup;
  installed: InstalledSource[];
  choices: ReadonlyMap<string, string | null>;
  defaultOrder: readonly string[];
  customOrders: ReadonlyMap<string, string[]>;
  unmatched: UnmatchedImportPolicy;
  addedIndexes: Iterable<number>;
  foundBySearch?: ReadonlyMap<number, FoundTitle>;
  failedSources: Iterable<string>;
  addedCount: number;
  cancelled: boolean;
  retryTargets?: readonly number[];
  retryOrder?: readonly string[];
}): PersistedImportJob {
  return {
    version: 1,
    owner: params.owner,
    expectedUserId: params.expectedUserId,
    status: params.status,
    fileName: params.fileName,
    backup: params.backup,
    installed: [...params.installed],
    choices: [...params.choices.entries()],
    defaultOrder: [...params.defaultOrder],
    customOrders: [...params.customOrders.entries()].map(([k, v]) => [k, [...v]]),
    unmatched: params.unmatched,
    addedIndexes: [...params.addedIndexes],
    foundBySearch: params.foundBySearch?.size ? [...params.foundBySearch.entries()] : undefined,
    failedSources: [...params.failedSources],
    addedCount: params.addedCount,
    cancelled: params.cancelled,
    retryTargets: params.retryTargets ? [...params.retryTargets] : undefined,
    retryOrder: params.retryOrder ? [...params.retryOrder] : undefined,
    updatedAt: Date.now(),
  };
}

/**
 * Restores an interrupted backup import or pending unresolved-titles dialog from IndexedDB
 * after a page refresh (e.g. refreshing a manga page or reloading the app while importing).
 */
export async function resumePersistedExternalImport(owner: string): Promise<boolean> {
  if (activeRun || snapshot.unresolved) return false;
  if (resumeAttemptedOwner === owner) return false;
  resumeAttemptedOwner = owner;

  const job = await loadPersistedImportJob(owner);
  if (!job || activeRun || snapshot.unresolved) return false;

  const libraryIndexes = job.backup.manga.flatMap((m, idx) => (m.favorite ? [idx] : []));
  const addedSet = new Set(job.addedIndexes);
  const remainingIndexes = libraryIndexes.filter((idx) => !addedSet.has(idx));

  if (remainingIndexes.length === 0) {
    void clearPersistedImportJob(owner);
    return false;
  }

  const choices = new Map<string, string | null>(job.choices);
  const customOrders = new Map<string, string[]>(job.customOrders);

  if (job.status === 'unresolved') {
    setUnresolved({
      fileName: job.fileName,
      backup: job.backup,
      installed: job.installed,
      choices,
      keys: new Map(),
      unresolvedIndexes: remainingIndexes,
      failedSources: job.failedSources,
      defaultOrder: job.defaultOrder,
      owner: job.owner,
      expectedUserId: job.expectedUserId,
      addedCount: job.addedCount,
      cancelled: job.cancelled,
    });
    return true;
  }

  if (
    job.retryTargets &&
    job.retryTargets.length > 0 &&
    job.retryOrder &&
    job.retryOrder.length > 0
  ) {
    const remainingTargets = job.retryTargets.filter((idx) => !addedSet.has(idx));
    const state: UnresolvedImportState = {
      fileName: job.fileName,
      backup: job.backup,
      installed: job.installed,
      choices,
      keys: new Map(),
      unresolvedIndexes: remainingIndexes,
      failedSources: job.failedSources,
      defaultOrder: job.retryOrder,
      owner: job.owner,
      expectedUserId: job.expectedUserId,
      addedCount: job.addedCount,
      cancelled: false,
    };
    if (remainingTargets.length === 0) {
      setUnresolved(state);
      return true;
    }
    toast({
      description: `Resuming backup import (${job.addedCount} added, ${remainingTargets.length} remaining)…`,
    });
    const controller = new AbortController();
    const run = performRetrySearch(
      state,
      remainingTargets,
      job.retryOrder,
      controller.signal,
      job.foundBySearch ? new Map(job.foundBySearch) : undefined,
    ).finally(() => {
      if (activeRun?.controller === controller) activeRun = null;
      setProgress(null);
    });
    activeRun = { controller, promise: run };
    return true;
  }

  toast({
    description:
      job.addedCount > 0
        ? `Resuming backup import (${job.addedCount} already added, ${remainingIndexes.length} remaining)…`
        : `Resuming backup import (${remainingIndexes.length} remaining)…`,
  });
  const controller = new AbortController();
  const run = performInitialImport(
    {
      fileName: job.fileName,
      backup: job.backup,
      installed: job.installed,
      choices,
      defaultOrder: job.defaultOrder,
      customOrders,
      unmatched: job.unmatched,
      owner: job.owner,
      expectedUserId: job.expectedUserId,
    },
    controller.signal,
    {
      addedIndexes: addedSet,
      addedCount: job.addedCount,
      failedSources: new Set(job.failedSources),
      foundBySearch: job.foundBySearch ? new Map(job.foundBySearch) : new Map(),
    },
  ).finally(() => {
    if (activeRun?.controller === controller) activeRun = null;
    setProgress(null);
  });
  activeRun = { controller, promise: run };
  return true;
}

/**
 * Starts a Tachiyomi/Mihon backup import in the background so the modal closes right away:
 *
 * 1. Resolves direct source URL keys.
 * 2. Fetches full details (metadata, fresh cover, and complete chapter list) for every
 *    directly matched title BEFORE adding it to the library, then applies read progress.
 * 3. Searches remaining unmatched / legacy Suwayomi titles in the background, fetching each
 *    match's full details and chapters BEFORE adding it live to the library.
 * 4. When finished, pops up the unresolved-titles dialog for any library titles that couldn't
 *    be resolved or whose source details failed to load (unless `unmatched` is `'import'` or
 *    `'skip'`).
 */
export function startExternalImport(input: StartExternalImportInput): void {
  if (activeRun) {
    toast({ description: 'A backup import is already running.' });
    return;
  }
  setUnresolved(null);
  void savePersistedImportJob(
    buildPersistedJob({
      owner: input.owner,
      expectedUserId: input.expectedUserId,
      status: 'running',
      fileName: input.fileName,
      backup: input.backup,
      installed: input.installed,
      choices: input.choices,
      defaultOrder: input.defaultOrder,
      customOrders: input.customOrders,
      unmatched: input.unmatched,
      addedIndexes: [],
      failedSources: [],
      addedCount: 0,
      cancelled: false,
    }),
  );
  const controller = new AbortController();
  const run = performInitialImport(input, controller.signal).finally(() => {
    if (activeRun?.controller === controller) activeRun = null;
    setProgress(null);
  });
  activeRun = { controller, promise: run };
}

/**
 * Retries searching ONLY the selected unresolved titles using a freshly chosen fallback order.
 */
export function retryUnresolvedExternalImport(
  fallbackOrder: string[],
  selectedIndexes?: number[],
): void {
  const current = snapshot.unresolved;
  if (!current || activeRun) return;
  const targets = selectedIndexes?.length ? selectedIndexes : current.unresolvedIndexes;
  if (targets.length === 0 || fallbackOrder.length === 0) return;

  const unresolvedSet = new Set(current.unresolvedIndexes);
  const alreadyAdded = current.backup.manga.flatMap((m, idx) =>
    m.favorite && !unresolvedSet.has(idx) ? [idx] : [],
  );
  setUnresolved(null);
  void savePersistedImportJob(
    buildPersistedJob({
      owner: current.owner,
      expectedUserId: current.expectedUserId,
      status: 'running',
      fileName: current.fileName,
      backup: current.backup,
      installed: current.installed,
      choices: current.choices,
      defaultOrder: fallbackOrder,
      customOrders: new Map(),
      unmatched: 'ask',
      addedIndexes: alreadyAdded,
      failedSources: current.failedSources,
      addedCount: current.addedCount,
      cancelled: false,
      retryTargets: targets,
      retryOrder: fallbackOrder,
    }),
  );
  const controller = new AbortController();
  const run = performRetrySearch(current, targets, fallbackOrder, controller.signal).finally(() => {
    if (activeRun?.controller === controller) activeRun = null;
    setProgress(null);
  });
  activeRun = { controller, promise: run };
}

/**
 * Adds the selected unresolved titles to the library under `imported:<SourceName>` so the
 * reader can migrate them to another source later.
 */
export async function keepUnresolvedForMigration(selectedIndexes: number[]): Promise<number> {
  const current = snapshot.unresolved;
  if (!current || selectedIndexes.length === 0) return 0;

  const selectedSet = new Set(selectedIndexes);
  const subsetManga = selectedIndexes
    .map((idx) => current.backup.manga[idx])
    .filter((m): m is ExternalBackup['manga'][number] => Boolean(m));
  if (subsetManga.length === 0) return 0;

  const knownIds = new Map<string, string>();
  let kept = 0;
  for (const idx of selectedIndexes) {
    if (await addMigrationPlaceholder(current.backup, idx, knownIds)) kept += 1;
  }

  const subsetBackup: ExternalBackup = {
    ...current.backup,
    manga: subsetManga,
  };
  const built = buildExternalImport(subsetBackup, {
    sources: new Map(),
    keys: new Map(),
    unmatched: 'import',
  });
  await applyExternalExtrasDirect(current.owner, built.extras, knownIds).catch(() => undefined);
  await queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });

  const remaining = current.unresolvedIndexes.filter((idx) => !selectedSet.has(idx));
  const nextAddedCount = current.addedCount + kept;
  if (remaining.length > 0) {
    const remainingSet = new Set(remaining);
    const completedIndexes = current.backup.manga.flatMap((m, idx) =>
      m.favorite && !remainingSet.has(idx) ? [idx] : [],
    );
    setUnresolved({
      ...current,
      unresolvedIndexes: remaining,
      addedCount: nextAddedCount,
    });
    void savePersistedImportJob(
      buildPersistedJob({
        owner: current.owner,
        expectedUserId: current.expectedUserId,
        status: 'unresolved',
        fileName: current.fileName,
        backup: current.backup,
        installed: current.installed,
        choices: current.choices,
        defaultOrder: current.defaultOrder,
        customOrders: new Map(),
        unmatched: 'ask',
        addedIndexes: completedIndexes,
        failedSources: current.failedSources,
        addedCount: nextAddedCount,
        cancelled: current.cancelled,
      }),
    );
  } else {
    setUnresolved(null);
    void clearPersistedImportJob(current.owner);
  }
  toast({
    description: `Kept ${kept} title${kept === 1 ? '' : 's'} in your library for migration.`,
  });
  return kept;
}

function buildSearchOrders(
  backup: ExternalBackup,
  choices: ReadonlyMap<string, string | null>,
  keys: ReadonlyMap<string, SourceKeys>,
  defaultOrder: readonly string[],
  customOrders: ReadonlyMap<string, string[]>,
): Map<string, string[]> {
  const orders = new Map<string, string[]>();
  const sourceIds = new Set(backup.manga.map((m) => m.source));
  for (const sourceId of sourceIds) {
    const mapped = choices.get(sourceId);
    if (!mapped) {
      orders.set(sourceId, [...(customOrders.get(sourceId) ?? defaultOrder)]);
      continue;
    }
    if (mapped.startsWith('suwayomi-')) {
      const resolved = keys.get(sourceId);
      const hasUnresolvedTitle = backup.manga.some(
        (title) =>
          title.favorite &&
          title.source === sourceId &&
          !(resolved?.supported && resolved.manga.get(title.url)),
      );
      if (hasUnresolvedTitle) {
        const fallback = customOrders.get(sourceId) ?? defaultOrder;
        orders.set(sourceId, [mapped, ...fallback.filter((id) => id !== mapped)]);
      }
    }
  }
  return orders;
}

async function performInitialImport(
  input: StartExternalImportInput,
  signal: AbortSignal,
  resumeState?: {
    addedIndexes: Set<number>;
    addedCount: number;
    failedSources: Set<string>;
    foundBySearch: Map<number, FoundTitle>;
  },
): Promise<void> {
  const {
    fileName,
    backup,
    installed,
    choices,
    defaultOrder,
    customOrders,
    unmatched,
    owner,
    expectedUserId,
  } = input;

  const libraryIndexes = backup.manga.flatMap((m, idx) => (m.favorite ? [idx] : []));
  const addedIndexes = resumeState ? new Set(resumeState.addedIndexes) : new Set<number>();
  const readStateAppliedKeys = new Set<string>();
  const knownIds = new Map<string, string>();
  const failedSourcesSet = resumeState ? new Set(resumeState.failedSources) : new Set<string>();
  const foundBySearch = resumeState
    ? new Map(resumeState.foundBySearch)
    : new Map<number, FoundTitle>();
  const refresher = createLibraryRefresher();
  let addedCount = resumeState?.addedCount ?? 0;
  let cancelled = false;
  let keys = new Map<string, SourceKeys>();

  const persist = (status: 'running' | 'unresolved', isCancelled = false) => {
    void savePersistedImportJob(
      buildPersistedJob({
        owner,
        expectedUserId,
        status,
        fileName,
        backup,
        installed,
        choices,
        defaultOrder,
        customOrders,
        unmatched,
        addedIndexes,
        foundBySearch,
        failedSources: failedSourcesSet,
        addedCount,
        cancelled: isCancelled,
      }),
    );
  };

  try {
    setProgress({
      phase: 'resolving',
      done: 0,
      total: libraryIndexes.length,
      added: addedCount,
      currentTitle: 'Matching chapters and source keys…',
      fileName,
    });

    keys = await resolveExternalKeys(backup, choices, getSourceKeysFromUrls, signal);
    signal.throwIfAborted();

    // Step 1: Hydrate and add every directly matched favorite title (fetching full source
    // details & chapters before adding to Library so titles are immediately complete).
    const directTargets = libraryIndexes.flatMap((index) => {
      if (addedIndexes.has(index)) return [];
      const title = backup.manga[index];
      const mapped = choices.get(title.source);
      if (!mapped) return [];
      const sourceKeys = keys.get(title.source);
      if (needsLiveSuwayomiSearch(mapped, title.url, sourceKeys)) return [];
      const slug = sourceKeys?.manga.get(title.url) ?? guessSlug(title.url);
      if (!slug) return [];
      return [{ index, source: mapped, slug, sourceKeys }];
    });

    if (directTargets.length > 0) {
      let next = 0;
      let done = 0;
      setProgress({
        phase: 'fetching',
        done: 0,
        total: directTargets.length,
        added: addedCount,
        currentTitle: backup.manga[directTargets[0].index]?.title ?? 'Fetching details…',
        fileName,
      });

      const worker = async () => {
        while (next < directTargets.length) {
          signal.throwIfAborted();
          const item = directTargets[next++];
          const titleName = backup.manga[item.index]?.title?.trim() || item.slug;
          setProgress({
            phase: 'fetching',
            done,
            total: directTargets.length,
            added: addedCount,
            currentTitle: titleName,
            fileName,
          });
          const outcome = await hydrateAndAddTitle(
            backup,
            item.index,
            { source: item.source, slug: item.slug, resolvedKeys: item.sourceKeys },
            knownIds,
            signal,
          );
          if (outcome.added) {
            addedIndexes.add(item.index);
            addedCount += 1;
            if (outcome.appliedReadState) {
              readStateAppliedKeys.add(`${item.source}\0${item.slug.slice(0, 512)}`);
            }
            persist('running');
            refresher.schedule();
          } else if (outcome.failedSource) {
            failedSourcesSet.add(outcome.failedSource);
          }
          done += 1;
          setProgress({
            phase: 'fetching',
            done,
            total: directTargets.length,
            added: addedCount,
            currentTitle: titleName,
            fileName,
          });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(DETAILS_CONCURRENCY, directTargets.length) }, worker),
      );
      refresher.flush();
    }

    // Step 2: Search remaining titles by name, fetching full source details & chapters for each
    // match BEFORE adding it live to the Library.
    const orders = buildSearchOrders(backup, choices, keys, defaultOrder, customOrders);
    const searchQueue = libraryIndexes.filter((idx) => {
      if (addedIndexes.has(idx)) return false;
      const title = backup.manga[idx];
      return Boolean(title.title.trim()) && (orders.get(title.source)?.length ?? 0) > 0;
    });

    if (searchQueue.length > 0) {
      setProgress({
        phase: 'searching',
        done: 0,
        total: searchQueue.length,
        added: addedCount,
        currentTitle: backup.manga[searchQueue[0]]?.title ?? 'Searching sources…',
        fileName,
      });

      const searchResult = await findTitlesInSources(backup, choices, orders, searchInSource, {
        signal,
        keys,
        indexes: searchQueue,
        onProgress: ({ done, total, title }) => {
          setProgress({
            phase: 'searching',
            done,
            total,
            added: addedCount,
            currentTitle: title || 'Searching sources…',
            fileName,
          });
        },
        onMatch: async (index, match) => {
          const outcome = await hydrateAndAddTitle(
            backup,
            index,
            {
              source: match.sourceId,
              slug: match.slug,
              fallbackThumbnailUrl: match.thumbnailUrl,
            },
            knownIds,
            signal,
          );
          if (outcome.added) {
            foundBySearch.set(index, match);
            addedIndexes.add(index);
            addedCount += 1;
            if (outcome.appliedReadState) {
              readStateAppliedKeys.add(`${match.sourceId}\0${match.slug.slice(0, 512)}`);
            }
            persist('running');
            refresher.schedule();
          } else if (outcome.failedSource) {
            failedSourcesSet.add(outcome.failedSource);
          }
        },
      });
      for (const sid of searchResult.failedSources) failedSourcesSet.add(sid);
    }

    refresher.flush();
    await applyExtrasAndHistoryForAdded(
      backup,
      choices,
      keys,
      foundBySearch,
      addedIndexes,
      readStateAppliedKeys,
      knownIds,
      owner,
      expectedUserId,
    );
  } catch (error) {
    refresher.flush();
    if (isAbortError(error)) {
      cancelled = true;
      await applyExtrasAndHistoryForAdded(
        backup,
        choices,
        keys,
        foundBySearch,
        addedIndexes,
        readStateAppliedKeys,
        knownIds,
        owner,
        expectedUserId,
      ).catch(() => undefined);
    } else {
      void clearPersistedImportJob(owner);
      toast({
        variant: 'destructive',
        description:
          error instanceof Error ? error.message : "Couldn't complete the backup import.",
      });
      return;
    }
  }

  const unresolvedIndexes = libraryIndexes.filter((idx) => !addedIndexes.has(idx));
  const failedSources = [...failedSourcesSet];

  // If the user explicitly asked to keep unmatched titles for migration (and didn't cancel),
  // add them now without interrupting with a popup.
  if (unresolvedIndexes.length > 0 && unmatched === 'import' && !cancelled) {
    let kept = 0;
    for (const idx of unresolvedIndexes) {
      if (await addMigrationPlaceholder(backup, idx, knownIds)) kept += 1;
    }
    const subsetBackup: ExternalBackup = {
      ...backup,
      manga: unresolvedIndexes.map((idx) => backup.manga[idx]),
    };
    const built = buildExternalImport(subsetBackup, {
      sources: new Map(),
      keys: new Map(),
      unmatched: 'import',
    });
    await applyExternalExtrasDirect(owner, built.extras, knownIds).catch(() => undefined);
    await queryClient.invalidateQueries({ queryKey: queryKeys.mangaLibrary });
    void clearPersistedImportJob(owner);
    toast({
      description: `Import finished: added ${addedCount + kept} title${addedCount + kept === 1 ? '' : 's'} (${kept} kept for migration).`,
    });
    return;
  }

  if (unresolvedIndexes.length > 0 && unmatched === 'ask') {
    persist('unresolved', cancelled);
    setUnresolved({
      fileName,
      backup,
      installed,
      choices: new Map(choices),
      keys,
      unresolvedIndexes,
      failedSources,
      defaultOrder: [...defaultOrder],
      owner,
      expectedUserId,
      addedCount,
      cancelled,
    });
    if (addedCount > 0) {
      toast({
        description: cancelled
          ? `Import stopped after adding ${addedCount} title${addedCount === 1 ? '' : 's'}.`
          : `Added ${addedCount} title${addedCount === 1 ? '' : 's'}; ${unresolvedIndexes.length} need your decision.`,
      });
    }
    return;
  }

  void clearPersistedImportJob(owner);
  toast({
    description: cancelled
      ? `Import stopped. Added ${addedCount} title${addedCount === 1 ? '' : 's'} to your library.`
      : addedCount > 0
        ? `Import finished: added ${addedCount} title${addedCount === 1 ? '' : 's'} to your library.`
        : 'No titles from this backup could be added with the selected sources.',
  });
}

async function performRetrySearch(
  state: UnresolvedImportState,
  targetIndexes: number[],
  fallbackOrder: string[],
  signal: AbortSignal,
  initialFoundBySearch?: Map<number, FoundTitle>,
): Promise<void> {
  const { backup, fileName, owner, expectedUserId } = state;
  const knownIds = new Map<string, string>();
  const addedInRetry = new Set<number>();
  const readStateAppliedKeys = new Set<string>();
  const foundBySearch = initialFoundBySearch
    ? new Map(initialFoundBySearch)
    : new Map<number, FoundTitle>();
  const failedSourcesSet = new Set<string>();
  const refresher = createLibraryRefresher();
  let addedNow = 0;
  let cancelled = false;

  const persistRetry = (status: 'running' | 'unresolved', isCancelled = false) => {
    const remaining = state.unresolvedIndexes.filter((idx) => !addedInRetry.has(idx));
    const remainingSet = new Set(remaining);
    const completedIndexes = backup.manga.flatMap((m, idx) =>
      m.favorite && !remainingSet.has(idx) ? [idx] : [],
    );
    void savePersistedImportJob(
      buildPersistedJob({
        owner,
        expectedUserId,
        status,
        fileName,
        backup,
        installed: state.installed,
        choices: state.choices,
        defaultOrder: fallbackOrder,
        customOrders: new Map(),
        unmatched: 'ask',
        addedIndexes: completedIndexes,
        foundBySearch: status === 'running' ? foundBySearch : undefined,
        failedSources: failedSourcesSet,
        addedCount: state.addedCount + addedNow,
        cancelled: isCancelled,
        retryTargets: status === 'running' ? targetIndexes : undefined,
        retryOrder: status === 'running' ? fallbackOrder : undefined,
      }),
    );
  };

  const orders = new Map<string, string[]>();
  for (const idx of targetIndexes) {
    const src = backup.manga[idx]?.source;
    if (src) orders.set(src, [...fallbackOrder]);
  }

  try {
    setProgress({
      phase: 'searching',
      done: 0,
      total: targetIndexes.length,
      added: 0,
      currentTitle: backup.manga[targetIndexes[0]]?.title ?? 'Retrying search…',
      fileName,
    });

    const result = await findTitlesInSources(backup, new Map(), orders, searchInSource, {
      signal,
      indexes: targetIndexes,
      onProgress: ({ done, total, title }) => {
        setProgress({
          phase: 'searching',
          done,
          total,
          added: addedNow,
          currentTitle: title || 'Retrying search…',
          fileName,
        });
      },
      onMatch: async (index, match) => {
        const outcome = await hydrateAndAddTitle(
          backup,
          index,
          {
            source: match.sourceId,
            slug: match.slug,
            fallbackThumbnailUrl: match.thumbnailUrl,
          },
          knownIds,
          signal,
        );
        if (outcome.added) {
          foundBySearch.set(index, match);
          addedInRetry.add(index);
          addedNow += 1;
          if (outcome.appliedReadState) {
            readStateAppliedKeys.add(`${match.sourceId}\0${match.slug.slice(0, 512)}`);
          }
          persistRetry('running');
          refresher.schedule();
        } else if (outcome.failedSource) {
          failedSourcesSet.add(outcome.failedSource);
        }
      },
    });
    for (const sid of result.failedSources) failedSourcesSet.add(sid);
    refresher.flush();
    await applyFoundExtrasAndHistory(
      backup,
      foundBySearch,
      readStateAppliedKeys,
      knownIds,
      owner,
      expectedUserId,
    );
  } catch (error) {
    refresher.flush();
    if (isAbortError(error)) {
      cancelled = true;
      await applyFoundExtrasAndHistory(
        backup,
        foundBySearch,
        readStateAppliedKeys,
        knownIds,
        owner,
        expectedUserId,
      ).catch(() => undefined);
    } else {
      toast({
        variant: 'destructive',
        description: error instanceof Error ? error.message : 'Retry search failed.',
      });
    }
  }

  const remaining = state.unresolvedIndexes.filter((idx) => !addedInRetry.has(idx));
  const totalAdded = state.addedCount + addedNow;
  if (remaining.length > 0) {
    persistRetry('unresolved', cancelled);
    setUnresolved({
      ...state,
      unresolvedIndexes: remaining,
      failedSources: [...failedSourcesSet],
      defaultOrder: [...fallbackOrder],
      addedCount: totalAdded,
      cancelled,
    });
    toast({
      description:
        addedNow > 0
          ? `Added ${addedNow} more title${addedNow === 1 ? '' : 's'}; ${remaining.length} still unresolved.`
          : `${remaining.length} title${remaining.length === 1 ? '' : 's'} still not found in those sources.`,
    });
  } else {
    void clearPersistedImportJob(owner);
    toast({
      description: `All remaining titles added (${addedNow} found).`,
    });
  }
}

/**
 * Applies categories, tracker links, remaining chapter-number read states (only for titles
 * whose chapters weren't already hydrated & marked), and reading history for added titles
 * plus non-library backup entries.
 */
async function applyExtrasAndHistoryForAdded(
  backup: ExternalBackup,
  choices: ReadonlyMap<string, string | null>,
  keys: ReadonlyMap<string, SourceKeys>,
  found: ReadonlyMap<number, FoundTitle>,
  addedIndexes: ReadonlySet<number>,
  readStateAppliedKeys: ReadonlySet<string>,
  knownIds: ReadonlyMap<string, string>,
  owner: string,
  expectedUserId: string | null,
): Promise<void> {
  const includedIndexes: number[] = [];
  for (let i = 0; i < backup.manga.length; i += 1) {
    const title = backup.manga[i];
    if (addedIndexes.has(i) || !title.favorite) includedIndexes.push(i);
  }
  if (includedIndexes.length === 0) return;

  const subsetBackup: ExternalBackup = {
    ...backup,
    manga: includedIndexes.map((idx) => backup.manga[idx]),
  };
  const remappedFound = new Map<number, FoundTitle>();
  includedIndexes.forEach((origIdx, subsetIdx) => {
    const match = found.get(origIdx);
    if (match) remappedFound.set(subsetIdx, match);
  });

  const built = buildExternalImport(subsetBackup, {
    sources: choices,
    keys,
    unmatched: 'skip',
    found: remappedFound,
  });

  const remainingChapterNumbers = built.extras.chapterNumbers.filter(
    (entry) => !readStateAppliedKeys.has(`${entry.source}\0${entry.slug}`),
  );
  await applyExternalExtrasDirect(
    owner,
    { ...built.extras, chapterNumbers: remainingChapterNumbers },
    knownIds,
  ).catch(() => undefined);

  if (built.payload.history.length > 0) {
    await runQuietMergeRestore({ ...built.payload, manga: [] }, owner, expectedUserId).catch(
      () => undefined,
    );
  }
}

async function applyFoundExtrasAndHistory(
  backup: ExternalBackup,
  found: ReadonlyMap<number, FoundTitle>,
  readStateAppliedKeys: ReadonlySet<string>,
  knownIds: ReadonlyMap<string, string>,
  owner: string,
  expectedUserId: string | null,
): Promise<void> {
  if (found.size === 0) return;
  const entries = [...found.entries()];
  const subsetBackup: ExternalBackup = {
    ...backup,
    manga: entries.map(([index]) => backup.manga[index]),
  };
  const remappedFound = new Map<number, FoundTitle>(
    entries.map(([, match], subsetIndex) => [subsetIndex, match]),
  );
  const built = buildExternalImport(subsetBackup, {
    sources: new Map(),
    keys: new Map(),
    unmatched: 'skip',
    found: remappedFound,
  });
  const remainingChapterNumbers = built.extras.chapterNumbers.filter(
    (entry) => !readStateAppliedKeys.has(`${entry.source}\0${entry.slug}`),
  );
  await applyExternalExtrasDirect(
    owner,
    { ...built.extras, chapterNumbers: remainingChapterNumbers },
    knownIds,
  ).catch(() => undefined);
  if (built.payload.history.length > 0) {
    await runQuietMergeRestore({ ...built.payload, manga: [] }, owner, expectedUserId).catch(
      () => undefined,
    );
  }
}
