use super::{
    get_chapters_for_manga_for_user, new_id, now_iso, split_genres, sql_timestamp,
    upsert_chapter_from_value,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
pub fn list_library_mangas(
    conn: &Connection,
    sort_by: Option<&str>,
    sort_order: Option<&str>,
    limit: i64,
    offset: i64,
) -> rusqlite::Result<(Vec<Value>, i64)> {
    list_library_mangas_for_user(conn, None, sort_by, sort_order, limit, offset)
}

pub fn list_library_mangas_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    sort_by: Option<&str>,
    sort_order: Option<&str>,
    limit: i64,
    offset: i64,
) -> rusqlite::Result<(Vec<Value>, i64)> {
    let total: i64 = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT COUNT(*) FROM user_library WHERE user_id = ?1 AND deleted_at IS NULL",
            params![uid],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        conn.query_row("SELECT COUNT(*) FROM mangas WHERE in_library = 1", [], |r| r.get(0))
            .unwrap_or(0)
    };

    let order_col = match sort_by.unwrap_or("updated_at") {
        "title" => "m.title",
        "created_at" => "m.created_at",
        "author" => "m.author",
        _ => "m.updated_at",
    };
    let dir = if sort_order.unwrap_or("desc").eq_ignore_ascii_case("asc") {
        "ASC"
    } else {
        "DESC"
    };

    let mut cat_map: HashMap<String, Vec<Value>> = HashMap::new();
    let cat_query = if user_id.is_some() {
        "SELECT mc.manga_id, c.id, c.name, c.key, c.kind
         FROM user_manga_category mc
         JOIN categories c ON c.id = mc.category_id
         WHERE mc.user_id = ?1 AND mc.deleted_at IS NULL AND c.user_id = ?1"
    } else {
        "SELECT mc.manga_id, c.id, c.name, c.key, c.kind
         FROM manga_categories mc
         JOIN categories c ON c.id = mc.category_id
         WHERE c.user_id IS NULL"
    };
    if let Ok(mut cstmt) = conn.prepare(cat_query) {
        let map_cat = |r: &rusqlite::Row<'_>| {
            Ok((
                r.get::<_, String>(0)?,
                json!({
                    "category_id": r.get::<_, String>(1)?,
                    "category": {
                        "id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "key": r.get::<_, String>(3)?,
                        "kind": r.get::<_, String>(4)?,
                    }
                }),
            ))
        };
        let collected: Vec<(String, Value)> = if let Some(uid) = user_id {
            cstmt.query_map(params![uid], map_cat).ok().map(|it| it.flatten().collect()).unwrap_or_default()
        } else {
            cstmt.query_map([], map_cat).ok().map(|it| it.flatten().collect()).unwrap_or_default()
        };
        for (mid, entry) in collected {
            cat_map.entry(mid).or_default().push(entry);
        }
    }

    let sql = if user_id.is_some() {
        format!(
            "SELECT m.id, m.slug, m.title, m.author, m.source, m.thumbnail_url, 1 AS in_library, m.kind,
                    m.created_at, m.updated_at,
                    d.artist, d.description, d.genres, d.status, d.rating,
                    l.is_bookmarked, l.shelf_status, l.notification_read,
                    o.title, o.author, o.description, o.status, o.cover_path, o.anilist_id,
                    COALESCE(cs.chapter_count, 0) AS chapter_count,
                    COALESCE(cs.unread_count, 0) AS unread_count,
                    cs.last_chapter_fetched_at,
                    o.updated_at,
                    tc.sha256_url
             FROM user_library ul
             JOIN mangas m ON m.id = ul.manga_id
             LEFT JOIN manga_details d ON d.manga_id = m.id
             LEFT JOIN user_manga_state l ON l.manga_id = m.id AND l.user_id = ?1
             LEFT JOIN manga_overrides o ON o.manga_id = m.id AND o.user_id = ?1
             LEFT JOIN caches tc ON tc.manga_id = m.id
             LEFT JOIN (
                 SELECT c.manga_id,
                        COUNT(*) AS chapter_count,
                        SUM(CASE WHEN COALESCE(ucs.is_read, 0) = 0 THEN 1 ELSE 0 END) AS unread_count,
                        MAX(c.fetched_at) AS last_chapter_fetched_at
                 FROM chapters c
                 LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?1
                 GROUP BY c.manga_id
             ) cs ON cs.manga_id = m.id
             WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL
             ORDER BY {order_col} {dir}
             LIMIT ?2 OFFSET ?3"
        )
    } else {
        format!(
            "SELECT m.id, m.slug, m.title, m.author, m.source, m.thumbnail_url, m.in_library, m.kind,
                    m.created_at, m.updated_at,
                    d.artist, d.description, d.genres, d.status, d.rating,
                    l.is_bookmarked, l.shelf_status, l.notification_read,
                    o.title, o.author, o.description, o.status, o.cover_path, o.anilist_id,
                    COALESCE(cs.chapter_count, 0) AS chapter_count,
                    COALESCE(cs.unread_count, 0) AS unread_count,
                    cs.last_chapter_fetched_at,
                    o.updated_at,
                    tc.sha256_url
             FROM mangas m
             LEFT JOIN manga_details d ON d.manga_id = m.id
             LEFT JOIN manga_library l ON l.manga_id = m.id
             LEFT JOIN manga_overrides o ON o.manga_id = m.id AND o.user_id IS NULL
             LEFT JOIN caches tc ON tc.manga_id = m.id
             LEFT JOIN (
                 SELECT c.manga_id,
                        COUNT(*) AS chapter_count,
                        SUM(CASE WHEN c.is_read = 0 THEN 1 ELSE 0 END) AS unread_count,
                        MAX(c.fetched_at) AS last_chapter_fetched_at
                 FROM chapters c
                 GROUP BY c.manga_id
             ) cs ON cs.manga_id = m.id
             WHERE m.in_library = 1
             ORDER BY {order_col} {dir}
             LIMIT ?1 OFFSET ?2"
        )
    };

    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let id: String = row.get(0)?;
        let catalog_title: String = row.get(2)?;
        let catalog_author: String = row.get(3)?;
        let catalog_thumb: String = row.get(5)?;
        let catalog_desc: String = row.get::<_, Option<String>>(11)?.unwrap_or_default();
        let catalog_status: String = row
            .get::<_, Option<String>>(13)?
            .unwrap_or_else(|| "ONGOING".to_string());

        let ov_title: Option<String> = row.get(18)?;
        let ov_author: Option<String> = row.get(19)?;
        let ov_desc: Option<String> = row.get(20)?;
        let ov_status: Option<String> = row.get(21)?;
        let ov_cover: Option<String> = row.get(22)?;
        let ov_anilist: Option<i64> = row.get(23)?;
        let ov_updated_at = sql_timestamp(row, 27);
        let cache_sha: Option<String> = row.get(28).ok().flatten();

        let title = ov_title.clone().unwrap_or_else(|| catalog_title.clone());
        let author = ov_author.clone().unwrap_or_else(|| catalog_author.clone());
        let description = ov_desc.clone().unwrap_or_else(|| catalog_desc.clone());
        let status = ov_status.clone().unwrap_or_else(|| catalog_status.clone());
        let genres_raw: Option<String> = row.get(12)?;
        let artist: String = row.get::<_, Option<String>>(10)?.unwrap_or_default();
        let rating: Option<f64> = row.get(14)?;

        let has_override = ov_title.is_some()
            || ov_author.is_some()
            || ov_desc.is_some()
            || ov_status.is_some()
            || ov_cover.is_some()
            || ov_anilist.is_some();

        let cats = cat_map.get(&id).cloned().unwrap_or_default();

        Ok(json!({
            "id": id,
            "slug": row.get::<_, String>(1)?,
            "title": title,
            "author": author,
            "source": row.get::<_, String>(4)?,
            "thumbnail_url": catalog_thumb,
            "in_library": row.get::<_, bool>(6)?,
            "kind": row.get::<_, String>(7)?,
            "created_at": sql_timestamp(row, 8),
            "updated_at": sql_timestamp(row, 9),
            "manga_detail": {
                "artist": artist,
                "description": description,
                "genres": genres_raw.clone().unwrap_or_default(),
                "status": status,
                "rating": rating,
            },
            "status": status,
            "description": description,
            "genres": split_genres(genres_raw),
            "artist": artist,
            "rating": rating,
            "manga_library": {
                "manga_id": id,
                "is_bookmarked": row.get::<_, Option<bool>>(15)?.unwrap_or(false),
                "shelf_status": row.get::<_, Option<String>>(16)?,
                "notification_read": row.get::<_, Option<bool>>(17)?.unwrap_or(false),
            },
            "manga_category": cats,
            "override": if has_override {
                json!({
                    "title": ov_title,
                    "author": ov_author,
                    "description": ov_desc,
                    "status": ov_status,
                    "cover_path": ov_cover,
                    "has_cover": ov_cover.is_some(),
                    "anilist_id": ov_anilist,
                    "updated_at": ov_updated_at,
                    "original": {
                        "title": catalog_title,
                        "author": catalog_author,
                        "description": if catalog_desc.is_empty() { Value::Null } else { Value::String(catalog_desc) },
                        "status": if catalog_status.is_empty() { Value::Null } else { Value::String(catalog_status) },
                    }
                })
            } else {
                Value::Null
            },
            "chapter_count": row.get::<_, i64>(24).unwrap_or(0),
            "unread_count": row.get::<_, i64>(25).unwrap_or(0),
            "last_chapter_fetched_at": sql_timestamp(row, 26),
            "cache": cache_sha.map(|sha| json!({ "sha256_url": sha })).unwrap_or(Value::Null),
        }))
    };

    let mut stmt = conn.prepare(&sql)?;
    let rows: Vec<Value> = if let Some(uid) = user_id {
        stmt.query_map(params![uid, limit, offset], map_row)?
            .filter_map(Result::ok)
            .collect()
    } else {
        stmt.query_map(params![limit, offset], map_row)?
            .filter_map(Result::ok)
            .collect()
    };

    Ok((rows, total))
}

