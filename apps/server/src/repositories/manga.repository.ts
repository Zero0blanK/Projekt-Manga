import prisma from '../configs/prisma.config.js';
import { Prisma } from '@prisma/client';
import { isContentKind, isMangaStatus, type MangaStatus } from '@projekt-manga/types';
import type { GetMangaOptions, AddMangaPayload, ContentKind } from '@projekt-manga/types';
import type { manga_override } from '@prisma/client';
import { DuplicateResourceError } from '../utils/customErrors.js';
import mangaOverrideRepository from './mangaOverride.repository.js';

/** Extensions report status as a plain string; this is the one place that maps it onto
 * the stored vocabulary, falling back to UNKNOWN for anything unrecognized instead of
 * letting a bad value hit the database.
 *
 * Matched case-insensitively: sources aren't required to use the exact casing (MangaDex
 * reports lowercase "ongoing").
 *
 * The column is a plain String under SQLite, so there is no runtime enum object; the value
 * set lives in packages/types and is checked with `isMangaStatus`. */
const toMangaStatus = (status: string): MangaStatus => {
  const normalized = (status ?? '').trim().toUpperCase();
  return isMangaStatus(normalized) ? normalized : 'UNKNOWN';
};

const SORT_FIELD_MAP: Record<string, string> = {
  title: 'title',
  // `model manga` has no `last_read_at` column; `updated_at` avoids a PrismaClientValidationError.
  recentlyRead: 'updated_at',
  dateAdded: 'created_at',
};
const USER_LIBRARY_QUERY_BATCH_SIZE = 200;

const resolveOrderBy = (options: GetMangaOptions): Record<string, 'asc' | 'desc'> => {
  const { sortBy = 'title', sortOrder = 'asc' } = options;
  const field = SORT_FIELD_MAP[sortBy] || 'title';
  return { [field]: sortOrder };
};

type MangaWithChapterCount = {
  id: string;
  _count: { chapter: number };
  chapter: { release_date: Date | null }[];
};

/** Attaches chapter_count/latest_chapter_date/unread_count to a manga listing query result. */
const withListingCounts = async <T extends MangaWithChapterCount>(mangaList: T[]) => {
  const mangaIds = mangaList.map((m) => m.id);
  const unreadAgg =
    mangaIds.length > 0
      ? await prisma.chapter.groupBy({
          by: ['manga_id'],
          where: { manga_id: { in: mangaIds }, is_read: false },
          _count: { id: true },
        })
      : [];

  const unreadMap = new Map(unreadAgg.map((row) => [row.manga_id, row._count.id]));

  return mangaList.map((mangaItem) => ({
    ...mangaItem,
    chapter_count: mangaItem._count.chapter,
    latest_chapter_date: mangaItem.chapter.length > 0 ? mangaItem.chapter[0].release_date : null,
    unread_count: unreadMap.get(mangaItem.id) ?? 0,
  }));
};

/** What a reader changed about a title, sent alongside the merged values so an edit form
 * can tell an edited field from the source's own value. `original` is the catalog value
 * underneath, which a backup export keeps in place of the edited one. */
export type MangaOverrideView = {
  title: string | null;
  author: string | null;
  description: string | null;
  status: string | null;
  has_cover: boolean;
  anilist_id: number | null;
  updated_at: Date;
  original: { title: string; author: string; description: string | null; status: string | null };
};

type OverlayTarget = {
  id: string;
  title: string;
  author: string;
  manga_detail?: { description?: string; status?: string } | null;
};

/** Lays one identity's override over a catalog row: set fields win, null ones fall through.
 * Library updates and details refreshes write the catalog only, so this is the one place an
 * edit becomes visible. */
const applyOverride = <T extends OverlayTarget>(row: T, override: manga_override | undefined) => {
  if (!override) return { ...row, override: null as MangaOverrideView | null };
  const detail = row.manga_detail;
  return {
    ...row,
    title: override.title ?? row.title,
    author: override.author ?? row.author,
    manga_detail: detail
      ? {
          ...detail,
          ...(override.description != null ? { description: override.description } : {}),
          ...(override.status != null ? { status: override.status } : {}),
        }
      : detail,
    override: {
      title: override.title,
      author: override.author,
      description: override.description,
      status: override.status,
      has_cover: override.cover_path != null,
      anilist_id: override.anilist_id,
      updated_at: override.updated_at,
      original: {
        title: row.title,
        author: row.author,
        description: detail?.description ?? null,
        status: detail?.status ?? null,
      },
    } as MangaOverrideView | null,
  };
};

