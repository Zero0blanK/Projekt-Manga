//! Native Rust tracker integration with full Node/Electron parity:
//! - Reads %APPDATA%\@projekt-manga\desktop\tracker-keys.env
//! - OAuth 2.0 + PKCE (ANILIST, MYANIMELIST, SHIKIMORI, BANGUMI)
//! - Password auth (KITSU, MANGAUPDATES)
//! - Self-hosted server API key auth (KOMGA, KAVITA)
//! - Progress sync, search, linking, and TrackerEntry status reporting

mod oauth;
mod search;
mod sync;

pub use oauth::{
    build_authorize_url, connect_with_credentials, ensure_valid_access_token,
    handle_oauth_callback,
};
pub(crate) use search::anilist_search_fallbacks;
pub use search::{search_media, search_media_for_user};
pub use sync::{
    list_manga_entries_live, pull_progress_after_link, push_library_state_for_manga,
    push_progress_for_manga, RemoteTrackerEntry,
};
use sync::{apply_remote_progress_locally, fetch_remote_entry, push_remote_update};

use crate::db;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

const ANILIST_AUTH: &str = "https://anilist.co/api/v2/oauth/authorize";
const ANILIST_TOKEN: &str = "https://anilist.co/api/v2/oauth/token";
const ANILIST_ENDPOINT: &str = "https://graphql.anilist.co";

const MAL_AUTH: &str = "https://myanimelist.net/v1/oauth2/authorize";
const MAL_TOKEN: &str = "https://myanimelist.net/v1/oauth2/token";
const MAL_API: &str = "https://api.myanimelist.net/v2";

const SHIKIMORI_AUTH: &str = "https://shikimori.one/oauth/authorize";
const SHIKIMORI_TOKEN: &str = "https://shikimori.one/oauth/token";
const SHIKIMORI_API: &str = "https://shikimori.one/api";

const BANGUMI_AUTH: &str = "https://bgm.tv/oauth/authorize";
const BANGUMI_TOKEN: &str = "https://bgm.tv/oauth/access_token";
const BANGUMI_API: &str = "https://api.bgm.tv";

const KITSU_API: &str = "https://kitsu.io/api";
const JIKAN_API: &str = "https://api.jikan.moe/v4";
const MANGAUPDATES_API: &str = "https://api.mangaupdates.com/v1";

const ALLOWED_KEY_NAMES: &[&str] = &[
    "ANILIST_CLIENT_ID",
    "ANILIST_CLIENT_SECRET",
    "ANILIST_REDIRECT_URI",
    "MAL_CLIENT_ID",
    "MAL_CLIENT_SECRET",
    "MAL_REDIRECT_URI",
    "SHIKIMORI_CLIENT_ID",
    "SHIKIMORI_CLIENT_SECRET",
    "SHIKIMORI_REDIRECT_URI",
    "SHIKIMORI_USER_AGENT",
    "BANGUMI_CLIENT_ID",
    "BANGUMI_CLIENT_SECRET",
    "BANGUMI_REDIRECT_URI",
    "KITSU_CLIENT_ID",
    "KITSU_CLIENT_SECRET",
];