pub fn get_manga_details_by_id(conn: &Connection, id: &str) -> rusqlite::Result<Option<Value>> {
    get_manga_details_by_id_for_user(conn, id, None)
}

pub fn get_manga_details_by_id_for_user(
    conn: &Connection,
    id: &str,
    user_id: Option<&str>,
) -> rusqlite::Result<Option<Value>> {
    let sql = if user_id.is_some() {
        "SELECT m.id, m.slug, m.title, m.author, m.source, m.thumbnail_url,
                EXISTS(SELECT 1 FROM user_library ul WHERE ul.manga_id = m.id AND ul.user_id = ?2 AND ul.deleted_at IS NULL) AS in_library,
                m.kind, m.created_at, m.updated_at,
                d.artist, d.description, d.genres, d.status, d.rating,
                l.is_bookmarked, l.shelf_status, l.notification_read,
                o.title, o.author, o.description, o.status, o.cover_path, o.anilist_id, o.updated_at,
                tc.sha256_url
         FROM mangas m
         LEFT JOIN manga_details d ON d.manga_id = m.id
         LEFT JOIN user_manga_state l ON l.manga_id = m.id AND l.user_id = ?2
         LEFT JOIN manga_overrides o ON o.manga_id = m.id AND o.user_id = ?2
         LEFT JOIN caches tc ON tc.manga_id = m.id
         WHERE m.id = ?1"
    } else {
        "SELECT m.id, m.slug, m.title, m.author, m.source, m.thumbnail_url, m.in_library, m.kind,
                m.created_at, m.updated_at,
                d.artist, d.description, d.genres, d.status, d.rating,
                l.is_bookmarked, l.shelf_status, l.notification_read,
                o.title, o.author, o.description, o.status, o.cover_path, o.anilist_id, o.updated_at,
                tc.sha256_url
         FROM mangas m
         LEFT JOIN manga_details d ON d.manga_id = m.id
         LEFT JOIN manga_library l ON l.manga_id = m.id
         LEFT JOIN manga_overrides o ON o.manga_id = m.id AND o.user_id IS NULL
         LEFT JOIN caches tc ON tc.manga_id = m.id
         WHERE m.id = ?1"
    };

    let mut stmt = conn.prepare(sql)?;
    let mut rows = if let Some(uid) = user_id {
        stmt.query(params![id, uid])?
    } else {
        stmt.query(params![id])?
    };
    let Some(row) = rows.next()? else {
        return Ok(None);
    };

    let manga_id: String = row.get(0)?;
    let slug: String = row.get(1)?;
    let source: String = row.get(4)?;
    let catalog_title: String = row.get(2)?;
    let catalog_author: String = row.get(3)?;
    let catalog_thumb: String = row.get(5)?;
    let catalog_desc: String = row.get::<_, Option<String>>(11)?.unwrap_or_default();
    let catalog_status: String = row
        .get::<_, Option<String>>(13)?
        .unwrap_or_else(|| "ONGOING".to_string());
    let genres_raw: Option<String> = row.get(12)?;
    let artist: String = row.get::<_, Option<String>>(10)?.unwrap_or_default();
    let rating: Option<f64> = row.get(14)?;

    let ov_title: Option<String> = row.get(18)?;
    let ov_author: Option<String> = row.get(19)?;
    let ov_desc: Option<String> = row.get(20)?;
    let ov_status: Option<String> = row.get(21)?;
    let ov_cover: Option<String> = row.get(22)?;
    let ov_anilist: Option<i64> = row.get(23)?;
    let ov_updated_at = sql_timestamp(row, 24);
    let cache_sha: Option<String> = row.get(25).ok().flatten();

    let has_override = ov_title.is_some()
        || ov_author.is_some()
        || ov_desc.is_some()
        || ov_status.is_some()
        || ov_cover.is_some()
        || ov_anilist.is_some();

    let chapters = get_chapters_for_manga_for_user(conn, Some(&manga_id), &slug, Some(&source), user_id)?;

    let cats: Vec<Value> = if let Some(uid) = user_id {
        let mut cstmt = conn.prepare(
            "SELECT c.id, c.name, c.key, c.kind
             FROM user_manga_category mc
             JOIN categories c ON c.id = mc.category_id
             WHERE mc.manga_id = ?1 AND mc.user_id = ?2 AND mc.deleted_at IS NULL AND c.user_id = ?2",
        )?;
        let rows: Vec<Value> = cstmt
            .query_map(params![&manga_id, uid], |r| {
                Ok(json!({
                    "category_id": r.get::<_, String>(0)?,
                    "category": {
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "key": r.get::<_, String>(2)?,
                        "kind": r.get::<_, String>(3)?,
                    }
                }))
            })?
            .filter_map(Result::ok)
            .collect();
        rows
    } else {
        let mut cstmt = conn.prepare(
            "SELECT c.id, c.name, c.key, c.kind
             FROM manga_categories mc
             JOIN categories c ON c.id = mc.category_id
             WHERE mc.manga_id = ?1 AND c.user_id IS NULL",
        )?;
        let rows: Vec<Value> = cstmt
            .query_map(params![&manga_id], |r| {
                Ok(json!({
                    "category_id": r.get::<_, String>(0)?,
                    "category": {
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "key": r.get::<_, String>(2)?,
                        "kind": r.get::<_, String>(3)?,
                    }
                }))
            })?
            .filter_map(Result::ok)
            .collect();
        rows
    };

    let raw_kind = row.get::<_, String>(7)?;
    let resolved_kind = if source.starts_with("aniyomi-") {
        "anime".to_string()
    } else {
        raw_kind
    };
    Ok(Some(json!({
        "id": manga_id,
        "slug": slug,
        "title": ov_title.clone().unwrap_or_else(|| catalog_title.clone()),
        "author": ov_author.clone().unwrap_or_else(|| catalog_author.clone()),
        "source": source,
        "thumbnail_url": catalog_thumb,
        "in_library": row.get::<_, bool>(6)?,
        "kind": resolved_kind,
        "created_at": sql_timestamp(row, 8),
        "updated_at": sql_timestamp(row, 9),
        "manga_detail": {
            "artist": artist,
            "description": ov_desc.clone().unwrap_or_else(|| catalog_desc.clone()),
            "genres": genres_raw.clone().unwrap_or_default(),
            "status": ov_status.clone().unwrap_or_else(|| catalog_status.clone()),
            "rating": rating,
        },
        "status": ov_status.clone().unwrap_or_else(|| catalog_status.clone()),
        "description": ov_desc.clone().unwrap_or_else(|| catalog_desc.clone()),
        "genres": genres_raw.unwrap_or_default(),
        "artist": artist,
        "rating": rating,
        "manga_library": {
            "manga_id": manga_id,
            "is_bookmarked": row.get::<_, Option<bool>>(15)?.unwrap_or(false),
            "shelf_status": row.get::<_, Option<String>>(16)?,
            "notification_read": row.get::<_, Option<bool>>(17)?.unwrap_or(false),
        },
        "manga_category": cats,
        "override": if has_override {
            json!({
                "title": ov_title,
                "author": ov_author,
                "description": ov_desc,
                "status": ov_status,
                "cover_path": ov_cover,
                "has_cover": ov_cover.is_some(),
                "anilist_id": ov_anilist,
                "updated_at": ov_updated_at,
                "original": {
                    "title": catalog_title,
                    "author": catalog_author,
                    "description": if catalog_desc.is_empty() { Value::Null } else { Value::String(catalog_desc) },
                    "status": if catalog_status.is_empty() { Value::Null } else { Value::String(catalog_status) },
                }
            })
        } else {
            Value::Null
        },
        "chapters": chapters,
        "chapter": chapters,
        "cache": cache_sha.map(|sha| json!({ "sha256_url": sha })).unwrap_or(Value::Null),
    })))
}

