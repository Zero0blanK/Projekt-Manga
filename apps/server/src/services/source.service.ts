import type { SourceCapabilities, SourceErrorCode } from '@projekt-manga/types';
import { getInstalledSandboxedSources } from './sandboxedSourceRegistry.service.js';
import verifiedSource, {
  isSourceErrorLike,
  sourceHealthFailure,
} from './verifiedSource.service.js';
import { announceLibraryChange, EVERYONE } from '../utils/libraryChanges.js';
import { getSuwayomiSourceSummaries } from './suwayomi/registry.js';
import { getAnimeEngineSourceSummaries } from './animeEngine/registry.js';
import { getTorrentSourceSummaries } from './torrent/registry.js';
import chapterService from './chapter.service.js';
import type { AddedChapter } from '../repositories/chapter.repository.js';
import mangaRepository from '../repositories/manga.repository.js';
import libraryService from './library.service.js';
import updateLogService from './updateLog.service.js';
import { recordSourceAttempt, recordSourceOperation } from './sourceHealth.service.js';

const { getMangaDetails, getMangaThumbnail } = verifiedSource;

const getSources = async () => {
  const [installed, suwayomi, anime, torrents] = await Promise.all([
    getInstalledSandboxedSources(),
    getSuwayomiSourceSummaries(),
    getAnimeEngineSourceSummaries(),
    getTorrentSourceSummaries(),
  ]);
  return [
    ...installed.map((source) => ({
      id: source.id,
      name: source.name,
      lang: source.lang,
      base_url: source.base_url,
      isNSFW: source.isNSFW,
      provider: 'extension' as const,
    })),
    ...suwayomi,
    ...anime,
    ...torrents,
  ];
};

const CAPABILITIES_CONCURRENCY = 2;

/** Fetches capabilities for all listed sources with bounded concurrency, omitting any that fail. */
const getAllCapabilities = async (): Promise<Record<string, SourceCapabilities>> => {
  const sources = await getSources();
  const entries: Array<readonly [string, SourceCapabilities]> = [];
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= sources.length) return;
      const source = sources[index];
      try {
        const capabilities = await verifiedSource.getCapabilities(source.id);
        entries.push([source.id, capabilities] as const);
      } catch {
        // Omit sources whose capabilities call fails, matching previous Promise.allSettled behavior.
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(CAPABILITIES_CONCURRENCY, sources.length) },
    worker,
  );
  await Promise.all(workers);
  return Object.fromEntries(entries);
};

const DETAILS_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const INCOMPLETE_DETAILS_REFRESH_MS = 24 * 60 * 60 * 1000;

/** Refreshes stored title metadata if stale (7d normal, 24h if incomplete); returns cover URL or `''`. */
const refreshStoredDetails = async (
  source_id: string,
  manga_slug: string,
  library_id: string,
  now = Date.now(),
): Promise<string> => {
  const stored = await mangaRepository.getDetailsUpdatedAt(library_id);
  const age = stored ? now - stored.updatedAt.getTime() : Infinity;
  const due = stored?.incomplete ? INCOMPLETE_DETAILS_REFRESH_MS : DETAILS_REFRESH_MS;
  if (age < due) return '';
  const details = await getMangaDetails(source_id, manga_slug);
  await mangaRepository.refreshDetails(library_id, {
    author: details.author?.join(', ') || 'Unknown',
    artist: details.artist?.join(', ') || 'Unknown',
    description: details.description ?? '',
    genres: (details.genres ?? []).join(', '),
    status: details.status,
    thumbnail_url: details.thumbnail_url || undefined,
  });
  return details.thumbnail_url || '';
};

