import userLibraryRepository from '../repositories/userLibrary.repository.js';
import userMangaStateRepository from '../repositories/userMangaState.repository.js';
import userChapterStateRepository from '../repositories/userChapterState.repository.js';
import userMangaCategoryRepository from '../repositories/userMangaCategory.repository.js';
import historyRepository from '../repositories/history.repository.js';
import chapterRepository from '../repositories/chapter.repository.js';
import mangaRepository from '../repositories/manga.repository.js';
import { shareReadState } from './chapter.service.js';
import categoryRepository from '../repositories/category.repository.js';
import type { SyncPushBody } from '@projekt-manga/schemas';
import {
  isContentKind,
  SYNC_CONFLICT,
  type ContentKind,
  type SyncConflictCode,
} from '@projekt-manga/types';
import { ValidationError } from '../utils/customErrors.js';
import userRepository from '../repositories/user.repository.js';
import restoreJobRepository from '../repositories/restoreJob.repository.js';
import { DuplicateResourceError } from '../utils/customErrors.js';
import { withAccountWriteLock } from '../utils/accountWriteLock.js';
import { recordDiagnosticEvent } from '../utils/diagnosticLog.js';
import { clampClientTime } from '../utils/syncMerge.js';

const PULL_PAGE_SIZE = 500;

type Position = { at: string; id: string };
type Domain = 'library' | 'manga_state' | 'chapter_state' | 'manga_category' | 'history';
type Positions = Record<Domain, Position>;
const domains: Domain[] = ['library', 'manga_state', 'chapter_state', 'manga_category', 'history'];