pub fn add_or_upsert_manga(conn: &Connection, payload: &Value) -> rusqlite::Result<(Value, bool)> {
    let source = payload
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let slug = payload
        .get("slug")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if source.is_empty() || slug.is_empty() || source.contains('\0') || slug.contains('\0') {
        return Err(rusqlite::Error::InvalidParameterName(
            "source and slug must be non-empty strings without NUL bytes".into(),
        ));
    }
    let title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Untitled")
        .trim()
        .to_string();
    let author = payload
        .get("author")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .trim()
        .to_string();
    let artist = payload
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown")
        .trim()
        .to_string();
    let thumbnail_url = payload
        .get("thumbnail_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let description = payload
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let genres = match payload.get("genres") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str())
            .collect::<Vec<_>>()
            .join(", "),
        _ => String::new(),
    };
    let status = payload
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("ONGOING")
        .to_string();
    let explicit_kind = payload
        .get("kind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let kind = if explicit_kind == Some("anime") || source.starts_with("aniyomi-") {
        "anime".to_string()
    } else {
        explicit_kind.unwrap_or("manga").to_string()
    };
    let in_library = payload
        .get("in_library")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let now = now_iso();

    let existing: Option<(String, bool)> = conn
        .query_row(
            "SELECT id, in_library FROM mangas WHERE source = ?1 AND slug = ?2",
            params![&source, &slug],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    let (manga_id, created) = if let Some((eid, already_in_lib)) = existing {
        if in_library && !already_in_lib {
            conn.execute(
                "UPDATE mangas SET in_library = 1, title = ?1, author = ?2, thumbnail_url = ?3, updated_at = ?4 WHERE id = ?5",
                params![&title, &author, &thumbnail_url, &now, &eid],
            )?;
        }
        (eid, false)
    } else {
        let id = new_id();
        conn.execute(
            "INSERT INTO mangas (id, slug, title, author, source, thumbnail_url, in_library, kind, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
            params![&id, &slug, &title, &author, &source, &thumbnail_url, in_library, &kind, &now],
        )?;
        let detail_id = new_id();
        conn.execute(
            "INSERT INTO manga_details (id, manga_id, artist, description, genres, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![&detail_id, &id, &artist, &description, &genres, &status, &now],
        )?;
        if in_library {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
                 VALUES (?1, 0, 'READING', 0, ?2, ?2)",
                params![&id, &now],
            );
        }
        (id, true)
    };

    // Insert initial chapters if provided in payload.
    if let Some(ch_arr) = payload.get("chapters").and_then(|v| v.as_array()) {
        for ch in ch_arr {
            let _ = upsert_chapter_from_value(conn, Some(&manga_id), &source, &slug, ch);
        }
    }

    let row = get_manga_details_by_id(conn, &manga_id)?
        .unwrap_or_else(|| json!({ "id": manga_id, "slug": slug, "source": source, "title": title, "in_library": in_library }));
    Ok((row, created))
}

