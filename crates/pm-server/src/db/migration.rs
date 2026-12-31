use super::{new_id, now_iso};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
pub fn get_manga_links(conn: &Connection, primary_id: &str) -> rusqlite::Result<Value> {
    get_manga_links_for_user(conn, None, primary_id)
}

pub fn get_manga_links_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    primary_id: &str,
) -> rusqlite::Result<Value> {
    let map_row = |r: &rusqlite::Row<'_>| {
        Ok(json!({
            "link_id": r.get::<_, String>(0)?,
            "manga_id": r.get::<_, String>(1)?,
            "priority": r.get::<_, i64>(2)?,
            "title": r.get::<_, String>(3)?,
            "source": r.get::<_, String>(4)?,
            "slug": r.get::<_, String>(5)?,
            "thumbnail_url": r.get::<_, String>(6)?,
        }))
    };
    let linked: Vec<Value> = if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT l.id, l.linked_id, l.priority, m.title, m.source, m.slug, m.thumbnail_url
             FROM manga_links l
             JOIN mangas m ON m.id = l.linked_id
             WHERE l.primary_id = ?1 AND l.user_id = ?2
             ORDER BY l.priority ASC",
        )?;
        let rows: Vec<Value> = stmt.query_map(params![primary_id, uid], map_row)?.filter_map(Result::ok).collect();
        rows
    } else {
        let mut stmt = conn.prepare(
            "SELECT l.id, l.linked_id, l.priority, m.title, m.source, m.slug, m.thumbnail_url
             FROM manga_links l
             JOIN mangas m ON m.id = l.linked_id
             WHERE l.primary_id = ?1 AND l.user_id IS NULL
             ORDER BY l.priority ASC",
        )?;
        let rows: Vec<Value> = stmt.query_map(params![primary_id], map_row)?.filter_map(Result::ok).collect();
        rows
    };
    Ok(json!({ "primary_id": primary_id, "linked": linked }))
}

#[derive(Debug, Clone, Copy)]
pub struct MigrationOptions {
    pub remove_old: bool,
    pub move_history: bool,
}

impl Default for MigrationOptions {
    fn default() -> Self {
        Self {
            remove_old: false,
            move_history: true,
        }
    }
}

pub fn migrate_manga_state(
    conn: &Connection,
    from_id: &str,
    to_id: &str,
) -> rusqlite::Result<Value> {
    migrate_manga_state_for_user(conn, None, from_id, to_id, MigrationOptions::default())
}

