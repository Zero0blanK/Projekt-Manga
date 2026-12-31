use super::{new_id, now_iso, sql_timestamp};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
pub fn get_chapters_for_manga(
    conn: &Connection,
    manga_id: Option<&str>,
    manga_slug: &str,
    source: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    get_chapters_for_manga_for_user(conn, manga_id, manga_slug, source, None)
}

pub fn get_chapters_for_manga_for_user(
    conn: &Connection,
    manga_id: Option<&str>,
    manga_slug: &str,
    source: Option<&str>,
    user_id: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let map_ch = |c: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        Ok(json!({
            "id": c.get::<_, String>(0)?,
            "source": c.get::<_, String>(1)?,
            "manga_slug": c.get::<_, String>(2)?,
            "source_chapter_key": c.get::<_, String>(3)?,
            "manga_id": c.get::<_, Option<String>>(4)?,
            "url": c.get::<_, String>(5)?,
            "name": c.get::<_, Option<String>>(6)?,
            "scanlator": c.get::<_, Option<String>>(7)?,
            "is_read": c.get::<_, bool>(8)?,
            "is_bookmark": c.get::<_, bool>(9)?,
            "chapter_number": c.get::<_, f64>(10)?,
            "last_page_read": c.get::<_, i64>(11)?,
            "last_position_sec": c.get::<_, i64>(12)?,
            "duration_sec": c.get::<_, Option<i64>>(13)?,
            "page_count": c.get::<_, Option<i64>>(14)?,
            "fetched_at": sql_timestamp(c, 15),
            "release_date": sql_timestamp(c, 16),
            "created_at": sql_timestamp(c, 17),
            "updated_at": sql_timestamp(c, 18),
        }))
    };

    if let Some(uid) = user_id {
        if let Some(mid) = manga_id {
            let mut stmt = conn.prepare(
                "SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.url, c.name, c.scanlator,
                        COALESCE(ucs.is_read, 0), COALESCE(ucs.is_bookmark, 0), c.chapter_number,
                        COALESCE(ucs.last_page_read, 0), COALESCE(ucs.last_position_sec, 0),
                        c.duration_sec, c.page_count, c.fetched_at, c.release_date, c.created_at, c.updated_at
                 FROM chapters c
                 LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?2
                 WHERE c.manga_id = ?1 ORDER BY c.chapter_number DESC",
            )?;
            let rows: Vec<Value> = stmt.query_map(params![mid, uid], map_ch)?.filter_map(Result::ok).collect();
            if !rows.is_empty() {
                return Ok(rows);
            }
        }
        if let Some(src) = source {
            let mut stmt = conn.prepare(
                "SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.url, c.name, c.scanlator,
                        COALESCE(ucs.is_read, 0), COALESCE(ucs.is_bookmark, 0), c.chapter_number,
                        COALESCE(ucs.last_page_read, 0), COALESCE(ucs.last_position_sec, 0),
                        c.duration_sec, c.page_count, c.fetched_at, c.release_date, c.created_at, c.updated_at
                 FROM chapters c
                 LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?3
                 WHERE c.manga_slug = ?1 AND c.source = ?2 ORDER BY c.chapter_number DESC",
            )?;
            let rows = stmt.query_map(params![manga_slug, src, uid], map_ch)?.filter_map(Result::ok).collect();
            return Ok(rows);
        } else {
            let mut stmt = conn.prepare(
                "SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.url, c.name, c.scanlator,
                        COALESCE(ucs.is_read, 0), COALESCE(ucs.is_bookmark, 0), c.chapter_number,
                        COALESCE(ucs.last_page_read, 0), COALESCE(ucs.last_position_sec, 0),
                        c.duration_sec, c.page_count, c.fetched_at, c.release_date, c.created_at, c.updated_at
                 FROM chapters c
                 LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?2
                 WHERE c.manga_slug = ?1 ORDER BY c.chapter_number DESC",
            )?;
            let rows = stmt.query_map(params![manga_slug, uid], map_ch)?.filter_map(Result::ok).collect();
            return Ok(rows);
        }
    }

    if let Some(mid) = manga_id {
        let mut stmt = conn.prepare(
            "SELECT id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator,
                    is_read, is_bookmark, chapter_number, last_page_read, last_position_sec,
                    duration_sec, page_count, fetched_at, release_date, created_at, updated_at
             FROM chapters WHERE manga_id = ?1 ORDER BY chapter_number DESC",
        )?;
        let rows: Vec<Value> = stmt.query_map(params![mid], map_ch)?.filter_map(Result::ok).collect();
        if !rows.is_empty() {
            return Ok(rows);
        }
    }

    if let Some(src) = source {
        let mut stmt = conn.prepare(
            "SELECT id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator,
                    is_read, is_bookmark, chapter_number, last_page_read, last_position_sec,
                    duration_sec, page_count, fetched_at, release_date, created_at, updated_at
             FROM chapters WHERE manga_slug = ?1 AND source = ?2 ORDER BY chapter_number DESC",
        )?;
        let rows = stmt.query_map(params![manga_slug, src], map_ch)?.filter_map(Result::ok).collect();
        Ok(rows)
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator,
                    is_read, is_bookmark, chapter_number, last_page_read, last_position_sec,
                    duration_sec, page_count, fetched_at, release_date, created_at, updated_at
             FROM chapters WHERE manga_slug = ?1 ORDER BY chapter_number DESC",
        )?;
        let rows = stmt.query_map(params![manga_slug], map_ch)?.filter_map(Result::ok).collect();
        Ok(rows)
    }
}