pub fn add_or_upsert_manga_for_user(
    conn: &Connection,
    payload: &Value,
    user_id: Option<&str>,
) -> rusqlite::Result<(Value, bool)> {
    let in_library = payload
        .get("in_library")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let catalog_payload;
    let effective_payload = if user_id.is_some() {
        catalog_payload = match payload.as_object() {
            Some(obj) => {
                let mut cloned = obj.clone();
                cloned.insert("in_library".to_string(), json!(false));
                Value::Object(cloned)
            }
            None => payload.clone(),
        };
        &catalog_payload
    } else {
        payload
    };
    let (row, created) = add_or_upsert_manga(conn, effective_payload)?;
    if let (Some(uid), Some(manga_id)) = (user_id, row.get("id").and_then(|v| v.as_str())) {
        let now = now_iso();
        if in_library {
            conn.execute(
                "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, NULL)
                 ON CONFLICT(user_id, manga_id) DO UPDATE SET updated_at = excluded.updated_at, deleted_at = NULL",
                params![new_id(), uid, manga_id, &now],
            )?;
            let _ = conn.execute(
                "INSERT OR IGNORE INTO user_manga_state
                 (id, user_id, manga_id, is_bookmarked, shelf_status, notification_read, updated_at, edited_at)
                 VALUES (?1, ?2, ?3, 0, NULL, 0, ?4, ?4)",
                params![new_id(), uid, manga_id, &now],
            );
        }
        let refreshed = get_manga_details_by_id_for_user(conn, manga_id, Some(uid))?.unwrap_or(row);
        return Ok((refreshed, created));
    }
    Ok((row, created))
}

