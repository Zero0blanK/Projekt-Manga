import prisma from '../configs/prisma.config.js';
import type { Chapters } from '@projekt-manga/types';
import { withBusyRetry } from '../utils/sqliteRetry.js';
import type { ChapterSyncPlan } from '../utils/chapterSync.js';
import { foldReadingProgress } from '../utils/readingProgress.js';

// Spread manga_id only when truthy so a missed slug lookup doesn't clear an existing link.
const markChapterAsRead = async (manga_id: string, chapter_id: string) => {
  return await prisma.chapter.updateMany({
    where: {
      id: chapter_id,
    },
    data: {
      is_read: true,
      ...(manga_id ? { manga_id } : {}),
    },
  });
};

const markChapterAsUnread = async (manga_id: string, chapter_id: string) => {
  return await prisma.chapter.updateMany({
    where: {
      id: chapter_id,
    },
    data: {
      is_read: false,
      ...(manga_id ? { manga_id } : {}),
      last_page_read: 0,
      last_position_sec: 0,
    },
  });
};

const findByKeys = async (source: string, manga_slug: string, keys: string[]) => {
  return await prisma.chapter.findMany({
    where: { source, manga_slug, source_chapter_key: { in: keys } },
  });
};

const setReadMany = async (manga_id: string, chapter_ids: string[], is_read: boolean) => {
  return await prisma.chapter.updateMany({
    where: { id: { in: chapter_ids } },
    data: {
      is_read,
      ...(manga_id ? { manga_id } : {}),
      ...(is_read ? {} : { last_page_read: 0, last_position_sec: 0 }),
    },
  });
};

const markChapterByLastPage = async (
  manga_id: string,
  chapter_id: string,
  last_page_read: number,
  page_count?: number,
) => {
  return await prisma.chapter.updateMany({
    where: {
      id: chapter_id,
    },
    data: {
      last_page_read: last_page_read,
      ...(manga_id ? { manga_id } : {}),
      ...(page_count && page_count > 0 ? { page_count } : {}),
    },
  });
};

const getChapter = async (manga_id: string) => {
  return await prisma.chapter.findMany({
    where: {
      manga_id: manga_id,
    },
  });
};

const getChapterProgressById = async (chapter_id: string) => {
  return await prisma.chapter.findUnique({
    where: {
      id: chapter_id,
    },
    select: {
      last_page_read: true,
      is_read: true,
      last_position_sec: true,
      duration_sec: true,
    },
  });
};

/** Updates playback position and marks watched at end (seeking back never unmarks). */
const setEpisodePosition = async (
  chapter_id: string,
  position_sec: number,
  duration_sec: number | undefined,
  watched: boolean,
) => {
  return await prisma.chapter.update({
    where: { id: chapter_id },
    data: {
      last_position_sec: position_sec,
      ...(duration_sec ? { duration_sec } : {}),
      ...(watched ? { is_read: true } : {}),
    },
  });
};

const setEpisodeDuration = async (chapter_id: string, duration_sec: number | undefined) => {
  if (!duration_sec) return;
  await prisma.chapter.update({ where: { id: chapter_id }, data: { duration_sec } });
};

const getChapterReadStatusById = async (chapter_id: string) => {
  return await prisma.chapter.findUnique({
    where: {
      id: chapter_id,
    },
    select: {
      is_read: true,
    },
  });
};

const getChapterWithMangaById = async (chapter_id: string) => {
  return await prisma.chapter.findUnique({
    where: {
      id: chapter_id,
    },
    include: {
      manga: true,
    },
  });
};

const getChapterRowById = async (chapter_id: string) => {
  return await prisma.chapter.findUnique({
    where: {
      id: chapter_id,
    },
  });
};

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Db = Tx | typeof prisma;

export interface TitleRef {
  id: string;
  source: string;
  slug: string;
}

export interface ChapterRef {
  source: string;
  manga_slug: string;
  source_chapter_key: string;
}

export type ChapterMeta = Partial<
  Pick<Chapters, 'url' | 'name' | 'scanlator' | 'chapter_number' | 'release_date' | 'page_count'>
>;

const keyOf = (title: Pick<TitleRef, 'source' | 'slug'>, source_chapter_key: string) => ({
  source: title.source,
  manga_slug: title.slug,
  source_chapter_key,
});

function isUniqueViolation(error: unknown) {
  return (error as { code?: string } | null)?.code === 'P2002';
}

