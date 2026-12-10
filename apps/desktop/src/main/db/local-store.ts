import { getDb } from './connection';
import { cachedStatement } from './statement-cache';
import {
  adoptPulledChapterState,
  foldChapterState,
  foldChapterStateInto,
  overwriteChapterState,
  seedChapterState,
  setChapterPage,
  setChapterPosition,
  setChapterRead,
} from './chapter-state';
import { createId } from '@paralleldrive/cuid2';
import { getCachedSession, type CachedSession } from '../auth-cache';
import { SESSION_COOKIE_NAME } from '../../shared/config';
import { requireSecureAccountTransport } from '../secure-transport';

function nowIso(): string {
  return new Date().toISOString();
}

export type LocalContentKind = 'manga' | 'anime';

const isValidContentKind = (value: unknown): value is LocalContentKind =>
  value === 'manga' || value === 'anime';

const normalizeContentKind = (value: unknown): LocalContentKind =>
  value === 'anime' ? 'anime' : 'manga';

export interface LocalCategory {
  id: string;
  name: string;
  kind: LocalContentKind;
  updated_at: string;
}

export interface LocalMangaInput {
  id: string;
  slug: string;
  title: string;
  author?: string | null;
  source?: string | null;
  thumbnail_url?: string | null;
  artist?: string | null;
  description?: string | null;
  genres?: string | null;
  status?: string | null;
  kind?: string | null;
}

/** Chapter identity scoped by source and manga slug rather than local row id. */
export interface LocalChapterRef {
  source: string;
  manga_slug: string;
  source_chapter_key: string;
}

export interface LocalChapterInput extends LocalChapterRef {
  id: string;
  manga_id: string;
  url?: string | null;
  name?: string | null;
  scanlator?: string | null;
  chapter_number: number;
  release_date?: string | null;
  page_count?: number | null;
  is_read?: boolean;
  is_bookmark?: boolean;
  last_page_read?: number;
}

export interface LocalHistoryInput {
  id?: string;
  source: string;
  manga_id?: string | null;
  manga_slug: string;
  source_manga_id?: string | null;
  title?: string | null;
  thumbnail_url?: string | null;
  source_chapter_key?: string | null;
  pages_read?: number;
  time_read?: number;
}

type LibraryMembership = 'add' | 'ifMissing';

// Sentinel timestamp older than any sync cursor so server-pulled rows aren't re-pushed.
const FROM_SERVER = '1970-01-01T00:00:00.000Z';