pub fn set_manga_in_library(
    conn: &Connection,
    manga_id: &str,
    in_library: bool,
) -> rusqlite::Result<Option<Value>> {
    set_manga_in_library_for_user(conn, manga_id, in_library, None)
}

pub fn set_manga_in_library_for_user(
    conn: &Connection,
    manga_id: &str,
    in_library: bool,
    user_id: Option<&str>,
) -> rusqlite::Result<Option<Value>> {
    let now = now_iso();
    if let Some(uid) = user_id {
        let exists: bool = conn
            .query_row("SELECT 1 FROM mangas WHERE id = ?1", params![manga_id], |_| Ok(true))
            .optional()?
            .unwrap_or(false);
        if !exists {
            return Ok(None);
        }
        let deleted_at = if in_library { None } else { Some(now.as_str()) };
        conn.execute(
            "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?4, ?5)
             ON CONFLICT(user_id, manga_id) DO UPDATE SET updated_at = excluded.updated_at, deleted_at = excluded.deleted_at",
            params![new_id(), uid, manga_id, &now, deleted_at],
        )?;
        if in_library {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO user_manga_state
                 (id, user_id, manga_id, is_bookmarked, shelf_status, notification_read, updated_at, edited_at)
                 VALUES (?1, ?2, ?3, 0, NULL, 0, ?4, ?4)",
                params![new_id(), uid, manga_id, &now],
            );
        }
        return get_manga_details_by_id_for_user(conn, manga_id, Some(uid));
    }

    let changed = conn.execute(
        "UPDATE mangas SET in_library = ?1, updated_at = ?2 WHERE id = ?3",
        params![in_library, &now, manga_id],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    if in_library {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
             VALUES (?1, 0, NULL, 0, ?2, ?2)",
            params![manga_id, &now],
        );
    }
    get_manga_details_by_id(conn, manga_id)
}