pub fn upsert_chapter_from_value(
    conn: &Connection,
    manga_id: Option<&str>,
    source: &str,
    manga_slug: &str,
    ch: &Value,
) -> rusqlite::Result<String> {
    let key = ch
        .get("source_chapter_key")
        .or_else(|| ch.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let provided_url = ch
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let url = provided_url.clone().unwrap_or_else(|| key.clone());
    let name = ch
        .get("name")
        .or_else(|| ch.get("title"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let scanlator = ch
        .get("scanlator")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    // `None` when the payload carries no usable number (e.g. a bare mark-unread body). An
    // existing row must keep its stored number then, never be reset to 0.
    let provided_number = ch
        .get("chapter_number")
        .or_else(|| ch.get("chapter"))
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite());
    let number = provided_number.unwrap_or(0.0);
    let page_count = ch.get("page_count").and_then(|v| v.as_i64());
    let release_date = ch
        .get("release_date")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let now = now_iso();

    let resolved_mid = manga_id.map(ToString::to_string).or_else(|| {
        conn.query_row(
            "SELECT id FROM mangas WHERE source = ?1 AND slug = ?2",
            params![source, manga_slug],
            |r| r.get(0),
        )
        .ok()
    });

    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM chapters WHERE source = ?1 AND manga_slug = ?2 AND source_chapter_key = ?3",
            params![source, manga_slug, &key],
            |r| r.get(0),
        )
        .optional()?;

    if let Some(eid) = existing_id {
        conn.execute(
            "UPDATE chapters SET manga_id = COALESCE(?1, manga_id), url = COALESCE(?2, url), name = COALESCE(?3, name),
             scanlator = COALESCE(?4, scanlator), chapter_number = COALESCE(?5, chapter_number),
             page_count = COALESCE(?6, page_count), release_date = COALESCE(?7, NULLIF(release_date, '')), updated_at = ?8
             WHERE id = ?9",
            params![&resolved_mid, &provided_url, &name, &scanlator, provided_number, &page_count, &release_date, &now, &eid],
        )?;
        Ok(eid)
    } else {
        let id = new_id();
        conn.execute(
            "INSERT INTO chapters (id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator,
                                   is_read, is_bookmark, chapter_number, last_page_read, last_position_sec,
                                   page_count, fetched_at, release_date, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 0, ?9, 0, 0, ?10, ?11, ?12, ?11, ?11)",
            params![&id, source, manga_slug, &key, &resolved_mid, &url, &name, &scanlator, number, &page_count, &now, &release_date],
        )?;
        Ok(id)
    }
}

