//! Native Rust tracker integration with full Node/Electron parity:
//! - Reads `%APPDATA%\@projekt-manga\desktop\tracker-keys.env` (same format as Electron's `tracker-keys.ts`)
//! - OAuth 2.0 + PKCE (`ANILIST`, `MYANIMELIST`, `SHIKIMORI`, `BANGUMI`)
//! - Password auth (`KITSU`, `MANGAUPDATES`)
//! - Self-hosted server API key auth (`KOMGA`, `KAVITA`)
//! - Progress sync, search, linking, and `TrackerEntry` status reporting

use crate::{crypto, db};
use base64::Engine;
use rand::RngCore;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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

#[derive(Clone)]
struct PendingOAuth {
    user_id: String,
    tracker: String,
    code_verifier: String,
    redirect_uri: String,
    expires_at: Instant,
}

fn pending_states() -> &'static Mutex<HashMap<String, PendingOAuth>> {
    static MAP: OnceLock<Mutex<HashMap<String, PendingOAuth>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn random_b64url(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&buf)
}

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

/// Builds an OAuth authorization URL and records a single-use 10-minute CSRF state + PKCE verifier.
pub fn build_authorize_url(
    data_dir: &Path,
    port: u16,
    user_id: &str,
    tracker_raw: &str,
) -> Result<String, String> {
    let tracker = tracker_raw.trim().to_ascii_uppercase();
    let keys = load_tracker_keys(data_dir, port);
    let state = random_b64url(24);
    let code_verifier = random_b64url(48);

    let (auth_url, redirect_uri) = match tracker.as_str() {
        "ANILIST" => {
            let cid = keys
                .get("ANILIST_CLIENT_ID")
                .ok_or("AniList OAuth client ID is not configured in tracker-keys.env")?;
            let _sec = keys
                .get("ANILIST_CLIENT_SECRET")
                .ok_or("AniList OAuth client secret is not configured in tracker-keys.env")?;
            let redir = keys
                .get("ANILIST_REDIRECT_URI")
                .ok_or("AniList redirect URI is not configured")?;
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("client_id", cid)
                .append_pair("redirect_uri", redir)
                .append_pair("response_type", "code")
                .append_pair("state", &state)
                .finish();
            (format!("{ANILIST_AUTH}?{qs}"), redir.clone())
        }
        "MYANIMELIST" => {
            let cid = keys
                .get("MAL_CLIENT_ID")
                .ok_or("MyAnimeList client ID is not configured in tracker-keys.env")?;
            let redir = keys
                .get("MAL_REDIRECT_URI")
                .ok_or("MyAnimeList redirect URI is not configured")?;
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("response_type", "code")
                .append_pair("client_id", cid)
                .append_pair("code_challenge", &code_verifier)
                .append_pair("code_challenge_method", "plain")
                .append_pair("redirect_uri", redir)
                .append_pair("state", &state)
                .finish();
            (format!("{MAL_AUTH}?{qs}"), redir.clone())
        }
        "SHIKIMORI" => {
            let cid = keys
                .get("SHIKIMORI_CLIENT_ID")
                .ok_or("Shikimori client ID is not configured in tracker-keys.env")?;
            let _sec = keys
                .get("SHIKIMORI_CLIENT_SECRET")
                .ok_or("Shikimori client secret is not configured in tracker-keys.env")?;
            let redir = keys
                .get("SHIKIMORI_REDIRECT_URI")
                .ok_or("Shikimori redirect URI is not configured")?;
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("client_id", cid)
                .append_pair("redirect_uri", redir)
                .append_pair("response_type", "code")
                .append_pair("scope", "user_rates")
                .append_pair("state", &state)
                .finish();
            (format!("{SHIKIMORI_AUTH}?{qs}"), redir.clone())
        }
        "BANGUMI" => {
            let cid = keys
                .get("BANGUMI_CLIENT_ID")
                .ok_or("Bangumi client ID is not configured in tracker-keys.env")?;
            let _sec = keys
                .get("BANGUMI_CLIENT_SECRET")
                .ok_or("Bangumi client secret is not configured in tracker-keys.env")?;
            let redir = keys
                .get("BANGUMI_REDIRECT_URI")
                .ok_or("Bangumi redirect URI is not configured")?;
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("client_id", cid)
                .append_pair("redirect_uri", redir)
                .append_pair("response_type", "code")
                .append_pair("state", &state)
                .finish();
            (format!("{BANGUMI_AUTH}?{qs}"), redir.clone())
        }
        _ => {
            return Err(format!(
                "{} connects with credentials rather than OAuth redirect.",
                tracker_label(&tracker)
            ))
        }
    };

    let mut guard = pending_states().lock().unwrap();
    let now = Instant::now();
    guard.retain(|_, v| v.expires_at > now);
    guard.insert(
        state,
        PendingOAuth {
            user_id: user_id.to_string(),
            tracker,
            code_verifier,
            redirect_uri,
            expires_at: now + Duration::from_secs(600),
        },
    );
    Ok(auth_url)
}