const withOverrides = async <T extends OverlayTarget>(rows: T[], user_id: string | null) => {
  const overrides = await mangaOverrideRepository.mapForManga(
    rows.map((row) => row.id),
    user_id,
  );
  return rows.map((row) => applyOverride(row, overrides.get(row.id)));
};

const withOverride = async <T extends OverlayTarget>(row: T | null, user_id: string | null) => {
  if (!row) return null;
  return applyOverride(row, (await mangaOverrideRepository.find(row.id, user_id)) ?? undefined);
};

const pageOf = ({ limit, offset }: GetMangaOptions) => ({
  ...(limit !== undefined ? { take: limit } : {}),
  ...(offset !== undefined ? { skip: offset } : {}),
});

const getManga = async (options: GetMangaOptions) => {
  const manga = await prisma.manga.findMany({
    // Rows created purely to back a preview read or download aren't library entries.
    where: { in_library: true },
    // The id settles ties, so a row can't appear on two pages or neither.
    orderBy: [resolveOrderBy(options), { id: 'asc' }],
    ...pageOf(options),
    include: {
      _count: {
        select: { chapter: true },
      },
      chapter: {
        take: 1,
        select: { release_date: true },
        orderBy: { release_date: 'desc' },
      },
      manga_detail: {
        // artist and rating are included: the library listing feeds the detail header for
        // a title reached from Discover.
        select: { status: true, genres: true, description: true, artist: true, rating: true },
      },
      cache: { select: { sha256_url: true } },
    },
  });

  return withOverrides(await withListingCounts(manga), null);
};

/** Per-account equivalent of getManga: membership comes from user_library instead of
 * manga.in_library, and unread_count is computed from user_chapter_state instead of the
 * shared chapter.is_read column. Returns the same shape as withListingCounts. */
const getMangaForUser = async (
  user_id: string,
  options: GetMangaOptions & { categoryId?: string },
) => {
  const membershipFilter = { some: { user_id, deleted_at: null } };
  const where: Prisma.mangaWhereInput = {
    user_library: membershipFilter,
    ...(options.categoryId
      ? {
          user_manga_category: {
            some: { user_id, category_id: options.categoryId, deleted_at: null },
          },
        }
      : {}),
  };
  const orderBy = [resolveOrderBy(options), { id: 'asc' as const }];
  const [mangaPages, readCounts] = await Promise.all([
    (async () => {
      const pages = [];
      const wanted = options.limit ?? Infinity;
      for (let skip = options.offset ?? 0; pages.length < wanted;) {
        const take = Math.min(USER_LIBRARY_QUERY_BATCH_SIZE, wanted - pages.length);
        const page = await prisma.manga.findMany({
          where,
          orderBy,
          skip,
          take,
          include: {
            _count: { select: { chapter: true } },
            chapter: {
              take: 1,
              select: { release_date: true },
              orderBy: { release_date: 'desc' },
            },
            manga_detail: {
              select: {
                status: true,
                genres: true,
                description: true,
                artist: true,
                rating: true,
              },
            },
            cache: { select: { sha256_url: true } },
          },
        });
        pages.push(...page);
        if (page.length < take) break;
        skip += take;
      }
      return pages;
    })(),
    options.categoryId
      ? prisma.$queryRaw<Array<{ manga_id: string; read_count: number | bigint }>>(Prisma.sql`
          SELECT c.manga_id, COUNT(s.chapter_id) AS read_count
          FROM chapters AS c
          INNER JOIN user_library AS ul
            ON ul.manga_id = c.manga_id
            AND ul.user_id = ${user_id}
            AND ul.deleted_at IS NULL
          INNER JOIN user_manga_category AS umc
            ON umc.manga_id = c.manga_id
            AND umc.user_id = ${user_id}
            AND umc.category_id = ${options.categoryId}
            AND umc.deleted_at IS NULL
          INNER JOIN user_chapter_state AS s
            ON s.chapter_id = c.id
            AND s.user_id = ${user_id}
            AND s.is_read = 1
          GROUP BY c.manga_id
        `)
      : prisma.$queryRaw<Array<{ manga_id: string; read_count: number | bigint }>>(Prisma.sql`
          SELECT c.manga_id, COUNT(s.chapter_id) AS read_count
          FROM chapters AS c
          INNER JOIN user_library AS ul
            ON ul.manga_id = c.manga_id
            AND ul.user_id = ${user_id}
            AND ul.deleted_at IS NULL
          INNER JOIN user_chapter_state AS s
            ON s.chapter_id = c.id
            AND s.user_id = ${user_id}
            AND s.is_read = 1
          GROUP BY c.manga_id
        `),
  ]);

  const readCountByManga = new Map(readCounts.map((row) => [row.manga_id, Number(row.read_count)]));

  return withOverrides(
    mangaPages.map((mangaItem) => ({
      ...mangaItem,
      in_library: true,
      chapter_count: mangaItem._count.chapter,
      latest_chapter_date: mangaItem.chapter.length > 0 ? mangaItem.chapter[0].release_date : null,
      unread_count: Math.max(
        0,
        mangaItem._count.chapter - (readCountByManga.get(mangaItem.id) ?? 0),
      ),
    })),
    user_id,
  );
};

