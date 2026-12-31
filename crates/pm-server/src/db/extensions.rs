use super::{new_id, now_iso, sql_timestamp};
use crate::sandbox_pool::InstalledSourceSpec;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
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