function upsertManga(input: LocalMangaInput, membership: LibraryMembership = 'ifMissing'): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO manga (id, slug, title, author, source, thumbnail_url, artist, description, genres, status, kind, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       slug=excluded.slug, title=excluded.title, author=excluded.author, source=excluded.source,
       thumbnail_url=excluded.thumbnail_url, artist=excluded.artist, description=excluded.description,
       genres=excluded.genres, status=excluded.status, kind=excluded.kind, updated_at=excluded.updated_at`,
  ).run(
    input.id,
    input.slug,
    input.title,
    input.author ?? null,
    input.source ?? null,
    input.thumbnail_url ?? null,
    input.artist ?? null,
    input.description ?? null,
    input.genres ?? null,
    input.status ?? null,
    input.kind === 'anime' ? 'anime' : 'manga',
    nowIso(),
  );

  if (membership === 'add') {
    db.prepare(
      `INSERT INTO manga_state (manga_id, in_library, updated_at) VALUES (?, 1, ?)
       ON CONFLICT(manga_id) DO UPDATE SET in_library = 1,
         updated_at = CASE WHEN manga_state.in_library = 1 THEN manga_state.updated_at ELSE excluded.updated_at END`,
    ).run(input.id, nowIso());
    return;
  }
  db.prepare(
    `INSERT INTO manga_state (manga_id, in_library, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(manga_id) DO NOTHING`,
  ).run(input.id, FROM_SERVER);
}

function upsertChapter(input: LocalChapterInput): void {
  const db = getDb();
  const stub = cachedStatement(
    db,
    `SELECT id FROM chapter WHERE source = ? AND manga_slug = ? AND source_chapter_key = ? AND id <> ?`,
  ).get(input.source, input.manga_slug, input.source_chapter_key, input.id) as
    { id: string } | undefined;
  if (stub) {
    // Frees the key before inserting the server row; the stub is folded and deleted below.
    db.prepare(
      `UPDATE chapter SET source_chapter_key = source_chapter_key || char(0) || id WHERE id = ?`,
    ).run(stub.id);
  }

  cachedStatement(
    db,
    `INSERT INTO chapter (id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator, chapter_number, release_date, page_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       source=excluded.source, manga_slug=excluded.manga_slug,
       source_chapter_key=excluded.source_chapter_key,
       manga_id=excluded.manga_id, url=excluded.url, name=excluded.name, scanlator=excluded.scanlator,
       chapter_number=excluded.chapter_number, release_date=excluded.release_date,
       page_count=excluded.page_count, updated_at=excluded.updated_at`,
  ).run(
    input.id,
    input.source,
    input.manga_slug,
    input.source_chapter_key,
    input.manga_id,
    input.url ?? null,
    input.name ?? null,
    input.scanlator ?? null,
    input.chapter_number,
    input.release_date ?? null,
    input.page_count ?? null,
    nowIso(),
  );

  seedChapterState(db, input.id, input, FROM_SERVER);

  if (stub) mergeChapterInto(stub.id, input.id);
}

function mergeChapterInto(fromId: string, intoId: string): void {
  const db = getDb();
  foldChapterStateInto(db, fromId, intoId, nowIso());
  const kept = db
    .prepare(`SELECT id FROM history WHERE chapter_id = ? AND deleted_at IS NULL LIMIT 1`)
    .get(intoId) as { id: string } | undefined;
  if (kept) {
    const folded = db
      .prepare(`SELECT * FROM history WHERE chapter_id = ? AND deleted_at IS NULL`)
      .all(fromId) as Array<{
      id: string;
      read_at: string;
      last_read: string;
      pages_read: number;
      time_read: number;
    }>;
    const now = nowIso();
    for (const row of folded) {
      db.prepare(
        `UPDATE history SET
           read_at = MIN(read_at, ?), last_read = MAX(last_read, ?),
           pages_read = MAX(pages_read, ?), time_read = time_read + ?
         WHERE id = ?`,
      ).run(row.read_at, row.last_read, row.pages_read, row.time_read, kept.id);
      db.prepare(`UPDATE history SET deleted_at = ?, last_read = ? WHERE id = ?`).run(
        now,
        now,
        row.id,
      );
    }
  }
  db.prepare(`UPDATE history SET chapter_id = ? WHERE chapter_id = ?`).run(intoId, fromId);
  db.prepare(`DELETE FROM chapter WHERE id = ?`).run(fromId);
}

export interface LocalMangaListItem {
  id: string;
  slug: string;
  title: string;
  author: string;
  source: string;
  thumbnail_url: string;
  kind: 'manga' | 'anime';
  in_library: boolean;
  chapter_count: number;
  unread_count: number;
  latest_chapter_date: string | null;
  manga_detail: {
    status: string;
    genres: string;
    description: string;
    artist: string | null;
    rating: number | null;
  };
  created_at: string;
  updated_at: string;
}

function listLibrary(): LocalMangaListItem[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT m.id, m.slug, m.title, m.author, m.source, m.thumbnail_url, m.updated_at, m.kind,
              m.artist, m.description, m.genres, m.status,
              COUNT(c.id) AS chapter_count,
              -- Guard against LEFT JOIN placeholder rows on chapterless manga.
              SUM(CASE WHEN c.id IS NOT NULL AND (cs.is_read = 0 OR cs.is_read IS NULL) THEN 1 ELSE 0 END) AS unread_count
       FROM manga m
       JOIN manga_state ms ON ms.manga_id = m.id AND ms.in_library = 1
       LEFT JOIN chapter c ON c.manga_id = m.id
       LEFT JOIN chapter_state cs ON cs.chapter_id = c.id
       GROUP BY m.id
       ORDER BY m.title ASC`,
    )
    .all();

  return rows.map((r) => ({
    id: r.id as string,
    slug: r.slug as string,
    title: r.title as string,
    author: (r.author as string | null) ?? '',
    source: (r.source as string | null) ?? '',
    thumbnail_url: (r.thumbnail_url as string | null) ?? '',
    kind: r.kind === 'anime' ? 'anime' : 'manga',
    in_library: true,
    chapter_count: r.chapter_count as number,
    unread_count: (r.unread_count as number) ?? 0,
    latest_chapter_date: null,
    manga_detail: {
      status: (r.status as string | null) ?? 'UNKNOWN',
      genres: (r.genres as string | null) ?? '',
      description: (r.description as string | null) ?? '',
      artist: r.artist as string | null,
      rating: null,
    },
    created_at: r.updated_at as string,
    updated_at: r.updated_at as string,
  }));
}

export interface LocalMangaChapter {
  id: string;
  source: string;
  manga_slug: string;
  source_chapter_key: string;
  manga_id: string;
  url: string;
  name: string | null;
  scanlator: string | null;
  is_read: boolean;
  is_bookmark: boolean;
  chapter_number: number;
  last_page_read: number;
  last_position_sec: number;
  duration_sec: number | null;
  page_count: number | null;
  fetched_at: string | null;
  release_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface LocalMangaDetails extends Omit<LocalMangaListItem, 'manga_detail'> {
  artist: string | null;
  description: string;
  genres: string;
  status: string;
  rating: number | null;
  chapters: LocalMangaChapter[];
}

function getMangaDetails(mangaId: string): LocalMangaDetails | null {
  const db = getDb();
  const manga = db.prepare(`SELECT * FROM manga WHERE id = ?`).get(mangaId);
  if (!manga) {
    return null;
  }

  const chapters = db
    .prepare(
      `SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.url, c.name,
              c.scanlator, c.chapter_number, c.release_date, c.page_count, c.updated_at,
              c.duration_sec, cs.is_read, cs.is_bookmark, cs.last_page_read, cs.last_position_sec
       FROM chapter c
       LEFT JOIN chapter_state cs ON cs.chapter_id = c.id
       WHERE c.manga_id = ?
       ORDER BY c.chapter_number ASC`,
    )
    .all(mangaId);

  const state = db.prepare(`SELECT in_library FROM manga_state WHERE manga_id = ?`).get(mangaId) as
    { in_library: number } | undefined;

  return {
    id: manga.id as string,
    slug: manga.slug as string,
    title: manga.title as string,
    author: (manga.author as string | null) ?? '',
    source: (manga.source as string | null) ?? '',
    thumbnail_url: (manga.thumbnail_url as string | null) ?? '',
    kind: manga.kind === 'anime' ? 'anime' : 'manga',
    artist: manga.artist as string | null,
    description: (manga.description as string | null) ?? '',
    genres: (manga.genres as string | null) ?? '',
    status: (manga.status as string | null) ?? 'UNKNOWN',
    rating: null,
    in_library: state ? state.in_library === 1 : false,
    chapter_count: chapters.length,
    unread_count: chapters.filter((c) => !c.is_read).length,
    latest_chapter_date: null,
    created_at: manga.updated_at as string,
    updated_at: manga.updated_at as string,
    chapters: chapters.map((c) => ({
      id: c.id as string,
      source: c.source as string,
      manga_slug: c.manga_slug as string,
      source_chapter_key: c.source_chapter_key as string,
      manga_id: c.manga_id as string,
      url: (c.url as string | null) ?? '',
      name: c.name as string | null,
      scanlator: c.scanlator as string | null,
      chapter_number: c.chapter_number as number,
      release_date: c.release_date as string | null,
      page_count: c.page_count as number | null,
      is_read: Boolean(c.is_read),
      is_bookmark: Boolean(c.is_bookmark),
      last_page_read: (c.last_page_read as number) ?? 0,
      last_position_sec: (c.last_position_sec as number | null) ?? 0,
      duration_sec: c.duration_sec as number | null,
      fetched_at: null,
      created_at: c.updated_at as string,
      updated_at: c.updated_at as string,
    })),
  };
}

export interface LocalChapterStub extends LocalChapterRef {
  chapter_number?: number;
  name?: string | null;
  url?: string | null;
  page_count?: number | null;
  manga_id?: string | null;
}

function ensureChapterRow(stub: LocalChapterStub): string {
  const db = getDb();
  const mangaId =
    (stub.manga_id && db.prepare(`SELECT 1 FROM manga WHERE id = ?`).get(stub.manga_id)
      ? stub.manga_id
      : null) ??
    (
      db
        .prepare(`SELECT id FROM manga WHERE source = ? AND slug = ?`)
        .get(stub.source, stub.manga_slug) as { id: string } | undefined
    )?.id ??
    null;
  const existing = db
    .prepare(
      `SELECT id FROM chapter WHERE source = ? AND manga_slug = ? AND source_chapter_key = ?`,
    )
    .get(stub.source, stub.manga_slug, stub.source_chapter_key) as { id: string } | undefined;
  if (existing) {
    if (stub.chapter_number !== undefined && Number.isFinite(stub.chapter_number)) {
      db.prepare(
        `UPDATE chapter SET chapter_number = ? WHERE id = ? AND chapter_number = 0 AND ? <> 0`,
      ).run(stub.chapter_number, existing.id, stub.chapter_number);
    }
    if (stub.page_count !== undefined && stub.page_count !== null && stub.page_count > 0) {
      db.prepare(
        `UPDATE chapter SET page_count = ? WHERE id = ? AND COALESCE(page_count, 0) = 0`,
      ).run(stub.page_count, existing.id);
    }
    if (mangaId) {
      db.prepare(`UPDATE chapter SET manga_id = ? WHERE id = ? AND manga_id IS NULL`).run(
        mangaId,
        existing.id,
      );
    }
    return existing.id;
  }
  const id = createId();
  db.prepare(
    `INSERT INTO chapter (id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator, chapter_number, release_date, page_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
  ).run(
    id,
    stub.source,
    stub.manga_slug,
    stub.source_chapter_key,
    mangaId,
    stub.url ?? null,
    stub.name ?? null,
    stub.chapter_number ?? 0,
    stub.page_count ?? null,
    nowIso(),
  );
  return id;
}

function markChapterRead(stub: LocalChapterStub, isRead: boolean): void {
  const chapterId = ensureChapterRow(stub);
  setChapterRead(getDb(), chapterId, isRead, nowIso());
}

function updateChapterProgress(stub: LocalChapterStub, lastPageRead: number): void {
  const chapterId = ensureChapterRow(stub);
  setChapterPage(getDb(), chapterId, lastPageRead, nowIso());
}

function updateEpisodePosition(
  stub: LocalChapterStub,
  positionSec: number,
  durationSec: number | undefined,
  watched: boolean,
): void {
  const db = getDb();
  const chapterId = ensureChapterRow(stub);
  if (durationSec) {
    db.prepare(`UPDATE chapter SET duration_sec = ? WHERE id = ?`).run(durationSec, chapterId);
  }
  setChapterPosition(db, chapterId, positionSec);
  if (watched) setChapterRead(db, chapterId, true, nowIso());
}

export interface LocalHistoryEntry {
  id: string;
  source: string;
  manga_id?: string;
  in_library?: boolean;
  manga_slug: string;
  source_manga_id?: string;
  kind: LocalContentKind;
  title?: string;
  thumbnail_url?: string;
  chapter_id?: string;
  source_chapter_key?: string;
  read_at: string;
  last_read: string;
  pages_read: number;
  time_read: number;
  chapter_number?: number;
  name?: string;
  is_read?: boolean;
  last_page_read: number;
  last_position_sec: number;
  duration_sec: number | null;
  page_count: number;
}

const HISTORY_SELECT = `SELECT h.*, c.source_chapter_key, c.chapter_number, c.name, c.page_count,
              c.duration_sec,
              COALESCE(m.kind, mf.kind) AS manga_kind,
              CASE WHEN h.title IS NULL OR h.title = '' OR h.title = h.manga_id
                         OR h.title = h.manga_slug THEN COALESCE(m.title, mf.title, h.title)
                   ELSE h.title END AS display_title,
              COALESCE(NULLIF(h.thumbnail_url, ''), m.thumbnail_url, mf.thumbnail_url) AS display_thumbnail_url,
              COALESCE(ms.in_library, 0) AS in_library,
              COALESCE(cs.is_read, 0) AS is_read,
              COALESCE(cs.last_page_read, 0) AS last_page_read,
              COALESCE(cs.last_position_sec, 0) AS last_position_sec
       FROM history h
       LEFT JOIN manga m ON m.id = h.manga_id
       LEFT JOIN manga mf ON h.manga_id IS NULL AND mf.source = h.source AND mf.slug = h.manga_slug
       LEFT JOIN manga_state ms ON ms.manga_id = h.manga_id
       LEFT JOIN chapter c ON c.id = h.chapter_id
       LEFT JOIN chapter_state cs ON cs.chapter_id = h.chapter_id`;

function toHistoryEntry(row: Record<string, unknown>): LocalHistoryEntry {
  const optional = <T>(value: unknown): T | undefined => (value ?? undefined) as T | undefined;
  const source = row.source as string;
  const kind: LocalContentKind = isValidContentKind(row.manga_kind)
    ? row.manga_kind
    : source.startsWith('aniyomi-')
      ? 'anime'
      : 'manga';

  return {
    id: row.id as string,
    source,
    manga_id: optional<string>(row.manga_id),
    in_library: Boolean(row.in_library),
    manga_slug: row.manga_slug as string,
    source_manga_id: optional<string>(row.source_manga_id),
    kind,
    title: optional<string>(row.display_title),
    thumbnail_url: optional<string>(row.display_thumbnail_url),
    chapter_id: optional<string>(row.chapter_id),
    source_chapter_key: optional<string>(row.source_chapter_key),
    read_at: row.read_at as string,
    last_read: row.last_read as string,
    pages_read: (row.pages_read as number | null) ?? 0,
    time_read: (row.time_read as number | null) ?? 0,
    chapter_number: optional<number>(row.chapter_number),
    name: optional<string>(row.name),
    is_read: Boolean(row.is_read),
    last_page_read: (row.last_page_read as number | null) ?? 0,
    last_position_sec: (row.last_position_sec as number | null) ?? 0,
    duration_sec: (row.duration_sec as number | null) ?? null,
    page_count: (row.page_count as number | null) ?? 0,
  };
}

function listHistory(): LocalHistoryEntry[] {
  const db = getDb();
  const rows = db
    .prepare(`${HISTORY_SELECT} WHERE h.deleted_at IS NULL ORDER BY h.last_read DESC`)
    .all();

  return rows.map((r) => toHistoryEntry(r as Record<string, unknown>));
}

function deleteHistory(id: string): void {
  const deletedAt = nowIso();
  getDb()
    .prepare(`UPDATE history SET deleted_at = ?, last_read = ? WHERE id = ? AND deleted_at IS NULL`)
    .run(deletedAt, deletedAt, id);
}

function addHistory(input: LocalHistoryInput): LocalHistoryEntry {
  const db = getDb();
  const now = nowIso();

  const chapterId = input.source_chapter_key
    ? ensureChapterRow({
        source: input.source,
        manga_slug: input.manga_slug,
        source_chapter_key: input.source_chapter_key,
        manga_id: input.manga_id,
      })
    : null;
  // Include tombstones so re-reading clears deleted_at instead of inserting a duplicate.
  const existing = chapterId
    ? db
        .prepare(`SELECT id FROM history WHERE source = ? AND chapter_id = ? AND manga_slug = ?`)
        .get(input.source, chapterId, input.manga_slug)
    : null;

  if (existing) {
    db.prepare(
      `UPDATE history
          SET pages_read = ?,
              time_read = time_read + ?,
              last_read = ?,
              deleted_at = NULL,
              manga_id = COALESCE(?, manga_id),
              title = COALESCE(?, title),
              source_manga_id = COALESCE(?, source_manga_id),
              thumbnail_url = COALESCE(?, thumbnail_url)
        WHERE id = ?`,
    ).run(
      input.pages_read ?? 0,
      input.time_read ?? 0,
      now,
      input.manga_id ?? null,
      input.title ?? null,
      input.source_manga_id ?? null,
      input.thumbnail_url ?? null,
      existing.id,
    );
    return toHistoryEntry(
      db.prepare(`${HISTORY_SELECT} WHERE h.id = ?`).get(existing.id) as Record<string, unknown>,
    );
  }

  const id = input.id ?? createId();
  db.prepare(
    `INSERT INTO history (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.source,
    input.manga_id ?? null,
    input.manga_slug,
    input.source_manga_id ?? null,
    input.title ?? null,
    input.thumbnail_url ?? null,
    chapterId,
    now,
    now,
    input.pages_read || 1,
    input.time_read ?? 0,
  );

  return toHistoryEntry(
    db.prepare(`${HISTORY_SELECT} WHERE h.id = ?`).get(id) as Record<string, unknown>,
  );
}

const SEED_REQUEST_TIMEOUT_MS = 15_000;

function fetchWithTimeout(url: string, session: CachedSession | null): Promise<Response> {
  return fetch(url, {
    signal: AbortSignal.timeout(SEED_REQUEST_TIMEOUT_MS),
    headers: session ? { Cookie: `${SESSION_COOKIE_NAME}=${session.session_id}` } : undefined,
    redirect: session ? 'error' : 'follow',
  });
}

function assertSeedAccount(session: CachedSession | null): void {
  if ((getCachedSession()?.user_id ?? null) !== (session?.user_id ?? null)) {
    throw new Error('Account changed during local seed; retry for the current account');
  }
}

interface ServerMangaDetails {
  id: string;
  slug: string;
  title: string;
  author: string;
  source: string;
  thumbnail_url: string;
  artist: string | null;
  description: string;
  genres: string;
  status: string;
  chapters: Array<{
    id: string;
    source: string;
    manga_slug: string;
    source_chapter_key: string;
    url: string;
    name: string | null;
    scanlator: string | null;
    chapter_number: number;
    release_date: string | null;
    page_count: number | null;
    is_read: boolean;
    is_bookmark: boolean;
    last_page_read: number;
  }>;
}

function dropUnlistedChapters(mangaId: string, listedIds: Set<string>): void {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT c.id FROM chapter c LEFT JOIN chapter_state cs ON cs.chapter_id = c.id
       WHERE c.manga_id = ?
         AND COALESCE(cs.is_read, 0) = 0 AND COALESCE(cs.is_bookmark, 0) = 0
         AND COALESCE(cs.last_page_read, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM history h WHERE h.chapter_id = c.id)`,
    )
    .all(mangaId) as { id: string }[];
  for (const row of rows) {
    if (!listedIds.has(row.id)) cachedStatement(db, `DELETE FROM chapter WHERE id = ?`).run(row.id);
  }
}

async function syncMangaFromServer(
  apiBaseUrl: string,
  mangaId: string,
  session: CachedSession | null = getCachedSession(),
  membership: LibraryMembership = 'ifMissing',
): Promise<boolean> {
  if (session) requireSecureAccountTransport(apiBaseUrl);
  const detailsRes = await fetchWithTimeout(
    `${apiBaseUrl}/manga/details/${encodeURIComponent(mangaId)}`,
    session,
  );
  assertSeedAccount(session);
  if (!detailsRes.ok) {
    return false;
  }
  const { data: details } = (await detailsRes.json()) as { data: ServerMangaDetails };
  if (!details || typeof details.id !== 'string') return false;

  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    upsertManga(details, membership);
    for (const chapter of details.chapters ?? []) {
      upsertChapter({
        ...chapter,
        source: details.source,
        manga_slug: details.slug,
        manga_id: details.id,
      });
    }
    if (details.chapters?.length) {
      dropUnlistedChapters(details.id, new Set(details.chapters.map((chapter) => chapter.id)));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  getDb()
    .prepare(
      `UPDATE history SET manga_id = ? WHERE manga_id IS NULL AND source = ? AND manga_slug = ?`,
    )
    .run(details.id, details.source, details.slug);
  return true;
}

const SEED_LIST_PAGE = 200;

interface SeedListItem {
  id?: string;
  updated_at?: unknown;
  chapter_count?: unknown;
  latest_chapter_date?: unknown;
}

/** A title's listing as the server gave it; when it changes, the title is copied again.
 * Null when the listing lacks the fields (an older server): then it is always copied. */
function seedVersionOf(item: SeedListItem): string | null {
  if (typeof item.updated_at !== 'string' || typeof item.chapter_count !== 'number') return null;
  const latest = typeof item.latest_chapter_date === 'string' ? item.latest_chapter_date : '';
  return `${item.updated_at}|${item.chapter_count}|${latest}`;
}

async function seedFromServer(
  apiBaseUrl: string,
): Promise<{ mangaCount: number; historyCount: number }> {
  const session = getCachedSession();
  if (session) requireSecureAccountTransport(apiBaseUrl);
  // Paged: one unpaged request fails on the server for a library of a few thousand titles.
  const listed: SeedListItem[] = [];
  for (;;) {
    const mangaRes = await fetchWithTimeout(
      `${apiBaseUrl}/manga?limit=${SEED_LIST_PAGE}&offset=${listed.length}`,
      session,
    );
    assertSeedAccount(session);
    if (!mangaRes.ok) {
      throw new Error(`Seed failed: GET /manga returned ${mangaRes.status}`);
    }
    const page = ((await mangaRes.json()) as { data?: SeedListItem[] }).data ?? [];
    listed.push(...page);
    if (page.length < SEED_LIST_PAGE) break;
  }

  // Every launch used to fetch every title's details and rewrite all its chapters, in the
  // main process: about 40s and frequent window stalls for a library of 2,700. A title
  // whose listing hasn't changed since it was last copied here is skipped.
  const db = getDb();
  const copied = new Map(
    (
      db.prepare('SELECT id, server_version FROM manga').all() as Array<{
        id: string;
        server_version: string | null;
      }>
    ).map((row) => [row.id, row.server_version]),
  );
  const markCopied = db.prepare('UPDATE manga SET server_version = ? WHERE id = ?');

  let mangaCount = 0;

  for (const item of listed) {
    if (typeof item?.id !== 'string' || item.id.length === 0) continue;
    const version = seedVersionOf(item);
    if (version !== null && copied.get(item.id) === version) {
      mangaCount++;
      continue;
    }
    try {
      if (await syncMangaFromServer(apiBaseUrl, item.id, session)) {
        mangaCount++;
        if (version !== null) markCopied.run(version, item.id);
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint')) throw error;
      console.warn('[seed] Skipped a title that clashes with a local row');
    }
  }

  const historyRes = await fetchWithTimeout(`${apiBaseUrl}/history`, session);
  assertSeedAccount(session);
  let historyCount = 0;
  if (historyRes.ok) {
    const { data: historyRows } = (await historyRes.json()) as {
      data?: Array<{
        id?: string;
        source: string;
        manga_id: string | null;
        manga_slug: string;
        source_manga_id?: string | null;
        title: string | null;
        thumbnail_url: string | null;
        source_chapter_key?: string | null;
        read_at?: string;
        last_read?: string;
        pages_read: number;
        time_read: number;
      }>;
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of historyRows ?? []) {
        if (!row?.id || typeof row.source !== 'string' || typeof row.manga_slug !== 'string') {
          continue;
        }
        const chapterId = row.source_chapter_key
          ? ensureChapterRow({
              source: row.source,
              manga_slug: row.manga_slug,
              source_chapter_key: row.source_chapter_key,
              manga_id: row.manga_id,
            })
          : null;
        const lastRead = row.last_read ?? FROM_SERVER;
        db.prepare(
          `INSERT OR IGNORE INTO history (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.source,
          // node:sqlite rejects undefined bindings; coerce absent optional keys to null.
          row.manga_id ?? null,
          row.manga_slug,
          row.source_manga_id ?? null,
          row.title ?? null,
          row.thumbnail_url ?? null,
          chapterId,
          row.read_at ?? lastRead,
          lastRead,
          row.pages_read ?? 0,
          row.time_read ?? 0,
        );
        historyCount++;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  db.prepare(
    `INSERT INTO sync_meta (domain, last_pulled_at) VALUES ('seed', ?)
     ON CONFLICT(domain) DO UPDATE SET last_pulled_at = excluded.last_pulled_at`,
  ).run(nowIso());

  return { mangaCount, historyCount };
}

interface UnsentLocalChanges {
  chapterStates: Array<{
    source: string;
    manga_slug: string;
    source_chapter_key: string;
    manga_id: string | null;
    is_read: number;
    is_bookmark: number;
    last_page_read: number;
  }>;
  mangaStates: Array<{
    manga_id: string;
    in_library: number;
    is_bookmarked: number;
    shelf_status: string | null;
    notification_read: number;
  }>;
  history: Array<{
    id: string;
    source: string;
    manga_id: string | null;
    manga_slug: string;
    source_manga_id: string | null;
    title: string | null;
    thumbnail_url: string | null;
    source_chapter_key: string | null;
    read_at: string;
    last_read: string;
    pages_read: number;
    time_read: number;
  }>;
}

function collectUnsentLocalChanges(since: string): UnsentLocalChanges {
  const db = getDb();
  return {
    chapterStates: db
      .prepare(
        `SELECT c.source, c.manga_slug, c.source_chapter_key, c.manga_id,
                cs.is_read, cs.is_bookmark, cs.last_page_read
         FROM chapter_state cs JOIN chapter c ON c.id = cs.chapter_id
         WHERE cs.updated_at > ? AND c.source <> '' AND c.manga_slug <> ''`,
      )
      .all(since) as unknown as UnsentLocalChanges['chapterStates'],
    mangaStates: db
      .prepare(
        `SELECT manga_id, in_library, is_bookmarked, shelf_status, notification_read
         FROM manga_state WHERE updated_at > ?`,
      )
      .all(since) as unknown as UnsentLocalChanges['mangaStates'],
    history: db
      .prepare(
        `SELECT h.id, h.source, h.manga_id, h.manga_slug, h.source_manga_id, h.title,
                h.thumbnail_url, c.source_chapter_key, h.read_at, h.last_read, h.pages_read,
                h.time_read
         FROM history h LEFT JOIN chapter c ON c.id = h.chapter_id
         WHERE h.last_read > ? AND h.deleted_at IS NULL`,
      )
      .all(since) as unknown as UnsentLocalChanges['history'],
  };
}

function reapplyUnsentLocalChanges(changes: UnsentLocalChanges, at: string): void {
  const db = getDb();
  for (const state of changes.chapterStates) {
    const chapterId = ensureChapterRow({
      source: state.source,
      manga_slug: state.manga_slug,
      source_chapter_key: state.source_chapter_key,
      manga_id: state.manga_id,
      name: '',
      chapter_number: 0,
      page_count: null,
    });
    overwriteChapterState(db, chapterId, state, at);
  }
  for (const state of changes.mangaStates) {
    if (!db.prepare(`SELECT 1 FROM manga WHERE id = ?`).get(state.manga_id)) continue;
    db.prepare(
      `INSERT INTO manga_state (manga_id, in_library, is_bookmarked, shelf_status, notification_read, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(manga_id) DO UPDATE SET
         in_library = excluded.in_library, is_bookmarked = excluded.is_bookmarked,
         shelf_status = excluded.shelf_status, notification_read = excluded.notification_read,
         updated_at = excluded.updated_at`,
    ).run(
      state.manga_id,
      state.in_library,
      state.is_bookmarked,
      state.shelf_status,
      state.notification_read,
      at,
    );
  }
  for (const row of changes.history) {
    const chapterId = row.source_chapter_key
      ? ensureChapterRow({
          source: row.source,
          manga_slug: row.manga_slug,
          source_chapter_key: row.source_chapter_key,
          manga_id: row.manga_id,
          name: '',
          chapter_number: 0,
          page_count: null,
        })
      : null;
    const lastRead = row.last_read > at ? row.last_read : at;
    db.prepare(
      `INSERT INTO history (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last_read = excluded.last_read,
         pages_read = MAX(history.pages_read, excluded.pages_read),
         time_read = MAX(history.time_read, excluded.time_read), deleted_at = NULL`,
    ).run(
      row.id,
      row.source,
      row.manga_id,
      row.manga_slug,
      row.source_manga_id,
      row.title,
      row.thumbnail_url,
      chapterId,
      row.read_at,
      lastRead,
      row.pages_read,
      row.time_read,
    );
  }
}

async function reconcileRestoreFromServer(
  apiBaseUrl: string,
  mode: 'merge' | 'replace' = 'replace',
  keepChangesSince?: string,
): Promise<void> {
  const session = getCachedSession();
  if (session) requireSecureAccountTransport(apiBaseUrl);
  const read = async <T>(path: string): Promise<T> => {
    const response = await fetchWithTimeout(`${apiBaseUrl}${path}`, session);
    assertSeedAccount(session);
    if (!response.ok)
      throw new Error(`Restore reconciliation failed: ${path} returned ${response.status}`);
    const envelope = (await response.json()) as { success?: boolean; data?: T };
    if (!envelope.success || envelope.data === undefined)
      throw new Error('Restore reconciliation received invalid server data');
    return envelope.data;
  };
  const [mangaList, states, historyRows, syncState] = await Promise.all([
    read<Array<{ id: string }>>('/manga'),
    read<
      Array<{
        manga_id: string;
        is_bookmarked: boolean;
        shelf_status: string | null;
        notification_read: boolean;
      }>
    >('/library'),
    read<
      Array<{
        id: string;
        source: string;
        manga_id?: string;
        manga_slug: string;
        source_manga_id?: string;
        title?: string;
        thumbnail_url?: string;
        source_chapter_key?: string;
        read_at: string;
        last_read: string;
        pages_read: number;
        time_read: number;
        chapter_number?: number;
        name?: string;
        is_read?: boolean;
        last_page_read?: number;
        page_count?: number;
      }>
    >('/history'),
    session ? read<{ generation: number }>('/sync/generation') : Promise.resolve(null),
  ]);
  if (syncState && (!Number.isSafeInteger(syncState.generation) || syncState.generation < 0))
    throw new Error('Restore reconciliation received invalid sync generation');
  if (!Array.isArray(mangaList) || !Array.isArray(states) || !Array.isArray(historyRows)) {
    throw new Error('Restore reconciliation received invalid lists');
  }
  const details: ServerMangaDetails[] = [];
  for (let index = 0; index < mangaList.length; index += 8) {
    const batch = mangaList.slice(index, index + 8);
    details.push(
      ...(await Promise.all(
        batch.map((item) =>
          read<ServerMangaDetails>(`/manga/details/${encodeURIComponent(item.id)}`),
        ),
      )),
    );
  }
  assertSeedAccount(session);
  const catalogIds = new Set(details.map((manga) => manga.id));
  const db = getDb();
  const effectiveMode =
    mode === 'merge' && syncState && syncState.generation > (getSyncGeneration() ?? 0)
      ? 'replace'
      : mode;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existingIds = new Set(
      effectiveMode === 'merge'
        ? (
            db.prepare('SELECT manga_id FROM manga_state WHERE in_library = 1').all() as {
              manga_id: string;
            }[]
          ).map((row) => row.manga_id)
        : [],
    );
    const sendSince = getSyncCursor().last_pushed_at;
    const keepSince =
      keepChangesSince && sendSince
        ? keepChangesSince > sendSince
          ? keepChangesSince
          : sendSince
        : (keepChangesSince ?? sendSince);
    const unsent =
      effectiveMode === 'replace' && keepSince ? collectUnsentLocalChanges(keepSince) : null;
    if (effectiveMode === 'replace')
      db.exec('DELETE FROM history; DELETE FROM chapter_state; DELETE FROM manga_state;');
    for (const manga of details) {
      if (!manga || typeof manga.id !== 'string' || !Array.isArray(manga.chapters))
        throw new Error('Invalid title in restore reconciliation');
      upsertManga(manga);
      for (const chapter of manga.chapters) {
        upsertChapter({
          ...chapter,
          source: manga.source,
          manga_slug: manga.slug,
          manga_id: manga.id,
        });
      }
    }
    const stamped = nowIso();
    for (const state of states) {
      if (existingIds.has(state.manga_id)) continue;
      db.prepare(
        `UPDATE manga_state SET is_bookmarked = ?, shelf_status = ?, notification_read = ?, updated_at = ? WHERE manga_id = ?`,
      ).run(
        state.is_bookmarked ? 1 : 0,
        state.shelf_status ?? null,
        state.notification_read ? 1 : 0,
        stamped,
        state.manga_id,
      );
    }
    for (const row of historyRows) {
      if (
        typeof row.id !== 'string' ||
        typeof row.source !== 'string' ||
        typeof row.manga_slug !== 'string'
      )
        throw new Error('Invalid history in restore reconciliation');
      if (effectiveMode === 'merge') {
        const duplicate = db
          .prepare(
            `SELECT 1 FROM history h LEFT JOIN chapter c ON c.id = h.chapter_id
             WHERE h.source = ? AND h.manga_slug = ? AND IFNULL(c.source_chapter_key, '') = ?
             LIMIT 1`,
          )
          .get(row.source, row.manga_slug, row.source_chapter_key ?? '');
        if (duplicate) continue;
      }
      const chapterId = row.source_chapter_key
        ? ensureChapterRow({
            source: row.source,
            manga_slug: row.manga_slug,
            source_chapter_key: row.source_chapter_key,
            manga_id: row.manga_id && catalogIds.has(row.manga_id) ? row.manga_id : null,
            name: row.name ?? '',
            chapter_number: row.chapter_number ?? 0,
            page_count: row.page_count ?? null,
          })
        : null;
      if (chapterId) {
        foldChapterState(
          db,
          chapterId,
          { is_read: row.is_read, last_page_read: row.last_page_read },
          stamped,
          'always',
        );
      }
      db.prepare(
        `INSERT INTO history (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.source,
        row.manga_id ?? null,
        row.manga_slug,
        row.source_manga_id ?? null,
        row.title ?? null,
        row.thumbnail_url ?? null,
        chapterId,
        row.read_at,
        row.last_read,
        row.pages_read,
        row.time_read,
      );
    }
    if (effectiveMode === 'replace')
      db.prepare(
        `INSERT INTO sync_meta (domain, last_pulled_at, last_pushed_at) VALUES ('sync', NULL, ?)
       ON CONFLICT(domain) DO UPDATE SET last_pulled_at = NULL, last_pushed_at = excluded.last_pushed_at`,
      ).run(stamped);
    if (unsent) reapplyUnsentLocalChanges(unsent, new Date(Date.parse(stamped) + 1).toISOString());
    if (syncState) setSyncGeneration(syncState.generation);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export interface SyncCursor {
  last_pulled_at: string | null;
  last_pushed_at: string | null;
}

function getSyncCursor(): SyncCursor {
  const db = getDb();
  const row = db
    .prepare(`SELECT last_pulled_at, last_pushed_at FROM sync_meta WHERE domain = 'sync'`)
    .get() as { last_pulled_at: string | null; last_pushed_at: string | null } | undefined;
  return row ?? { last_pulled_at: null, last_pushed_at: null };
}

function setSyncCursor(patch: Partial<SyncCursor>): void {
  const db = getDb();
  const current = getSyncCursor();
  const merged = { ...current, ...patch };
  db.prepare(
    `INSERT INTO sync_meta (domain, last_pulled_at, last_pushed_at) VALUES ('sync', ?, ?)
     ON CONFLICT(domain) DO UPDATE SET last_pulled_at = excluded.last_pulled_at, last_pushed_at = excluded.last_pushed_at`,
  ).run(merged.last_pulled_at, merged.last_pushed_at);
}

function getSyncGeneration(): number | null {
  const row = getDb()
    .prepare(`SELECT last_pulled_at FROM sync_meta WHERE domain = 'generation'`)
    .get() as { last_pulled_at: string | null } | undefined;
  if (!row?.last_pulled_at) return null;
  const value = Number(row.last_pulled_at);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function setSyncGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 0)
    throw new Error('Invalid sync generation');
  getDb()
    .prepare(
      `INSERT INTO sync_meta (domain, last_pulled_at) VALUES ('generation', ?)
     ON CONFLICT(domain) DO UPDATE SET last_pulled_at = excluded.last_pulled_at`,
    )
    .run(String(generation));
}

export interface PendingSyncPush {
  library: { manga_id: string; deleted_at: string | null; updated_at: string }[];
  manga_state: {
    manga_id: string;
    is_bookmarked: boolean;
    shelf_status: string | null;
    notification_read: boolean;
    updated_at: string;
  }[];
  chapter_state: (LocalChapterRef & {
    is_read: boolean;
    is_bookmark: boolean;
    last_page_read: number;
    updated_at: string;
  })[];
  manga_category: {
    manga_id: string;
    category_name: string;
    category_kind: LocalContentKind;
    deleted_at: string | null;
    updated_at: string;
  }[];
  history: {
    id: string;
    source: string;
    manga_id: string | null;
    manga_slug: string;
    source_manga_id?: string | null;
    title: string | null;
    thumbnail_url: string | null;
    source_chapter_key: string | null;
    read_at: string;
    last_read: string;
    pages_read: number;
    time_read: number;
    deleted_at: string | null;
  }[];
}

function getPendingChanges(): PendingSyncPush {
  const db = getDb();
  const since = getSyncCursor().last_pushed_at ?? '1970-01-01T00:00:00.000Z';

  const mangaStateRows = db
    .prepare(
      `SELECT manga_id, in_library, is_bookmarked, shelf_status, notification_read, updated_at
       FROM manga_state WHERE updated_at > ?`,
    )
    .all(since) as {
    manga_id: string;
    in_library: number;
    is_bookmarked: number;
    shelf_status: string | null;
    notification_read: number;
    updated_at: string;
  }[];

  const chapterStateRows = db
    .prepare(
      `SELECT c.source, c.manga_slug, c.source_chapter_key,
              cs.is_read, cs.is_bookmark, cs.last_page_read, cs.updated_at
       FROM chapter_state cs JOIN chapter c ON c.id = cs.chapter_id
       WHERE cs.updated_at > ? AND c.source <> '' AND c.manga_slug <> ''`,
    )
    .all(since) as {
    source: string;
    manga_slug: string;
    source_chapter_key: string;
    is_read: number;
    is_bookmark: number;
    last_page_read: number;
    updated_at: string;
  }[];

  const mangaCategoryRows = db
    .prepare(
      `SELECT mc.manga_id, c.name AS category_name, c.kind AS category_kind, mc.updated_at
       FROM manga_category mc JOIN category c ON c.id = mc.category_id
       WHERE mc.updated_at > ?`,
    )
    .all(since) as {
    manga_id: string;
    category_name: string;
    category_kind: string;
    updated_at: string;
  }[];

  const historyRows = db
    .prepare(
      `SELECT h.id, h.source, h.manga_id, h.manga_slug, h.source_manga_id, h.title, h.thumbnail_url,
              c.source_chapter_key, h.read_at, h.last_read, h.pages_read, h.time_read, h.deleted_at
       FROM history h LEFT JOIN chapter c ON c.id = h.chapter_id
       WHERE h.last_read > ?`,
    )
    .all(since) as unknown as PendingSyncPush['history'];

  return {
    library: mangaStateRows.map((r) => ({
      manga_id: r.manga_id,
      deleted_at: r.in_library ? null : r.updated_at,
      updated_at: r.updated_at,
    })),
    manga_state: mangaStateRows.map((r) => ({
      manga_id: r.manga_id,
      is_bookmarked: Boolean(r.is_bookmarked),
      shelf_status: r.shelf_status,
      notification_read: Boolean(r.notification_read),
      updated_at: r.updated_at,
    })),
    chapter_state: chapterStateRows.map((r) => ({
      source: r.source,
      manga_slug: r.manga_slug,
      source_chapter_key: r.source_chapter_key,
      is_read: Boolean(r.is_read),
      is_bookmark: Boolean(r.is_bookmark),
      last_page_read: r.last_page_read,
      updated_at: r.updated_at,
    })),
    manga_category: mangaCategoryRows.map((r) => ({
      manga_id: r.manga_id,
      category_name: r.category_name,
      category_kind: normalizeContentKind(r.category_kind),
      deleted_at: null,
      updated_at: r.updated_at,
    })),
    history: historyRows,
  };
}

export interface PulledSyncData {
  server_time: string;
  /** `updated_at` is server write time (cursor); `edited_at` is device edit time. */
  library: {
    manga_id: string;
    deleted_at: string | null;
    updated_at: string;
    edited_at?: string | null;
  }[];
  manga_state: {
    manga_id: string;
    is_bookmarked: boolean;
    shelf_status: string | null;
    notification_read: boolean;
    updated_at: string;
    edited_at?: string | null;
  }[];
  chapter_state: (LocalChapterRef & {
    is_read: boolean;
    is_bookmark: boolean;
    last_page_read: number;
    updated_at: string;
  })[];
  manga_category: {
    manga_id: string;
    category_id: string;
    deleted_at: string | null;
    updated_at: string;
    edited_at?: string | null;
  }[];
  history: {
    id: string;
    source: string;
    manga_id: string | null;
    manga_slug: string;
    source_manga_id?: string | null;
    title: string | null;
    thumbnail_url: string | null;
    source_chapter_key: string | null;
    read_at: string;
    last_read: string;
    pages_read: number;
    time_read: number;
    deleted_at: string | null;
  }[];
  categories: { id: string; name: string; kind?: string }[];
}

export interface ApplyPulledChangesResult {
  skippedCount: number;
  /** Earliest `updated_at` among skipped rows; caller must not advance pull cursor past this. */
  minSkippedUpdatedAt: string | null;
}

const editedAt = (row: { updated_at: string; edited_at?: string | null }) =>
  row.edited_at ?? row.updated_at;

function applyPulledChanges(pulled: PulledSyncData): ApplyPulledChangesResult {
  const db = getDb();

  const mangaExists = (manga_id: string) =>
    !!db.prepare(`SELECT 1 FROM manga WHERE id = ?`).get(manga_id);

  // Snapshot updated_at before applying because manga_state backs both library and manga_state.
  const originalStateStamp = new Map<string, string | null>();
  const localStateIsNewer = (manga_id: string, incoming: string) => {
    if (!originalStateStamp.has(manga_id)) {
      const row = db
        .prepare(`SELECT updated_at FROM manga_state WHERE manga_id = ?`)
        .get(manga_id) as { updated_at: string } | undefined;
      originalStateStamp.set(manga_id, row?.updated_at ?? null);
    }
    const local = originalStateStamp.get(manga_id);
    return local != null && local > incoming;
  };

  let skippedCount = 0;
  let minSkippedUpdatedAt: string | null = null;
  const noteSkipped = (updatedAt: string) => {
    skippedCount += 1;
    if (minSkippedUpdatedAt === null || updatedAt < minSkippedUpdatedAt) {
      minSkippedUpdatedAt = updatedAt;
    }
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const cat of pulled.categories) {
      // Rename existing (kind, name) row temporarily to avoid UNIQUE violation on id change.
      const kind = normalizeContentKind(cat.kind);
      const renumbered = db
        .prepare(`SELECT id FROM category WHERE kind = ? AND name = ? AND id <> ?`)
        .get(kind, cat.name, cat.id) as { id: string } | undefined;
      if (renumbered) {
        db.prepare(`UPDATE category SET name = name || char(0) || id WHERE id = ?`).run(
          renumbered.id,
        );
      }
      db.prepare(
        `INSERT INTO category (id, kind, name, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name`,
      ).run(cat.id, kind, cat.name, nowIso());
      if (renumbered) {
        db.prepare(`UPDATE OR IGNORE manga_category SET category_id = ? WHERE category_id = ?`).run(
          cat.id,
          renumbered.id,
        );
        db.prepare(`DELETE FROM category WHERE id = ?`).run(renumbered.id);
      }
    }

    for (const row of pulled.manga_state) {
      if (!mangaExists(row.manga_id)) {
        noteSkipped(row.updated_at);
        continue;
      }
      if (localStateIsNewer(row.manga_id, editedAt(row))) continue;
      db.prepare(
        `INSERT INTO manga_state (manga_id, is_bookmarked, shelf_status, notification_read, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(manga_id) DO UPDATE SET
           is_bookmarked = excluded.is_bookmarked, shelf_status = excluded.shelf_status,
           notification_read = excluded.notification_read, updated_at = excluded.updated_at`,
      ).run(
        row.manga_id,
        row.is_bookmarked ? 1 : 0,
        row.shelf_status,
        row.notification_read ? 1 : 0,
        editedAt(row),
      );
    }

    for (const row of pulled.library) {
      if (!mangaExists(row.manga_id)) {
        noteSkipped(row.updated_at);
        continue;
      }
      if (localStateIsNewer(row.manga_id, editedAt(row))) continue;
      db.prepare(
        `INSERT INTO manga_state (manga_id, in_library, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(manga_id) DO UPDATE SET in_library = excluded.in_library, updated_at = excluded.updated_at`,
      ).run(row.manga_id, row.deleted_at ? 0 : 1, editedAt(row));
    }

    for (const row of pulled.chapter_state) {
      const chapterId = ensureChapterRow(row);
      adoptPulledChapterState(db, chapterId, row, row.updated_at);
    }

    for (const row of pulled.manga_category) {
      if (!mangaExists(row.manga_id)) {
        noteSkipped(row.updated_at);
        continue;
      }
      if (row.deleted_at) {
        db.prepare(
          `DELETE FROM manga_category WHERE manga_id = ? AND category_id = ? AND updated_at <= ?`,
        ).run(row.manga_id, row.category_id, editedAt(row));
        continue;
      }
      db.prepare(
        `INSERT INTO manga_category (manga_id, category_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(manga_id, category_id) DO UPDATE SET updated_at = excluded.updated_at
         WHERE manga_category.updated_at <= excluded.updated_at`,
      ).run(row.manga_id, row.category_id, editedAt(row));
    }

    for (const row of pulled.history) {
      if (row.deleted_at) {
        db.prepare(`UPDATE history SET deleted_at = ? WHERE id = ? AND last_read <= ?`).run(
          row.deleted_at,
          row.id,
          row.deleted_at,
        );
        continue;
      }
      const chapterId = row.source_chapter_key
        ? ensureChapterRow({
            source: row.source,
            manga_slug: row.manga_slug,
            source_chapter_key: row.source_chapter_key,
            manga_id: row.manga_id,
          })
        : null;
      db.prepare(
        `INSERT INTO history (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           source = excluded.source, manga_id = excluded.manga_id, manga_slug = excluded.manga_slug,
           source_manga_id = excluded.source_manga_id, title = excluded.title,
           thumbnail_url = excluded.thumbnail_url, chapter_id = excluded.chapter_id,
           read_at = excluded.read_at, last_read = excluded.last_read,
           pages_read = excluded.pages_read, time_read = excluded.time_read, deleted_at = NULL
         WHERE history.last_read <= excluded.last_read`,
      ).run(
        row.id,
        row.source,
        row.manga_id,
        row.manga_slug,
        row.source_manga_id ?? null,
        row.title,
        row.thumbnail_url,
        chapterId,
        row.read_at,
        row.last_read,
        row.pages_read,
        row.time_read,
      );
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { skippedCount, minSkippedUpdatedAt };
}

function setMangaInLibrary(mangaId: string, inLibrary: boolean): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO manga_state (manga_id, in_library, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(manga_id) DO UPDATE SET in_library = excluded.in_library, updated_at = excluded.updated_at`,
  ).run(mangaId, inLibrary ? 1 : 0, nowIso());
}

function listCategories(kind?: LocalContentKind): LocalCategory[] {
  const db = getDb();
  const rows = kind
    ? db
        .prepare(`SELECT id, kind, name, updated_at FROM category WHERE kind = ? ORDER BY name ASC`)
        .all(kind)
    : db.prepare(`SELECT id, kind, name, updated_at FROM category ORDER BY name ASC`).all();
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    kind: normalizeContentKind(r.kind),
    updated_at: r.updated_at as string,
  }));
}

function addCategory(name: string, kind: LocalContentKind = 'manga'): LocalCategory {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Category name is required');
  if (!isValidContentKind(kind)) throw new Error(`Invalid category kind: ${String(kind)}`);
  const db = getDb();
  const existing = db
    .prepare(`SELECT id FROM category WHERE kind = ? AND LOWER(name) = LOWER(?)`)
    .get(kind, trimmed) as { id: string } | undefined;
  if (existing) {
    throw new Error(`Category "${trimmed}" already exists for ${kind}`);
  }
  const id = createId();
  const updatedAt = nowIso();
  db.prepare(`INSERT INTO category (id, kind, name, updated_at) VALUES (?, ?, ?, ?)`).run(
    id,
    kind,
    trimmed,
    updatedAt,
  );
  return { id, name: trimmed, kind, updated_at: updatedAt };
}

function assignMangaToCategory(mangaId: string, categoryId: string): void {
  const db = getDb();
  const manga = db.prepare(`SELECT id, kind FROM manga WHERE id = ?`).get(mangaId) as
    { id: string; kind: string | null } | undefined;
  if (!manga) throw new Error('Manga not found');
  const category = db.prepare(`SELECT id, kind FROM category WHERE id = ?`).get(categoryId) as
    { id: string; kind: string | null } | undefined;
  if (!category) throw new Error('Category not found');
  const mangaKind = normalizeContentKind(manga.kind);
  const categoryKind = normalizeContentKind(category.kind);
  if (mangaKind !== categoryKind) {
    throw new Error(`Cannot assign a ${mangaKind} title to a ${categoryKind} category`);
  }
  db.prepare(
    `INSERT INTO manga_category (manga_id, category_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(manga_id, category_id) DO UPDATE SET updated_at = excluded.updated_at`,
  ).run(mangaId, categoryId, nowIso());
}

export const localStore = {
  upsertManga,
  upsertChapter,
  listLibrary,
  getMangaDetails,
  markChapterRead,
  updateChapterProgress,
  updateEpisodePosition,
  listHistory,
  deleteHistory,
  addHistory,
  listCategories,
  addCategory,
  assignMangaToCategory,
  seedFromServer,
  reconcileRestoreFromServer,
  syncMangaFromServer,
  setMangaInLibrary,
  getSyncCursor,
  setSyncCursor,
  getSyncGeneration,
  setSyncGeneration,
  getPendingChanges,
  applyPulledChanges,
};