pub fn delete_manga(conn: &Connection, manga_id: &str) -> rusqlite::Result<usize> {
    delete_manga_for_user(conn, manga_id, None)
}

pub fn delete_manga_for_user(
    conn: &Connection,
    manga_id: &str,
    user_id: Option<&str>,
) -> rusqlite::Result<usize> {
    if let Some(uid) = user_id {
        let _ = set_manga_in_library_for_user(conn, manga_id, false, Some(uid))?;
        return Ok(1);
    }
    let now = now_iso();
    let changed = conn.execute(
        "UPDATE mangas SET in_library = 0, updated_at = ?1 WHERE id = ?2",
        params![&now, manga_id],
    )?;
    let _ = conn.execute("DELETE FROM manga_library WHERE manga_id = ?1", params![manga_id]);
    let _ = conn.execute("DELETE FROM manga_categories WHERE manga_id = ?1", params![manga_id]);
    let deleted = conn.execute(
        "DELETE FROM mangas WHERE id = ?1
         AND NOT EXISTS(SELECT 1 FROM user_library WHERE manga_id = ?1)
         AND NOT EXISTS(SELECT 1 FROM user_manga_state WHERE manga_id = ?1)
         AND NOT EXISTS(SELECT 1 FROM tracker_links WHERE manga_id = ?1)
         AND NOT EXISTS(SELECT 1 FROM histories WHERE manga_id = ?1 AND user_id IS NOT NULL)
         AND NOT EXISTS(SELECT 1 FROM downloads WHERE manga_id = ?1)",
        params![manga_id],
    )?;
    if deleted > 0 {
        return Ok(deleted);
    }
    Ok(changed)
}

pub fn get_library_states(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    get_library_states_for_user(conn, None)
}

