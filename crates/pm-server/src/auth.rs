//! Native Rust local account auth, HttpOnly cookie sessions, device registration, and sync endpoints.

use crate::{crypto, db};
use axum::http::{header, HeaderMap, HeaderValue};
use base64::Engine;
use rand::RngCore;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const SESSION_COOKIE: &str = "pm_session";
const SHARED_SESSION_FILE: &str = "active-local-session.json";
const LOCAL_PLACEHOLDER_EMAIL: &str = "local@desktop.invalid";

/// SHA-256 hex of a raw session cookie token, matching Node `apps/server`'s `hashSessionToken`.
pub fn hash_session_token(raw_token: &str) -> String {
    let digest = Sha256::digest(raw_token.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn shared_session_path(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(SHARED_SESSION_FILE)
}

pub fn read_active_local_session_id(db_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(shared_session_path(db_path)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let id = parsed.get("sessionId").and_then(|v| v.as_str())?.trim();
    if id.is_empty() || id.len() > 256 {
        None
    } else {
        Some(id.to_string())
    }
}

pub fn write_active_local_session_id(db_path: &Path, session_id: &str) {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return;
    }
    let path = shared_session_path(db_path);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({
        "sessionId": trimmed,
        "updatedAt": chrono::Utc::now().timestamp_millis(),
    })
    .to_string();
    let tmp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    if std::fs::write(&tmp, payload).is_ok() {
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::copy(&tmp, &path);
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn clear_active_local_session_id(db_path: &Path) {
    let _ = std::fs::remove_file(shared_session_path(db_path));
}

pub fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some(tok) = trimmed.strip_prefix("pm_session=") {
                let v = tok.trim();
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

pub fn make_session_cookie(token: &str, max_age_secs: i64) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_secs}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static("pm_session=; Path=/; Max-Age=0"))
}

fn lookup_session_user(conn: &rusqlite::Connection, id_a: &str, id_b: &str) -> Option<Value> {
    let now = db::now_iso();
    conn.query_row(
        "SELECT u.id, u.email, u.display_name, u.created_at, s.id
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE (s.id = ?1 OR s.id = ?2) AND s.expires_at > ?3",
        params![id_a, id_b, &now],
        |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "email": r.get::<_, String>(1)?,
                "display_name": r.get::<_, Option<String>>(2)?,
                "created_at": r.get::<_, String>(3)?,
                "session_id": r.get::<_, String>(4)?,
            }))
        },
    )
    .optional()
    .ok()
    .flatten()
}

pub fn resolve_user_from_headers(db_path: &Path, headers: &HeaderMap) -> Option<Value> {
    let conn = db::open_db(db_path).ok()?;
    if let Some(token) = extract_session_token(headers) {
        let hashed = hash_session_token(&token);
        if let Some(user) = lookup_session_user(&conn, &hashed, &token) {
            if read_active_local_session_id(db_path).is_none() {
                if let Some(sid) = user.get("session_id").and_then(|v| v.as_str()) {
                    write_active_local_session_id(db_path, sid);
                }
            }
            return Some(user);
        }
        // Explicit pm_session cookie was presented but is invalid or expired: fail closed.
        return None;
    }
    // Loopback Desktop server: fall back to the shared local session pointer written by Web
    // (or Desktop) when no pm_session cookie was sent.
    let shared_id = read_active_local_session_id(db_path)?;
    lookup_session_user(&conn, &shared_id, &shared_id)
}

fn valid_registration_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let Some((domain_labels, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    let local_character = |byte: u8| byte.is_ascii_alphanumeric() || b"_+-".contains(&byte);
    local.bytes().last().is_some_and(local_character)
        && local.split('.').all(|label| {
            !label.is_empty() && label.bytes().all(|byte| local_character(byte) || byte == b'\'')
        })
        && tld.len() >= 2
        && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
        && domain_labels.split('.').all(|label| {
            label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

pub fn register(db_path: &Path, body: &Value, ua: Option<&str>) -> Result<(Value, String), String> {
    if std::env::var("REGISTRATION")
        .map(|v| v.trim().eq_ignore_ascii_case("closed"))
        .unwrap_or(false)
    {
        return Err("Registration is closed on this server.".to_string());
    }
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|email| email != LOCAL_PLACEHOLDER_EMAIL && valid_registration_email(email))
        .ok_or("Enter a valid email address.")?;
    let password = body
        .get("password")
        .and_then(|v| v.as_str())
        .filter(|p| p.encode_utf16().count() >= 8)
        .ok_or("Password must be at least 8 characters.")?;
    if password.len() > 72 {
        return Err("Password must be at most 72 bytes.".to_string());
    }
    let display_name = body
        .get("display_name")
        .map(|value| {
            let name = value.as_str().ok_or("Display name must be text.")?.trim();
            if name.encode_utf16().count() > 255 {
                return Err("Display name must be at most 255 characters.");
            }
            Ok(name)
        })
        .transpose()?
        .filter(|s| !s.is_empty());

    let hash = crypto::hash_password(password);
    let mut conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("Start account creation failed: {e}"))?;
    let exists: bool = tx
        .query_row("SELECT 1 FROM users WHERE email = ?1", params![&email], |_| Ok(true))
        .optional()
        .map_err(|e| format!("Check existing account failed: {e}"))?
        .unwrap_or(false);
    if exists {
        return Err("An account with that email already exists.".to_string());
    }

    let is_first_account: bool = tx
        .query_row(
            "SELECT NOT EXISTS (SELECT 1 FROM users WHERE email != ?1)",
            params![LOCAL_PLACEHOLDER_EMAIL],
            |r| r.get(0),
        )
        .map_err(|e| format!("Check first account failed: {e}"))?;

    let user_id = db::new_id();
    let now = db::now_iso();
    tx.execute(
        "INSERT INTO users (id, sync_generation, email, password_hash, display_name, created_at, updated_at)
         VALUES (?1, 0, ?2, ?3, ?4, ?5, ?5)",
        params![&user_id, &email, &hash, &display_name, &now],
    )
    .map_err(|e| format!("Create account failed: {e}"))?;

    if is_first_account {
        claim_existing_anonymous_data(&tx, &user_id)
            .map_err(|e| format!("Claim existing reading data failed: {e}"))?;
    }

    let (token, session_id) = insert_session(&tx, &user_id, ua)?;
    tx.commit()
        .map_err(|e| format!("Commit account creation failed: {e}"))?;
    write_active_local_session_id(db_path, &session_id);
    Ok((
        json!({
            "id": user_id,
            "email": email,
            "display_name": display_name,
            "created_at": now,
        }),
        token,
    ))
}

pub fn login(db_path: &Path, body: &Value, ua: Option<&str>) -> Result<(Value, String), String> {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let Some(password) = body
        .get("password")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        return Err("Incorrect email or password.".to_string());
    };

    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let row: Option<(String, String, Option<String>, String)> = conn
        .query_row(
            "SELECT id, password_hash, display_name, created_at FROM users WHERE email = ?1",
            params![&email],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("DB error: {e}"))?;

    let Some((user_id, hash, display_name, created_at)) = row else {
        return Err("Incorrect email or password.".to_string());
    };
    if !crypto::verify_password(password, &hash) {
        return Err("Incorrect email or password.".to_string());
    }

    let (token, session_id) = insert_session(&conn, &user_id, ua)?;
    write_active_local_session_id(db_path, &session_id);
    Ok((
        json!({
            "id": user_id,
            "email": email,
            "display_name": display_name,
            "created_at": created_at,
        }),
        token,
    ))
}

fn insert_session(
    conn: &rusqlite::Connection,
    user_id: &str,
    ua: Option<&str>,
) -> Result<(String, String), String> {
    let mut raw_bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut raw_bytes);
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_bytes);
    let session_id = hash_session_token(&token);
    let now = db::now_iso();
    let expires = (chrono::Utc::now() + chrono::Duration::days(90))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    conn.execute(
        "INSERT INTO sessions (id, user_id, user_agent, created_at, expires_at, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?4)",
        params![&session_id, user_id, ua, &now, &expires],
    )
    .map_err(|e| format!("Session create failed: {e}"))?;
    Ok((token, session_id))
}