/** Syncs a title's chapters against its source; degrades to `failed: true` on upstream errors. */
const fetchMangaUpdates = async (
  source_id: string,
  manga_slug: string,
  manga_id?: string,
): Promise<{
  newChapters: number;
  newChapterList: AddedChapter[];
  changedChapters: number;
  thumbnail_url: string;
  failed: boolean;
  errorCode?: SourceErrorCode | 'UNCLASSIFIED';
}> => {
  await verifiedSource.requireSource(source_id);
  const libraryManga = manga_id
    ? await mangaRepository.getMangaById(manga_id)
    : await mangaRepository.getMangaBySlug(manga_slug, source_id);
  const resolvedMangaId = libraryManga?.id ?? manga_id;
  const mangaTitle = libraryManga?.title ?? manga_slug;

  recordSourceAttempt(source_id, 'update');
  let newChapters = 0;
  let newChapterList: AddedChapter[] = [];
  let changedChapters = 0;
  let failed = false;
  let updateErrorCode: SourceErrorCode | 'UNCLASSIFIED' = 'UNCLASSIFIED';
  let updateRetryAfterMs: number | undefined;
  try {
    const latestChapters = await verifiedSource.readChapterList(source_id, manga_slug);

    const sync = await chapterService.syncChapters(manga_slug, latestChapters, source_id);
    newChapters = sync.added;
    newChapterList = sync.addedChapters;
    if (newChapters > 0) announceLibraryChange(EVERYONE, 'library');
    changedChapters = sync.relinked + sync.updated + sync.removed;

    if (newChapters > 0 && resolvedMangaId) {
      await updateLogService.logNewChapters(source_id, resolvedMangaId, mangaTitle, newChapters);
      await libraryService.resetNotification(resolvedMangaId);
    }
  } catch (error) {
    failed = true;
    const healthFailure = sourceHealthFailure(error);
    updateErrorCode = healthFailure.code;
    updateRetryAfterMs = healthFailure.retryAfterMs;
    const message = isSourceErrorLike(error) ? error.message : error;
    console.warn('Failed to fetch chapter updates for %s/%s:', source_id, manga_slug, message);
    await updateLogService.logError(source_id, resolvedMangaId, mangaTitle, error);
  }

  let thumbnail_url = '';
  if (!failed && libraryManga) {
    try {
      thumbnail_url = await refreshStoredDetails(source_id, manga_slug, libraryManga.id);
    } catch (error) {
      console.warn('Failed to refresh details for %s/%s:', source_id, manga_slug, error);
    }
  }
  if (!thumbnail_url && manga_id) {
    try {
      thumbnail_url = await getMangaThumbnail(source_id, manga_slug);
    } catch (error) {
      console.warn('Failed to fetch thumbnail for %s/%s:', source_id, manga_slug, error);
    }
  }

  recordSourceOperation(
    source_id,
    'update',
    failed
      ? { success: false, code: updateErrorCode, retryAfterMs: updateRetryAfterMs }
      : { success: true },
  );

  return {
    newChapters,
    newChapterList,
    changedChapters,
    thumbnail_url,
    failed,
    ...(failed ? { errorCode: updateErrorCode } : {}),
  };
};

export interface LibraryUpdateResult {
  checked: number;
  mangaWithNewChapters: number;
  totalNewChapters: number;
  failed: number;
  /** True when this call joined an already-running sweep instead of starting a new one. */
  alreadyRunning: boolean;
}

// Single-flight sweep prevents concurrent unauthenticated requests from hammering sources.
let inFlightSweep: Promise<LibraryUpdateResult> | null = null;

const runLibraryUpdateSweep = async (): Promise<LibraryUpdateResult> => {
  const mangaList = await mangaRepository.listLibraryBasic();
  let mangaWithNewChapters = 0;
  let totalNewChapters = 0;
  let failed = 0;

  for (const m of mangaList) {
    // Isolate per-title failures so one broken/uninstalled source doesn't abort the sweep.
    try {
      const result = await fetchMangaUpdates(m.source, m.slug, m.id);
      if (result.failed) failed += 1;
      if (result.newChapters > 0) {
        mangaWithNewChapters += 1;
        totalNewChapters += result.newChapters;
      }
    } catch {
      failed += 1;
    }
  }

  return {
    checked: mangaList.length,
    mangaWithNewChapters,
    totalNewChapters,
    failed,
    alreadyRunning: false,
  };
};

let lastSweep: (LibraryUpdateResult & { finished_at: string }) | null = null;

const checkAllLibraryUpdates = async (): Promise<LibraryUpdateResult> => {
  if (inFlightSweep) {
    const result = await inFlightSweep;
    return { ...result, alreadyRunning: true };
  }

  inFlightSweep = runLibraryUpdateSweep();
  try {
    const result = await inFlightSweep;
    lastSweep = { ...result, finished_at: new Date().toISOString() };
    return result;
  } finally {
    inFlightSweep = null;
  }
};

/** Starts a background library update sweep if one isn't already running. */
const startLibrarySweep = (): { started: boolean } => {
  if (inFlightSweep) return { started: false };
  void checkAllLibraryUpdates()
    .then(() => announceLibraryChange(EVERYONE, 'library'))
    .catch((error) => console.error('[source.service] Library update sweep failed:', error));
  return { started: true };
};

const getLibrarySweepStatus = () => ({ running: inFlightSweep !== null, last: lastSweep });

const sourceService = {
  getCapabilities: verifiedSource.getCapabilities,
  getAllCapabilities,
  getCataloguePage: verifiedSource.getCataloguePage,
  getSources,
  getManga: verifiedSource.getManga,
  searchManga: verifiedSource.searchManga,
  getMangaDetails,
  getMangaThumbnail,
  getChapterPages: verifiedSource.getChapterPages,
  getEpisodeStreams: verifiedSource.getEpisodeStreams,
  getFilters: verifiedSource.getFilters,
  fetchMangaUpdates,
  keysFromUrls: verifiedSource.keysFromUrls,
  checkAllLibraryUpdates,
  startLibrarySweep,
  getLibrarySweepStatus,
};

export default sourceService;
