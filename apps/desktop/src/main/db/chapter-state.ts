import type { DatabaseSync } from 'node:sqlite';
import { cachedStatement } from './statement-cache';

export interface ReadingProgress {
  is_read: boolean;
  is_bookmark: boolean;
  last_page_read: number;
}

export interface ChapterStateInput {
  is_read?: boolean | number | null;
  is_bookmark?: boolean | number | null;
  last_page_read?: number | null;
}

interface StoredState {
  is_read: number;
  is_bookmark: number;
  last_page_read: number;
  updated_at: string;
}

/** Combines two concurrent reading progress records without discarding read/bookmark flags or furthest page. */
export function foldReadingProgress(
  a: ChapterStateInput | null | undefined,
  b: ChapterStateInput | null | undefined,
): ReadingProgress {
  return {
    is_read: Boolean(a?.is_read) || Boolean(b?.is_read),
    is_bookmark: Boolean(a?.is_bookmark) || Boolean(b?.is_bookmark),
    last_page_read: Math.max(a?.last_page_read ?? 0, b?.last_page_read ?? 0),
  };
}

/** Returns true if a pulled server state should overwrite the local state. */
export function pulledStateReplaces(localUpdatedAt: string, pulledUpdatedAt: string): boolean {
  return localUpdatedAt <= pulledUpdatedAt;
}

function stored(db: DatabaseSync, chapterId: string): StoredState | undefined {
  return cachedStatement(
    db,
    `SELECT is_read, is_bookmark, last_page_read, updated_at FROM chapter_state WHERE chapter_id = ?`,
  ).get(chapterId) as StoredState | undefined;
}

function write(db: DatabaseSync, chapterId: string, state: ReadingProgress, at: string): void {
  cachedStatement(
    db,
    `INSERT INTO chapter_state (chapter_id, is_read, is_bookmark, last_page_read, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       is_read = excluded.is_read, is_bookmark = excluded.is_bookmark,
       last_page_read = excluded.last_page_read, updated_at = excluded.updated_at`,
  ).run(chapterId, state.is_read ? 1 : 0, state.is_bookmark ? 1 : 0, state.last_page_read, at);
}

const same = (row: StoredState, state: ReadingProgress): boolean =>
  Boolean(row.is_read) === state.is_read &&
  Boolean(row.is_bookmark) === state.is_bookmark &&
  row.last_page_read === state.last_page_read;

/** Adopts initial state for a newly seen chapter without overwriting existing local state. */
export function seedChapterState(
  db: DatabaseSync,
  chapterId: string,
  state: ChapterStateInput,
  at: string,
): void {
  if (stored(db, chapterId)) return;
  write(db, chapterId, foldReadingProgress(state, null), at);
}

/** Folds `incoming` into stored state; `'if-changed'` preserves `updated_at` when unchanged. */
export function foldChapterState(
  db: DatabaseSync,
  chapterId: string,
  incoming: ChapterStateInput,
  at: string,
  stamp: 'always' | 'if-changed',
): void {
  const row = stored(db, chapterId);
  const merged = foldReadingProgress(row, incoming);
  if (row && stamp === 'if-changed' && same(row, merged)) return;
  write(db, chapterId, merged, at);
}

/** Merges chapter `fromId`'s state (including playback position) into `intoId`. */
export function foldChapterStateInto(
  db: DatabaseSync,
  fromId: string,
  intoId: string,
  at: string,
): void {
  const from = stored(db, fromId);
  if (!from) return;
  if (stored(db, intoId)) {
    foldChapterState(db, intoId, from, at, 'if-changed');
    const positions = db
      .prepare(
        `SELECT MAX(COALESCE(last_position_sec, 0)) AS max_pos
         FROM chapter_state WHERE chapter_id IN (?, ?)`,
      )
      .get(fromId, intoId) as { max_pos?: number } | undefined;
    if ((positions?.max_pos ?? 0) > 0) {
      db.prepare(`UPDATE chapter_state SET last_position_sec = ? WHERE chapter_id = ?`).run(
        positions!.max_pos!,
        intoId,
      );
    }
  } else {
    db.prepare(`UPDATE chapter_state SET chapter_id = ? WHERE chapter_id = ?`).run(intoId, fromId);
  }
}

/** Marks a chapter read or unread; marking unread clears saved page and playback position. */
export function setChapterRead(
  db: DatabaseSync,
  chapterId: string,
  isRead: boolean,
  at: string,
): void {
  const row = stored(db, chapterId);
  write(
    db,
    chapterId,
    {
      is_read: isRead,
      is_bookmark: Boolean(row?.is_bookmark),
      last_page_read: isRead ? (row?.last_page_read ?? 0) : 0,
    },
    at,
  );
  if (!isRead) {
    db.prepare(`UPDATE chapter_state SET last_position_sec = 0 WHERE chapter_id = ?`).run(
      chapterId,
    );
  }
}

/** Sets the saved page directly (allows paging backwards). */
export function setChapterPage(
  db: DatabaseSync,
  chapterId: string,
  lastPageRead: number,
  at: string,
): void {
  const row = stored(db, chapterId);
  write(
    db,
    chapterId,
    {
      is_read: Boolean(row?.is_read),
      is_bookmark: Boolean(row?.is_bookmark),
      last_page_read: lastPageRead,
    },
    at,
  );
}

/** Saves local-only playback position without bumping `updated_at` (not synced). */
export function setChapterPosition(db: DatabaseSync, chapterId: string, positionSec: number): void {
  db.prepare(
    `INSERT INTO chapter_state (chapter_id, last_position_sec, updated_at)
     VALUES (?, ?, '1970-01-01T00:00:00.000Z')
     ON CONFLICT(chapter_id) DO UPDATE SET last_position_sec = excluded.last_position_sec`,
  ).run(chapterId, positionSec);
}

/** Overwrites stored state unconditionally with `state` stamped at `at`. */
export function overwriteChapterState(
  db: DatabaseSync,
  chapterId: string,
  state: ChapterStateInput,
  at: string,
): void {
  write(db, chapterId, foldReadingProgress(state, null), at);
}

/** Adopts pulled server state unless a newer unsent local edit exists. */
export function adoptPulledChapterState(
  db: DatabaseSync,
  chapterId: string,
  state: ChapterStateInput,
  pulledUpdatedAt: string,
): void {
  const row = stored(db, chapterId);
  if (row && !pulledStateReplaces(row.updated_at, pulledUpdatedAt)) return;
  write(db, chapterId, foldReadingProgress(state, null), pulledUpdatedAt);
}