function parseCursor(since: string | undefined): Positions {
  const initial = since && !since.startsWith('v1.') ? since : new Date(0).toISOString();
  if (!since || !since.startsWith('v1.')) {
    return Object.fromEntries(
      domains.map((domain) => [domain, { at: initial, id: '' }]),
    ) as Positions;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(since.slice(3), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const positions = parsed as Record<string, unknown>;
    for (const domain of domains) {
      const position = positions[domain];
      if (!position || typeof position !== 'object' || Array.isArray(position)) throw new Error();
      const { at, id } = position as Record<string, unknown>;
      if (
        typeof at !== 'string' ||
        !Number.isFinite(Date.parse(at)) ||
        new Date(at).toISOString() !== at ||
        typeof id !== 'string' ||
        id.length > 128
      )
        throw new Error();
    }
    return positions as Positions;
  } catch {
    throw new ValidationError('Invalid sync cursor');
  }
}

function pageOf<T extends { id: string }>(
  rows: T[],
  watermark: keyof T,
): { rows: T[]; truncated: boolean; last: Position | null } {
  if (rows.length <= PULL_PAGE_SIZE) {
    return { rows, truncated: false, last: null };
  }
  const page = rows.slice(0, PULL_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    rows: page,
    truncated: true,
    last: { at: (last[watermark] as Date).toISOString(), id: last.id },
  };
}

const pull = async (user_id: string, since?: string) => {
  const generation = await userRepository.getSyncGeneration(user_id);
  // Capture server_time before queries so concurrent writes are included in the next pull.
  const server_time = new Date();
  const positions = parseCursor(since);

  const probe = PULL_PAGE_SIZE + 1;

  const [
    libraryRows,
    mangaStateRows,
    chapterStateRows,
    mangaCategoryRows,
    historyRows,
    categories,
  ] = await Promise.all([
    userLibraryRepository.getChangedSince(
      user_id,
      new Date(positions.library.at),
      probe,
      positions.library.id,
    ),
    userMangaStateRepository.getChangedSince(
      user_id,
      new Date(positions.manga_state.at),
      probe,
      positions.manga_state.id,
    ),
    userChapterStateRepository.getChangedSince(
      user_id,
      new Date(positions.chapter_state.at),
      probe,
      positions.chapter_state.id,
    ),
    userMangaCategoryRepository.getChangedSince(
      user_id,
      new Date(positions.manga_category.at),
      probe,
      positions.manga_category.id,
    ),
    historyRepository.getChangedSince(
      user_id,
      new Date(positions.history.at),
      probe,
      positions.history.id,
    ),
    categoryRepository.getCategory(user_id),
  ]);

  const library = pageOf(libraryRows, 'updated_at');
  const manga_state = pageOf(mangaStateRows, 'updated_at');
  const chapter_state = pageOf(chapterStateRows, 'updated_at');
  const manga_category = pageOf(mangaCategoryRows, 'updated_at');
  const history = pageOf(historyRows, 'sync_updated_at');

  const pages = { library, manga_state, chapter_state, manga_category, history };
  const has_more = Object.values(pages).some((page) => page.truncated);

  // Per-domain (timestamp, id) cursor prevents repeating pages when >500 rows share a timestamp.
  const next_since = has_more
    ? `v1.${Buffer.from(
        JSON.stringify(
          Object.fromEntries(
            domains.map((domain) => [
              domain,
              pages[domain].last ?? { at: server_time.toISOString(), id: '' },
            ]),
          ),
        ),
      ).toString('base64url')}`
    : server_time.toISOString();

  return {
    generation,
    server_time: server_time.toISOString(),
    next_since,
    has_more,
    library: library.rows,
    manga_state: manga_state.rows,
    chapter_state: chapter_state.rows,
    manga_category: manga_category.rows,
    history: history.rows,
    categories: categories.map((category) => ({
      id: category.id,
      name: category.name,
      kind: isContentKind(category.kind) ? category.kind : 'manga',
    })),
  };
};

interface DomainPushResult {
  applied: number;
  failed: string[];
}

const PUSH_CONCURRENCY = 5;

async function applyEach<T>(
  rows: T[],
  keyOf: (row: T) => string,
  apply: (row: T) => Promise<unknown>,
): Promise<DomainPushResult> {
  let applied = 0;
  const failed: string[] = [];

  for (let i = 0; i < rows.length; i += PUSH_CONCURRENCY) {
    const slice = rows.slice(i, i + PUSH_CONCURRENCY);
    const outcomes = await Promise.allSettled(slice.map((row) => apply(row)));
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        applied += 1;
      } else {
        failed.push(keyOf(slice[index]));
      }
    });
  }

  if (failed.length > 0) {
    recordDiagnosticEvent({
      level: 'warn',
      area: 'sync',
      event: 'sync.push.rows_failed',
      code: 'ROW_APPLY_FAILED',
      counts: { failed: failed.length, attempted: rows.length },
    });
  }

  return { applied, failed };
}

function syncConflict(message: string, code: SyncConflictCode): DuplicateResourceError {
  const error = new DuplicateResourceError(message);
  error.code = code;
  return error;
}