pub fn migrate_manga_state_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    from_id: &str,
    to_id: &str,
    options: MigrationOptions,
) -> rusqlite::Result<Value> {
    let now = now_iso();
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let res = (|| -> rusqlite::Result<Value> {
        let mut chapters_marked = 0i64;
        let mut categories_moved = 0i64;
        let mut history_moved = 0i64;
        let state_copied: bool;
        let mut old_entry_removed = false;

        if let Some(uid) = user_id {
            let mut stmt = conn.prepare(
                "SELECT c.chapter_number, ucs.is_read, ucs.is_bookmark, ucs.last_page_read, ucs.last_position_sec
                 FROM user_chapter_state ucs
                 JOIN chapters c ON c.id = ucs.chapter_id
                 WHERE ucs.user_id = ?1 AND c.manga_id = ?2",
            )?;
            let rows: Vec<(f64, bool, bool, i64, i64)> = stmt
                .query_map(params![uid, from_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .filter_map(Result::ok)
                .collect();
            let progress = rows
                .iter()
                .filter(|(_, read, _, _, _)| *read)
                .map(|(num, _, _, _, _)| *num)
                .fold(0.0_f64, f64::max)
                .floor() as i64;

            if progress > 0 {
                let mut tstmt = conn.prepare(
                    "SELECT id FROM chapters WHERE manga_id = ?1 AND chapter_number <= ?2",
                )?;
                let target_ids: Vec<String> = tstmt
                    .query_map(params![to_id, progress as f64], |r| r.get(0))?
                    .filter_map(Result::ok)
                    .collect();
                for tcid in target_ids {
                    let already_read: bool = conn
                        .query_row(
                            "SELECT is_read FROM user_chapter_state WHERE user_id = ?1 AND chapter_id = ?2",
                            params![uid, &tcid],
                            |r| r.get(0),
                        )
                        .optional()?
                        .unwrap_or(false);
                    if !already_read {
                        conn.execute(
                            "INSERT INTO user_chapter_state
                             (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                             VALUES (?1, ?2, ?3, 1, 0, 0, 0, ?4, ?4)
                             ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                               is_read = 1,
                               updated_at = excluded.updated_at,
                               edited_at = excluded.edited_at",
                            params![new_id(), uid, &tcid, &now],
                        )?;
                        chapters_marked += 1;
                    }
                }
            }

            // Copy bookmark/page/position for exact chapter_number matches without clearing monotonic reads.
            for (num, _read, bm, page, pos) in rows {
                if !bm && page == 0 && pos == 0 {
                    continue;
                }
                if let Ok(target_cid) = conn.query_row(
                    "SELECT id FROM chapters WHERE manga_id = ?1 AND chapter_number = ?2 LIMIT 1",
                    params![to_id, num],
                    |r| r.get::<_, String>(0),
                ) {
                    let _ = conn.execute(
                        "INSERT INTO user_chapter_state
                         (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                         VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?7)
                         ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                           is_bookmark = MAX(user_chapter_state.is_bookmark, excluded.is_bookmark),
                           last_page_read = MAX(user_chapter_state.last_page_read, excluded.last_page_read),
                           last_position_sec = MAX(user_chapter_state.last_position_sec, excluded.last_position_sec),
                           updated_at = excluded.updated_at,
                           edited_at = excluded.edited_at",
                        params![new_id(), uid, &target_cid, bm, page, pos, &now],
                    );
                }
            }

            conn.execute(
                "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, NULL)
                 ON CONFLICT(user_id, manga_id) DO UPDATE SET updated_at = excluded.updated_at, deleted_at = NULL",
                params![new_id(), uid, to_id, &now],
            )?;
            let copied = conn.execute(
                "INSERT OR REPLACE INTO user_manga_state
                 (id, user_id, manga_id, is_bookmarked, shelf_status, score, notification_read, updated_at, edited_at)
                 SELECT lower(hex(randomblob(12))), ?1, ?2, is_bookmarked, shelf_status, score, notification_read, ?3, ?3
                 FROM user_manga_state WHERE user_id = ?1 AND manga_id = ?4",
                params![uid, to_id, &now, from_id],
            )?;
            state_copied = copied > 0;

            let old_cats: i64 = conn.query_row(
                "SELECT COUNT(*) FROM user_manga_category WHERE user_id = ?1 AND manga_id = ?2 AND deleted_at IS NULL",
                params![uid, from_id],
                |r| r.get(0),
            )?;
            if old_cats > 0 {
                conn.execute(
                    "INSERT INTO user_manga_category (id, user_id, manga_id, category_id, updated_at, deleted_at)
                     SELECT lower(hex(randomblob(12))), ?1, ?2, category_id, ?3, NULL
                     FROM user_manga_category WHERE user_id = ?1 AND manga_id = ?4 AND deleted_at IS NULL
                     ON CONFLICT(user_id, manga_id, category_id) DO UPDATE SET
                       updated_at = excluded.updated_at,
                       deleted_at = NULL",
                    params![uid, to_id, &now, from_id],
                )?;
                conn.execute(
                    "UPDATE user_manga_category SET deleted_at = ?1, updated_at = ?1
                     WHERE user_id = ?2 AND manga_id = ?3 AND deleted_at IS NULL",
                    params![&now, uid, from_id],
                )?;
                categories_moved = old_cats;
            }

            if options.move_history {
                history_moved = conn.execute(
                    "UPDATE histories SET manga_id = ?1, sync_updated_at = ?2
                     WHERE user_id = ?3 AND manga_id = ?4",
                    params![to_id, &now, uid, from_id],
                )? as i64;
            }

            if options.remove_old {
                conn.execute(
                    "UPDATE user_library SET deleted_at = ?1, updated_at = ?1
                     WHERE user_id = ?2 AND manga_id = ?3",
                    params![&now, uid, from_id],
                )?;
                old_entry_removed = true;
            }

            return Ok(json!({
                "progress": progress,
                "chapters_marked": chapters_marked,
                "categories_moved": categories_moved,
                "history_moved": history_moved,
                "state_copied": state_copied,
                "old_entry_removed": old_entry_removed,
                "from_manga_id": from_id,
                "to_manga_id": to_id,
                "chapters_migrated": chapters_marked,
            }));
        }

        // Anonymous path: monotonic progress <= max_read_chapter.
        let mut stmt = conn.prepare(
            "SELECT chapter_number, is_read, is_bookmark, last_page_read, last_position_sec, duration_sec
             FROM chapters WHERE manga_id = ?1",
        )?;
        let rows: Vec<(f64, bool, bool, i64, i64, Option<i64>)> = stmt
            .query_map(params![from_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })?
            .filter_map(Result::ok)
            .collect();
        let progress = rows
            .iter()
            .filter(|(_, read, _, _, _, _)| *read)
            .map(|(num, _, _, _, _, _)| *num)
            .fold(0.0_f64, f64::max)
            .floor() as i64;

        if progress > 0 {
            chapters_marked = conn.execute(
                "UPDATE chapters SET is_read = 1, updated_at = ?1
                 WHERE manga_id = ?2 AND chapter_number <= ?3 AND is_read = 0",
                params![&now, to_id, progress as f64],
            )? as i64;
        }
        for (num, _read, bm, page, pos, dur) in rows {
            if !bm && page == 0 && pos == 0 && dur.is_none() {
                continue;
            }
            let _ = conn.execute(
                "UPDATE chapters SET
                   is_bookmark = MAX(is_bookmark, ?1),
                   last_page_read = MAX(last_page_read, ?2),
                   last_position_sec = MAX(last_position_sec, ?3),
                   duration_sec = COALESCE(?4, duration_sec),
                   updated_at = ?5
                 WHERE manga_id = ?6 AND chapter_number = ?7",
                params![bm, page, pos, dur, &now, to_id, num],
            );
        }

        conn.execute(
            "UPDATE mangas SET in_library = 1, updated_at = ?1 WHERE id = ?2",
            params![&now, to_id],
        )?;
        let copied = conn.execute(
            "INSERT OR REPLACE INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
             SELECT ?1, is_bookmarked, shelf_status, notification_read, ?2, ?2 FROM manga_library WHERE manga_id = ?3",
            params![to_id, &now, from_id],
        )?;
        state_copied = copied > 0;

        let old_cats: i64 = conn.query_row(
            "SELECT COUNT(*) FROM manga_categories WHERE manga_id = ?1",
            params![from_id],
            |r| r.get(0),
        )?;
        if old_cats > 0 {
            conn.execute(
                "INSERT OR IGNORE INTO manga_categories (manga_id, category_id)
                 SELECT ?1, category_id FROM manga_categories WHERE manga_id = ?2",
                params![to_id, from_id],
            )?;
            conn.execute(
                "DELETE FROM manga_categories WHERE manga_id = ?1",
                params![from_id],
            )?;
            categories_moved = old_cats;
        }

        if options.move_history {
            history_moved = conn.execute(
                "UPDATE histories SET manga_id = ?1, sync_updated_at = ?2
                 WHERE user_id IS NULL AND manga_id = ?3",
                params![to_id, &now, from_id],
            )? as i64;
        }

        if options.remove_old {
            conn.execute(
                "UPDATE mangas SET in_library = 0, updated_at = ?1 WHERE id = ?2",
                params![&now, from_id],
            )?;
            old_entry_removed = true;
        }

        Ok(json!({
            "progress": progress,
            "chapters_marked": chapters_marked,
            "categories_moved": categories_moved,
            "history_moved": history_moved,
            "state_copied": state_copied,
            "old_entry_removed": old_entry_removed,
            "from_manga_id": from_id,
            "to_manga_id": to_id,
            "chapters_migrated": chapters_marked,
        }))
    })();

    match res {
        Ok(v) => {
            conn.execute_batch("COMMIT")?;
            Ok(v)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}