/** Per-account equivalent of getMangaByCategoryId: resolves manga ids via the private
 * user_manga_category join directly in SQLite so filtering and pagination stay native. */
const getMangaByCategoryIdForUser = async (
  user_id: string,
  category_id: string,
  options: GetMangaOptions,
) => {
  return getMangaForUser(user_id, { ...options, categoryId: category_id });
};

/** Per-account equivalent of getMangaDetailsById: overlays is_read/is_bookmark/
 * last_page_read from user_chapter_state onto the shared chapter catalog, defaulting a
 * chapter this account has never touched to unread/page 0. */
const getMangaDetailsByIdForUser = async (user_id: string, manga_id: string) => {
  const manga = await prisma.manga.findUnique({
    where: { id: manga_id },
    include: { manga_detail: true, chapter: true, cache: { select: { sha256_url: true } } },
  });
  if (!manga) {
    return null;
  }

  const membership = await prisma.user_library.findUnique({
    where: { user_id_manga_id: { user_id, manga_id } },
    select: { deleted_at: true },
  });

  const chapterIds = manga.chapter.map((c) => c.id);
  const states =
    chapterIds.length > 0
      ? await prisma.user_chapter_state.findMany({
          where: { user_id, chapter_id: { in: chapterIds } },
        })
      : [];
  const stateByChapter = new Map(states.map((s) => [s.chapter_id, s]));

  return withOverride(
    {
      ...manga,
      in_library: membership !== null && membership.deleted_at === null,
      chapter: manga.chapter.map((c) => {
        const state = stateByChapter.get(c.id);
        return {
          ...c,
          is_read: state?.is_read ?? false,
          is_bookmark: state?.is_bookmark ?? false,
          last_page_read: state?.last_page_read ?? 0,
          last_position_sec: state?.last_position_sec ?? 0,
        };
      }),
    },
    user_id,
  );
};

const getMangaDetailsById = async (manga_id: string) => {
  const manga = await prisma.manga.findUnique({
    where: {
      id: manga_id,
    },
    include: {
      manga_detail: true,
      chapter: true,
      cache: { select: { sha256_url: true } },
    },
  });
  return withOverride(manga, null);
};

/** When this title's stored details were last written, or null without a details row. */
const getDetailsUpdatedAt = async (manga_id: string) => {
  const row = await prisma.manga_detail.findUnique({
    where: { manga_id },
    select: { updated_at: true, description: true, manga: { select: { author: true } } },
  });
  return row
    ? {
        updatedAt: row.updated_at,
        incomplete: !row.description.trim() || row.manga.author === 'Unknown',
      }
    : null;
};

/** Rewrites a library title's descriptive fields from a fresh source read. Title, slug and
 * reading state are left alone: only what the source describes is replaced. */
const refreshDetails = async (
  manga_id: string,
  details: {
    author: string;
    artist: string;
    description: string;
    genres: string;
    status: string;
    thumbnail_url?: string;
  },
) => {
  await prisma.$transaction([
    prisma.manga.update({
      where: { id: manga_id },
      data: {
        author: details.author,
        ...(details.thumbnail_url ? { thumbnail_url: details.thumbnail_url } : {}),
      },
    }),
    prisma.manga_detail.upsert({
      where: { manga_id },
      update: {
        artist: details.artist,
        description: details.description,
        genres: details.genres,
        status: toMangaStatus(details.status),
      },
      create: {
        manga_id,
        artist: details.artist,
        description: details.description,
        genres: details.genres,
        status: toMangaStatus(details.status),
      },
    }),
  ]);
};