const push = async (user_id: string, body: SyncPushBody) =>
  withAccountWriteLock(user_id, async () => {
    const generation = await userRepository.getSyncGeneration(user_id);
    if ((body.generation ?? 0) !== generation)
      throw syncConflict(
        'Sync reset required after a library restore',
        SYNC_CONFLICT.resetRequired,
      );
    if (await restoreJobRepository.hasActive(user_id))
      throw syncConflict('Library restore is in progress', SYNC_CONFLICT.restoreInProgress);
    const library = await applyEach(
      body.library ?? [],
      (row) => row.manga_id,
      (row) =>
        userLibraryRepository.applyIncoming(
          user_id,
          row.manga_id,
          row.deleted_at ? clampClientTime(row.deleted_at) : null,
          clampClientTime(row.updated_at),
        ),
    );

    const manga_state = await applyEach(
      body.manga_state ?? [],
      (row) => row.manga_id,
      (row) =>
        userMangaStateRepository.applyIncoming(
          user_id,
          row.manga_id,
          {
            is_bookmarked: row.is_bookmarked,
            shelf_status: row.shelf_status,
            ...(row.score !== undefined ? { score: row.score } : {}),
            notification_read: row.notification_read,
          },
          clampClientTime(row.updated_at),
        ),
    );

    const readChaptersByManga = new Map<string, Set<number>>();
    const chapter_state = await applyEach(
      body.chapter_state ?? [],
      (row) => ('chapter_id' in row ? row.chapter_id : row.source_chapter_key),
      async (row) => {
        const ref =
          'chapter_id' in row
            ? await chapterRepository.refOfRow(row.chapter_id)
            : {
                source: row.source,
                manga_slug: row.manga_slug,
                source_chapter_key: row.source_chapter_key,
              };
        if (!ref) throw new Error('Unknown chapter');
        const chapter = await chapterRepository.resolveChapter(ref);
        await userChapterStateRepository.mergeIncoming(user_id, chapter.id, {
          is_read: row.is_read,
          is_bookmark: row.is_bookmark,
          last_page_read: row.last_page_read,
          ...(row.last_position_sec !== undefined
            ? { last_position_sec: row.last_position_sec }
            : {}),
          updated_at: clampClientTime(row.updated_at),
        });
        // Collect read chapters per manga to batch linked-source propagation once per title.
        if (row.is_read && chapter.manga_id && chapter.chapter_number !== null) {
          let nums = readChaptersByManga.get(chapter.manga_id);
          if (!nums) {
            nums = new Set<number>();
            readChaptersByManga.set(chapter.manga_id, nums);
          }
          nums.add(chapter.chapter_number);
        }
      },
    );
    for (const [mangaId, chapterNumbers] of readChaptersByManga) {
      await shareReadState(mangaId, [...chapterNumbers], true, user_id);
    }

    const manga_category = await applyEach(
      body.manga_category ?? [],
      (row) => `${row.manga_id}:${row.category_name}`,
      async (row) => {
        const categoryKind: ContentKind = row.category_kind ?? 'manga';
        if (!row.deleted_at) {
          const manga = await mangaRepository.getMangaById(row.manga_id);
          if (!manga) {
            throw new Error('Unknown manga');
          }
          const mangaKind: ContentKind = isContentKind(manga.kind) ? manga.kind : 'manga';
          if (mangaKind !== categoryKind) {
            throw new Error('Manga kind does not match category kind');
          }
        }
        // On tombstone, only look up category; findOrCreateByName would resurrect a deleted category.
        const category = row.deleted_at
          ? await categoryRepository.getCategoryByName(row.category_name, user_id, categoryKind)
          : await categoryRepository.findOrCreateByName(row.category_name, user_id, categoryKind);

        if (!category) {
          return;
        }

        await userMangaCategoryRepository.applyIncoming(
          user_id,
          row.manga_id,
          category.id,
          row.deleted_at ? clampClientTime(row.deleted_at) : null,
          clampClientTime(row.updated_at),
        );
      },
    );

    const history = await applyEach(
      body.history ?? [],
      (row) => row.id,
      async (row) =>
        historyRepository.applyIncoming(user_id, {
          id: row.id,
          source: row.source,
          manga_id: row.manga_id,
          manga_slug: row.manga_slug,
          source_manga_id: row.source_manga_id ?? null,
          title: row.title,
          thumbnail_url: row.thumbnail_url,
          source_chapter_key:
            row.source_chapter_key ??
            (row.chapter_id
              ? ((await chapterRepository.keyOfRow(row.chapter_id, row.source, row.manga_slug)) ??
                row.chapter_id)
              : null),
          read_at: clampClientTime(row.read_at),
          last_read: clampClientTime(row.last_read),
          pages_read: row.pages_read,
          time_read: row.time_read,
          deleted_at: row.deleted_at ? clampClientTime(row.deleted_at) : null,
        }),
    );

    return { library, manga_state, chapter_state, manga_category, history };
  });

const syncService = { pull, push };

export default syncService;