pub fn update_chapter_state(
    conn: &Connection,
    manga_slug: &str,
    chapter_key: &str,
    meta: &Value,
    is_read: Option<bool>,
    last_page_read: Option<i64>,
    position_sec: Option<i64>,
    duration_sec: Option<i64>,
) -> rusqlite::Result<usize> {
    update_chapter_state_for_user(
        conn,
        None,
        manga_slug,
        chapter_key,
        meta,
        is_read,
        last_page_read,
        position_sec,
        duration_sec,
    )
}

/// Propagates read/unread state by `chapter_number` across all peer titles in the same
/// `manga_links` group (matching Node's `chapter.service.ts::shareReadState`).
pub fn share_read_state_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    manga_id: &str,
    chapter_number: f64,
    is_read: bool,
) -> rusqlite::Result<usize> {
    // 0 means "no number" (extras/placeholders): never shared, matching Node's shareReadState.
    if !chapter_number.is_finite() || chapter_number <= 0.0 {
        return Ok(0);
    }
    let mut peers: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut primary_ids: Vec<String> = vec![manga_id.to_string()];
    if let Ok(mut stmt) = conn.prepare(
        "SELECT primary_id FROM manga_links WHERE linked_id = ?1 AND user_id IS ?2",
    ) {
        if let Ok(rows) = stmt.query_map(params![manga_id, user_id], |r| r.get::<_, String>(0)) {
            for pid in rows.flatten() {
                primary_ids.push(pid);
            }
        }
    }
    for pid in &primary_ids {
        peers.insert(pid.clone());
        if let Ok(mut stmt) = conn.prepare(
            "SELECT linked_id FROM manga_links WHERE primary_id = ?1 AND user_id IS ?2",
        ) {
            if let Ok(rows) = stmt.query_map(params![pid, user_id], |r| r.get::<_, String>(0)) {
                for lid in rows.flatten() {
                    peers.insert(lid);
                }
            }
        }
    }
    peers.remove(manga_id);
    if peers.is_empty() {
        return Ok(0);
    }

    let now = now_iso();
    let mut propagated = 0usize;
    for peer_id in peers {
        let mut stmt = conn.prepare(
            "SELECT id FROM chapters WHERE manga_id = ?1 AND chapter_number = ?2",
        )?;
        let target_cids: Vec<String> = stmt
            .query_map(params![&peer_id, chapter_number], |r| r.get(0))?
            .filter_map(Result::ok)
            .collect();
        for tcid in target_cids {
            if let Some(uid) = user_id {
                let page_reset = if is_read { None } else { Some(0i64) };
                if let Some(p) = page_reset {
                    propagated += conn.execute(
                        "INSERT INTO user_chapter_state
                         (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                         VALUES (?1, ?2, ?3, 0, 0, ?4, 0, ?5, ?5)
                         ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                           is_read = 0, last_page_read = ?4, updated_at = excluded.updated_at, edited_at = excluded.edited_at",
                        params![new_id(), uid, &tcid, p, &now],
                    )?;
                } else {
                    propagated += conn.execute(
                        "INSERT INTO user_chapter_state
                         (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                         VALUES (?1, ?2, ?3, 1, 0, 0, 0, ?4, ?4)
                         ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                           is_read = 1, updated_at = excluded.updated_at, edited_at = excluded.edited_at",
                        params![new_id(), uid, &tcid, &now],
                    )?;
                }
            } else if is_read {
                propagated += conn.execute(
                    "UPDATE chapters SET is_read = 1, updated_at = ?1 WHERE id = ?2",
                    params![&now, &tcid],
                )?;
            } else {
                propagated += conn.execute(
                    "UPDATE chapters SET is_read = 0, last_page_read = 0, updated_at = ?1 WHERE id = ?2",
                    params![&now, &tcid],
                )?;
            }
        }
    }
    Ok(propagated)
}

#[allow(clippy::too_many_arguments)]
pub fn update_chapter_state_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    manga_slug: &str,
    chapter_key: &str,
    meta: &Value,
    is_read: Option<bool>,
    last_page_read: Option<i64>,
    position_sec: Option<i64>,
    duration_sec: Option<i64>,
) -> rusqlite::Result<usize> {
    let source = meta
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let manga_id = meta.get("manga_id").and_then(|v| v.as_str());

    // Ensure the chapter row exists first.
    let mut stub = meta.clone();
    if let Some(obj) = stub.as_object_mut() {
        obj.insert("source_chapter_key".to_string(), json!(chapter_key));
    }
    let ch_id = upsert_chapter_from_value(conn, manga_id, source, manga_slug, &stub)?;
    let now = now_iso();

    let last_page_read = last_page_read.map(|p| p.max(0));
    let position_sec = position_sec.map(|p| p.max(0));
    let duration_sec = duration_sec.filter(|&d| d > 0);

    let computed_read = is_read.or_else(|| {
        if let (Some(pos), Some(dur)) = (position_sec, duration_sec) {
            if dur > 0 && (pos as f64) / (dur as f64) >= 0.9 {
                return Some(true);
            }
        }
        None
    });

    if let Some(dur) = duration_sec {
        let _ = conn.execute(
            "UPDATE chapters SET duration_sec = ?1, updated_at = ?2 WHERE id = ?3 AND (duration_sec IS NULL OR duration_sec <= 0)",
            params![dur, &now, &ch_id],
        );
    }

    let updated = if let Some(uid) = user_id {
        let existing: Option<(bool, bool, i64, i64)> = conn
            .query_row(
                "SELECT is_read, is_bookmark, last_page_read, last_position_sec
                 FROM user_chapter_state WHERE user_id = ?1 AND chapter_id = ?2",
                params![uid, &ch_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let (cur_read, cur_bm, cur_page, cur_pos) = existing.unwrap_or((false, false, 0, 0));
        let next_read = computed_read.unwrap_or(cur_read);
        let next_page = if computed_read == Some(false) {
            0
        } else {
            last_page_read.unwrap_or(cur_page)
        };
        let next_pos = position_sec.unwrap_or(cur_pos);
        conn.execute(
            "INSERT INTO user_chapter_state
             (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(user_id, chapter_id) DO UPDATE SET
               is_read = excluded.is_read,
               last_page_read = excluded.last_page_read,
               last_position_sec = excluded.last_position_sec,
               updated_at = excluded.updated_at,
               edited_at = excluded.edited_at",
            params![new_id(), uid, &ch_id, next_read, cur_bm, next_page, next_pos, &now],
        )?
    } else if let Some(r) = computed_read {
        let page = if !r { Some(0) } else { last_page_read };
        conn.execute(
            "UPDATE chapters SET is_read = ?1, last_page_read = COALESCE(?2, last_page_read),
             last_position_sec = COALESCE(?3, last_position_sec),
             duration_sec = COALESCE(?4, duration_sec), updated_at = ?5 WHERE id = ?6",
            params![r, page, position_sec, duration_sec, &now, &ch_id],
        )?
    } else {
        conn.execute(
            "UPDATE chapters SET last_page_read = COALESCE(?1, last_page_read),
             last_position_sec = COALESCE(?2, last_position_sec),
             duration_sec = COALESCE(?3, duration_sec), updated_at = ?4 WHERE id = ?5",
            params![last_page_read, position_sec, duration_sec, &now, &ch_id],
        )?
    };

    if let Some(read_flag) = computed_read {
        if let Ok((Some(mid), ch_num)) = conn.query_row::<(Option<String>, f64), _, _>(
            "SELECT manga_id, chapter_number FROM chapters WHERE id = ?1",
            params![&ch_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ) {
            let _ = share_read_state_for_user(conn, user_id, &mid, ch_num, read_flag);
        }
    }

    Ok(updated)
}

pub fn get_recent_chapters(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    get_recent_chapters_for_user(conn, None)
}

pub fn get_recent_chapters_for_user(
    conn: &Connection,
    user_id: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "source": r.get::<_, String>(1)?,
            "manga_slug": r.get::<_, String>(2)?,
            "source_chapter_key": r.get::<_, String>(3)?,
            "manga_id": r.get::<_, Option<String>>(4)?,
            "name": r.get::<_, Option<String>>(5)?,
            "chapter_number": r.get::<_, f64>(6)?,
            "is_read": r.get::<_, bool>(7)?,
            "fetched_at": sql_timestamp(r, 8),
            "created_at": sql_timestamp(r, 9),
            "manga": {
                "id": r.get::<_, Option<String>>(4)?,
                "title": r.get::<_, String>(10)?,
                "thumbnail_url": r.get::<_, String>(11)?,
                "kind": r.get::<_, String>(12)?,
            }
        }))
    };
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.name,
                    c.chapter_number, COALESCE(ucs.is_read, 0), c.fetched_at, c.created_at,
                    m.title, m.thumbnail_url, m.kind
             FROM chapters c
             JOIN mangas m ON m.id = c.manga_id
             JOIN user_library ul ON ul.manga_id = m.id AND ul.user_id = ?1 AND ul.deleted_at IS NULL
             LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?1
             ORDER BY COALESCE(c.fetched_at, c.created_at) DESC
             LIMIT 20",
        )?;
        let rows = stmt.query_map(params![uid], map_row)?.filter_map(Result::ok).collect();
        return Ok(rows);
    }
    let mut stmt = conn.prepare(
        "SELECT c.id, c.source, c.manga_slug, c.source_chapter_key, c.manga_id, c.name,
                c.chapter_number, c.is_read, c.fetched_at, c.created_at,
                m.title, m.thumbnail_url, m.kind
         FROM chapters c
         JOIN mangas m ON m.id = c.manga_id
         WHERE m.in_library = 1
         ORDER BY COALESCE(c.fetched_at, c.created_at) DESC
         LIMIT 20",
    )?;
    let rows = stmt.query_map([], map_row)?.filter_map(Result::ok).collect();
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations;

    #[test]
    fn empty_release_date_is_stored_and_read_as_null() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        migrations::ensure_schema(&conn).expect("migrations");

        let ch_id = upsert_chapter_from_value(
            &conn,
            None,
            "suwayomi-1",
            "slug-1",
            &json!({
                "id": "ch-1",
                "name": "Chapter 1",
                "chapter_number": 1,
                "release_date": ""
            }),
        )
        .expect("insert chapter");

        let raw: Option<String> = conn
            .query_row(
                "SELECT release_date FROM chapters WHERE id = ?1",
                params![&ch_id],
                |r| r.get(0),
            )
            .expect("select raw release_date");
        assert_eq!(raw, None, "empty release_date should store NULL");

        // Legacy rows that already have "" in SQLite must still serialize as JSON null.
        conn.execute(
            "UPDATE chapters SET release_date = '' WHERE id = ?1",
            params![&ch_id],
        )
        .expect("simulate legacy empty string");
        let chapters = get_chapters_for_manga(&conn, None, "slug-1", Some("suwayomi-1"))
            .expect("read chapters");
        assert_eq!(chapters.len(), 1);
        assert!(
            chapters[0]["release_date"].is_null(),
            "legacy empty release_date must read as null, got {:?}",
            chapters[0]["release_date"]
        );

        // Updating with a real timestamp replaces the legacy empty string.
        upsert_chapter_from_value(
            &conn,
            None,
            "suwayomi-1",
            "slug-1",
            &json!({
                "id": "ch-1",
                "release_date": "2026-01-02T00:00:00Z"
            }),
        )
        .expect("update chapter");
        let chapters = get_chapters_for_manga(&conn, None, "slug-1", Some("suwayomi-1"))
            .expect("read chapters after update");
        assert_eq!(chapters[0]["release_date"], "2026-01-02T00:00:00Z");
    }
}