/// Parses `tracker-keys.env` using the exact same rules as Electron's `tracker-keys.ts`
/// (`KEY=VALUE`, comments `#`, optional single/double quotes, allowlisted keys only),
/// merged with process environment variables (env wins if explicitly set) and default
/// loopback callback redirect URIs on `http://127.0.0.1:{port}/api/trackers/{route}/callback`.
pub fn load_tracker_keys(data_dir: &Path, port: u16) -> HashMap<String, String> {
    let mut map = HashMap::new();
    // Load apps/server/.env first (shared dev mode), then let tracker-keys.env override,
    // and finally process env vars win.
    let mut env_files = Vec::new();
    if let Some(parent) = data_dir.parent() {
        env_files.push(parent.join(".env"));
    }
    env_files.push(data_dir.join("tracker-keys.env"));
    for path in env_files {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            for raw_line in raw.lines() {
                let line = raw_line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let Some((k, v)) = line.split_once('=') else {
                    continue;
                };
                let key = k.trim();
                if !ALLOWED_KEY_NAMES.contains(&key) {
                    continue;
                }
                let mut val = v.trim();
                if val.len() >= 2
                    && ((val.starts_with('"') && val.ends_with('"'))
                        || (val.starts_with('\'') && val.ends_with('\'')))
                {
                    val = &val[1..val.len() - 1];
                }
                if !val.is_empty() {
                    map.insert(key.to_string(), val.to_string());
                }
            }
        }
    }
    for &key in ALLOWED_KEY_NAMES {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                map.insert(key.to_string(), trimmed.to_string());
            }
        }
    }
    let defaults = [
        ("ANILIST_CLIENT_ID", "ANILIST_REDIRECT_URI", "anilist"),
        ("MAL_CLIENT_ID", "MAL_REDIRECT_URI", "myanimelist"),
        ("SHIKIMORI_CLIENT_ID", "SHIKIMORI_REDIRECT_URI", "shikimori"),
        ("BANGUMI_CLIENT_ID", "BANGUMI_REDIRECT_URI", "bangumi"),
    ];
    for (id_key, redir_key, route) in defaults {
        if map.contains_key(id_key) && !map.contains_key(redir_key) && port > 0 {
            map.insert(
                redir_key.to_string(),
                format!("http://127.0.0.1:{port}/api/trackers/{route}/callback"),
            );
        }
    }
    map
}

fn tracker_label(tracker: &str) -> &'static str {
    match tracker {
        "ANILIST" => "AniList",
        "MYANIMELIST" => "MyAnimeList",
        "KITSU" => "Kitsu",
        "MANGAUPDATES" => "MangaUpdates",
        "SHIKIMORI" => "Shikimori",
        "BANGUMI" => "Bangumi",
        "KOMGA" => "Komga",
        "KAVITA" => "Kavita",
        _ => "Tracker",
    }
}

/// Exact `TrackerAvailability[]` contract matching `apps/server/src/services/trackers/index.ts`.
pub fn available_trackers(data_dir: &Path, port: u16) -> Value {
    let keys = load_tracker_keys(data_dir, port);
    let anilist_ok = keys.contains_key("ANILIST_CLIENT_ID")
        && keys.contains_key("ANILIST_CLIENT_SECRET")
        && keys.contains_key("ANILIST_REDIRECT_URI");
    let mal_ok = keys.contains_key("MAL_CLIENT_ID") && keys.contains_key("MAL_REDIRECT_URI");
    let shikimori_ok = keys.contains_key("SHIKIMORI_CLIENT_ID")
        && keys.contains_key("SHIKIMORI_CLIENT_SECRET")
        && keys.contains_key("SHIKIMORI_REDIRECT_URI");
    let bangumi_ok = keys.contains_key("BANGUMI_CLIENT_ID")
        && keys.contains_key("BANGUMI_CLIENT_SECRET")
        && keys.contains_key("BANGUMI_REDIRECT_URI");

    json!([
        { "tracker": "ANILIST", "label": "AniList", "auth_kind": "oauth", "available": anilist_ok, "supported_kinds": ["manga", "anime"] },
        { "tracker": "MYANIMELIST", "label": "MyAnimeList", "auth_kind": "oauth", "available": mal_ok, "supported_kinds": ["manga", "anime"] },
        { "tracker": "KITSU", "label": "Kitsu", "auth_kind": "password", "available": true, "supported_kinds": ["manga", "anime"] },
        { "tracker": "MANGAUPDATES", "label": "MangaUpdates", "auth_kind": "password", "available": true, "supported_kinds": ["manga"] },
        { "tracker": "SHIKIMORI", "label": "Shikimori", "auth_kind": "oauth", "available": shikimori_ok, "supported_kinds": ["manga", "anime"] },
        { "tracker": "BANGUMI", "label": "Bangumi", "auth_kind": "oauth", "available": bangumi_ok, "supported_kinds": ["manga", "anime"] },
        { "tracker": "KOMGA", "label": "Komga", "auth_kind": "api_key", "available": true, "supported_kinds": ["manga"] },
        { "tracker": "KAVITA", "label": "Kavita", "auth_kind": "api_key", "available": true, "supported_kinds": ["manga"] },
    ])
}