pub fn logout(db_path: &Path, token: Option<&str>) {
    if let Ok(conn) = db::open_db(db_path) {
        if let Some(tok) = token {
            let hashed = hash_session_token(tok);
            let _ = conn.execute(
                "DELETE FROM sessions WHERE id = ?1 OR id = ?2",
                params![&hashed, tok],
            );
        }
        if let Some(shared_id) = read_active_local_session_id(db_path) {
            let _ = conn.execute("DELETE FROM sessions WHERE id = ?1", params![&shared_id]);
        }
    }
    clear_active_local_session_id(db_path);
}

pub fn update_profile(db_path: &Path, user_id: &str, display_name: Option<&str>) -> Result<Value, String> {
    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let now = db::now_iso();
    conn.execute(
        "UPDATE users SET display_name = ?1, updated_at = ?2 WHERE id = ?3",
        params![display_name, &now, user_id],
    )
    .map_err(|e| format!("Update failed: {e}"))?;
    conn.query_row(
        "SELECT id, email, display_name, created_at FROM users WHERE id = ?1",
        params![user_id],
        |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "email": r.get::<_, String>(1)?,
                "display_name": r.get::<_, Option<String>>(2)?,
                "created_at": r.get::<_, String>(3)?,
            }))
        },
    )
    .map_err(|e| format!("DB error: {e}"))
}

pub fn change_password(
    db_path: &Path,
    user_id: &str,
    _current_session: &str,
    current_pw: &str,
    new_pw: &str,
    ua: Option<&str>,
) -> Result<(usize, String), String> {
    if new_pw.encode_utf16().count() < 8 {
        return Err("New password must be at least 8 characters.".to_string());
    }
    if new_pw.len() > 72 {
        return Err("New password must be at most 72 bytes.".to_string());
    }
    let mut conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let hash: String = conn
        .query_row("SELECT password_hash FROM users WHERE id = ?1", params![user_id], |r| r.get(0))
        .map_err(|_| "User not found".to_string())?;
    if !crypto::verify_password(current_pw, &hash) {
        return Err("Current password is incorrect.".to_string());
    }
    let new_hash = crypto::hash_password(new_pw);
    let now = db::now_iso();
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("DB error: {e}"))?;
    tx.execute(
        "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
        params![&new_hash, &now, user_id],
    )
    .map_err(|e| format!("Update password failed: {e}"))?;
    // Rotate session: revoke every existing session and issue a fresh token.
    let revoked = tx
        .execute("DELETE FROM sessions WHERE user_id = ?1", params![user_id])
        .unwrap_or(0);
    let (new_token, new_session_id) = insert_session(&tx, user_id, ua)?;
    tx.commit().map_err(|e| format!("DB commit error: {e}"))?;
    write_active_local_session_id(db_path, &new_session_id);
    Ok((revoked.saturating_sub(1), new_token))
}

pub fn delete_account(db_path: &Path, user_id: &str, password: &str) -> Result<(), String> {
    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let hash: String = conn
        .query_row("SELECT password_hash FROM users WHERE id = ?1", params![user_id], |r| r.get(0))
        .map_err(|_| "User not found".to_string())?;
    if !crypto::verify_password(password, &hash) {
        return Err("Password is incorrect.".to_string());
    }
    conn.execute("DELETE FROM users WHERE id = ?1", params![user_id])
        .map_err(|e| format!("Delete account failed: {e}"))?;
    clear_active_local_session_id(db_path);
    Ok(())
}

pub fn register_device(db_path: &Path, user_id: &str, label: &str, platform: &str) -> Result<Value, String> {
    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let id = db::new_id();
    let now = db::now_iso();
    conn.execute(
        "INSERT INTO devices (id, user_id, label, platform, created_at, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![&id, user_id, label, platform, &now],
    )
    .map_err(|e| format!("Register device failed: {e}"))?;
    Ok(json!({ "id": id, "label": label, "platform": platform }))
}

