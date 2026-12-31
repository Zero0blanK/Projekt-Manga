use super::{new_id, now_iso, sql_timestamp};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
pub fn list_history(conn: &Connection, limit: i64, offset: i64) -> rusqlite::Result<Vec<Value>> {
    list_history_for_user(conn, None, limit, offset)
}

pub fn list_history_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> rusqlite::Result<Vec<Value>> {
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let title = r
            .get::<_, Option<String>>(12)?
            .filter(|s| !s.trim().is_empty())
            .or_else(|| r.get::<_, Option<String>>(5).ok().flatten().filter(|s| !s.trim().is_empty()))
            .unwrap_or_default();
        let thumb = r
            .get::<_, Option<String>>(13)?
            .filter(|s| !s.trim().is_empty())
            .or_else(|| r.get::<_, Option<String>>(6).ok().flatten().filter(|s| !s.trim().is_empty()))
            .unwrap_or_default();
        let chapter_name = r.get::<_, Option<String>>(16)?;
        let pages_read = r.get::<_, i64>(10).unwrap_or(0);
        let page_count = r.get::<_, Option<i64>>(20)?.unwrap_or(0);
        let last_page_read = r.get::<_, Option<i64>>(21)?.unwrap_or(pages_read);
        let is_read = r.get::<_, Option<i64>>(22)?.unwrap_or(0) != 0;
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "source": r.get::<_, String>(1)?,
            "manga_id": r.get::<_, Option<String>>(2)?,
            "manga_slug": r.get::<_, String>(3)?,
            "source_manga_id": r.get::<_, Option<String>>(4)?,
            "title": title,
            "thumbnail_url": thumb,
            "chapter_id": r.get::<_, Option<String>>(7)?,
            "read_at": sql_timestamp(r, 8),
            "last_read": sql_timestamp(r, 9),
            "pages_read": pages_read,
            "time_read": r.get::<_, i64>(11).unwrap_or(0),
            "kind": r.get::<_, Option<String>>(14)?.unwrap_or_else(|| "manga".to_string()),
            "chapter_number": r.get::<_, Option<f64>>(15)?,
            "name": chapter_name,
            "chapter_name": chapter_name,
            "source_chapter_key": r.get::<_, Option<String>>(17)?,
            "last_position_sec": r.get::<_, Option<i64>>(18)?,
            "duration_sec": r.get::<_, Option<i64>>(19)?,
            "page_count": page_count,
            "last_page_read": last_page_read,
            "is_read": is_read,
        }))
    };
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT h.id, h.source, h.manga_id, h.manga_slug, h.source_manga_id, h.title,
                    COALESCE(
                        NULLIF(h.thumbnail_url, ''),
                        (SELECT m2.thumbnail_url FROM mangas m2
                         WHERE m2.source = h.source AND m2.slug = h.manga_slug
                           AND m2.thumbnail_url IS NOT NULL AND m2.thumbnail_url != ''
                         LIMIT 1),
                        (SELECT h2.thumbnail_url FROM histories h2
                         WHERE h2.source = h.source AND h2.manga_slug = h.manga_slug
                           AND h2.thumbnail_url IS NOT NULL AND h2.thumbnail_url != ''
                         ORDER BY h2.last_read DESC LIMIT 1)
                    ) AS resolved_history_thumb,
                    h.chapter_id, h.read_at, h.last_read, h.pages_read, h.time_read,
                    m.title AS manga_title, m.thumbnail_url AS manga_thumb, m.kind,
                    c.chapter_number, c.name AS chapter_name, c.source_chapter_key,
                    COALESCE(ucs.last_position_sec, c.last_position_sec), c.duration_sec,
                    c.page_count,
                    COALESCE(ucs.last_page_read, c.last_page_read),
                    COALESCE(ucs.is_read, c.is_read)
             FROM histories h
             LEFT JOIN mangas m ON m.id = h.manga_id
             LEFT JOIN chapters c ON c.id = h.chapter_id
             LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?1
             WHERE h.user_id = ?1 AND h.deleted_at IS NULL
             ORDER BY h.last_read DESC
             LIMIT ?2 OFFSET ?3",
        )?;
        let rows = stmt.query_map(params![uid, limit, offset], map_row)?.filter_map(Result::ok).collect();
        return Ok(rows);
    }
    let mut stmt = conn.prepare(
        "SELECT h.id, h.source, h.manga_id, h.manga_slug, h.source_manga_id, h.title,
                COALESCE(
                    NULLIF(h.thumbnail_url, ''),
                    (SELECT m2.thumbnail_url FROM mangas m2
                     WHERE m2.source = h.source AND m2.slug = h.manga_slug
                       AND m2.thumbnail_url IS NOT NULL AND m2.thumbnail_url != ''
                     LIMIT 1),
                    (SELECT h2.thumbnail_url FROM histories h2
                     WHERE h2.source = h.source AND h2.manga_slug = h.manga_slug
                       AND h2.thumbnail_url IS NOT NULL AND h2.thumbnail_url != ''
                     ORDER BY h2.last_read DESC LIMIT 1)
                ) AS resolved_history_thumb,
                h.chapter_id, h.read_at, h.last_read, h.pages_read, h.time_read,
                m.title AS manga_title, m.thumbnail_url AS manga_thumb, m.kind,
                c.chapter_number, c.name AS chapter_name, c.source_chapter_key,
                c.last_position_sec, c.duration_sec,
                c.page_count, c.last_page_read, c.is_read
         FROM histories h
         LEFT JOIN mangas m ON m.id = h.manga_id
         LEFT JOIN chapters c ON c.id = h.chapter_id
         WHERE h.user_id IS NULL AND h.deleted_at IS NULL
         ORDER BY h.last_read DESC
         LIMIT ?1 OFFSET ?2",
    )?;
    let rows = stmt.query_map(params![limit, offset], map_row)?.filter_map(Result::ok).collect();
    Ok(rows)
}

