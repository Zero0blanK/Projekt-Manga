//! Full SQLite read/write persistence layer directly compatible with the Prisma `projektmanga.db` schema.

use crate::sandbox_pool::InstalledSourceSpec;
use chrono::Utc;
use rand::RngExt;
use rusqlite::{params, types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

pub fn open_db(db_path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.pragma_update(None, "temp_store", "MEMORY");
    let _ = conn.pragma_update(None, "cache_size", -16000);
    let _ = conn.pragma_update(None, "mmap_size", 67_108_864);
    let _ = conn.pragma_update(None, "busy_timeout", 10000);
    let _ = conn.pragma_update(None, "foreign_keys", "ON");
    Ok(conn)
}

pub fn new_id() -> String {
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::rng();
    let ts = Utc::now().timestamp_millis();
    let mut s = format!("c{:x}", ts);
    for _ in 0..12 {
        let idx = rng.random_range(0..CHARS.len());
        s.push(CHARS[idx] as char);
    }
    s
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn sql_timestamp(row: &rusqlite::Row<'_>, idx: usize) -> Value {
    match row.get_ref(idx) {
        Ok(ValueRef::Text(s)) => Value::String(String::from_utf8_lossy(s).into_owned()),
        Ok(ValueRef::Integer(ms)) => {
            if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
                Value::String(dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            } else {
                Value::Number(ms.into())
            }
        }
        _ => Value::Null,
    }
}

pub fn canonical_category_key(name: &str) -> String {
    name.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
}

fn split_genres(raw: Option<String>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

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
             page_count = COALESCE(?6, page_count), updated_at = ?7
             WHERE id = ?8",
            params![&resolved_mid, &provided_url, &name, &scanlator, provided_number, &page_count, &now, &eid],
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

pub fn list_categories(conn: &Connection, kind: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    list_categories_for_user(conn, None, kind)
}

pub fn list_categories_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    kind: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "key": r.get::<_, String>(2)?,
            "kind": r.get::<_, String>(3)?,
            "created_at": sql_timestamp(r, 4),
            "updated_at": sql_timestamp(r, 5),
        }))
    };
    if let Some(uid) = user_id {
        return if let Some(k) = kind {
            let mut stmt = conn.prepare(
                "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id = ?1 AND kind = ?2 ORDER BY name ASC",
            )?;
            let rows = stmt.query_map(params![uid, k], map_row)?.filter_map(Result::ok).collect();
            Ok(rows)
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id = ?1 ORDER BY name ASC",
            )?;
            let rows = stmt.query_map(params![uid], map_row)?.filter_map(Result::ok).collect();
            Ok(rows)
        };
    }
    let sql = if kind.is_some() {
        "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id IS NULL AND kind = ?1 ORDER BY name ASC"
    } else {
        "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id IS NULL ORDER BY name ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows: Vec<Value> = if let Some(k) = kind {
        stmt.query_map(params![k], map_row)?.filter_map(Result::ok).collect()
    } else {
        stmt.query_map([], map_row)?.filter_map(Result::ok).collect()
    };
    Ok(rows)
}

pub fn list_category_state(conn: &Connection, kind: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    list_category_state_for_user(conn, None, kind)
}

pub fn list_category_state_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    kind: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let cats = list_categories_for_user(conn, user_id, kind)?;
    let mut members: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT category_id, manga_id FROM user_manga_category WHERE user_id = ?1 AND deleted_at IS NULL",
        )?;
        for pair in stmt
            .query_map(params![uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            members.entry(pair.0).or_default().push(pair.1);
        }
    } else {
        let mut stmt = conn.prepare("SELECT category_id, manga_id FROM manga_categories")?;
        for pair in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            members.entry(pair.0).or_default().push(pair.1);
        }
    }
    Ok(cats
        .into_iter()
        .map(|mut c| {
            let cid = c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let ids = members.remove(&cid).unwrap_or_default();
            if let Some(obj) = c.as_object_mut() {
                obj.insert("manga_ids".to_string(), json!(ids));
            }
            c
        })
        .collect())
}