pub fn revoke_other_sessions(db_path: &Path, user_id: &str, current_session: &str) -> usize {
    let hashed = hash_session_token(current_session);
    db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.execute(
                "DELETE FROM sessions WHERE user_id = ?1 AND id != ?2 AND id != ?3",
                params![user_id, current_session, &hashed],
            )
            .ok()
        })
        .unwrap_or(0)
}

/// One-time migration of anonymous library/state/categories/history/overrides/links/channels/translation
/// onto the first registered account (exact parity with Node `apps/server/src/services/auth.service.ts`).
fn claim_existing_anonymous_data(conn: &rusqlite::Connection, user_id: &str) -> rusqlite::Result<()> {
    let now = db::now_iso();

    let mut stmt = conn.prepare("SELECT id FROM mangas WHERE in_library = 1")?;
    let lib_ids: Vec<String> = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for mid in lib_ids {
        conn.execute(
            "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?4, NULL)",
            params![db::new_id(), user_id, &mid, &now],
        )?;
    }

    let mut stmt = conn.prepare(
        "SELECT manga_id, is_bookmarked, shelf_status, notification_read FROM manga_library",
    )?;
    let states: Vec<(String, bool, Option<String>, bool)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (mid, bm, shelf, notif) in states {
        conn.execute(
            "INSERT INTO user_manga_state
             (id, user_id, manga_id, is_bookmarked, shelf_status, notification_read, updated_at, edited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![db::new_id(), user_id, &mid, bm, &shelf, notif, &now],
        )?;
    }

    let mut stmt = conn.prepare(
        "SELECT id, is_read, is_bookmark, last_page_read, last_position_sec
         FROM chapters
         WHERE is_read = 1 OR last_page_read > 0 OR last_position_sec > 0 OR is_bookmark = 1",
    )?;
    let ch_states: Vec<(String, bool, bool, i64, i64)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (cid, is_read, is_bm, last_page, last_pos) in ch_states {
        conn.execute(
            "INSERT INTO user_chapter_state
             (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
            params![db::new_id(), user_id, &cid, is_read, is_bm, last_page, last_pos, &now],
        )?;
    }

    let mut stmt = conn.prepare("SELECT id, name, key, kind FROM categories WHERE user_id IS NULL")?;
    let anon_cats: Vec<(String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (anon_cid, name, key, kind) in anon_cats {
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM categories WHERE user_id = ?1 AND kind = ?2 AND key = ?3",
                params![user_id, &kind, &key],
                |r| r.get(0),
            )
            .optional()?;
        let user_cid = match existing_id {
            Some(id) => id,
            None => {
                let id = db::new_id();
                conn.execute(
                    "INSERT INTO categories (id, user_id, kind, name, key, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                    params![&id, user_id, &kind, name.trim(), &key, &now],
                )?;
                id
            }
        };
        let mut mstmt = conn.prepare("SELECT manga_id FROM manga_categories WHERE category_id = ?1")?;
        let mids: Vec<String> = mstmt
            .query_map(params![&anon_cid], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for mid in mids {
            conn.execute(
                "INSERT INTO user_manga_category
                 (id, user_id, manga_id, category_id, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
                params![db::new_id(), user_id, &mid, &user_cid, &now],
            )?;
        }
    }

    conn.execute(
        "INSERT INTO manga_overrides
         (id, manga_id, user_id, title, author, description, status, cover_path, anilist_id, updated_at)
         SELECT lower(hex(randomblob(12))), manga_id, ?1, title, author, description, status, cover_path, anilist_id, updated_at
         FROM manga_overrides WHERE user_id IS NULL",
        params![user_id],
    )?;
    conn.execute(
        "INSERT INTO manga_links
         (id, user_id, primary_id, linked_id, priority, created_at)
         SELECT lower(hex(randomblob(12))), ?1, primary_id, linked_id, priority, created_at
         FROM manga_links WHERE user_id IS NULL",
        params![user_id],
    )?;
    conn.execute(
        "INSERT INTO notification_channels
         (id, user_id, kind, name, target_encrypted, enabled, created_at)
         SELECT lower(hex(randomblob(12))), ?1, kind, name, target_encrypted, enabled, created_at
         FROM notification_channels WHERE user_id IS NULL",
        params![user_id],
    )?;
    conn.execute(
        "INSERT INTO translation_settings
         (id, user_id, provider, url, key_encrypted, updated_at)
         SELECT 'user:' || ?1, ?1, provider, url, key_encrypted, updated_at
         FROM translation_settings WHERE user_id IS NULL LIMIT 1",
        params![user_id],
    )?;
    conn.execute(
        "UPDATE histories SET user_id = ?1, sync_updated_at = ?2 WHERE user_id IS NULL",
        params![user_id, &now],
    )?;
    Ok(())
}

// ─── Sync Endpoints ──────────────────────────────────────────────────────────

pub fn sync_generation(db_path: &Path, user_id: &str) -> Value {
    let gen: i64 = db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row("SELECT sync_generation FROM users WHERE id = ?1", params![user_id], |r| r.get(0))
                .ok()
        })
        .unwrap_or(0);
    json!({ "generation": gen })
}

#[derive(Debug)]
pub enum SyncPullError {
    InvalidCursor,
    Database(rusqlite::Error),
}

impl From<rusqlite::Error> for SyncPullError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

#[derive(serde::Deserialize, serde::Serialize, Clone)]
struct SyncPosition {
    at: String,
    id: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct SyncPositions {
    library: SyncPosition,
    manga_state: SyncPosition,
    chapter_state: SyncPosition,
    manga_category: SyncPosition,
    history: SyncPosition,
}

fn sync_positions(since: Option<&str>) -> Result<SyncPositions, SyncPullError> {
    let since = since.filter(|value| !value.is_empty()).unwrap_or("1970-01-01T00:00:00.000Z");
    if let Some(cursor) = since.strip_prefix("v1.") {
        if cursor.len() > 8192 {
            return Err(SyncPullError::InvalidCursor);
        }
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(cursor)
            .map_err(|_| SyncPullError::InvalidCursor)?;
        let positions: SyncPositions = serde_json::from_slice(&decoded)
            .map_err(|_| SyncPullError::InvalidCursor)?;
        for position in [&positions.library, &positions.manga_state, &positions.chapter_state,
            &positions.manga_category, &positions.history]
        {
            if position.id.len() > 128 || sync_time(&position.at).as_deref() != Some(&position.at) {
                return Err(SyncPullError::InvalidCursor);
            }
        }
        return Ok(positions);
    }
    let at = sync_time(since).ok_or(SyncPullError::InvalidCursor)?;
    let position = SyncPosition { at, id: String::new() };
    Ok(SyncPositions {
        library: position.clone(),
        manga_state: position.clone(),
        chapter_state: position.clone(),
        manga_category: position.clone(),
        history: position,
    })
}

fn sync_time(raw: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(raw).ok()
        .map(|value| value.with_timezone(&chrono::Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

const SYNC_PAGE: usize = 500;

fn sync_select(fields: &str, tables: &str, owner: &str, stamp: &str) -> String {
    // Prisma can store epoch milliseconds in the same columns Rust writes as ISO text.
    let probe = SYNC_PAGE + 1;
    format!(
        "WITH changes AS (
           SELECT {fields},
             CASE WHEN typeof({stamp}) IN ('integer', 'real')
                       OR (length({stamp}) BETWEEN 10 AND 16 AND {stamp} NOT GLOB '*[^0-9]*')
                THEN strftime('%Y-%m-%dT%H:%M:%fZ', {stamp} / 1000.0, 'unixepoch')
                ELSE strftime('%Y-%m-%dT%H:%M:%fZ', {stamp})
             END AS pull_at
           FROM {tables} WHERE {owner} = ?1
         ) SELECT * FROM changes
           WHERE (pull_at, id) > (?2, ?3) AND pull_at < ?4
           ORDER BY pull_at ASC, id ASC LIMIT {probe}"
    )
}

pub fn sync_pull(db_path: &Path, user_id: &str, since: Option<&str>) -> Result<Value, SyncPullError> {
    let conn = db::open_db(db_path)?;
    let server_time = db::now_iso();
    let mut positions = sync_positions(since)?;
    let tx = conn.unchecked_transaction()?;
    let gen: i64 = tx
        .query_row("SELECT sync_generation FROM users WHERE id = ?1", params![user_id], |r| r.get(0))
        .optional()?.unwrap_or(0);

    let mut lib_stmt = tx.prepare(&sync_select(
        "id, manga_id, created_at, updated_at, deleted_at",
        "user_library", "user_id", "updated_at",
    ))?;
    let mut library: Vec<Value> = lib_stmt
        .query_map(params![user_id, positions.library.at, positions.library.id, server_time], |r| {
            let created = db::sql_timestamp(r, 2);
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "manga_id": r.get::<_, String>(1)?,
                "created_at": &created,
                "added_at": &created,
                "updated_at": r.get::<_, String>(5)?,
                "deleted_at": r.get::<_, Option<String>>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut ms_stmt = tx.prepare(&sync_select(
        "id, manga_id, is_bookmarked, shelf_status, score, notification_read, updated_at",
        "user_manga_state", "user_id", "updated_at",
    ))?;
    let mut manga_state: Vec<Value> = ms_stmt
        .query_map(params![user_id, positions.manga_state.at, positions.manga_state.id, server_time], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "manga_id": r.get::<_, String>(1)?,
                "is_bookmarked": r.get::<_, bool>(2)?,
                "shelf_status": r.get::<_, Option<String>>(3)?,
                "score": r.get::<_, Option<f64>>(4)?,
                "notification_read": r.get::<_, bool>(5)?,
                "updated_at": r.get::<_, String>(7)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut cs_stmt = tx.prepare(&sync_select(
        "ucs.id, ucs.chapter_id, c.source, c.manga_slug, c.source_chapter_key, ucs.is_read, ucs.is_bookmark, ucs.last_page_read, ucs.last_position_sec, ucs.updated_at",
        "user_chapter_state ucs LEFT JOIN chapters c ON c.id = ucs.chapter_id", "ucs.user_id", "ucs.updated_at",
    ))?;
    let mut chapter_state: Vec<Value> = cs_stmt
        .query_map(params![user_id, positions.chapter_state.at, positions.chapter_state.id, server_time], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "chapter_id": r.get::<_, String>(1)?,
                "source": r.get::<_, Option<String>>(2)?,
                "manga_slug": r.get::<_, Option<String>>(3)?,
                "source_chapter_key": r.get::<_, Option<String>>(4)?,
                "is_read": r.get::<_, bool>(5)?,
                "is_bookmark": r.get::<_, bool>(6)?,
                "last_page_read": r.get::<_, i64>(7)?,
                "last_position_sec": r.get::<_, i64>(8)?,
                "updated_at": r.get::<_, String>(10)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut mc_stmt = tx.prepare(&sync_select(
        "umc.id, umc.manga_id, umc.category_id, c.name, c.kind, umc.updated_at, umc.deleted_at",
        "user_manga_category umc LEFT JOIN categories c ON c.id = umc.category_id", "umc.user_id", "umc.updated_at",
    ))?;
    let mut manga_category: Vec<Value> = mc_stmt
        .query_map(params![user_id, positions.manga_category.at, positions.manga_category.id, server_time], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "manga_id": r.get::<_, String>(1)?,
                "category_id": r.get::<_, String>(2)?,
                "category_name": r.get::<_, Option<String>>(3)?,
                "category_kind": r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "manga".to_string()),
                "updated_at": r.get::<_, String>(7)?,
                "deleted_at": r.get::<_, Option<String>>(6)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut hist_stmt = tx.prepare(&sync_select(
        "id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url, chapter_id, read_at, last_read, pages_read, time_read, deleted_at, sync_updated_at",
        "histories", "user_id", "sync_updated_at",
    ))?;
    let mut history: Vec<Value> = hist_stmt
        .query_map(params![user_id, positions.history.at, positions.history.id, server_time], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "source": r.get::<_, String>(1)?,
                "manga_id": r.get::<_, Option<String>>(2)?,
                "manga_slug": r.get::<_, String>(3)?,
                "source_manga_id": r.get::<_, Option<String>>(4)?,
                "title": r.get::<_, String>(5)?,
                "thumbnail_url": r.get::<_, Option<String>>(6)?,
                "chapter_id": r.get::<_, Option<String>>(7)?,
                "read_at": db::sql_timestamp(r, 8),
                "last_read": db::sql_timestamp(r, 9),
                "pages_read": r.get::<_, i64>(10)?,
                "time_read": r.get::<_, i64>(11)?,
                "deleted_at": r.get::<_, Option<String>>(12)?,
                "sync_updated_at": r.get::<_, String>(14)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut cat_stmt = tx.prepare(
        "SELECT id, name, kind FROM categories WHERE user_id = ?1 ORDER BY name ASC",
    )?;
    let categories: Vec<Value> = cat_stmt
        .query_map(params![user_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "kind": r.get::<_, Option<String>>(2)?.unwrap_or_else(|| "manga".to_string()),
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut has_more = false;
    for (rows, field, position) in [
        (&mut library, "updated_at", &mut positions.library),
        (&mut manga_state, "updated_at", &mut positions.manga_state),
        (&mut chapter_state, "updated_at", &mut positions.chapter_state),
        (&mut manga_category, "updated_at", &mut positions.manga_category),
        (&mut history, "sync_updated_at", &mut positions.history),
    ] {
        if rows.len() > SYNC_PAGE {
            has_more = true;
            rows.truncate(SYNC_PAGE);
            let last = &rows[SYNC_PAGE - 1];
            position.at = last[field].as_str().ok_or(rusqlite::Error::InvalidQuery)?.to_string();
            position.id = last["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?.to_string();
        } else if position.at < server_time {
            position.at.clone_from(&server_time);
            position.id.clear();
        }
    }
    let next_since = if has_more {
        let bytes = serde_json::to_vec(&positions).map_err(|_| SyncPullError::InvalidCursor)?;
        format!("v1.{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
    } else {
        server_time.clone()
    };

    Ok(json!({
        "generation": gen,
        "server_time": &server_time,
        "next_since": next_since,
        "has_more": has_more,
        "library": library,
        "manga_state": manga_state,
        "chapter_state": chapter_state,
        "manga_category": manga_category,
        "history": history,
        "categories": categories,
    }))
}

#[derive(Debug)]
pub enum SyncPushError {
    ResetRequired(i64),
    RestoreInProgress,
    Database(rusqlite::Error),
}

fn clamp_client_timestamp(raw: Option<&str>, fallback: &str) -> String {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return fallback.to_string();
    };
    let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(s) else {
        return fallback.to_string();
    };
    let max_allowed = chrono::Utc::now() + chrono::Duration::minutes(5);
    if parsed.with_timezone(&chrono::Utc) > max_allowed {
        fallback.to_string()
    } else {
        parsed
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }
}

pub fn sync_push(db_path: &Path, user_id: &str, body: &Value) -> Result<Value, SyncPushError> {
    let mut raw_conn = db::open_db(db_path).map_err(SyncPushError::Database)?;
    let conn = raw_conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(SyncPushError::Database)?;
    let now = db::now_iso();

    // 1. Reject pushes while a restore job is running for this owner.
    let active_restore: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM restore_jobs WHERE owner = ?1 AND state IN ('queued', 'running'))",
            params![user_id],
            |r| r.get(0),
        )
        .map_err(SyncPushError::Database)?;
    if active_restore {
        return Err(SyncPushError::RestoreInProgress);
    }

    // 2. Enforce sync_generation match when provided by client.
    let current_gen: i64 = conn
        .query_row(
            "SELECT COALESCE(sync_generation, 0) FROM users WHERE id = ?1",
            params![user_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if let Some(client_gen) = body.get("generation").and_then(|v| v.as_i64()) {
        if client_gen != current_gen {
            return Err(SyncPushError::ResetRequired(current_gen));
        }
    }

    let mut lib_applied = 0usize;
    let mut lib_failed: Vec<String> = Vec::new();
    if let Some(rows) = body.get("library").and_then(|v| v.as_array()) {
        for row in rows {
            let Some(manga_id) = row.get("manga_id").and_then(|v| v.as_str()) else {
                continue;
            };
            let deleted_at = row
                .get("deleted_at")
                .and_then(|v| v.as_str())
                .map(|s| clamp_client_timestamp(Some(s), &now));
            let updated_at = clamp_client_timestamp(
                row.get("updated_at").and_then(|v| v.as_str()),
                &now,
            );
            let res = conn.execute(
                "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, ?5)
                 ON CONFLICT(user_id, manga_id) DO UPDATE SET
                   updated_at = CASE WHEN excluded.updated_at >= user_library.updated_at THEN excluded.updated_at ELSE user_library.updated_at END,
                   deleted_at = CASE WHEN excluded.updated_at >= user_library.updated_at THEN excluded.deleted_at ELSE user_library.deleted_at END",
                params![db::new_id(), user_id, manga_id, &updated_at, deleted_at.as_deref()],
            );
            if res.is_ok() { lib_applied += 1; } else { lib_failed.push(manga_id.to_string()); }
        }
    }

    let mut ms_applied = 0usize;
    let mut ms_failed: Vec<String> = Vec::new();
    if let Some(rows) = body.get("manga_state").and_then(|v| v.as_array()) {
        for row in rows {
            let Some(manga_id) = row.get("manga_id").and_then(|v| v.as_str()) else {
                continue;
            };
            let is_bm = row.get("is_bookmarked").and_then(|v| v.as_bool()).unwrap_or(false);
            let shelf = row.get("shelf_status").and_then(|v| v.as_str());
            let score = row.get("score").and_then(|v| v.as_f64());
            let notif = row.get("notification_read").and_then(|v| v.as_bool()).unwrap_or(false);
            let updated_at = clamp_client_timestamp(
                row.get("updated_at").and_then(|v| v.as_str()),
                &now,
            );
            let res = conn.execute(
                "INSERT INTO user_manga_state
                 (id, user_id, manga_id, is_bookmarked, shelf_status, score, notification_read, updated_at, edited_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
                 ON CONFLICT(user_id, manga_id) DO UPDATE SET
                   is_bookmarked = CASE WHEN excluded.updated_at >= user_manga_state.updated_at THEN excluded.is_bookmarked ELSE user_manga_state.is_bookmarked END,
                   shelf_status = CASE WHEN excluded.updated_at >= user_manga_state.updated_at THEN excluded.shelf_status ELSE user_manga_state.shelf_status END,
                   score = CASE WHEN excluded.updated_at >= user_manga_state.updated_at AND excluded.score IS NOT NULL THEN excluded.score ELSE user_manga_state.score END,
                   notification_read = CASE WHEN excluded.updated_at >= user_manga_state.updated_at THEN excluded.notification_read ELSE user_manga_state.notification_read END,
                   updated_at = CASE WHEN excluded.updated_at >= user_manga_state.updated_at THEN excluded.updated_at ELSE user_manga_state.updated_at END,
                   edited_at = CASE WHEN excluded.updated_at >= user_manga_state.updated_at THEN excluded.edited_at ELSE user_manga_state.edited_at END",
                params![db::new_id(), user_id, manga_id, is_bm, shelf, score, notif, &updated_at],
            );
            if res.is_ok() { ms_applied += 1; } else { ms_failed.push(manga_id.to_string()); }
        }
    }

    let mut cs_applied = 0usize;
    let mut cs_failed: Vec<String> = Vec::new();
    if let Some(rows) = body.get("chapter_state").and_then(|v| v.as_array()) {
        for row in rows {
            let cid = row
                .get("chapter_id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .or_else(|| {
                    let src = row.get("source").and_then(|v| v.as_str())?;
                    let slug = row.get("manga_slug").and_then(|v| v.as_str())?;
                    let key = row.get("source_chapter_key").and_then(|v| v.as_str())?;
                    let found = conn
                        .query_row(
                            "SELECT id FROM chapters WHERE source = ?1 AND manga_slug = ?2 AND source_chapter_key = ?3",
                            params![src, slug, key],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten();
                    if found.is_some() {
                        return found;
                    }
                    // Auto-create stub chapter row matching Node sync.service.ts::resolveChapter.
                    let manga_id = row
                        .get("manga_id")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string)
                        .or_else(|| {
                            conn.query_row(
                                "SELECT id FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
                                params![src, slug],
                                |r| r.get::<_, String>(0),
                            )
                            .optional()
                            .ok()
                            .flatten()
                        });
                    db::upsert_chapter_from_value(&conn, manga_id.as_deref(), src, slug, row).ok()
                });
            let Some(chapter_id) = cid else {
                if let Some(k) = row.get("source_chapter_key").and_then(|v| v.as_str()) {
                    cs_failed.push(k.to_string());
                }
                continue;
            };
            let is_read = row.get("is_read").and_then(|v| v.as_bool()).unwrap_or(false);
            let is_bm = row.get("is_bookmark").and_then(|v| v.as_bool()).unwrap_or(false);
            let last_page = row.get("last_page_read").and_then(|v| v.as_i64()).unwrap_or(0);
            let last_pos = row.get("last_position_sec").and_then(|v| v.as_i64()).unwrap_or(0);
            let updated_at = clamp_client_timestamp(
                row.get("updated_at").and_then(|v| v.as_str()),
                &now,
            );
            let res = conn.execute(
                "INSERT INTO user_chapter_state
                 (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
                 ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                   is_read = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.is_read ELSE user_chapter_state.is_read END,
                   is_bookmark = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.is_bookmark ELSE user_chapter_state.is_bookmark END,
                   last_page_read = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.last_page_read ELSE user_chapter_state.last_page_read END,
                   last_position_sec = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.last_position_sec ELSE user_chapter_state.last_position_sec END,
                   updated_at = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.updated_at ELSE user_chapter_state.updated_at END,
                   edited_at = CASE WHEN excluded.updated_at >= user_chapter_state.updated_at THEN excluded.edited_at ELSE user_chapter_state.edited_at END",
                params![db::new_id(), user_id, &chapter_id, is_read, is_bm, last_page, last_pos, &updated_at],
            );
            if res.is_ok() {
                cs_applied += 1;
                if let Ok((Some(mid), ch_num)) = conn.query_row::<(Option<String>, f64), _, _>(
                    "SELECT manga_id, chapter_number FROM chapters WHERE id = ?1",
                    params![&chapter_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                ) {
                    let _ = db::share_read_state_for_user(&conn, Some(user_id), &mid, ch_num, is_read);
                }
            } else {
                cs_failed.push(chapter_id);
            }
        }
    }

    let mut mc_applied = 0usize;
    let mut mc_failed: Vec<String> = Vec::new();
    if let Some(rows) = body.get("manga_category").and_then(|v| v.as_array()) {
        for row in rows {
            let (Some(manga_id), Some(cat_name)) = (
                row.get("manga_id").and_then(|v| v.as_str()),
                row.get("category_name").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            let kind = row.get("category_kind").and_then(|v| v.as_str()).unwrap_or("manga");
            let manga_kind: Option<String> = conn
                .query_row(
                    "SELECT COALESCE(kind, 'manga') FROM mangas WHERE id = ?1",
                    params![manga_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(SyncPushError::Database)?;
            if let Some(ref mk) = manga_kind {
                if !mk.eq_ignore_ascii_case(kind) {
                    mc_failed.push(format!("{manga_id}:{cat_name}"));
                    continue;
                }
            }
            let deleted_at = row
                .get("deleted_at")
                .and_then(|v| v.as_str())
                .map(|s| clamp_client_timestamp(Some(s), &now));
            let updated_at = clamp_client_timestamp(
                row.get("updated_at").and_then(|v| v.as_str()),
                &now,
            );
            let key = db::canonical_category_key(cat_name);
            let cat_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM categories WHERE user_id = ?1 AND kind = ?2 AND key = ?3",
                    params![user_id, kind, &key],
                    |r| r.get(0),
                )
                .optional()
                .map_err(SyncPushError::Database)?;
            let cat_id = match (cat_id, deleted_at.as_deref()) {
                (Some(id), _) => id,
                (None, Some(_)) => continue,
                (None, None) => {
                    let id = db::new_id();
                    let _ = conn.execute(
                        "INSERT INTO categories (id, user_id, kind, name, key, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                        params![&id, user_id, kind, cat_name.trim(), &key, &now],
                    );
                    id
                }
            };
            let res = conn.execute(
                "INSERT INTO user_manga_category (id, user_id, manga_id, category_id, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(user_id, manga_id, category_id) DO UPDATE SET
                   updated_at = CASE WHEN excluded.updated_at >= user_manga_category.updated_at THEN excluded.updated_at ELSE user_manga_category.updated_at END,
                   deleted_at = CASE WHEN excluded.updated_at >= user_manga_category.updated_at THEN excluded.deleted_at ELSE user_manga_category.deleted_at END",
                params![db::new_id(), user_id, manga_id, &cat_id, &updated_at, deleted_at.as_deref()],
            );
            if res.is_ok() { mc_applied += 1; } else { mc_failed.push(format!("{manga_id}:{cat_name}")); }
        }
    }

    let mut hist_applied = 0usize;
    let mut hist_failed: Vec<String> = Vec::new();
    if let Some(rows) = body.get("history").and_then(|v| v.as_array()) {
        for row in rows {
            let Some(id) = row.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let source = row.get("source").and_then(|v| v.as_str()).unwrap_or("");
            let manga_id = row.get("manga_id").and_then(|v| v.as_str());
            let manga_slug = row.get("manga_slug").and_then(|v| v.as_str()).unwrap_or("");
            let source_manga_id = row.get("source_manga_id").and_then(|v| v.as_str());
            let title = row.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let thumb = row.get("thumbnail_url").and_then(|v| v.as_str());
            let ch_id = row
                .get("source_chapter_key")
                .or_else(|| row.get("chapter_id"))
                .and_then(|v| v.as_str());
            let read_at = clamp_client_timestamp(row.get("read_at").and_then(|v| v.as_str()), &now);
            let last_read = clamp_client_timestamp(
                row.get("last_read").and_then(|v| v.as_str()),
                &read_at,
            );
            let pages_read = row.get("pages_read").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let time_read = row.get("time_read").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let deleted_at = row
                .get("deleted_at")
                .and_then(|v| v.as_str())
                .map(|s| clamp_client_timestamp(Some(s), &now));
            let res = conn.execute(
                "INSERT INTO histories
                 (id, user_id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url,
                  chapter_id, read_at, last_read, pages_read, time_read, deleted_at, sync_updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                   last_read = CASE WHEN excluded.last_read >= COALESCE(histories.last_read, '') THEN excluded.last_read ELSE histories.last_read END,
                   pages_read = CASE WHEN excluded.last_read >= COALESCE(histories.last_read, '') THEN excluded.pages_read ELSE histories.pages_read END,
                   time_read = CASE WHEN excluded.last_read >= COALESCE(histories.last_read, '') THEN excluded.time_read ELSE histories.time_read END,
                   deleted_at = CASE WHEN excluded.last_read >= COALESCE(histories.last_read, '') THEN excluded.deleted_at ELSE histories.deleted_at END,
                   sync_updated_at = excluded.sync_updated_at
                 WHERE histories.user_id = excluded.user_id",
                params![id, user_id, source, manga_id, manga_slug, source_manga_id, title, thumb, ch_id, &read_at, &last_read, pages_read, time_read, deleted_at.as_deref(), &now],
            );
            if res.is_ok() { hist_applied += 1; } else { hist_failed.push(id.to_string()); }
        }
    }

    conn.commit().map_err(SyncPushError::Database)?;

    Ok(json!({
        "library": { "applied": lib_applied, "failed": lib_failed },
        "manga_state": { "applied": ms_applied, "failed": ms_failed },
        "chapter_state": { "applied": cs_applied, "failed": cs_failed },
        "manga_category": { "applied": mc_applied, "failed": mc_failed },
        "history": { "applied": hist_applied, "failed": hist_failed },
    }))
}

#[cfg(test)]
mod shared_session_tests {
    use super::*;
    use crate::migrations;

    #[test]
    fn sync_pages_timestamp_ties_and_accepts_hosted_cursor() {
        let dir = std::env::temp_dir().join(format!("pm-sync-pages-{}", db::new_id()));
        let path = dir.join("fixture.db");
        let mut conn = db::open_db(&path).unwrap();
        migrations::ensure_schema(&conn).unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute("INSERT INTO users (id,email,password_hash) VALUES ('reader','reader@example.test','unused')", []).unwrap();
        for index in 0..501 {
            let id = format!("fixture-{index:04}");
            tx.execute("INSERT INTO mangas (id,slug,title,source) VALUES (?1,?1,?1,'fixture')", [&id]).unwrap();
            let stamp = if index % 2 == 0 { "1767225600000" } else { "2026-01-01T00:00:00.000Z" };
            tx.execute("INSERT INTO user_library (id,user_id,manga_id,updated_at) VALUES (?1,'reader',?1,?2)", params![id, stamp]).unwrap();
        }
        tx.commit().unwrap();

        let first = sync_pull(&path, "reader", None).unwrap();
        assert_eq!(first["library"].as_array().unwrap().len(), 500);
        assert_eq!(first["library"][499]["id"], "fixture-0499");
        assert_eq!(first["has_more"], true);
        let second = sync_pull(&path, "reader", first["next_since"].as_str()).unwrap();
        assert_eq!(second["library"].as_array().unwrap().len(), 1);
        assert_eq!(second["library"][0]["id"], "fixture-0500");
        assert_eq!(second["has_more"], false);

        let at = "2026-01-01T00:00:00.000Z";
        let none = json!({"at": at, "id": ""});
        let hosted = json!({
            "library": { "at": at, "id": "fixture-0499" },
            "manga_state": none, "chapter_state": none, "manga_category": none, "history": none,
        });
        let hosted = format!("v1.{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hosted.to_string()));
        assert_eq!(sync_pull(&path, "reader", Some(&hosted)).unwrap()["library"], second["library"]);
        assert!(matches!(sync_pull(&path, "reader", Some("v1.invalid")), Err(SyncPullError::InvalidCursor)));
    }

    #[test]
    fn registration_rolls_back_when_claim_or_session_insert_fails() {
        let dir = std::env::temp_dir().join(format!("pm-register-rollback-{}", db::new_id()));
        let db_path = dir.join("projektmanga.db");
        let conn = db::open_db(&db_path).expect("open db");
        migrations::ensure_schema(&conn).expect("schema");
        conn.execute_batch(
            "INSERT INTO mangas (id, slug, title, source) VALUES ('title', 'title', 'Title', 'fixture');
             INSERT INTO histories (id, source, manga_id, manga_slug)
             VALUES ('reading-history', 'fixture', 'title', 'title');
             INSERT INTO users (id, email, password_hash)
             VALUES ('legacy-desktop', 'local@desktop.invalid', 'fixture');
             INSERT INTO sessions (id, user_id, expires_at)
             VALUES ('previous-session', 'legacy-desktop', '2099-01-01T00:00:00.000Z');",
        )
        .expect("seed anonymous history and legacy session");
        write_active_local_session_id(&db_path, "previous-session");

        let registration = json!({ "email": "reader@example.com", "password": "password123" });
        for (trigger, error_context) in [
            (
                "CREATE TRIGGER fixture_failure BEFORE UPDATE ON histories
                 BEGIN SELECT RAISE(ABORT, 'fixture history claim failure'); END;",
                "Claim existing reading data failed",
            ),
            (
                "CREATE TRIGGER fixture_failure BEFORE INSERT ON sessions
                 BEGIN SELECT RAISE(ABORT, 'fixture session insert failure'); END;",
                "Session create failed",
            ),
        ] {
            conn.execute_batch(trigger).expect("install failure trigger");
            let error = register(&db_path, &registration, None).expect_err("registration failed");
            assert!(error.contains(error_context), "unexpected error: {error}");
            let persisted: (i64, i64, i64, Option<String>) = conn
                .query_row(
                    "SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM sessions),
                            (SELECT COUNT(*) FROM user_library), user_id
                     FROM histories WHERE id = 'reading-history'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .expect("read fixture state");
            assert_eq!(persisted, (1, 1, 0, None));
            assert_eq!(read_active_local_session_id(&db_path).as_deref(), Some("previous-session"));
            conn.execute_batch("DROP TRIGGER fixture_failure").expect("remove failure trigger");
        }

        let (registered, token) = register(&db_path, &registration, None).expect("retry registration");
        let user_id: String = conn
            .query_row("SELECT user_id FROM histories WHERE id = 'reading-history'", [], |row| row.get(0))
            .expect("history assigned on commit");
        assert_eq!(registered["id"].as_str(), Some(user_id.as_str()));
        assert_eq!(read_active_local_session_id(&db_path), Some(hash_session_token(&token)));

        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_local_session_resolves_without_cookie_and_clears_on_logout() {
        let dir = std::env::temp_dir().join(format!("pm-shared-sess-{}", db::new_id()));
        let db_path = dir.join("projektmanga.db");
        let conn = db::open_db(&db_path).expect("open db");
        migrations::ensure_schema(&conn).expect("schema");
        drop(conn);

        let (user, raw_token) = register(
            &db_path,
            &json!({ "email": "shared@example.com", "password": "password123", "display_name": "Shared" }),
            Some("test-agent"),
        )
        .expect("register");

        // Cookie-less request (e.g. Desktop adopting a session written by Web) resolves via active-local-session.json.
        let empty = HeaderMap::new();
        let resolved = resolve_user_from_headers(&db_path, &empty).expect("shared session user");
        assert_eq!(resolved["id"], user["id"]);
        assert_eq!(resolved["email"], "shared@example.com");

        // Cookie request with the raw token also resolves via SHA-256 hashed session id.
        let mut with_cookie = HeaderMap::new();
        with_cookie.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE}={raw_token}")).unwrap(),
        );
        let via_cookie = resolve_user_from_headers(&db_path, &with_cookie).expect("cookie user");
        assert_eq!(via_cookie["id"], user["id"]);

        // Logout revokes the shared session and removes active-local-session.json.
        logout(&db_path, None);
        assert!(resolve_user_from_headers(&db_path, &empty).is_none());
        assert!(resolve_user_from_headers(&db_path, &with_cookie).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_password_supports_node_bcrypt_and_rust_pbkdf2() {
        let bcrypt_hash = bcrypt::hash("secret-pass-123", 4).expect("bcrypt hash");
        assert!(crypto::verify_password("secret-pass-123", &bcrypt_hash));
        assert!(!crypto::verify_password("wrong-pass", &bcrypt_hash));

        let pbkdf2_hash = crypto::hash_password("secret-pass-123");
        assert!(crypto::verify_password("secret-pass-123", &pbkdf2_hash));
        assert!(!crypto::verify_password("wrong-pass", &pbkdf2_hash));
    }
}
