use super::sql_timestamp;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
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