function validDate(value: string | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const keyOfRow = async (id: string, source?: string, mangaSlug?: string) => {
  const row = await prisma.chapter.findUnique({
    where: { id },
    select: { source: true, manga_slug: true, source_chapter_key: true },
  });
  if (!row || (source && row.source !== source) || (mangaSlug && row.manga_slug !== mangaSlug))
    return null;
  return row.source_chapter_key;
};

const refOfRow = async (id: string): Promise<ChapterRef | null> =>
  prisma.chapter.findUnique({
    where: { id },
    select: { source: true, manga_slug: true, source_chapter_key: true },
  });

/** Finds or creates a chapter row by source key, filling only missing manga_id or chapter_number. */
const resolveChapter = async (ref: ChapterRef, meta: ChapterMeta = {}, db: Db = prisma) => {
  const where = { source_manga_slug_source_chapter_key: ref };
  const manga = await db.manga.findUnique({
    where: { source_slug: { source: ref.source, slug: ref.manga_slug } },
    select: { id: true },
  });
  const existing = await db.chapter.findUnique({ where });
  if (existing) {
    const number = Number(meta.chapter_number);
    const data = {
      ...(!existing.manga_id && manga ? { manga_id: manga.id } : {}),
      ...(existing.chapter_number === 0 && Number.isFinite(number) && number > 0
        ? { chapter_number: number }
        : {}),
    };
    return Object.keys(data).length > 0
      ? db.chapter.update({ where: { id: existing.id }, data })
      : existing;
  }
  const number = Number(meta.chapter_number);
  try {
    return await db.chapter.create({
      data: {
        ...ref,
        manga_id: manga?.id ?? null,
        url: meta.url || '',
        name: meta.name || null,
        scanlator: meta.scanlator || null,
        chapter_number: Number.isFinite(number) && number >= 0 ? number : 0,
        release_date: validDate(meta.release_date),
        page_count: meta.page_count && meta.page_count > 0 ? meta.page_count : null,
      },
    });
  } catch (error) {
    // Concurrent creation race: return the winner's row.
    if (!isUniqueViolation(error)) throw error;
    return db.chapter.findUniqueOrThrow({ where });
  }
};

const findChapterByKey = async (ref: ChapterRef) =>
  prisma.chapter.findUnique({ where: { source_manga_slug_source_chapter_key: ref } });

function toChapterRow(manga_id: string, chapterData: Chapters, chapter_number: number) {
  return {
    manga_id,
    url: chapterData.url,
    name: chapterData.name,
    scanlator: chapterData.scanlator || null,
    chapter_number,
    release_date: chapterData.release_date || null,
    page_count: chapterData.page_count || null,
  };
}

async function mergeChapterInto(tx: Tx, fromId: string, intoId: string) {
  const [from, into] = await Promise.all([
    tx.chapter.findUniqueOrThrow({ where: { id: fromId } }),
    tx.chapter.findUniqueOrThrow({ where: { id: intoId } }),
  ]);
  const mergedPosition = Math.max(into.last_position_sec ?? 0, from.last_position_sec ?? 0);
  const mergedDuration = into.duration_sec ?? from.duration_sec;
  await tx.chapter.update({
    where: { id: intoId },
    data: {
      ...foldReadingProgress(into, from),
      ...(mergedPosition > 0 ? { last_position_sec: mergedPosition } : {}),
      ...(mergedDuration != null ? { duration_sec: mergedDuration } : {}),
      page_count: into.page_count || from.page_count,
    },
  });

  const states = await tx.user_chapter_state.findMany({ where: { chapter_id: fromId } });
  for (const state of states) {
    const existing = await tx.user_chapter_state.findUnique({
      where: { user_id_chapter_id: { user_id: state.user_id, chapter_id: intoId } },
    });
    if (!existing) {
      await tx.user_chapter_state.update({
        where: { id: state.id },
        data: { chapter_id: intoId },
      });
      continue;
    }
    const mergedUserPosition = Math.max(
      existing.last_position_sec ?? 0,
      state.last_position_sec ?? 0,
    );
    await tx.user_chapter_state.update({
      where: { id: existing.id },
      data: {
        ...foldReadingProgress(existing, state),
        ...(mergedUserPosition > 0 ? { last_position_sec: mergedUserPosition } : {}),
      },
    });
    await tx.user_chapter_state.delete({ where: { id: state.id } });
  }

  // Merge history per reader onto intoId so deleting fromId doesn't cascade-delete tombstones.
  const now = new Date();
  const histories = await tx.history.findMany({ where: { chapter_id: fromId } });
  for (const row of histories) {
    const kept = row.deleted_at
      ? null
      : await tx.history.findFirst({
          where: { chapter_id: intoId, user_id: row.user_id, deleted_at: null },
        });
    if (kept) {
      await tx.history.update({
        where: { id: kept.id },
        data: {
          read_at: row.read_at < kept.read_at ? row.read_at : kept.read_at,
          last_read: row.last_read > kept.last_read ? row.last_read : kept.last_read,
          pages_read: Math.max(kept.pages_read, row.pages_read),
          time_read: kept.time_read + row.time_read,
          sync_updated_at: now,
        },
      });
    }
    await tx.history.update({
      where: { id: row.id },
      data: { chapter_id: intoId, sync_updated_at: now, ...(kept ? { deleted_at: now } : {}) },
    });
  }

  const rank = (status: string) =>
    ({ COMPLETED: 3, IN_PROGRESS: 2, PENDING: 1, PAUSED: 1 })[status] ?? 0;
  const [fromDownloads, intoDownloads] = await Promise.all([
    tx.download.findMany({ where: { chapter_id: fromId } }),
    tx.download.findMany({ where: { chapter_id: intoId } }),
  ]);
  const best = [...intoDownloads, ...fromDownloads].sort(
    (a, b) => rank(b.status) - rank(a.status),
  )[0];
  for (const download of [...intoDownloads, ...fromDownloads]) {
    if (download.id !== best.id) await tx.download.delete({ where: { id: download.id } });
  }
  if (best && best.chapter_id === fromId)
    await tx.download.update({ where: { id: best.id }, data: { chapter_id: intoId } });
  await tx.chapter.delete({ where: { id: fromId } });
}

async function relinkChapter(
  tx: Tx,
  manga: TitleRef,
  fromId: string,
  chapterData: Chapters,
): Promise<boolean> {
  const from = await tx.chapter.findUnique({ where: { id: fromId } });
  if (!from || from.manga_id !== manga.id) return false;
  const placeholder = await tx.chapter.findUnique({
    where: { source_manga_slug_source_chapter_key: keyOf(manga, chapterData.id) },
  });
  if (placeholder) {
    if (placeholder.manga_id && placeholder.manga_id !== manga.id) return false;
    // Merge placeholder into fromId so fromId's existing references remain intact.
    await mergeChapterInto(tx, placeholder.id, fromId);
  }
  await tx.chapter.update({
    where: { id: fromId },
    data: {
      ...toChapterRow(manga.id, chapterData, Number(chapterData.chapter_number)),
      page_count: chapterData.page_count || from.page_count,
      source_chapter_key: chapterData.id,
    },
  });
  return true;
}

export interface AddedChapter {
  source_chapter_key: string;
  chapter_number: number;
  name: string | null;
}

const addedChapterOf = (chapter: Chapters): AddedChapter => ({
  source_chapter_key: chapter.id,
  chapter_number: Number(chapter.chapter_number),
  name: chapter.name || null,
});

export interface ChapterSyncResult {
  added: number;
  addedChapters: AddedChapter[];
  relinked: number;
  updated: number;
  removed: number;
}

const SYNC_BATCH = 100;

/** Applies a `ChapterSyncPlan` in batches, preserving chapters with user state, history, or downloads. */
const applyChapterSync = async (
  manga: TitleRef,
  plan: ChapterSyncPlan,
): Promise<ChapterSyncResult> => {
  const manga_id = manga.id;
  const result: ChapterSyncResult = {
    added: 0,
    addedChapters: [],
    relinked: 0,
    updated: 0,
    removed: 0,
  };
  // Batch writes so long series don't hold SQLite's write lock; count only committed batches.
  const inBatches = async <T>(
    items: T[],
    work: (tx: Tx, batch: T[]) => Promise<Partial<ChapterSyncResult>>,
  ) => {
    for (let at = 0; at < items.length; at += SYNC_BATCH) {
      const batch = items.slice(at, at + SYNC_BATCH);
      const done = await withBusyRetry(
        () => prisma.$transaction((tx) => work(tx, batch), { maxWait: 15_000, timeout: 30_000 }),
        'applyChapterSync',
      );
      result.updated += done.updated ?? 0;
      result.relinked += done.relinked ?? 0;
      result.added += done.added ?? 0;
      result.addedChapters.push(...(done.addedChapters ?? []));
    }
  };

  await inBatches(plan.updated, async (tx, batch) => {
    for (const { id, data } of batch) await tx.chapter.update({ where: { id }, data });
    return { updated: batch.length };
  });

  await inBatches(plan.relinked, async (tx, batch) => {
    let relinked = 0;
    for (const { fromId, chapter } of batch)
      if (await relinkChapter(tx, manga, fromId, chapter)) relinked++;
    return { relinked };
  });

  const additions = plan.added.filter((chapter) => {
    if (Number.isFinite(Number(chapter.chapter_number))) return true;
    console.warn(
      `[chapter.repository] Skipping chapter ${chapter.id} — invalid chapter_number: ${chapter.chapter_number}`,
    );
    return false;
  });
  await inBatches(additions, async (tx, batch) => {
    const existing = await tx.chapter.findMany({
      where: {
        source: manga.source,
        manga_slug: manga.slug,
        source_chapter_key: { in: batch.map((c) => c.id) },
      },
      select: { id: true, source_chapter_key: true },
    });
    const placeholder = new Map(existing.map((row) => [row.source_chapter_key, row.id]));
    const fetched_at = new Date();
    const toCreate = [];
    const added: AddedChapter[] = [];
    for (const chapter of batch) {
      const row = toChapterRow(manga_id, chapter, Number(chapter.chapter_number));
      const id = placeholder.get(chapter.id);
      if (id) {
        await tx.chapter.update({ where: { id }, data: { ...row, fetched_at } });
        added.push(addedChapterOf(chapter));
      } else {
        toCreate.push({ ...keyOf(manga, chapter.id), ...row, fetched_at });
      }
    }
    if (toCreate.length > 0) {
      await tx.chapter.createMany({ data: toCreate });
      added.push(
        ...toCreate.map((row) => ({
          source_chapter_key: row.source_chapter_key,
          chapter_number: row.chapter_number,
          name: row.name ?? null,
        })),
      );
    }
    return { added: added.length, addedChapters: added };
  });

  if (plan.stale.length > 0) {
    const removed = await withBusyRetry(
      () =>
        prisma.chapter.deleteMany({
          where: {
            id: { in: plan.stale },
            manga_id,
            is_read: false,
            is_bookmark: false,
            last_page_read: 0,
            user_chapter_state: { none: {} },
            history: { none: {} },
            download: { none: {} },
          },
        }),
      'applyChapterSync',
    );
    result.removed = removed.count;
  }

  return result;
};

const updateChapterPageCount = async (chapter_id: string, page_count?: number) => {
  if (!page_count || page_count <= 0) {
    return;
  }
  await prisma.chapter.updateMany({
    where: { id: chapter_id },
    data: { page_count },
  });
};

const chaptersByNumber = async (manga_ids: string[], numbers: number[]) =>
  manga_ids.length === 0 || numbers.length === 0
    ? []
    : prisma.chapter.findMany({
        where: { manga_id: { in: manga_ids }, chapter_number: { in: numbers } },
        select: { id: true, manga_id: true, chapter_number: true },
      });

const listChaptersWithState = async () => {
  return await prisma.chapter.findMany({
    where: {
      OR: [
        { is_read: true },
        { last_page_read: { gt: 0 } },
        { last_position_sec: { gt: 0 } },
        { is_bookmark: true },
      ],
    },
    select: {
      id: true,
      is_read: true,
      is_bookmark: true,
      last_page_read: true,
      last_position_sec: true,
    },
  });
};

/** Newly fetched chapters of the titles in this account's library (the shared one when
 * nobody is signed in). */
const getChapterFetchDate = async (user_id?: string) => {
  // Enough for a few days of updates: one title can bring in ten chapters on its own.
  return await prisma.chapter.findMany({
    where: {
      fetched_at: { not: null },
      manga_id: { not: null },
      manga: user_id
        ? { user_library: { some: { user_id, deleted_at: null } } }
        : { in_library: true },
    },
    orderBy: { fetched_at: 'desc' },
    // Polled every 30 seconds: only what the list shows of each title.
    include: {
      manga: {
        select: {
          id: true,
          slug: true,
          title: true,
          thumbnail_url: true,
          source: true,
          kind: true,
        },
      },
    },
    take: 100,
  });
};

const chapterRepository = {
  markChapterAsRead,
  markChapterAsUnread,
  findByKeys,
  setReadMany,
  markChapterByLastPage,
  getChapter,
  getChapterProgressById,
  setEpisodePosition,
  setEpisodeDuration,
  getChapterReadStatusById,
  getChapterWithMangaById,
  getChapterRowById,
  resolveChapter,
  chaptersByNumber,
  keyOfRow,
  refOfRow,
  findChapterByKey,
  applyChapterSync,
  updateChapterPageCount,
  listChaptersWithState,
  getChapterFetchDate,
};

export default chapterRepository;