pub fn get_library_states_for_user(
    conn: &Connection,
    user_id: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT manga_id, is_bookmarked, shelf_status, notification_read, updated_at, score
             FROM user_manga_state WHERE user_id = ?1",
        )?;
        let rows = stmt
            .query_map(params![uid], |r| {
                Ok(json!({
                    "manga_id": r.get::<_, String>(0)?,
                    "is_bookmarked": r.get::<_, bool>(1)?,
                    "shelf_status": r.get::<_, Option<String>>(2)?,
                    "notification_read": r.get::<_, bool>(3)?,
                    "updated_at": sql_timestamp(r, 4),
                    "score": r.get::<_, Option<f64>>(5)?,
                }))
            })?
            .filter_map(Result::ok)
            .collect();
        return Ok(rows);
    }
    let mut stmt = conn.prepare(
        "SELECT manga_id, is_bookmarked, shelf_status, notification_read, updated_at
         FROM manga_library",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "manga_id": r.get::<_, String>(0)?,
                "is_bookmarked": r.get::<_, bool>(1)?,
                "shelf_status": r.get::<_, Option<String>>(2)?,
                "notification_read": r.get::<_, bool>(3)?,
                "updated_at": sql_timestamp(r, 4),
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn upsert_library_state(
    conn: &Connection,
    manga_id: &str,
    patch: &Value,
) -> rusqlite::Result<Value> {
    upsert_library_state_for_user(conn, manga_id, patch, None)
}

pub fn upsert_library_state_for_user(
    conn: &Connection,
    manga_id: &str,
    patch: &Value,
    user_id: Option<&str>,
) -> rusqlite::Result<Value> {
    let now = now_iso();
    if let Some(uid) = user_id {
        let existing: Option<(bool, Option<String>, bool, Option<f64>)> = conn
            .query_row(
                "SELECT is_bookmarked, shelf_status, notification_read, score
                 FROM user_manga_state WHERE user_id = ?1 AND manga_id = ?2",
                params![uid, manga_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let (cur_bm, cur_shelf, cur_notif, cur_score) = existing.unwrap_or((false, None, false, None));
        let next_bm = patch.get("is_bookmarked").and_then(|v| v.as_bool()).unwrap_or(cur_bm);
        let next_shelf = match patch.get("shelf_status") {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Null) => None,
            _ => cur_shelf,
        };
        let next_notif = patch.get("notification_read").and_then(|v| v.as_bool()).unwrap_or(cur_notif);
        let next_score = match patch.get("score").or_else(|| patch.get("rating")) {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::Null) => None,
            _ => cur_score,
        };
        conn.execute(
            "INSERT INTO user_manga_state
             (id, user_id, manga_id, is_bookmarked, shelf_status, score, notification_read, updated_at, edited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(user_id, manga_id) DO UPDATE SET
               is_bookmarked = excluded.is_bookmarked,
               shelf_status = excluded.shelf_status,
               score = excluded.score,
               notification_read = excluded.notification_read,
               updated_at = excluded.updated_at,
               edited_at = excluded.edited_at",
            params![new_id(), uid, manga_id, next_bm, &next_shelf, next_score, next_notif, &now],
        )?;
        return Ok(json!({
            "manga_id": manga_id,
            "is_bookmarked": next_bm,
            "shelf_status": next_shelf,
            "score": next_score,
            "notification_read": next_notif,
            "updated_at": now,
        }));
    }

    let existing: Option<(bool, Option<String>, bool)> = conn
        .query_row(
            "SELECT is_bookmarked, shelf_status, notification_read FROM manga_library WHERE manga_id = ?1",
            params![manga_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;

    let (cur_bm, cur_shelf, cur_notif) = existing.unwrap_or((false, None, false));
    let next_bm = patch
        .get("is_bookmarked")
        .and_then(|v| v.as_bool())
        .unwrap_or(cur_bm);
    let next_shelf = match patch.get("shelf_status") {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Null) => None,
        _ => cur_shelf,
    };
    let next_notif = patch
        .get("notification_read")
        .and_then(|v| v.as_bool())
        .unwrap_or(cur_notif);

    conn.execute(
        "INSERT INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(manga_id) DO UPDATE SET
           is_bookmarked = excluded.is_bookmarked,
           shelf_status = excluded.shelf_status,
           notification_read = excluded.notification_read,
           updated_at = excluded.updated_at",
        params![manga_id, next_bm, &next_shelf, next_notif, &now],
    )?;

    if let Some(rating) = patch.get("rating") {
        if let Some(num) = rating.as_f64() {
            let _ = conn.execute(
                "UPDATE manga_details SET rating = ?1, updated_at = ?2 WHERE manga_id = ?3",
                params![num, &now, manga_id],
            );
        } else if rating.is_null() {
            let _ = conn.execute(
                "UPDATE manga_details SET rating = NULL, updated_at = ?1 WHERE manga_id = ?2",
                params![&now, manga_id],
            );
        }
    }

    Ok(json!({
        "manga_id": manga_id,
        "is_bookmarked": next_bm,
        "shelf_status": next_shelf,
        "notification_read": next_notif,
        "updated_at": now,
    }))
}

pub fn upsert_manga_override(
    conn: &Connection,
    manga_id: &str,
    patch: &Value,
) -> rusqlite::Result<Value> {
    upsert_manga_override_for_user(conn, manga_id, patch, None)
}

pub fn upsert_manga_override_for_user(
    conn: &Connection,
    manga_id: &str,
    patch: &Value,
    user_id: Option<&str>,
) -> rusqlite::Result<Value> {
    let now = now_iso();
    let existing: Option<(String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<i64>)> = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT id, title, author, description, status, cover_path, anilist_id
             FROM manga_overrides WHERE manga_id = ?1 AND user_id = ?2",
            params![manga_id, uid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?
    } else {
        conn.query_row(
            "SELECT id, title, author, description, status, cover_path, anilist_id
             FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL",
            params![manga_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?
    };

    let merge_str = |key: &str, cur: Option<String>| -> Option<String> {
        match patch.get(key) {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(Value::Null) | Some(Value::String(_)) => None,
            _ => cur,
        }
    };

    let (id, cur_t, cur_a, cur_d, cur_s, cur_c, cur_al) = existing
        .unwrap_or_else(|| (new_id(), None, None, None, None, None, None));

    let next_t = merge_str("title", cur_t);
    let next_a = merge_str("author", cur_a);
    let next_d = merge_str("description", cur_d);
    let next_s = merge_str("status", cur_s);
    let next_c = merge_str("cover_path", cur_c);
    let next_al = match patch.get("anilist_id") {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::Null) => None,
        _ => cur_al,
    };

    if let Some(uid) = user_id {
        conn.execute(
            "INSERT INTO manga_overrides (id, manga_id, user_id, title, author, description, status, cover_path, anilist_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(manga_id, user_id) DO UPDATE SET
               title = excluded.title,
               author = excluded.author,
               description = excluded.description,
               status = excluded.status,
               cover_path = excluded.cover_path,
               anilist_id = excluded.anilist_id,
               updated_at = excluded.updated_at",
            params![&id, manga_id, uid, &next_t, &next_a, &next_d, &next_s, &next_c, &next_al, &now],
        )?;
    } else {
        conn.execute(
            "INSERT INTO manga_overrides (id, manga_id, user_id, title, author, description, status, cover_path, anilist_id, updated_at)
             VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(manga_id) WHERE user_id IS NULL DO UPDATE SET
               title = excluded.title,
               author = excluded.author,
               description = excluded.description,
               status = excluded.status,
               cover_path = excluded.cover_path,
               anilist_id = excluded.anilist_id,
               updated_at = excluded.updated_at",
            params![&id, manga_id, &next_t, &next_a, &next_d, &next_s, &next_c, &next_al, &now],
        )?;
    }

    Ok(json!({
        "id": id,
        "manga_id": manga_id,
        "title": next_t,
        "author": next_a,
        "description": next_d,
        "status": next_s,
        "cover_path": next_c,
        "has_cover": next_c.is_some(),
        "anilist_id": next_al,
        "updated_at": now,
    }))
}

pub fn delete_manga_override(conn: &Connection, manga_id: &str) -> rusqlite::Result<()> {
    delete_manga_override_for_user(conn, manga_id, None)
}

pub fn delete_manga_override_for_user(
    conn: &Connection,
    manga_id: &str,
    user_id: Option<&str>,
) -> rusqlite::Result<()> {
    if let Some(uid) = user_id {
        conn.execute(
            "DELETE FROM manga_overrides WHERE manga_id = ?1 AND user_id = ?2",
            params![manga_id, uid],
        )?;
    } else {
        conn.execute(
            "DELETE FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL",
            params![manga_id],
        )?;
    }
    Ok(())
}