pub fn add_category(conn: &Connection, name: &str, kind: &str) -> rusqlite::Result<Value> {
    add_category_for_user(conn, None, name, kind)
}

pub fn add_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    name: &str,
    kind: &str,
) -> rusqlite::Result<Value> {
    let trimmed = name.trim();
    let key = canonical_category_key(trimmed);
    let now = now_iso();
    let existing_id: Option<String> = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT id FROM categories WHERE user_id = ?1 AND kind = ?2 AND key = ?3",
            params![uid, kind, &key],
            |r| r.get(0),
        )
        .optional()?
    } else {
        conn.query_row(
            "SELECT id FROM categories WHERE user_id IS NULL AND kind = ?1 AND key = ?2",
            params![kind, &key],
            |r| r.get(0),
        )
        .optional()?
    };
    if let Some(existing_id) = existing_id {
        return Ok(json!({
            "id": existing_id,
            "name": trimmed,
            "key": key,
            "kind": kind,
            "created_at": now,
            "updated_at": now,
        }));
    }
    let id = new_id();
    conn.execute(
        "INSERT INTO categories (id, user_id, kind, name, key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![&id, user_id, kind, trimmed, &key, &now],
    )?;
    Ok(json!({
        "id": id,
        "name": trimmed,
        "key": key,
        "kind": kind,
        "created_at": now,
        "updated_at": now,
    }))
}

pub fn update_category(conn: &Connection, id: &str, name: &str) -> rusqlite::Result<Option<Value>> {
    update_category_for_user(conn, None, id, name)
}

pub fn update_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    id: &str,
    name: &str,
) -> rusqlite::Result<Option<Value>> {
    let trimmed = name.trim();
    let key = canonical_category_key(trimmed);
    let now = now_iso();
    let n = conn.execute(
        "UPDATE categories SET name = ?1, key = ?2, updated_at = ?3 WHERE id = ?4 AND user_id IS ?5",
        params![trimmed, &key, &now, id, user_id],
    )?;
    if n == 0 {
        return Ok(None);
    }
    let kind: String = conn
        .query_row("SELECT kind FROM categories WHERE id = ?1", params![id], |r| r.get(0))
        .unwrap_or_else(|_| "manga".to_string());
    Ok(Some(json!({
        "id": id,
        "name": trimmed,
        "key": key,
        "kind": kind,
        "updated_at": now,
    })))
}

pub fn delete_category(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    delete_category_for_user(conn, None, id)
}

pub fn delete_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    id: &str,
) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM categories WHERE id = ?1 AND user_id IS ?2",
        params![id, user_id],
    )
}

pub fn set_category_membership(
    conn: &Connection,
    category_id: &str,
    manga_id: &str,
    member: bool,
) -> rusqlite::Result<()> {
    set_category_membership_for_user(conn, None, category_id, manga_id, member)
}

pub fn set_category_membership_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    category_id: &str,
    manga_id: &str,
    member: bool,
) -> rusqlite::Result<()> {
    let owned: bool = conn
        .query_row(
            "SELECT 1 FROM categories WHERE id = ?1 AND user_id IS ?2",
            params![category_id, user_id],
            |_| Ok(true),
        )
        .optional()?
        .unwrap_or(false);
    if !owned {
        return Ok(());
    }
    if let Some(uid) = user_id {
        let now = now_iso();
        let deleted_at = if member { None } else { Some(now.as_str()) };
        conn.execute(
            "INSERT INTO user_manga_category (id, user_id, manga_id, category_id, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_id, manga_id, category_id) DO UPDATE SET
               updated_at = excluded.updated_at,
               deleted_at = excluded.deleted_at",
            params![new_id(), uid, manga_id, category_id, &now, deleted_at],
        )?;
        return Ok(());
    }
    if member {
        conn.execute(
            "INSERT OR IGNORE INTO manga_categories (manga_id, category_id) VALUES (?1, ?2)",
            params![manga_id, category_id],
        )?;
    } else {
        conn.execute(
            "DELETE FROM manga_categories WHERE manga_id = ?1 AND category_id = ?2",
            params![manga_id, category_id],
        )?;
    }
    Ok(())
}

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