async fn save_tracker_account(
    db_path: &Path,
    data_dir: &Path,
    user_id: &str,
    tracker: &str,
    access_token: &str,
    refresh_token: Option<&str>,
    expires_at: Option<String>,
    tracker_user_id: &str,
    tracker_username: &str,
) -> Result<Value, String> {
    let enc_access = crypto::encrypt_secret(data_dir, access_token)?;
    let enc_refresh = refresh_token
        .map(|r| crypto::encrypt_secret(data_dir, r))
        .transpose()?;
    let id = db::new_id();
    let now = db::now_iso();
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let tr = tracker.to_string();
    let t_uid = tracker_user_id.to_string();
    let t_uname = tracker_username.to_string();
    let now_c = now.clone();
    let id_c = id.clone();
    let exp_c = expires_at.clone();

    tokio::task::spawn_blocking(move || -> rusqlite::Result<()> {
        let conn = db::open_db(&db_p)?;
        conn.execute(
            "INSERT INTO tracker_accounts (id, user_id, tracker, access_token, refresh_token, expires_at, tracker_user_id, tracker_username, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
             ON CONFLICT(user_id, tracker) DO UPDATE SET
               access_token = excluded.access_token,
               refresh_token = excluded.refresh_token,
               expires_at = excluded.expires_at,
               tracker_user_id = excluded.tracker_user_id,
               tracker_username = excluded.tracker_username,
               updated_at = excluded.updated_at",
            params![&id_c, &uid, &tr, &enc_access, &enc_refresh, &exp_c, &t_uid, &t_uname, &now_c],
        )?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
    .map_err(|e| format!("DB error: {e}"))?;

    Ok(json!({
        "id": id,
        "tracker": tracker,
        "tracker_user_id": tracker_user_id,
        "tracker_username": tracker_username,
        "connected_at": now,
        "created_at": now,
        "updated_at": now,
    }))
}

pub async fn handle_oauth_callback(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    tracker_raw: &str,
    code: &str,
    state: &str,
) -> Result<Value, String> {
    let tracker = tracker_raw.trim().to_ascii_uppercase();
    let pending = {
        let mut guard = pending_states().lock().unwrap();
        guard.remove(state)
    };
    let Some(pending) = pending else {
        return Err("Invalid or expired OAuth state".to_string());
    };
    if pending.expires_at < Instant::now() || pending.tracker != tracker {
        return Err("Invalid or expired OAuth state".to_string());
    }
    let keys = load_tracker_keys(data_dir, port);
    let (access, refresh, expires_in, t_uid, t_uname) = match tracker.as_str() {
        "ANILIST" => {
            let cid = keys.get("ANILIST_CLIENT_ID").ok_or("Missing ANILIST_CLIENT_ID")?;
            let sec = keys
                .get("ANILIST_CLIENT_SECRET")
                .ok_or("Missing ANILIST_CLIENT_SECRET")?;
            let resp = http
                .post(ANILIST_TOKEN)
                .header("Accept", "application/json")
                .json(&json!({
                    "grant_type": "authorization_code",
                    "client_id": cid,
                    "client_secret": sec,
                    "redirect_uri": pending.redirect_uri,
                    "code": code,
                }))
                .send()
                .await
                .map_err(|e| format!("AniList token exchange failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("AniList token exchange HTTP {}", resp.status().as_u16()));
            }
            let tok: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let access = tok["access_token"]
                .as_str()
                .ok_or("Missing access_token")?
                .to_string();
            let refresh = tok["refresh_token"].as_str().map(ToString::to_string);
            let exp = tok["expires_in"].as_i64();
            let v_resp = http
                .post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {access}"))
                .json(&json!({ "query": "query { Viewer { id name } }" }))
                .send()
                .await
                .map_err(|e| format!("AniList Viewer query failed: {e}"))?;
            if !v_resp.status().is_success() {
                return Err(format!("AniList Viewer query HTTP {}", v_resp.status().as_u16()));
            }
            let v: Value = v_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let uid = v
                .pointer("/data/Viewer/id")
                .and_then(|x| x.as_i64())
                .filter(|&id| id > 0)
                .ok_or("AniList Viewer profile missing user id")?
                .to_string();
            let uname = v
                .pointer("/data/Viewer/name")
                .and_then(|x| x.as_str())
                .unwrap_or("AniList User")
                .to_string();
            (access, refresh, exp, uid, uname)
        }
        "MYANIMELIST" => {
            let cid = keys.get("MAL_CLIENT_ID").ok_or("Missing MAL_CLIENT_ID")?;
            let mut form: Vec<(&str, String)> = vec![
                ("client_id", cid.clone()),
                ("grant_type", "authorization_code".to_string()),
                ("code", code.to_string()),
                ("code_verifier", pending.code_verifier.clone()),
                ("redirect_uri", pending.redirect_uri.clone()),
            ];
            if let Some(sec) = keys.get("MAL_CLIENT_SECRET") {
                form.push(("client_secret", sec.clone()));
            }
            let resp = http
                .post(MAL_TOKEN)
                .form(&form)
                .send()
                .await
                .map_err(|e| format!("MAL token exchange failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("MAL token exchange HTTP {}", resp.status().as_u16()));
            }
            let tok: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let access = tok["access_token"]
                .as_str()
                .ok_or("Missing access_token")?
                .to_string();
            let refresh = tok["refresh_token"].as_str().map(ToString::to_string);
            let exp = tok["expires_in"].as_i64();
            let p_resp = http
                .get(format!("{MAL_API}/users/@me?fields=name"))
                .header("Authorization", format!("Bearer {access}"))
                .send()
                .await
                .map_err(|e| format!("MAL profile failed: {e}"))?;
            if !p_resp.status().is_success() {
                return Err(format!("MAL profile HTTP {}", p_resp.status().as_u16()));
            }
            let p: Value = p_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let uid = p["id"]
                .as_i64()
                .filter(|&id| id > 0)
                .ok_or("MAL profile missing user id")?
                .to_string();
            let uname = p["name"].as_str().unwrap_or("MAL User").to_string();
            (access, refresh, exp, uid, uname)
        }
        "SHIKIMORI" => {
            let cid = keys.get("SHIKIMORI_CLIENT_ID").ok_or("Missing SHIKIMORI_CLIENT_ID")?;
            let sec = keys
                .get("SHIKIMORI_CLIENT_SECRET")
                .ok_or("Missing SHIKIMORI_CLIENT_SECRET")?;
            let ua = keys
                .get("SHIKIMORI_USER_AGENT")
                .cloned()
                .unwrap_or_else(|| "ProjektManga".to_string());
            let resp = http
                .post(SHIKIMORI_TOKEN)
                .header("User-Agent", &ua)
                .form(&[
                    ("grant_type", "authorization_code"),
                    ("client_id", cid.as_str()),
                    ("client_secret", sec.as_str()),
                    ("code", code),
                    ("redirect_uri", pending.redirect_uri.as_str()),
                ])
                .send()
                .await
                .map_err(|e| format!("Shikimori token exchange failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Shikimori token exchange HTTP {}", resp.status().as_u16()));
            }
            let tok: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let access = tok["access_token"]
                .as_str()
                .ok_or("Missing access_token")?
                .to_string();
            let refresh = tok["refresh_token"].as_str().map(ToString::to_string);
            let exp = tok["expires_in"].as_i64();
            let p_resp = http
                .get(format!("{SHIKIMORI_API}/users/whoami"))
                .header("User-Agent", &ua)
                .header("Authorization", format!("Bearer {access}"))
                .send()
                .await
                .map_err(|e| format!("Shikimori profile failed: {e}"))?;
            if !p_resp.status().is_success() {
                return Err(format!("Shikimori profile HTTP {}", p_resp.status().as_u16()));
            }
            let p: Value = p_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let uid = p["id"]
                .as_i64()
                .filter(|&id| id > 0)
                .ok_or("Shikimori profile missing user id")?
                .to_string();
            let uname = p["nickname"].as_str().unwrap_or("Shikimori User").to_string();
            (access, refresh, exp, uid, uname)
        }
        "BANGUMI" => {
            let cid = keys.get("BANGUMI_CLIENT_ID").ok_or("Missing BANGUMI_CLIENT_ID")?;
            let sec = keys
                .get("BANGUMI_CLIENT_SECRET")
                .ok_or("Missing BANGUMI_CLIENT_SECRET")?;
            let resp = http
                .post(BANGUMI_TOKEN)
                .json(&json!({
                    "grant_type": "authorization_code",
                    "client_id": cid,
                    "client_secret": sec,
                    "code": code,
                    "redirect_uri": pending.redirect_uri,
                }))
                .send()
                .await
                .map_err(|e| format!("Bangumi token exchange failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Bangumi token exchange HTTP {}", resp.status().as_u16()));
            }
            let tok: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let access = tok["access_token"]
                .as_str()
                .ok_or("Missing access_token")?
                .to_string();
            let refresh = tok["refresh_token"].as_str().map(ToString::to_string);
            let exp = tok["expires_in"].as_i64();
            let p_resp = http
                .get(format!("{BANGUMI_API}/v0/me"))
                .header("Authorization", format!("Bearer {access}"))
                .send()
                .await
                .map_err(|e| format!("Bangumi profile failed: {e}"))?;
            if !p_resp.status().is_success() {
                return Err(format!("Bangumi profile HTTP {}", p_resp.status().as_u16()));
            }
            let p: Value = p_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let uid = p["id"]
                .as_i64()
                .filter(|&id| id > 0)
                .ok_or("Bangumi profile missing user id")?
                .to_string();
            let uname = p["nickname"]
                .as_str()
                .or_else(|| p["username"].as_str())
                .unwrap_or("Bangumi User")
                .to_string();
            (access, refresh, exp, uid, uname)
        }
        _ => return Err(format!("Unsupported OAuth tracker \"{tracker}\"")),
    };

    let expires_at = expires_in.map(|secs| {
        (chrono::Utc::now() + chrono::Duration::seconds(secs))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    });
    save_tracker_account(
        db_path,
        data_dir,
        &pending.user_id,
        &tracker,
        &access,
        refresh.as_deref(),
        expires_at,
        &t_uid,
        &t_uname,
    )
    .await
}

pub async fn connect_with_credentials(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    user_id: &str,
    tracker_raw: &str,
    body: &Value,
) -> Result<Value, String> {
    let tracker = tracker_raw.to_ascii_uppercase();
    let (access_token, refresh_token, tracker_user_id, tracker_username) = match tracker.as_str() {
        "ANILIST" => {
            let token = body
                .get("api_key")
                .or_else(|| body.get("token"))
                .or_else(|| body.get("password"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Paste your AniList access token.")?;
            let resp = http
                .post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {token}"))
                .json(&json!({ "query": "query { Viewer { id name } }" }))
                .send()
                .await
                .map_err(|e| format!("AniList verification failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("AniList rejected token (HTTP {})", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid AniList response: {e}"))?;
            let viewer = data
                .get("data")
                .and_then(|d| d.get("Viewer"))
                .ok_or("AniList token invalid")?;
            let uid = viewer.get("id").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
            let uname = viewer.get("name").and_then(|v| v.as_str()).unwrap_or("AniList User").to_string();
            (token.to_string(), None, uid, uname)
        }
        "KITSU" => {
            let username = body
                .get("username")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or("Kitsu email/username is required")?;
            let password = body
                .get("password")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or("Kitsu password is required")?;
            let resp = http
                .post(format!("{KITSU_API}/oauth/token"))
                .form(&[
                    ("grant_type", "password"),
                    ("username", username),
                    ("password", password),
                ])
                .send()
                .await
                .map_err(|e| format!("Kitsu login failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Kitsu rejected credentials (HTTP {})", resp.status().as_u16()));
            }
            let tok: Value = resp.json().await.map_err(|e| format!("Invalid Kitsu response: {e}"))?;
            let access = tok
                .get("access_token")
                .and_then(|v| v.as_str())
                .ok_or("Missing access_token")?
                .to_string();
            let refresh = tok
                .get("refresh_token")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            (access, refresh, username.to_string(), username.to_string())
        }
        "MANGAUPDATES" => {
            let username = body
                .get("username")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or("MangaUpdates username is required")?;
            let password = body
                .get("password")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or("MangaUpdates password is required")?;
            let resp = http
                .put(format!("{MANGAUPDATES_API}/account/login"))
                .json(&json!({ "username": username, "password": password }))
                .send()
                .await
                .map_err(|e| format!("MangaUpdates login failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("MangaUpdates rejected credentials (HTTP {})", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid response: {e}"))?;
            let ctx = data.get("context").ok_or("Missing login context")?;
            let token = ctx
                .get("session_token")
                .and_then(|v| v.as_str())
                .ok_or("Missing session_token")?
                .to_string();
            let uid = ctx.get("uid").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
            (token, None, uid, username.to_string())
        }
        "MYANIMELIST" => {
            let token = body
                .get("api_key")
                .or_else(|| body.get("token"))
                .or_else(|| body.get("password"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Paste your MyAnimeList OAuth access token.")?;
            let resp = http
                .get(format!("{MAL_API}/users/@me"))
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .map_err(|e| format!("MAL verification failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("MAL rejected token (HTTP {})", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid MAL response: {e}"))?;
            let uid = data.get("id").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
            let uname = data.get("name").and_then(|v| v.as_str()).unwrap_or("MAL User").to_string();
            (token.to_string(), None, uid, uname)
        }
        "KOMGA" => {
            let raw_base = body
                .get("base_url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .ok_or("Enter your Komga server URL (http:// or https://)")?;
            let base = validate_self_hosted_tracker_url(raw_base)?;
            let api_key = body
                .get("api_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Enter your Komga API key")?;
            let resp = http
                .get(format!("{base}/api/v2/users/me"))
                .header("X-API-Key", api_key)
                .send()
                .await
                .map_err(|e| format!("Could not reach Komga: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Komga rejected API key (HTTP {})", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid Komga response: {e}"))?;
            let uid = data.get("id").and_then(|v| v.as_str()).unwrap_or("komga").to_string();
            let uname = data
                .get("email")
                .and_then(|v| v.as_str())
                .unwrap_or(&base)
                .to_string();
            let payload = json!({ "base_url": base, "api_key": api_key }).to_string();
            (payload, None, uid, uname)
        }
        "KAVITA" => {
            let raw_base = body
                .get("base_url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .ok_or("Enter your Kavita server URL (http:// or https://)")?;
            let base = validate_self_hosted_tracker_url(raw_base)?;
            let api_key = body
                .get("api_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Enter your Kavita API key")?;
            let resp = http
                .post(format!("{base}/api/Plugin/authenticate"))
                .query(&[("apiKey", api_key), ("pluginName", "ProjektManga")])
                .send()
                .await
                .map_err(|e| format!("Could not reach Kavita: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Kavita rejected API key (HTTP {})", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid Kavita response: {e}"))?;
            let uname = data
                .get("username")
                .and_then(|v| v.as_str())
                .unwrap_or("Kavita User")
                .to_string();
            let payload = json!({ "base_url": base, "api_key": api_key }).to_string();
            (payload, None, uname.clone(), uname)
        }
        _ => return Err(format!("Unsupported tracker \"{tracker}\"")),
    };

    save_tracker_account(
        db_path,
        data_dir,
        user_id,
        &tracker,
        &access_token,
        refresh_token.as_deref(),
        None,
        &tracker_user_id,
        &tracker_username,
    )
    .await
}

fn validate_self_hosted_tracker_url(raw: &str) -> Result<String, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "Enter a valid http:// or https:// server URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Server URL must use http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials are not allowed in the server URL".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Server URL must not include a query string or fragment".to_string());
    }
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) if ip.is_link_local() => {
            return Err("Link-local/metadata IP addresses are not allowed".to_string());
        }
        Some(url::Host::Ipv6(ip)) if (ip.segments()[0] & 0xffc0) == 0xfe80 => {
            return Err("Link-local IPv6 addresses are not allowed".to_string());
        }
        None => return Err("Server URL is missing a host".to_string()),
        _ => {}
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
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

pub async fn search_media(
    http: &reqwest::Client,
    tracker_raw: &str,
    query: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    let tracker = tracker_raw.to_ascii_uppercase();
    let media_type = if kind.eq_ignore_ascii_case("anime") {
        "ANIME"
    } else {
        "MANGA"
    };
    match tracker.as_str() {
        "ANILIST" => {
            let gql = r#"
                query ($search: String, $type: MediaType) {
                    Page(page: 1, perPage: 15) {
                        media(search: $search, type: $type) {
                            id
                            title { romaji english native }
                            coverImage { large }
                            status
                            chapters
                            episodes
                            startDate { year }
                            averageScore
                            siteUrl
                        }
                    }
                }
            "#;
            let resp = http
                .post(ANILIST_ENDPOINT)
                .json(&json!({ "query": gql, "variables": { "search": query, "type": media_type } }))
                .send()
                .await
                .map_err(|e| format!("AniList search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data
                .pointer("/data/Page/media")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let title = m
                        .pointer("/title/english")
                        .or_else(|| m.pointer("/title/romaji"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unknown");
                    json!({
                        "tracker_media_id": m.get("id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": title,
                        "cover_image_url": m.pointer("/coverImage/large").and_then(|v| v.as_str()),
                        "cover_url": m.pointer("/coverImage/large").and_then(|v| v.as_str()),
                        "status": m.get("status").and_then(|v| v.as_str()),
                        "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "total_chapters": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "start_year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                        "year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                        "url": m.get("siteUrl").and_then(|v| v.as_str()),
                    })
                })
                .collect())
        }
        "MYANIMELIST" => {
            let path = if media_type == "ANIME" { "anime" } else { "manga" };
            let resp = http
                .get(format!("{JIKAN_API}/{path}"))
                .query(&[("q", query), ("limit", "15")])
                .send()
                .await
                .map_err(|e| format!("MAL search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    json!({
                        "tracker_media_id": m.get("mal_id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": m.pointer("/images/jpg/large_image_url").and_then(|v| v.as_str()),
                        "cover_url": m.pointer("/images/jpg/large_image_url").and_then(|v| v.as_str()),
                        "status": m.get("status").and_then(|v| v.as_str()),
                        "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "total_chapters": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "url": m.get("url").and_then(|v| v.as_str()),
                    })
                })
                .collect())
        }
        "KITSU" => {
            let path = if media_type == "ANIME" { "anime" } else { "manga" };
            let resp = http
                .get(format!("{KITSU_API}/edge/{path}"))
                .query(&[("filter[text]", query), ("page[limit]", "15")])
                .send()
                .await
                .map_err(|e| format!("Kitsu search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let attrs = m.get("attributes").cloned().unwrap_or(Value::Null);
                    json!({
                        "tracker_media_id": m.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "title": attrs.get("canonicalTitle").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": attrs.pointer("/posterImage/medium").and_then(|v| v.as_str()),
                        "cover_url": attrs.pointer("/posterImage/medium").and_then(|v| v.as_str()),
                        "status": attrs.get("status").and_then(|v| v.as_str()),
                        "total_units": attrs.get("chapterCount").or_else(|| attrs.get("episodeCount")).and_then(|v| v.as_i64()),
                        "total_chapters": attrs.get("chapterCount").or_else(|| attrs.get("episodeCount")).and_then(|v| v.as_i64()),
                    })
                })
                .collect())
        }
        "MANGAUPDATES" => {
            let resp = http
                .post(format!("{MANGAUPDATES_API}/series/search"))
                .json(&json!({ "search": query, "perpage": 15 }))
                .send()
                .await
                .map_err(|e| format!("MangaUpdates search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let rec = m.get("record").cloned().unwrap_or(Value::Null);
                    json!({
                        "tracker_media_id": rec.get("series_id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": rec.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": rec.pointer("/image/url/thumb").and_then(|v| v.as_str()),
                        "cover_url": rec.pointer("/image/url/thumb").and_then(|v| v.as_str()),
                        "year": rec.get("year").and_then(|v| v.as_str()),
                        "url": rec.get("url").and_then(|v| v.as_str()),
                    })
                })
                .collect())
        }
        "SHIKIMORI" => {
            let path = if media_type == "ANIME" { "animes" } else { "mangas" };
            let resp = http
                .get(format!("{SHIKIMORI_API}/{path}"))
                .query(&[("search", query), ("limit", "15")])
                .send()
                .await
                .map_err(|e| format!("Shikimori search failed: {e}"))?;
            let list: Vec<Value> = resp.json().await.unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let img = m.pointer("/image/preview").and_then(|v| v.as_str()).map(|p| {
                        if p.starts_with("http") { p.to_string() } else { format!("https://shikimori.one{p}") }
                    });
                    json!({
                        "tracker_media_id": m["id"].as_i64().unwrap_or(0).to_string(),
                        "title": m["name"].as_str().unwrap_or("Unknown"),
                        "cover_image_url": img,
                        "status": m["status"].as_str(),
                        "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                    })
                })
                .collect())
        }
        "BANGUMI" => {
            let subj_type = if media_type == "ANIME" { 2 } else { 1 };
            let resp = http
                .post(format!("{BANGUMI_API}/v0/search/subjects"))
                .json(&json!({ "keyword": query, "filter": { "type": [subj_type] } }))
                .send()
                .await
                .map_err(|e| format!("Bangumi search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data["data"].as_array().cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .take(15)
                .map(|m| {
                    json!({
                        "tracker_media_id": m["id"].as_i64().unwrap_or(0).to_string(),
                        "title": m["name_cn"].as_str().filter(|s| !s.is_empty()).or_else(|| m["name"].as_str()).unwrap_or("Unknown"),
                        "cover_image_url": m.pointer("/images/medium").and_then(|v| v.as_str()),
                        "total_units": m["eps"].as_i64(),
                    })
                })
                .collect())
        }
        _ => Err(format!("Unsupported tracker \"{tracker}\"")),
    }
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

pub async fn sync_all_links(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    user_id: &str,
) -> Value {
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let items = tokio::task::spawn_blocking(move || -> Vec<(String, String, String, String, String, f64)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT tl.id, tl.tracker, tl.tracker_media_id, ta.access_token, COALESCE(m.kind, 'manga'),
                    COALESCE((
                        SELECT MAX(c.chapter_number)
                        FROM chapters c
                        JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = tl.user_id
                        WHERE c.manga_id = tl.manga_id AND ucs.is_read = 1
                    ), 0)
             FROM tracker_links tl
             JOIN tracker_accounts ta ON ta.user_id = tl.user_id AND ta.tracker = tl.tracker
             LEFT JOIN mangas m ON m.id = tl.manga_id
             WHERE tl.user_id = ?1 AND tl.sync_enabled = 1",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .collect()
    })
    .await
    .unwrap_or_default();

    let checked = items.len();
    let mut updated = 0usize;
    let mut failed = 0usize;
    for (link_id, tracker, media_id, enc_tok, kind, max_ch) in items {
        let Ok(token) = crypto::decrypt_secret(data_dir, &enc_tok) else {
            failed += 1;
            continue;
        };
        let progress = max_ch.floor() as i64;
        let ok = match tracker.as_str() {
            "ANILIST" => {
                if let Ok(mid) = media_id.parse::<i64>() {
                    let mut_q = "mutation ($mediaId: Int, $progress: Int) { SaveMediaListEntry(mediaId: $mediaId, progress: $progress) { id progress } }";
                    http.post(ANILIST_ENDPOINT)
                        .header("Authorization", format!("Bearer {token}"))
                        .json(&json!({ "query": mut_q, "variables": { "mediaId": mid, "progress": progress } }))
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success())
                } else {
                    false
                }
            }
            "MYANIMELIST" => {
                if let Ok(mid) = media_id.parse::<u64>() {
                    let res = if kind == "anime" { "anime" } else { "manga" };
                    let field = if kind == "anime" {
                        "num_episodes_watched"
                    } else {
                        "num_chapters_read"
                    };
                    http.patch(format!("{MAL_API}/{res}/{mid}/my_list_status"))
                        .header("Authorization", format!("Bearer {token}"))
                        .form(&[(field, progress.to_string())])
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success())
                } else {
                    false
                }
            }
            _ => false,
        };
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