pub fn add_history(conn: &Connection, body: &Value) -> rusqlite::Result<Value> {
    add_history_for_user(conn, None, body)
}

pub fn add_history_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    body: &Value,
) -> rusqlite::Result<Value> {
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("");
    let manga_slug = body.get("manga_slug").and_then(|v| v.as_str()).unwrap_or("");
    let manga_id = body
        .get("manga_id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .or_else(|| {
            conn.query_row(
                "SELECT id FROM mangas WHERE source = ?1 AND slug = ?2",
                params![source, manga_slug],
                |r| r.get(0),
            )
            .ok()
        });
    let chapter_id = body
        .get("chapter_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            let ck = body
                .get("source_chapter_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            if let Ok(existing) = conn.query_row(
                "SELECT id FROM chapters WHERE source = ?1 AND manga_slug = ?2 AND source_chapter_key = ?3",
                params![source, manga_slug, ck],
                |r| r.get::<_, String>(0),
            ) {
                return Some(existing);
            }
            // Stand up a minimal chapter row when history arrives ahead of progress writes so
            // repeated page-turns for the same chapter still upsert onto one history row.
            let cid = new_id();
            let _ = conn.execute(
                "INSERT OR IGNORE INTO chapters (id, source, manga_id, manga_slug, source_chapter_key, chapter_number, name)
                 VALUES (?1, ?2, ?3, ?4, ?5, 0, '')",
                params![&cid, source, &manga_id, manga_slug, ck],
            );
            conn.query_row(
                "SELECT id FROM chapters WHERE source = ?1 AND manga_slug = ?2 AND source_chapter_key = ?3",
                params![source, manga_slug, ck],
                |r| r.get::<_, String>(0),
            )
            .ok()
        });
    let source_manga_id = body
        .get("source_manga_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            conn.query_row(
                "SELECT source_manga_id FROM histories
                 WHERE source = ?1 AND manga_slug = ?2
                   AND source_manga_id IS NOT NULL AND source_manga_id != ''
                 ORDER BY last_read DESC LIMIT 1",
                params![source, manga_slug],
                |r| r.get(0),
            )
            .ok()
        });
    let title = body.get("title").and_then(|v| v.as_str());
    let thumbnail_url = body
        .get("thumbnail_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            conn.query_row(
                "SELECT thumbnail_url FROM histories
                 WHERE source = ?1 AND manga_slug = ?2
                   AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                 ORDER BY last_read DESC LIMIT 1",
                params![source, manga_slug],
                |r| r.get(0),
            )
            .ok()
        })
        .or_else(|| {
            conn.query_row(
                "SELECT thumbnail_url FROM mangas
                 WHERE source = ?1 AND slug = ?2
                   AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                 LIMIT 1",
                params![source, manga_slug],
                |r| r.get(0),
            )
            .ok()
        });
    let pages_read = body.get("pages_read").and_then(|v| v.as_i64()).unwrap_or(0);
    let time_read = body.get("time_read").and_then(|v| v.as_i64()).unwrap_or(0);
    let now = now_iso();

    // Upsert by (user_id, source, manga_slug, chapter_id) so multiple page turns in the same
    // chapter update one row and accumulate time_read instead of creating duplicate rows.
    let existing: Option<(String, i64, Value)> = conn
        .query_row(
            "SELECT id, time_read, read_at FROM histories
             WHERE user_id IS ?1 AND source = ?2 AND manga_slug = ?3 AND chapter_id IS ?4
             ORDER BY last_read DESC, id DESC
             LIMIT 1",
            params![user_id, source, manga_slug, &chapter_id],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1).unwrap_or(0), sql_timestamp(r, 2))),
        )
        .ok();

    if let Some((existing_id, prev_time, read_at)) = existing {
        let total_time = prev_time.saturating_add(time_read);
        let res = conn.execute(
            "UPDATE histories
             SET last_read = ?1,
                 deleted_at = NULL,
                 pages_read = ?2,
                 time_read = ?3,
                 manga_id = COALESCE(?4, manga_id),
                 source_manga_id = COALESCE(?5, source_manga_id),
                 title = COALESCE(NULLIF(?6, ''), title),
                 thumbnail_url = COALESCE(NULLIF(?7, ''), thumbnail_url),
                 sync_updated_at = ?1
             WHERE id = ?8",
            params![
                &now,
                pages_read,
                total_time,
                &manga_id,
                &source_manga_id,
                title,
                &thumbnail_url,
                &existing_id,
            ],
        );
        if let Err(err) = res {
            if err.to_string().contains("sync_updated_at") {
                conn.execute(
                    "UPDATE histories
                     SET last_read = ?1,
                         deleted_at = NULL,
                         pages_read = ?2,
                         time_read = ?3,
                         manga_id = COALESCE(?4, manga_id),
                         source_manga_id = COALESCE(?5, source_manga_id),
                         title = COALESCE(NULLIF(?6, ''), title),
                         thumbnail_url = COALESCE(NULLIF(?7, ''), thumbnail_url)
                     WHERE id = ?8",
                    params![
                        &now,
                        pages_read,
                        total_time,
                        &manga_id,
                        &source_manga_id,
                        title,
                        &thumbnail_url,
                        &existing_id,
                    ],
                )?;
            } else {
                return Err(err);
            }
        }
        return Ok(json!({
            "id": existing_id,
            "source": source,
            "manga_id": manga_id,
            "manga_slug": manga_slug,
            "source_manga_id": source_manga_id,
            "thumbnail_url": thumbnail_url,
            "chapter_id": chapter_id,
            "read_at": read_at,
            "last_read": now,
            "pages_read": pages_read,
            "time_read": total_time,
        }));
    }

    let id = new_id();
    let res = conn.execute(
        "INSERT INTO histories (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url,
                                chapter_id, user_id, read_at, last_read, pages_read, time_read, sync_updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12, ?10)",
        params![
            &id,
            source,
            &manga_id,
            manga_slug,
            &source_manga_id,
            title,
            &thumbnail_url,
            &chapter_id,
            user_id,
            &now,
            pages_read,
            time_read,
        ],
    );
    if let Err(err) = res {
        if err.to_string().contains("sync_updated_at") {
            conn.execute(
                "INSERT INTO histories (id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url,
                                        chapter_id, user_id, read_at, last_read, pages_read, time_read)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12)",
                params![
                    &id,
                    source,
                    &manga_id,
                    manga_slug,
                    &source_manga_id,
                    title,
                    &thumbnail_url,
                    &chapter_id,
                    user_id,
                    &now,
                    pages_read,
                    time_read,
                ],
            )?;
        } else {
            return Err(err);
        }
    }

    Ok(json!({
        "id": id,
        "source": source,
        "manga_id": manga_id,
        "manga_slug": manga_slug,
        "source_manga_id": source_manga_id,
        "thumbnail_url": thumbnail_url,
        "chapter_id": chapter_id,
        "read_at": now,
        "last_read": now,
        "pages_read": pages_read,
        "time_read": time_read,
    }))
}

pub fn delete_history(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    delete_history_for_user(conn, None, id)
}

pub fn delete_history_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    id: &str,
) -> rusqlite::Result<usize> {
    let now = now_iso();
    match conn.execute(
        "UPDATE histories SET deleted_at = ?1, sync_updated_at = ?1 WHERE id = ?2 AND user_id IS ?3",
        params![&now, id, user_id],
    ) {
        Ok(n) => Ok(n),
        Err(err) if err.to_string().contains("sync_updated_at") => conn.execute(
            "UPDATE histories SET deleted_at = ?1 WHERE id = ?2 AND user_id IS ?3",
            params![&now, id, user_id],
        ),
        Err(err) => Err(err),
    }
}