pub fn list_installed_extensions_raw(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT id, repository_id, source_key, name, lang, base_url, is_nsfw, content_rating,
                kind, allowed_hosts, version, api_version, version_code, entry_url, description,
                homepage, icon_url, source_code_hash, installed_at, updated_at, enabled
         FROM installed_extensions
         ORDER BY name ASC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            let allowed_raw: String = r.get::<_, Option<String>>(9)?.unwrap_or_else(|| "[]".into());
            let allowed: Value = serde_json::from_str(&allowed_raw).unwrap_or_else(|_| json!([]));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "repository_id": r.get::<_, String>(1)?,
                "source_key": r.get::<_, String>(2)?,
                "name": r.get::<_, String>(3)?,
                "lang": r.get::<_, String>(4)?,
                "base_url": r.get::<_, String>(5)?,
                "is_nsfw": r.get::<_, bool>(6)?,
                "content_rating": r.get::<_, Option<String>>(7)?,
                "kind": r.get::<_, Option<String>>(8)?.unwrap_or_else(|| "manga".to_string()),
                "allowed_hosts": allowed,
                "version": r.get::<_, String>(10)?,
                "api_version": r.get::<_, i64>(11).unwrap_or(1),
                "version_code": r.get::<_, Option<i64>>(12)?,
                "entry_url": r.get::<_, String>(13)?,
                "description": r.get::<_, Option<String>>(14)?,
                "homepage": r.get::<_, Option<String>>(15)?,
                "icon_url": r.get::<_, Option<String>>(16)?,
                "source_code_hash": r.get::<_, String>(17)?,
                "installed_at": sql_timestamp(r, 18),
                "updated_at": sql_timestamp(r, 19),
                "enabled": r.get::<_, bool>(20)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn list_installed_source_specs(conn: &Connection) -> rusqlite::Result<Vec<InstalledSourceSpec>> {
    let mut stmt = conn.prepare(
        "SELECT id, source_key, name, lang, base_url, is_nsfw, kind, source_code_hash, allowed_hosts
         FROM installed_extensions
         WHERE enabled = 1
         ORDER BY name ASC",
    )?;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for row in stmt.query_map([], |r| {
        let allowed_raw: String = r.get::<_, Option<String>>(8)?.unwrap_or_else(|| "[]".into());
        let allowed_hosts: Vec<String> = serde_json::from_str(&allowed_raw).unwrap_or_default();
        Ok(InstalledSourceSpec {
            installed_id: r.get(0)?,
            source_key: r.get(1)?,
            name: r.get(2)?,
            lang: r.get(3)?,
            base_url: r.get(4)?,
            is_nsfw: r.get(5)?,
            kind: r.get::<_, Option<String>>(6)?.unwrap_or_else(|| "manga".into()),
            source_code_hash: r.get(7)?,
            allowed_hosts,
        })
    })? {
        if let Ok(spec) = row {
            if seen.insert(spec.source_key.clone()) {
                out.push(spec);
            }
        }
    }
    Ok(out)
}

pub fn get_source_spec(conn: &Connection, source_key: &str) -> rusqlite::Result<Option<InstalledSourceSpec>> {
    Ok(list_installed_source_specs(conn)?
        .into_iter()
        .find(|s| s.source_key == source_key))
}

pub fn list_update_logs(conn: &Connection, limit: i64) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT u.id, u.source_id, u.manga_id, u.kind, u.message, u.detail, u.created_at, m.title
         FROM update_logs u
         LEFT JOIN mangas m ON m.id = u.manga_id
         ORDER BY u.created_at DESC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![limit], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "source_id": r.get::<_, String>(1)?,
                "manga_id": r.get::<_, Option<String>>(2)?,
                "kind": r.get::<_, String>(3)?,
                "message": r.get::<_, String>(4)?,
                "detail": r.get::<_, String>(5)?,
                "created_at": sql_timestamp(r, 6),
                "manga_title": r.get::<_, Option<String>>(7)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn record_update_log(
    conn: &Connection,
    source_id: &str,
    manga_id: Option<&str>,
    kind: &str,
    message: &str,
    detail: &str,
) -> rusqlite::Result<()> {
    let id = new_id();
    let now = now_iso();
    conn.execute(
        "INSERT INTO update_logs (id, source_id, manga_id, kind, message, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![&id, source_id, manga_id, kind, message, detail, &now],
    )?;
    Ok(())
}

pub fn list_repositories(conn: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, url, format, added_at, last_fetched_at, enabled
         FROM extension_repositories
         ORDER BY added_at ASC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, Option<String>>(1)?,
                "url": r.get::<_, String>(2)?,
                "format": r.get::<_, Option<String>>(3)?.unwrap_or_else(|| "projekt".into()),
                "added_at": sql_timestamp(r, 4),
                "last_fetched_at": sql_timestamp(r, 5),
                "enabled": r.get::<_, bool>(6)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn list_downloads(conn: &Connection, limit: i64, offset: i64) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT d.id, d.manga_id, d.chapter_id, d.source_id, d.file_path, d.downloaded_path,
                d.status, d.pages_total, d.pages_downloaded, d.current_page,
                d.started_at, d.completed_at, d.created_at,
                m.title, m.thumbnail_url, m.kind, m.slug,
                c.chapter_number, c.name, c.source_chapter_key,
                c.is_read, c.last_page_read, c.last_position_sec, c.duration_sec
         FROM downloads d
         LEFT JOIN mangas m ON m.id = d.manga_id
         LEFT JOIN chapters c ON c.id = d.chapter_id
         ORDER BY d.created_at DESC
         LIMIT ?1 OFFSET ?2",
    )?;
    let rows = stmt
        .query_map(params![limit, offset], |r| {
            let file_path = r.get::<_, String>(4)?;
            let downloaded_path = r.get::<_, Option<String>>(5)?;
            let started_at = sql_timestamp(r, 10);
            let completed_at = sql_timestamp(r, 11);
            let created_at = sql_timestamp(r, 12);
            let manga_title = r.get::<_, Option<String>>(13)?.unwrap_or_default();
            let manga_slug = r.get::<_, Option<String>>(16)?.unwrap_or_default();
            let ch_num = r.get::<_, Option<f64>>(17)?.unwrap_or(0.0);
            let ch_name = r
                .get::<_, Option<String>>(18)?
                .unwrap_or_else(|| format!("Chapter {ch_num}"));
            let src_ch_key = r.get::<_, Option<String>>(19)?.unwrap_or_default();
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "manga_id": r.get::<_, String>(1)?,
                "chapter_id": r.get::<_, String>(2)?,
                "source_chapter_key": src_ch_key,
                "source_id": r.get::<_, String>(3)?,
                "mangaSlug": manga_slug,
                "filePath": file_path,
                "file_path": file_path,
                "downloaded_path": downloaded_path.clone().unwrap_or_else(|| file_path.clone()),
                "status": r.get::<_, String>(6)?,
                "pages_total": r.get::<_, i64>(7).unwrap_or(0),
                "pages_downloaded": r.get::<_, i64>(8).unwrap_or(0),
                "current_page": r.get::<_, i64>(9).unwrap_or(0),
                "startedAt": started_at,
                "started_at": started_at,
                "completedAt": completed_at,
                "completed_at": completed_at,
                "createdAt": created_at,
                "created_at": created_at,
                "mangaTitle": manga_title,
                "manga_title": manga_title,
                "thumbnail_url": r.get::<_, Option<String>>(14)?,
                "kind": r.get::<_, Option<String>>(15)?.unwrap_or_else(|| "manga".into()),
                "chapterNumber": ch_num,
                "chapter_number": ch_num,
                "chapterTitle": ch_name,
                "chapter_name": ch_name,
                "is_read": r.get::<_, Option<bool>>(20)?.unwrap_or(false),
                "last_page_read": r.get::<_, Option<i64>>(21)?.unwrap_or(0),
                "last_position_sec": r.get::<_, Option<i64>>(22)?.unwrap_or(0),
                "duration_sec": r.get::<_, Option<i64>>(23)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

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