/// Resolves the owner user id for tracker routes. Matches Node `tracker.route.ts` (`requireAuth`)
/// and NEVER inserts a synthetic row into `users` (which would break Node's `isFirstAccount` check).
pub fn resolve_tracker_owner(_db_path: &Path, user_id: Option<&str>) -> rusqlite::Result<String> {
    match user_id {
        Some(uid) if !uid.trim().is_empty() => Ok(uid.to_string()),
        _ => Err(rusqlite::Error::QueryReturnedNoRows),
    }
}

pub fn list_connected(db_path: &Path, user_id: &str) -> rusqlite::Result<Vec<Value>> {
    let conn = db::open_db(db_path)?;
    let mut stmt = conn.prepare(
        "SELECT id, tracker, tracker_user_id, tracker_username, expires_at, created_at, updated_at
         FROM tracker_accounts WHERE user_id = ?1 ORDER BY tracker ASC",
    )?;
    let rows = stmt
        .query_map(params![user_id], |r| {
            let created: String = r.get(5)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "tracker": r.get::<_, String>(1)?,
                "tracker_user_id": r.get::<_, String>(2)?,
                "tracker_username": r.get::<_, String>(3)?,
                "expires_at": r.get::<_, Option<String>>(4)?,
                "connected_at": created,
                "created_at": created,
                "updated_at": r.get::<_, String>(6)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}


pub fn disconnect(db_path: &Path, user_id: &str, tracker_raw: &str) -> rusqlite::Result<()> {
    let tracker = tracker_raw.to_ascii_uppercase();
    let conn = db::open_db(db_path)?;
    conn.execute(
        "DELETE FROM tracker_accounts WHERE user_id = ?1 AND tracker = ?2",
        params![user_id, &tracker],
    )?;
    conn.execute(
        "DELETE FROM tracker_links WHERE user_id = ?1 AND tracker = ?2",
        params![user_id, &tracker],
    )?;
    Ok(())
}

pub fn list_manga_links(db_path: &Path, user_id: &str, manga_id: &str) -> rusqlite::Result<Vec<Value>> {
    let conn = db::open_db(db_path)?;
    let mut stmt = conn.prepare(
        "SELECT id, tracker, tracker_media_id, sync_enabled, last_synced_at, created_at, updated_at
         FROM tracker_links WHERE user_id = ?1 AND manga_id = ?2",
    )?;
    let rows = stmt
        .query_map(params![user_id, manga_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "manga_id": manga_id,
                "tracker": r.get::<_, String>(1)?,
                "tracker_media_id": r.get::<_, String>(2)?,
                "sync_enabled": r.get::<_, bool>(3)?,
                "last_synced_at": r.get::<_, Option<String>>(4)?,
                "created_at": r.get::<_, String>(5)?,
                "updated_at": r.get::<_, String>(6)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

/// Returns `TrackerEntry[]` matching `apps/server/src/services/tracker.service.ts::getEntriesForManga`.
pub fn list_manga_entries(db_path: &Path, user_id: &str, manga_id: &str) -> rusqlite::Result<Vec<Value>> {
    let accounts = list_connected(db_path, user_id)?;
    let links = list_manga_links(db_path, user_id, manga_id)?;
    let link_map: HashMap<String, Value> = links
        .into_iter()
        .filter_map(|l| {
            let t = l.get("tracker")?.as_str()?.to_string();
            Some((t, l))
        })
        .collect();
    let entries = accounts
        .into_iter()
        .filter_map(|a| {
            let tracker = a.get("tracker")?.as_str()?.to_string();
            let link = link_map.get(&tracker);
            Some(json!({
                "tracker": tracker,
                "label": tracker_label(&tracker),
                "linked": link.is_some(),
                "tracker_media_id": link.and_then(|l| l.get("tracker_media_id")).cloned().unwrap_or(Value::Null),
                "shelf_status": Value::Null,
                "progress": Value::Null,
                "score": Value::Null,
                "error": Value::Null,
            }))
        })
        .collect();
    Ok(entries)
}

pub fn link_manga(db_path: &Path, user_id: &str, manga_id: &str, body: &Value) -> Result<Value, String> {
    let tracker = body
        .get("tracker")
        .and_then(|v| v.as_str())
        .ok_or("tracker is required")?
        .to_ascii_uppercase();
    let media_id = body
        .get("tracker_media_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.contains('/') && !s.contains("..") && !s.contains('?') && !s.contains('#'))
        .ok_or("tracker_media_id is required")?
        .to_string();
    if matches!(tracker.as_str(), "ANILIST" | "MYANIMELIST" | "BANGUMI" | "SHIKIMORI" | "MANGAUPDATES")
        && media_id.parse::<u64>().is_err()
    {
        return Err(format!("Invalid numeric tracker_media_id for {tracker}"));
    }
    let id = db::new_id();
    let now = db::now_iso();
    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    conn.execute(
        "INSERT INTO tracker_links (id, user_id, manga_id, tracker, tracker_media_id, sync_enabled, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)
         ON CONFLICT(user_id, manga_id, tracker) DO UPDATE SET tracker_media_id = excluded.tracker_media_id, updated_at = excluded.updated_at",
        params![&id, user_id, manga_id, &tracker, &media_id, &now],
    )
    .map_err(|e| format!("Link tracker failed: {e}"))?;

    Ok(json!({
        "id": id,
        "manga_id": manga_id,
        "tracker": tracker,
        "tracker_media_id": media_id,
        "sync_enabled": true,
        "last_synced_at": Value::Null,
        "created_at": now,
        "updated_at": now,
    }))
}

pub fn unlink_manga(db_path: &Path, user_id: &str, manga_id: &str, tracker_raw: &str) -> rusqlite::Result<()> {
    let tracker = tracker_raw.to_ascii_uppercase();
    let conn = db::open_db(db_path)?;
    conn.execute(
        "DELETE FROM tracker_links WHERE user_id = ?1 AND manga_id = ?2 AND tracker = ?3",
        params![user_id, manga_id, &tracker],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn sync_all_links(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
) -> Value {
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let items = tokio::task::spawn_blocking(
        move || -> Vec<(String, String, String, String, String, f64, Option<String>, Option<f64>)> {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT tl.id, tl.manga_id, tl.tracker, tl.tracker_media_id, COALESCE(m.kind, 'manga'),
                        COALESCE((
                            SELECT MAX(c.chapter_number)
                            FROM chapters c
                            JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = tl.user_id
                            WHERE c.manga_id = tl.manga_id AND ucs.is_read = 1
                        ), 0),
                        ums.shelf_status,
                        ums.score
                 FROM tracker_links tl
                 JOIN tracker_accounts ta ON ta.user_id = tl.user_id AND ta.tracker = tl.tracker
                 LEFT JOIN mangas m ON m.id = tl.manga_id
                 LEFT JOIN user_manga_state ums ON ums.user_id = tl.user_id AND ums.manga_id = tl.manga_id
                 WHERE tl.user_id = ?1 AND tl.sync_enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map(params![&uid], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            })
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
        },
    )
    .await
    .unwrap_or_default();

    let checked = items.len();
    let mut updated = 0usize;
    let mut failed = 0usize;
    for (link_id, manga_id, tracker, media_id, kind, max_ch, shelf_status, score) in items {
        let Ok(token) =
            ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await
        else {
            failed += 1;
            continue;
        };
        let local_progress = max_ch.floor() as i64;
        // Two-way monotonic progress pull: if remote is ahead, advance local chapters first.
        let mut effective_progress = local_progress;
        if let Ok(Some(remote)) =
            fetch_remote_entry(http, direct_http, &tracker, &token, &media_id, &kind).await
        {
            if let Some(rp) = remote.progress {
                if rp > local_progress {
                    apply_remote_progress_locally(db_path, user_id, &manga_id, rp);
                    effective_progress = rp;
                }
            }
        }
        let score_100 = score
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(|s| if s <= 10.0 { (s * 10.0).round() as i64 } else { s.round() as i64 });
        let ok = push_remote_update(
            http,
            direct_http,
            &tracker,
            &token,
            &media_id,
            &kind,
            Some(effective_progress),
            shelf_status.as_deref(),
            score_100,
        )
        .await;
        if ok {
            updated += 1;
            let db_p2 = db_path.to_path_buf();
            let now = db::now_iso();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_p2) {
                    let _ = conn.execute(
                        "UPDATE tracker_links SET last_synced_at = ?1, updated_at = ?1 WHERE id = ?2",
                        params![&now, &link_id],
                    );
                }
            })
            .await;
        } else {
            failed += 1;
        }
    }

    json!({ "checked": checked, "updated": updated, "synced": updated, "failed": failed })
}