/** Which of these ids are real titles, for bulk writes that skip the unknown ones. */
const filterExistingIds = async (manga_ids: string[]) => {
  const found = new Set<string>();
  for (let start = 0; start < manga_ids.length; start += USER_LIBRARY_QUERY_BATCH_SIZE) {
    const rows = await prisma.manga.findMany({
      where: { id: { in: manga_ids.slice(start, start + USER_LIBRARY_QUERY_BATCH_SIZE) } },
      select: { id: true },
    });
    for (const row of rows) found.add(row.id);
  }
  return found;
};

/** Each existing title's media kind, for bulk category writes that skip unknown or mismatched titles. */
const getKindsByIds = async (manga_ids: string[]): Promise<Map<string, ContentKind>> => {
  const kinds = new Map<string, ContentKind>();
  for (let start = 0; start < manga_ids.length; start += USER_LIBRARY_QUERY_BATCH_SIZE) {
    const rows = await prisma.manga.findMany({
      where: { id: { in: manga_ids.slice(start, start + USER_LIBRARY_QUERY_BATCH_SIZE) } },
      select: { id: true, kind: true },
    });
    for (const row of rows) {
      kinds.set(row.id, isContentKind(row.kind) ? row.kind : 'manga');
    }
  }
  return kinds;
};

/** getMangaDetailsById for many titles in a few queries, for a backup. In input order;
 * a title that no longer exists is left out. */
const getMangaDetailsByIds = async (manga_ids: string[], user_id?: string) => {
  const rows = [];
  for (let start = 0; start < manga_ids.length; start += USER_LIBRARY_QUERY_BATCH_SIZE) {
    const ids = manga_ids.slice(start, start + USER_LIBRARY_QUERY_BATCH_SIZE);
    const batch = await prisma.manga.findMany({
      where: { id: { in: ids } },
      include: { manga_detail: true, chapter: true, cache: { select: { sha256_url: true } } },
    });
    if (!user_id) {
      rows.push(...(await withOverrides(batch, null)));
      continue;
    }
    const [memberships, states] = await Promise.all([
      prisma.user_library.findMany({
        where: { user_id, manga_id: { in: ids }, deleted_at: null },
        select: { manga_id: true },
      }),
      prisma.user_chapter_state.findMany({
        where: { user_id, chapter: { manga_id: { in: ids } } },
      }),
    ]);
    const members = new Set(memberships.map((row) => row.manga_id));
    const stateByChapter = new Map(states.map((state) => [state.chapter_id, state]));
    const overlaid = batch.map((manga) => ({
      ...manga,
      in_library: members.has(manga.id),
      chapter: manga.chapter.map((c) => {
        const state = stateByChapter.get(c.id);
        return {
          ...c,
          is_read: state?.is_read ?? false,
          is_bookmark: state?.is_bookmark ?? false,
          last_page_read: state?.last_page_read ?? 0,
          last_position_sec: state?.last_position_sec ?? 0,
        };
      }),
    }));
    rows.push(...(await withOverrides(overlaid, user_id)));
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  return manga_ids.flatMap((id) => byId.get(id) ?? []);
};

const getMangaById = async (manga_id: string) => {
  const byId = await prisma.manga.findFirst({ where: { id: manga_id } });
  if (byId) return byId;
  const matches = await prisma.manga.findMany({ where: { slug: manga_id }, take: 2 });
  if (matches.length > 1) throw new DuplicateResourceError('Manga slug needs a source');
  return matches[0] ?? null;
};

const getMangaIdBySlug = async (manga_slug: string, source?: string) => {
  if (source) {
    return await prisma.manga.findFirst({
      where: { source, slug: manga_slug },
      select: { id: true, kind: true },
    });
  }
  const first = await prisma.manga.findFirst({
    where: { slug: manga_slug },
    select: { id: true, kind: true },
  });
  if (!first) return null;
  const second = await prisma.manga.findFirst({
    where: { slug: manga_slug, id: { not: first.id } },
    select: { id: true },
  });
  if (second) throw new DuplicateResourceError('Manga slug needs a source');
  return first;
};

const getMangaBySlug = async (manga_slug: string, source: string) => {
  return await prisma.manga.findFirst({
    where: { source, slug: manga_slug },
  });
};

const addManga = async (
  manga_data: AddMangaPayload,
  user_id?: string,
  kind: ContentKind = 'manga',
) => {
  return await prisma.$transaction(async (prisma) => {
    /**
     * Scoped to the source on purpose — "already have this" only means anything within one
     * source.
     *
     * Two sources carrying the same series are a **cross-source duplicate**, which is a
     * decision for the reader, not this function: the Discover flow detects them
     * client-side and offers "show entry", "add to library anyway" and "migrate"
     * (lib/duplicate-detection.ts, discover/duplicate-manga-dialog.tsx). Matching across
     * sources here would answer 409 to "add to library anyway".
     *
     * Slugs are source-native IDs; the database and this lookup both scope them to a
     * source so two sources can use the same numeric or short string ID independently.
     */
    const existingManga = await prisma.manga.findFirst({
      where: {
        source: manga_data.source,
        OR: [{ title: manga_data.title }, { slug: manga_data.slug }],
      },
    });

    const wantsLibrary = manga_data.in_library !== false;

    const attachChapters = async (mangaId: string) => {
      if (!manga_data.chapters?.length) return;

      // Chapters are keyed by the source's id within this title — the stored row's
      // source and slug, which an existing row matched by title may not share with the
      // payload.
      const owner = await prisma.manga.findUniqueOrThrow({
        where: { id: mangaId },
        select: { source: true, slug: true },
      });
      const unique = new Map(manga_data.chapters.map((chapter) => [chapter.id, chapter]));
      const chapters = [...unique.values()].map((chapter) => {
        const parsedReleaseDate = chapter.release_date ? new Date(chapter.release_date) : null;
        return {
          source: owner.source,
          manga_slug: owner.slug,
          source_chapter_key: chapter.id,
          manga_id: mangaId,
          url: chapter.url || '',
          name: chapter.name || '',
          scanlator: chapter.scanlator || '',
          chapter_number: chapter.chapter_number,
          last_page_read: chapter.last_page_read || 0,
          release_date:
            parsedReleaseDate && !Number.isNaN(parsedReleaseDate.getTime())
              ? parsedReleaseDate
              : null,
          page_count: chapter.page_count || 0,
        };
      });
      // Placeholders a preview read, history or a download stood up before the title was
      // stored hold the same keys; they become this title's rows.
      const existingChapters = await prisma.chapter.findMany({
        where: {
          source: owner.source,
          manga_slug: owner.slug,
          source_chapter_key: { in: chapters.map((chapter) => chapter.source_chapter_key) },
        },
        select: {
          id: true,
          source_chapter_key: true,
          url: true,
          name: true,
          scanlator: true,
          chapter_number: true,
          page_count: true,
          release_date: true,
        },
      });
      const existingChapterIds = existingChapters.map((chapter) => chapter.id);

      if (existingChapterIds.length > 0) {
        await prisma.chapter.updateMany({
          where: { id: { in: existingChapterIds } },
          data: { manga_id: mangaId },
        });
        const existingByKey = new Map(
          existingChapters.map((chapter) => [chapter.source_chapter_key, chapter]),
        );
        for (const chapter of chapters) {
          const existing = existingByKey.get(chapter.source_chapter_key);
          if (!existing) continue;
          const data = {
            ...(existing.chapter_number === 0 && chapter.chapter_number > 0
              ? { chapter_number: chapter.chapter_number }
              : {}),
            ...(!existing.url && chapter.url ? { url: chapter.url } : {}),
            ...(!existing.name && chapter.name ? { name: chapter.name } : {}),
            ...(!existing.scanlator && chapter.scanlator ? { scanlator: chapter.scanlator } : {}),
            ...(!existing.release_date && chapter.release_date
              ? { release_date: chapter.release_date }
              : {}),
            ...((existing.page_count ?? 0) <= 0 && chapter.page_count > 0
              ? { page_count: chapter.page_count }
              : {}),
          };
          if (Object.keys(data).length === 0) continue;
          await prisma.chapter.update({
            where: { id: existing.id },
            data,
          });
        }
        await prisma.history.updateMany({
          where: { chapter_id: { in: existingChapterIds } },
          data: { manga_id: mangaId, sync_updated_at: new Date() },
        });
      }

      const existingKeys = new Set(existingChapters.map((chapter) => chapter.source_chapter_key));
      const newChapters = chapters.filter(
        (chapter) => !existingKeys.has(chapter.source_chapter_key),
      );
      if (newChapters.length > 0) {
        await prisma.chapter.createMany({ data: newChapters });
      }
    };

    if (existingManga) {
      // in_library:false means "make sure a row exists" (reading/downloading from a
      // source), not "add" — so it's idempotent and never demotes a title the user has
      // actually added.
      if (!wantsLibrary) {
        await attachChapters(existingManga.id);
        return existingManga;
      }
      // The shared flag does not describe any one account's library membership.
      if (user_id) {
        const membership = await prisma.user_library.findUnique({
          where: { user_id_manga_id: { user_id, manga_id: existingManga.id } },
          select: { deleted_at: true },
        });
        if (membership && !membership.deleted_at) {
          throw new DuplicateResourceError('Manga already exists in library');
        }
        await attachChapters(existingManga.id);
        return existingManga;
      }
      // A row may already exist only because the title was previewed/downloaded from a
      // source. Adding it to the library then isn't a duplicate — it's adopting that
      // shadow row, so flip the flag and hand it back instead of failing.
      if (!existingManga.in_library) {
        const promoted = await prisma.manga.update({
          where: { id: existingManga.id },
          data: { in_library: true },
        });
        await attachChapters(promoted.id);
        return promoted;
      }
      throw new DuplicateResourceError('Manga already exists in library');
    }

    const manga = await prisma.manga.create({
      data: {
        slug: manga_data.slug,
        title: manga_data.title,
        author: manga_data.author ?? 'Unknown',
        source: manga_data.source,
        thumbnail_url: manga_data.thumbnail_url,
        in_library: !user_id && wantsLibrary,
        kind,
      },
    });

    await prisma.manga_detail.create({
      data: {
        manga_id: manga.id,
        artist: manga_data.artist ?? 'Unknown',
        description: manga_data.description,
        genres: manga_data.genres,
        status: toMangaStatus(manga_data.status),
        rating: manga_data.rating || null,
      },
    });

    await attachChapters(manga.id);

    return manga;
  });
};

const deleteManga = async (manga_id: string) => {
  return await prisma.$transaction(async (prisma) => {
    const manga = await prisma.manga.findFirst({
      where: {
        OR: [{ id: manga_id }, { slug: manga_id }],
      },
      select: {
        id: true,
      },
    });

    // Without this guard, an unmatched manga_id would leave every `manga_id: manga?.id`
    // filter below as `manga_id: undefined` — which Prisma treats as "no filter" and
    // would delete/detach every manga's chapters, history, categories, and details.
    if (!manga) {
      return { count: 0 };
    }

    // Never hard-delete a shared catalog row if any signed-in account or download still
    // references it; instead remove it from the anonymous library and anonymous categories.
    const [userLib, userState, userOverride, userLink, trackerLink, dl] = await Promise.all([
      prisma.user_library.findFirst({
        where: { manga_id: manga.id, deleted_at: null },
        select: { manga_id: true },
      }),
      prisma.user_manga_state.findFirst({
        where: { manga_id: manga.id },
        select: { manga_id: true },
      }),
      prisma.manga_override.findFirst({
        where: { manga_id: manga.id, user_id: { not: null } },
        select: { id: true },
      }),
      prisma.manga_link.findFirst({
        where: { OR: [{ primary_id: manga.id }, { linked_id: manga.id }], user_id: { not: null } },
        select: { id: true },
      }),
      prisma.tracker_link.findFirst({ where: { manga_id: manga.id }, select: { id: true } }),
      prisma.download.findFirst({ where: { manga_id: manga.id }, select: { id: true } }),
    ]);

    await prisma.manga_category.deleteMany({
      where: {
        manga_id: manga.id,
      },
    });

    if (userLib || userState || userOverride || userLink || trackerLink || dl) {
      await prisma.manga.update({ where: { id: manga.id }, data: { in_library: false } });
      return { count: 1 };
    }

    const hasHistory = await prisma.history.findFirst({
      where: {
        manga_id: manga.id,
      },
    });

    if (hasHistory) {
      await prisma.chapter.updateMany({
        where: {
          manga_id: manga.id,
        },
        data: {
          manga_id: null,
        },
      });

      await prisma.history.updateMany({
        where: {
          manga_id: manga.id,
        },
        data: {
          manga_id: null,
          sync_updated_at: new Date(),
        },
      });
    } else {
      await prisma.chapter.deleteMany({
        where: {
          manga_id: manga.id,
        },
      });
    }

    await prisma.manga_detail.deleteMany({
      where: {
        manga_id: manga.id,
      },
    });

    const deletedManga = await prisma.manga.deleteMany({
      where: {
        id: manga.id,
      },
    });

    return deletedManga;
  });
};

/** Adds or removes a manga from the library without touching the row itself — its
 * chapters, downloads and read progress all survive being removed. */
const setInLibrary = async (manga_id: string, in_library: boolean) => {
  return await prisma.manga.update({
    where: { id: manga_id },
    data: { in_library },
  });
};

const addMangaToCategory = async (manga_id: string, category_id: string) => {
  return await prisma.manga_category.create({
    data: {
      manga_id: manga_id,
      category_id: category_id,
    },
  });
};

const getMangaByCategoryId = async (category_id: string, options: GetMangaOptions) => {
  const mangaCategories = await prisma.manga_category.findMany({
    where: {
      category_id: category_id,
    },
    select: {
      manga_id: true,
    },
  });

  const mangaIds = mangaCategories.map((mc: { manga_id: string }) => mc.manga_id);
  if (mangaIds.length === 0) return [];

  const manga = await prisma.manga.findMany({
    where: { id: { in: mangaIds }, in_library: true },
    orderBy: resolveOrderBy(options),
    ...(options.offset !== undefined ? { skip: options.offset } : {}),
    ...(options.limit !== undefined ? { take: options.limit } : {}),
    include: {
      manga_detail: true,
      _count: { select: { chapter: true } },
      chapter: {
        take: 1,
        select: { release_date: true },
        orderBy: { release_date: 'desc' },
      },
      cache: { select: { sha256_url: true } },
    },
  });

  return withOverrides(await withListingCounts(manga), null);
};

/** Used only by auth.service's "first account claims existing anonymous data" — every
 * manga currently in the shared anonymous library. */
const listLibraryMangaIds = async () => {
  const rows = await prisma.manga.findMany({ where: { in_library: true }, select: { id: true } });
  return rows.map((r) => r.id);
};

/**
 * Every manga anyone actually has in a library, for the update sweep.
 *
 * Deliberately not every `manga` row: a row can exist with `in_library = false` — a
 * shadow row created when a download or a bookmark needed a manga_id. Sweeping those
 * would scrape sources for titles nobody added.
 *
 * Membership lives in two places — the shared `in_library`
 * flag for anonymous use, and a `user_library` row per account — so this unions both
 * rather than picking one and silently missing the other's titles.
 */
const listLibraryBasic = async () => {
  return await prisma.manga.findMany({
    where: {
      OR: [{ in_library: true }, { user_library: { some: { deleted_at: null } } }],
    },
    select: { id: true, slug: true, title: true, source: true },
  });
};

/**
 * Each library title's chapter dates, for release estimates. Membership follows the same
 * rule as getManga / getMangaForUser: the shared `in_library` flag without an account,
 * the account's own user_library rows with one.
 */
const listLibraryChapterDates = async (user_id: string | null) => {
  return await prisma.manga.findMany({
    where: user_id
      ? { user_library: { some: { user_id, deleted_at: null } } }
      : { in_library: true },
    select: {
      id: true,
      // The estimate reads only the last few releases. The newest chapter numbers are
      // enough, with room for several groups releasing each one.
      chapter: {
        select: { chapter_number: true, release_date: true, created_at: true },
        orderBy: { chapter_number: 'desc' },
        take: 100,
      },
    },
  });
};

const mangaRepository = {
  listLibraryChapterDates,
  getDetailsUpdatedAt,
  refreshDetails,
  getManga,
  getMangaForUser,
  listLibraryMangaIds,
  getMangaById,
  filterExistingIds,
  getKindsByIds,
  getMangaIdBySlug,
  getMangaBySlug,
  listLibraryBasic,
  getMangaDetailsById,
  getMangaDetailsByIdForUser,
  getMangaDetailsByIds,
  addManga,
  deleteManga,
  setInLibrary,
  addMangaToCategory,
  getMangaByCategoryId,
  getMangaByCategoryIdForUser,
};

export default mangaRepository;
