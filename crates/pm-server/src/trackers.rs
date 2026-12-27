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

pub(crate) fn anilist_search_fallbacks(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |s: &str| {
        let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.len() < 2 {
            return;
        }
        if !out.iter().any(|e| e.eq_ignore_ascii_case(&collapsed)) {
            out.push(collapsed);
        }
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return out;
    }
    push_unique(trimmed);

    // Normalize smart quotes/dashes and strip bracketed/parenthesized edition tags.
    let normalized = trimmed
        .replace(['\u{2018}', '\u{2019}', '\u{2032}'], "'")
        .replace(['\u{201C}', '\u{201D}'], "\"")
        .replace(['\u{2013}', '\u{2014}'], " - ");
    let mut cleaned = String::with_capacity(normalized.len());
    let mut bracket_depth: usize = 0;
    let mut paren_depth: usize = 0;
    for ch in normalized.chars() {
        match ch {
            '[' => bracket_depth += 1,
            ']' => bracket_depth = bracket_depth.saturating_sub(1),
            '(' => paren_depth += 1,
            ')' => paren_depth = paren_depth.saturating_sub(1),
            _ if bracket_depth == 0 && paren_depth == 0 => cleaned.push(ch),
            _ => cleaned.push(' '),
        }
    }
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if !cleaned.is_empty() {
        push_unique(&cleaned);
    }

    let base = if cleaned.is_empty() {
        normalized.as_str()
    } else {
        cleaned.as_str()
    };
    for sep in [": ", " - ", " | ", " ~ ", " / "] {
        if let Some((head, _)) = base.split_once(sep) {
            if head.trim().len() >= 3 {
                push_unique(head);
                break;
            }
        }
    }

    let words: Vec<&str> = base.split_whitespace().collect();
    if words.len() > 5 {
        let half = ((words.len() + 1) / 2).clamp(3, 6);
        push_unique(&words[..half].join(" "));
    }
    if words.len() > 3 {
        push_unique(&words[..3].join(" "));
    }
    out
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
                            format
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
            let candidates = anilist_search_fallbacks(query);
            for candidate in candidates {
                let resp = http
                    .post(ANILIST_ENDPOINT)
                    .json(&json!({ "query": gql, "variables": { "search": candidate, "type": media_type } }))
                    .send()
                    .await
                    .map_err(|e| format!("AniList search failed: {e}"))?;
                let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
                let list = data
                    .pointer("/data/Page/media")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !list.is_empty() {
                    return Ok(list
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
                                "format": m.get("format").and_then(|v| v.as_str()),
                                "status": m.get("status").and_then(|v| v.as_str()),
                                "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                                "total_chapters": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                                "start_year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                                "year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                                "url": m.get("siteUrl").and_then(|v| v.as_str()),
                            })
                        })
                        .collect());
                }
            }
            Ok(Vec::new())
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

fn decode_self_hosted_cred(raw: &str) -> Option<(String, String)> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let base_url = val
        .get("base_url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())?;
    let api_key = val
        .get("api_key")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .filter(|s| !s.is_empty())?;
    Some((base_url, api_key))
}

async fn kavita_jwt(direct_http: &reqwest::Client, base_url: &str, api_key: &str) -> Result<String, String> {
    let resp = direct_http
        .post(format!("{base_url}/api/Plugin/authenticate"))
        .query(&[("apiKey", api_key), ("pluginName", "ProjektManga")])
        .send()
        .await
        .map_err(|e| format!("Kavita auth failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Kavita auth returned HTTP {}", resp.status().as_u16()));
    }
    let data: Value = resp.json().await.map_err(|e| format!("Kavita JSON error: {e}"))?;
    data.get("token")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .ok_or_else(|| "Kavita did not return a JWT token".to_string())
}

fn map_shelf_to_native(tracker: &str, shelf: &str, kind: &str) -> Option<&'static str> {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match (tracker, shelf.to_ascii_uppercase().as_str()) {
        ("ANILIST", "READING") => Some("CURRENT"),
        ("ANILIST", "COMPLETED") => Some("COMPLETED"),
        ("ANILIST", "ON_HOLD") => Some("PAUSED"),
        ("ANILIST", "DROPPED") => Some("DROPPED"),
        ("ANILIST", "PLAN") => Some("PLANNING"),
        ("MYANIMELIST", "READING") => Some(if is_anime { "watching" } else { "reading" }),
        ("MYANIMELIST", "COMPLETED") => Some("completed"),
        ("MYANIMELIST", "ON_HOLD") => Some("on_hold"),
        ("MYANIMELIST", "DROPPED") => Some("dropped"),
        ("MYANIMELIST", "PLAN") => Some(if is_anime { "plan_to_watch" } else { "plan_to_read" }),
        ("KITSU", "READING") => Some("current"),
        ("KITSU", "COMPLETED") => Some("completed"),
        ("KITSU", "ON_HOLD") => Some("on_hold"),
        ("KITSU", "DROPPED") => Some("dropped"),
        ("KITSU", "PLAN") => Some("planned"),
        ("SHIKIMORI", "READING") => Some("watching"),
        ("SHIKIMORI", "COMPLETED") => Some("completed"),
        ("SHIKIMORI", "ON_HOLD") => Some("on_hold"),
        ("SHIKIMORI", "DROPPED") => Some("dropped"),
        ("SHIKIMORI", "PLAN") => Some("planned"),
        ("BANGUMI", "PLAN") => Some("1"),
        ("BANGUMI", "COMPLETED") => Some("2"),
        ("BANGUMI", "READING") => Some("3"),
        ("BANGUMI", "ON_HOLD") => Some("4"),
        ("BANGUMI", "DROPPED") => Some("5"),
        ("MANGAUPDATES", "READING") => Some("0"),
        ("MANGAUPDATES", "PLAN") => Some("1"),
        ("MANGAUPDATES", "COMPLETED") => Some("2"),
        ("MANGAUPDATES", "ON_HOLD") => Some("3"),
        ("MANGAUPDATES", "DROPPED") => Some("4"),
        _ => None,
    }
}

fn map_native_to_shelf(tracker: &str, native: &str) -> Option<&'static str> {
    match (tracker, native.to_ascii_uppercase().as_str()) {
        ("ANILIST", "CURRENT" | "REPEATING") => Some("READING"),
        ("ANILIST", "COMPLETED") => Some("COMPLETED"),
        ("ANILIST", "PAUSED") => Some("ON_HOLD"),
        ("ANILIST", "DROPPED") => Some("DROPPED"),
        ("ANILIST", "PLANNING") => Some("PLAN"),
        ("MYANIMELIST", "READING" | "WATCHING") => Some("READING"),
        ("MYANIMELIST", "COMPLETED") => Some("COMPLETED"),
        ("MYANIMELIST", "ON_HOLD") => Some("ON_HOLD"),
        ("MYANIMELIST", "DROPPED") => Some("DROPPED"),
        ("MYANIMELIST", "PLAN_TO_READ" | "PLAN_TO_WATCH") => Some("PLAN"),
        ("KITSU", "CURRENT") => Some("READING"),
        ("KITSU", "COMPLETED") => Some("COMPLETED"),
        ("KITSU", "ON_HOLD") => Some("ON_HOLD"),
        ("KITSU", "DROPPED") => Some("DROPPED"),
        ("KITSU", "PLANNED") => Some("PLAN"),
        ("SHIKIMORI", "WATCHING" | "REWATCHING") => Some("READING"),
        ("SHIKIMORI", "COMPLETED") => Some("COMPLETED"),
        ("SHIKIMORI", "ON_HOLD") => Some("ON_HOLD"),
        ("SHIKIMORI", "DROPPED") => Some("DROPPED"),
        ("SHIKIMORI", "PLANNED") => Some("PLAN"),
        ("BANGUMI", "1") => Some("PLAN"),
        ("BANGUMI", "2") => Some("COMPLETED"),
        ("BANGUMI", "3") => Some("READING"),
        ("BANGUMI", "4") => Some("ON_HOLD"),
        ("BANGUMI", "5") => Some("DROPPED"),
        ("MANGAUPDATES", "0") => Some("READING"),
        ("MANGAUPDATES", "1") => Some("PLAN"),
        ("MANGAUPDATES", "2") => Some("COMPLETED"),
        ("MANGAUPDATES", "3") => Some("ON_HOLD"),
        ("MANGAUPDATES", "4") => Some("DROPPED"),
        ("KOMGA" | "KAVITA", "UNREAD") => Some("PLAN"),
        ("KOMGA" | "KAVITA", "IN_PROGRESS") => Some("READING"),
        ("KOMGA" | "KAVITA", "READ") => Some("COMPLETED"),
        _ => None,
    }
}

/// Ensures the stored OAuth access token for `(user_id, tracker)` is fresh, refreshing it
/// automatically with `refresh_token` if expired or within 5 minutes of expiring.
pub async fn ensure_valid_access_token(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    tracker: &str,
) -> Result<String, String> {
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let tr = tracker.to_ascii_uppercase();
    let row = tokio::task::spawn_blocking(move || -> Option<(String, Option<String>, Option<String>)> {
        let conn = db::open_db(&db_p).ok()?;
        conn.query_row(
            "SELECT access_token, refresh_token, expires_at FROM tracker_accounts WHERE user_id = ?1 AND tracker = ?2",
            params![&uid, &tr],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| format!("Tracker {tracker} is not connected"))?;

    let (enc_access, enc_refresh, expires_at) = row;
    let access_token = crypto::decrypt_secret(data_dir, &enc_access)?;

    let needs_refresh = expires_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|dt| dt.with_timezone(&chrono::Utc) <= chrono::Utc::now() + chrono::Duration::minutes(5));
    if !needs_refresh {
        return Ok(access_token);
    }

    let Some(enc_ref) = enc_refresh.filter(|s| !s.is_empty()) else {
        return Ok(access_token);
    };
    let Ok(refresh_tok) = crypto::decrypt_secret(data_dir, &enc_ref) else {
        return Ok(access_token);
    };

    let keys = load_tracker_keys(data_dir, port);

    // Refresh access token using the tracker's OAuth token endpoint.
    let token_val: Option<Value> = match tracker.to_ascii_uppercase().as_str() {
        "MYANIMELIST" => {
            let cid = keys.get("MAL_CLIENT_ID").cloned().unwrap_or_default();
            let csec = keys.get("MAL_CLIENT_SECRET").cloned().unwrap_or_default();
            let mut form = vec![
                ("grant_type", "refresh_token".to_string()),
                ("refresh_token", refresh_tok.clone()),
                ("client_id", cid),
            ];
            if !csec.is_empty() {
                form.push(("client_secret", csec));
            }
            match http.post(MAL_TOKEN).form(&form).send().await {
                Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
                _ => None,
            }
        }
        "KITSU" => {
            let mut form = vec![
                ("grant_type", "refresh_token".to_string()),
                ("refresh_token", refresh_tok.clone()),
            ];
            if let Some(cid) = keys.get("KITSU_CLIENT_ID") {
                form.push(("client_id", cid.clone()));
            }
            if let Some(csec) = keys.get("KITSU_CLIENT_SECRET") {
                form.push(("client_secret", csec.clone()));
            }
            match http.post(format!("{KITSU_API}/oauth/token")).form(&form).send().await {
                Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
                _ => None,
            }
        }
        "SHIKIMORI" => {
            let cid = keys.get("SHIKIMORI_CLIENT_ID").cloned().unwrap_or_default();
            let csec = keys.get("SHIKIMORI_CLIENT_SECRET").cloned().unwrap_or_default();
            let form = [
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_tok.as_str()),
                ("client_id", cid.as_str()),
                ("client_secret", csec.as_str()),
            ];
            match http
                .post(SHIKIMORI_TOKEN)
                .header("User-Agent", keys.get("SHIKIMORI_USER_AGENT").map(String::as_str).unwrap_or("ProjektManga/2.0"))
                .form(&form)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
                _ => None,
            }
        }
        "BANGUMI" => {
            let cid = keys.get("BANGUMI_CLIENT_ID").cloned().unwrap_or_default();
            let csec = keys.get("BANGUMI_CLIENT_SECRET").cloned().unwrap_or_default();
            let redir = keys.get("BANGUMI_REDIRECT_URI").cloned().unwrap_or_default();
            match http
                .post(BANGUMI_TOKEN)
                .json(&json!({
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_tok,
                    "client_id": cid,
                    "client_secret": csec,
                    "redirect_uri": redir,
                }))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
                _ => None,
            }
        }
        _ => None,
    };

    if let Some(val) = token_val {
        if let Some(new_access) = val.get("access_token").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let new_refresh = val.get("refresh_token").and_then(|v| v.as_str()).map(ToString::to_string);
            let new_exp = val.get("expires_in").and_then(|v| v.as_i64()).map(|secs| {
                (chrono::Utc::now() + chrono::Duration::seconds(secs))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            });
            if let Ok(enc_new) = crypto::encrypt_secret(data_dir, new_access) {
                let enc_new_ref = new_refresh
                    .as_deref()
                    .and_then(|r| crypto::encrypt_secret(data_dir, r).ok());
                let db_p2 = db_path.to_path_buf();
                let uid2 = user_id.to_string();
                let tr2 = tracker.to_ascii_uppercase();
                let now = db::now_iso();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db::open_db(&db_p2) {
                        let _ = conn.execute(
                            "UPDATE tracker_accounts
                             SET access_token = ?1,
                                 refresh_token = COALESCE(?2, refresh_token),
                                 expires_at = COALESCE(?3, expires_at),
                                 updated_at = ?4
                             WHERE user_id = ?5 AND tracker = ?6",
                            params![&enc_new, enc_new_ref.as_deref(), new_exp.as_deref(), &now, &uid2, &tr2],
                        );
                    }
                })
                .await;
            }
            return Ok(new_access.to_string());
        }
    }
    Ok(access_token)
}

/// Full tracker search supporting all 8 trackers including self-hosted `KOMGA` & `KAVITA`.
#[allow(clippy::too_many_arguments)]
pub async fn search_media_for_user(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: Option<&str>,
    tracker_raw: &str,
    query: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    let tracker = tracker_raw.to_ascii_uppercase();
    if matches!(tracker.as_str(), "KOMGA" | "KAVITA") {
        if kind.eq_ignore_ascii_case("anime") {
            return Err(format!("{tracker} only supports manga tracking"));
        }
        let owner = resolve_tracker_owner(db_path, user_id).map_err(|_| "Sign in required".to_string())?;
        let token = ensure_valid_access_token(http, db_path, data_dir, port, &owner, &tracker).await?;
        let (base_url, api_key) = decode_self_hosted_cred(&token)
            .ok_or_else(|| format!("Invalid saved credentials for {tracker}"))?;
        if tracker == "KOMGA" {
            let resp = direct_http
                .get(format!("{base_url}/api/v1/series"))
                .header("X-API-Key", &api_key)
                .query(&[("search", query), ("size", "10")])
                .send()
                .await
                .map_err(|e| format!("Komga search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Komga JSON error: {e}"))?;
            let list = data.get("content").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            return Ok(list
                .into_iter()
                .map(|s| {
                    let title = s
                        .pointer("/metadata/title")
                        .and_then(|v| v.as_str())
                        .filter(|t| !t.is_empty())
                        .or_else(|| s.get("name").and_then(|v| v.as_str()))
                        .unwrap_or("Unknown");
                    json!({
                        "tracker_media_id": s.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "title": title,
                        "cover_image_url": Value::Null,
                        "cover_url": Value::Null,
                    })
                })
                .collect());
        } else {
            let jwt = kavita_jwt(direct_http, &base_url, &api_key).await?;
            let resp = direct_http
                .get(format!("{base_url}/api/Search/search"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("queryString", query)])
                .send()
                .await
                .map_err(|e| format!("Kavita search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Kavita JSON error: {e}"))?;
            let list = data.get("series").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            return Ok(list
                .into_iter()
                .take(10)
                .map(|s| {
                    let title = s
                        .get("localizedName")
                        .and_then(|v| v.as_str())
                        .filter(|t| !t.is_empty())
                        .or_else(|| s.get("name").and_then(|v| v.as_str()))
                        .unwrap_or("Unknown");
                    json!({
                        "tracker_media_id": s.get("seriesId").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": title,
                        "cover_image_url": Value::Null,
                        "cover_url": Value::Null,
                    })
                })
                .collect());
        }
    }
    search_media(http, tracker_raw, query, kind).await
}

#[derive(Debug, Clone)]
pub struct RemoteTrackerEntry {
    pub shelf_status: Option<String>,
    pub progress: Option<i64>,
    pub score: Option<i64>,
}

async fn fetch_remote_entry(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    tracker: &str,
    token: &str,
    media_id: &str,
    kind: &str,
) -> Result<Option<RemoteTrackerEntry>, String> {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match tracker {
        "ANILIST" => {
            let mid: i64 = media_id.parse().map_err(|_| "Invalid AniList id")?;
            let q = "query ($mediaId: Int) { Media(id: $mediaId) { mediaListEntry { status progress score(format: POINT_100) } } }";
            let resp = http
                .post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {token}"))
                .json(&json!({ "query": q, "variables": { "mediaId": mid } }))
                .send()
                .await
                .map_err(|e| format!("AniList fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(entry) = data.pointer("/data/Media/mediaListEntry").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = entry
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("ANILIST", s))
                .map(ToString::to_string);
            let progress = entry.get("progress").and_then(|v| v.as_i64());
            let score = entry.get("score").and_then(|v| v.as_f64()).filter(|s| *s > 0.0).map(|s| s.round() as i64);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "MYANIMELIST" => {
            let mid: u64 = media_id.parse().map_err(|_| "Invalid MAL id")?;
            let res = if is_anime { "anime" } else { "manga" };
            let resp = http
                .get(format!("{MAL_API}/{res}/{mid}"))
                .header("Authorization", format!("Bearer {token}"))
                .query(&[("fields", "my_list_status")])
                .send()
                .await
                .map_err(|e| format!("MAL fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(st) = data.get("my_list_status").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = st
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("MYANIMELIST", s))
                .map(ToString::to_string);
            let progress = st
                .get(if is_anime { "num_episodes_watched" } else { "num_chapters_read" })
                .and_then(|v| v.as_i64());
            let score = st.get("score").and_then(|v| v.as_i64()).filter(|s| *s > 0).map(|s| s * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "KITSU" => {
            let me_resp = http
                .get(format!("{KITSU_API}/edge/users?filter[self]=true&fields[users]=name"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .send()
                .await
                .map_err(|e| format!("Kitsu user fetch failed: {e}"))?;
            let me: Value = me_resp.json().await.map_err(|e| format!("Kitsu JSON error: {e}"))?;
            let Some(uid) = me.pointer("/data/0/id").and_then(|v| v.as_str()) else {
                return Ok(None);
            };
            let media_kind = if is_anime { "anime" } else { "manga" };
            let id_filter = if is_anime { "filter[animeId]" } else { "filter[mangaId]" };
            let resp = http
                .get(format!("{KITSU_API}/edge/library-entries"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .query(&[
                    ("filter[userId]", uid),
                    (id_filter, media_id),
                    ("filter[kind]", media_kind),
                    ("fields[libraryEntries]", "status,progress,ratingTwenty"),
                ])
                .send()
                .await
                .map_err(|e| format!("Kitsu entry fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Kitsu JSON error: {e}"))?;
            let Some(attrs) = data.pointer("/data/0/attributes").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = attrs
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("KITSU", s))
                .map(ToString::to_string);
            let progress = attrs.get("progress").and_then(|v| v.as_i64());
            let score = attrs.get("ratingTwenty").and_then(|v| v.as_i64()).filter(|r| *r > 0).map(|r| r * 5);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "MANGAUPDATES" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid MangaUpdates id")?;
            let resp = http
                .get(format!("{MANGAUPDATES_API}/lists/series/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .map_err(|e| format!("MangaUpdates fetch failed: {e}"))?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list_id_str = data.get("list_id").and_then(|v| v.as_i64()).map(|n| n.to_string());
            let shelf = list_id_str
                .as_deref()
                .and_then(|s| map_native_to_shelf("MANGAUPDATES", s))
                .map(ToString::to_string);
            let progress = data.pointer("/status/chapter").and_then(|v| v.as_f64()).map(|f| f.floor() as i64);
            let rating = http
                .get(format!("{MANGAUPDATES_API}/series/{sid}/rating"))
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .ok()
                .filter(|r| r.status().is_success());
            let score = if let Some(r) = rating {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("rating").and_then(|x| x.as_f64()))
                    .filter(|s| *s > 0.0)
                    .map(|s| (s * 10.0).round() as i64)
            } else {
                None
            };
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "SHIKIMORI" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid Shikimori id")?;
            let field = if is_anime { "animes" } else { "mangas" };
            let q = format!("query ($ids: String!) {{ {field}(ids: $ids, limit: 1) {{ userRate {{ id status chapters episodes score }} }} }}");
            let resp = http
                .post("https://shikimori.one/api/graphql")
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&json!({ "query": q, "variables": { "ids": sid.to_string() } }))
                .send()
                .await
                .map_err(|e| format!("Shikimori fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(rate) = data.pointer(&format!("/data/{field}/0/userRate")).filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = rate
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("SHIKIMORI", s))
                .map(ToString::to_string);
            let progress = rate
                .get(if is_anime { "episodes" } else { "chapters" })
                .and_then(|v| v.as_i64());
            let score = rate.get("score").and_then(|v| v.as_i64()).filter(|s| *s > 0).map(|s| s * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "BANGUMI" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid Bangumi id")?;
            let me_resp = http
                .get(format!("{BANGUMI_API}/v0/me"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .send()
                .await
                .map_err(|e| format!("Bangumi /me failed: {e}"))?;
            let me: Value = me_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let user_key = me
                .get("username")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| me.get("id").and_then(|v| v.as_i64()).map(|n| n.to_string()))
                .ok_or("Bangumi user unknown")?;
            let resp = http
                .get(format!("{BANGUMI_API}/v0/users/{user_key}/collections/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .send()
                .await
                .map_err(|e| format!("Bangumi collection fetch failed: {e}"))?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let t_str = data.get("type").and_then(|v| v.as_i64()).map(|n| n.to_string());
            let shelf = t_str
                .as_deref()
                .and_then(|s| map_native_to_shelf("BANGUMI", s))
                .map(ToString::to_string);
            let progress = data.get("ep_status").and_then(|v| v.as_i64());
            let score = data.get("rate").and_then(|v| v.as_i64()).filter(|r| *r > 0).map(|r| r * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "KOMGA" => {
            let (base_url, api_key) = decode_self_hosted_cred(token).ok_or("Invalid Komga credentials")?;
            let resp = direct_http
                .get(format!("{base_url}/api/v2/series/{media_id}/read-progress/tachiyomi"))
                .header("X-API-Key", &api_key)
                .send()
                .await
                .map_err(|e| format!("Komga progress failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let books = data.get("booksCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let read = data.get("booksReadCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let in_prog = data.get("booksInProgressCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let native = if books > 0 && read >= books {
                "READ"
            } else if read > 0 || in_prog > 0 {
                "IN_PROGRESS"
            } else {
                "UNREAD"
            };
            let progress = data
                .get("lastReadContinuousNumberSort")
                .and_then(|v| v.as_f64())
                .map(|f| f.max(0.0).floor() as i64)
                .unwrap_or(0);
            Ok(Some(RemoteTrackerEntry {
                shelf_status: map_native_to_shelf("KOMGA", native).map(ToString::to_string),
                progress: Some(progress),
                score: None,
            }))
        }
        "KAVITA" => {
            let (base_url, api_key) = decode_self_hosted_cred(token).ok_or("Invalid Kavita credentials")?;
            let jwt = kavita_jwt(direct_http, &base_url, &api_key).await?;
            let series_resp = direct_http
                .get(format!("{base_url}/api/Series/{media_id}"))
                .header("Authorization", format!("Bearer {jwt}"))
                .send()
                .await
                .map_err(|e| format!("Kavita series failed: {e}"))?;
            let series: Value = series_resp.json().await.unwrap_or(Value::Null);
            let pages = series.get("pages").and_then(|v| v.as_i64()).unwrap_or(0);
            let pages_read = series.get("pagesRead").and_then(|v| v.as_i64()).unwrap_or(0);
            let native = if pages > 0 && pages_read >= pages {
                "READ"
            } else if pages_read > 0 {
                "IN_PROGRESS"
            } else {
                "UNREAD"
            };
            let latest_resp = direct_http
                .get(format!("{base_url}/api/Tachiyomi/latest-chapter"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("seriesId", media_id)])
                .send()
                .await
                .ok();
            let progress = if let Some(r) = latest_resp.filter(|r| r.status().as_u16() == 200) {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| {
                        v.get("minNumber")
                            .and_then(|n| n.as_f64())
                            .or_else(|| v.get("number").and_then(|s| s.as_str()).and_then(|s| s.parse().ok()))
                    })
                    .filter(|n| n.is_finite() && *n > 0.0)
                    .map(|n| n.floor() as i64)
                    .unwrap_or(0)
            } else {
                0
            };
            Ok(Some(RemoteTrackerEntry {
                shelf_status: map_native_to_shelf("KAVITA", native).map(ToString::to_string),
                progress: Some(progress),
                score: None,
            }))
        }
        _ => Ok(None),
    }
}

#[allow(clippy::too_many_arguments)]
async fn push_remote_update(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    tracker: &str,
    token: &str,
    media_id: &str,
    kind: &str,
    progress: Option<i64>,
    shelf_status: Option<&str>,
    score_100: Option<i64>,
) -> bool {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match tracker {
        "ANILIST" => {
            let Ok(mid) = media_id.parse::<i64>() else {
                return false;
            };
            let mut vars = serde_json::Map::new();
            vars.insert("mediaId".to_string(), json!(mid));
            if let Some(p) = progress {
                vars.insert("progress".to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("ANILIST", s, kind)) {
                vars.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                vars.insert("scoreRaw".to_string(), json!(sc.clamp(0, 100)));
            }
            let q = "mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $scoreRaw: Int) { SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, scoreRaw: $scoreRaw) { id progress } }";
            http.post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {token}"))
                .json(&json!({ "query": q, "variables": Value::Object(vars) }))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "MYANIMELIST" => {
            let Ok(mid) = media_id.parse::<u64>() else {
                return false;
            };
            let res = if is_anime { "anime" } else { "manga" };
            let mut form: Vec<(&str, String)> = Vec::new();
            if let Some(p) = progress {
                let field = if is_anime { "num_episodes_watched" } else { "num_chapters_read" };
                form.push((field, p.to_string()));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("MYANIMELIST", s, kind)) {
                form.push(("status", sh.to_string()));
            }
            if let Some(sc) = score_100 {
                let mal_score = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                form.push(("score", mal_score.to_string()));
            }
            if form.is_empty() {
                return true;
            }
            http.patch(format!("{MAL_API}/{res}/{mid}/my_list_status"))
                .header("Authorization", format!("Bearer {token}"))
                .form(&form)
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KITSU" => {
            let Ok(me_resp) = http
                .get(format!("{KITSU_API}/edge/users?filter[self]=true&fields[users]=name"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .send()
                .await
            else {
                return false;
            };
            let Ok(me) = me_resp.json::<Value>().await else {
                return false;
            };
            let Some(uid) = me.pointer("/data/0/id").and_then(|v| v.as_str()) else {
                return false;
            };
            let media_kind = if is_anime { "anime" } else { "manga" };
            let id_filter = if is_anime { "filter[animeId]" } else { "filter[mangaId]" };
            let existing_id = http
                .get(format!("{KITSU_API}/edge/library-entries"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .query(&[
                    ("filter[userId]", uid),
                    (id_filter, media_id),
                    ("filter[kind]", media_kind),
                ])
                .send()
                .await
                .ok()
                .and_then(|r| if r.status().is_success() { Some(r) } else { None });
            let existing_entry_id = if let Some(r) = existing_id {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.pointer("/data/0/id").and_then(|x| x.as_str()).map(ToString::to_string))
            } else {
                None
            };
            let mut attrs = serde_json::Map::new();
            if let Some(p) = progress {
                attrs.insert("progress".to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("KITSU", s, kind)) {
                attrs.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                if sc <= 0 {
                    attrs.insert("ratingTwenty".to_string(), Value::Null);
                } else {
                    let r20 = ((sc as f64) / 5.0).round().clamp(2.0, 20.0) as i64;
                    attrs.insert("ratingTwenty".to_string(), json!(r20));
                }
            }
            if let Some(eid) = existing_entry_id {
                http.patch(format!("{KITSU_API}/edge/library-entries/{eid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/vnd.api+json")
                    .header("Accept", "application/vnd.api+json")
                    .json(&json!({ "data": { "id": eid, "type": "libraryEntries", "attributes": Value::Object(attrs) } }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            } else {
                attrs.entry("status".to_string()).or_insert_with(|| json!("current"));
                http.post(format!("{KITSU_API}/edge/library-entries"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/vnd.api+json")
                    .header("Accept", "application/vnd.api+json")
                    .json(&json!({
                        "data": {
                            "type": "libraryEntries",
                            "attributes": Value::Object(attrs),
                            "relationships": {
                                "user": { "data": { "id": uid, "type": "users" } },
                                media_kind: { "data": { "id": media_id, "type": media_kind } },
                            }
                        }
                    }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            }
        }
        "MANGAUPDATES" => {
            if is_anime {
                return false;
            }
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let mut ok = true;
            if progress.is_some() || shelf_status.is_some() {
                let exists = http
                    .get(format!("{MANGAUPDATES_API}/lists/series/{sid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success());
                let mut entry = serde_json::Map::new();
                entry.insert("series".to_string(), json!({ "id": sid }));
                if let Some(p) = progress {
                    entry.insert("status".to_string(), json!({ "chapter": p }));
                }
                if let Some(lid) = shelf_status
                    .and_then(|s| map_shelf_to_native("MANGAUPDATES", s, kind))
                    .and_then(|s| s.parse::<i64>().ok())
                {
                    entry.insert("list_id".to_string(), json!(lid));
                } else if !exists {
                    entry.insert("list_id".to_string(), json!(0));
                }
                let path = if exists { "/lists/series/update" } else { "/lists/series" };
                ok = http
                    .post(format!("{MANGAUPDATES_API}{path}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .json(&json!([Value::Object(entry)]))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success());
            }
            if let Some(sc) = score_100 {
                if sc > 0 {
                    let rating = ((sc as f64) / 10.0).clamp(1.0, 10.0);
                    let r_ok = http
                        .put(format!("{MANGAUPDATES_API}/series/{sid}/rating"))
                        .header("Authorization", format!("Bearer {token}"))
                        .json(&json!({ "rating": rating }))
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success());
                    ok = ok && r_ok;
                }
            }
            ok
        }
        "SHIKIMORI" => {
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let field = if is_anime { "animes" } else { "mangas" };
            let q = format!("query ($ids: String!) {{ currentUser {{ id }} {field}(ids: $ids, limit: 1) {{ userRate {{ id }} }} }}");
            let Ok(resp) = http
                .post("https://shikimori.one/api/graphql")
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&json!({ "query": q, "variables": { "ids": sid.to_string() } }))
                .send()
                .await
            else {
                return false;
            };
            let Ok(data) = resp.json::<Value>().await else {
                return false;
            };
            let Some(me_id) = data.pointer("/data/currentUser/id").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()) else {
                return false;
            };
            let existing_id = data
                .pointer(&format!("/data/{field}/0/userRate/id"))
                .and_then(|v| v.as_str().map(ToString::to_string).or_else(|| v.as_i64().map(|n| n.to_string())));
            let mut fields = serde_json::Map::new();
            if let Some(p) = progress {
                fields.insert(if is_anime { "episodes" } else { "chapters" }.to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("SHIKIMORI", s, kind)) {
                fields.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                let s10 = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                fields.insert("score".to_string(), json!(s10));
            }
            if let Some(rid) = existing_id {
                http.patch(format!("{SHIKIMORI_API}/v2/user_rates/{rid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("User-Agent", "ProjektManga/2.0")
                    .json(&json!({ "user_rate": Value::Object(fields) }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            } else {
                fields.insert("user_id".to_string(), json!(me_id));
                fields.insert("target_id".to_string(), json!(sid));
                fields.insert("target_type".to_string(), json!(if is_anime { "Anime" } else { "Manga" }));
                fields.entry("status".to_string()).or_insert_with(|| json!("watching"));
                http.post(format!("{SHIKIMORI_API}/v2/user_rates"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("User-Agent", "ProjektManga/2.0")
                    .json(&json!({ "user_rate": Value::Object(fields) }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            }
        }
        "BANGUMI" => {
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let mut body = serde_json::Map::new();
            if let Some(p) = progress {
                body.insert("ep_status".to_string(), json!(p));
            }
            if let Some(t) = shelf_status
                .and_then(|s| map_shelf_to_native("BANGUMI", s, kind))
                .and_then(|s| s.parse::<i64>().ok())
            {
                body.insert("type".to_string(), json!(t));
            } else {
                body.insert("type".to_string(), json!(3)); // COLLECTION_DOING
            }
            if let Some(sc) = score_100 {
                let rate = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                body.insert("rate".to_string(), json!(rate));
            }
            http.post(format!("{BANGUMI_API}/v0/users/-/collections/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&Value::Object(body))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KOMGA" => {
            if is_anime {
                return false;
            }
            let Some(p) = progress else {
                return true;
            };
            let Some((base_url, api_key)) = decode_self_hosted_cred(token) else {
                return false;
            };
            direct_http
                .put(format!("{base_url}/api/v2/series/{media_id}/read-progress/tachiyomi"))
                .header("X-API-Key", &api_key)
                .json(&json!({ "lastBookNumberSortRead": p }))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KAVITA" => {
            if is_anime {
                return false;
            }
            let Some(p) = progress else {
                return true;
            };
            let Some((base_url, api_key)) = decode_self_hosted_cred(token) else {
                return false;
            };
            let Ok(jwt) = kavita_jwt(direct_http, &base_url, &api_key).await else {
                return false;
            };
            direct_http
                .post(format!("{base_url}/api/Tachiyomi/mark-chapter-until-as-read"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("seriesId", media_id), ("chapterNumber", &p.to_string())])
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        _ => false,
    }
}

fn apply_remote_progress_locally(
    db_path: &Path,
    user_id: &str,
    manga_id: &str,
    remote_progress: i64,
) {
    if remote_progress <= 0 {
        return;
    }
    let Ok(conn) = db::open_db(db_path) else {
        return;
    };
    let now = db::now_iso();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM chapters WHERE manga_id = ?1 AND chapter_number <= ?2",
    ) {
        if let Ok(rows) = stmt.query_map(params![manga_id, remote_progress as f64], |r| r.get::<_, String>(0)) {
            for cid in rows.flatten() {
                let _ = conn.execute(
                    "INSERT INTO user_chapter_state
                     (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                     VALUES (?1, ?2, ?3, 1, 0, 0, 0, ?4, ?4)
                     ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                       is_read = 1, updated_at = excluded.updated_at, edited_at = excluded.edited_at
                     WHERE user_chapter_state.is_read = 0",
                    params![db::new_id(), user_id, &cid, &now],
                );
            }
        }
    };
}

/// Live `TrackerEntry[]` matching `apps/server/src/services/tracker.service.ts::getEntriesForManga`,
/// querying each linked tracker for live `shelf_status`, `progress`, and `score`.
#[allow(clippy::too_many_arguments)]
pub async fn list_manga_entries_live(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
) -> rusqlite::Result<Vec<Value>> {
    let accounts = list_connected(db_path, user_id)?;
    let links = list_manga_links(db_path, user_id, manga_id)?;
    let kind: String = db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COALESCE(kind, 'manga') FROM mangas WHERE id = ?1",
                params![manga_id],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or_else(|| "manga".to_string());
    let link_map: HashMap<String, Value> = links
        .into_iter()
        .filter_map(|l| {
            let t = l.get("tracker")?.as_str()?.to_string();
            Some((t, l))
        })
        .collect();

    let mut entries = Vec::new();
    for a in accounts {
        let Some(tracker) = a.get("tracker").and_then(|v| v.as_str()).map(ToString::to_string) else {
            continue;
        };
        let link = link_map.get(&tracker);
        let media_id = link
            .and_then(|l| l.get("tracker_media_id").and_then(|v| v.as_str()))
            .map(ToString::to_string);
        let (mut shelf_status, mut progress, mut score, mut err_msg) = (None, None, None, None);
        if let Some(ref mid) = media_id {
            match ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
                Ok(tok) => match fetch_remote_entry(http, direct_http, &tracker, &tok, mid, &kind).await {
                    Ok(Some(remote)) => {
                        shelf_status = remote.shelf_status;
                        progress = remote.progress;
                        score = remote.score;
                    }
                    Ok(None) => {}
                    Err(e) => err_msg = Some(e),
                },
                Err(e) => err_msg = Some(e),
            }
        }
        entries.push(json!({
            "tracker": tracker,
            "label": tracker_label(&tracker),
            "linked": media_id.is_some(),
            "tracker_media_id": media_id,
            "shelf_status": shelf_status,
            "progress": progress,
            "score": score,
            "error": err_msg,
        }));
    }
    Ok(entries)
}

/// Two-way pull right after linking a title: if the remote tracker is ahead of local chapters,
/// marks local chapters `<= remote_progress` as read.
#[allow(clippy::too_many_arguments)]
pub async fn pull_progress_after_link(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    tracker: &str,
    media_id: &str,
) {
    let kind: String = db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row("SELECT COALESCE(kind, 'manga') FROM mangas WHERE id = ?1", params![manga_id], |r| r.get(0)).ok()
        })
        .unwrap_or_else(|| "manga".to_string());
    let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, tracker).await else {
        return;
    };
    if let Ok(Some(remote)) = fetch_remote_entry(http, direct_http, tracker, &tok, media_id, &kind).await {
        if let Some(p) = remote.progress.filter(|&p| p > 0) {
            apply_remote_progress_locally(db_path, user_id, manga_id, p);
        }
    }
}

/// Automatically pushes chapter progress to all linked trackers for `manga_id` when a user marks
/// a chapter read (non-blocking best-effort, matching Node `chapter.service.ts::pushProgressIfLinked`).
#[allow(clippy::too_many_arguments)]
pub async fn push_progress_for_manga(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    progress: i64,
) {
    if progress <= 0 {
        return;
    }
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let mid = manga_id.to_string();
    let links = tokio::task::spawn_blocking(move || -> Vec<(String, String, String, String)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT tl.id, tl.tracker, tl.tracker_media_id, COALESCE(m.kind, 'manga')
             FROM tracker_links tl
             LEFT JOIN mangas m ON m.id = tl.manga_id
             WHERE tl.user_id = ?1 AND tl.manga_id = ?2 AND tl.sync_enabled = 1",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid, &mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
    })
    .await
    .unwrap_or_default();

    for (link_id, tracker, media_id, kind) in links {
        if let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
            if push_remote_update(http, direct_http, &tracker, &tok, &media_id, &kind, Some(progress), None, None).await {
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
            }
        }
    };
}

/// Automatically pushes shelf status and/or score changes to all linked trackers for `manga_id`
/// (matching Node `library.service.ts::pushStatusIfLinked` / `pushScoreIfLinked`).
#[allow(clippy::too_many_arguments)]
pub async fn push_library_state_for_manga(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    shelf_status: Option<String>,
    score_100: Option<i64>,
) {
    if shelf_status.is_none() && score_100.is_none() {
        return;
    }
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let mid = manga_id.to_string();
    let links = tokio::task::spawn_blocking(move || -> Vec<(String, String, String, String)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT tl.id, tl.tracker, tl.tracker_media_id, COALESCE(m.kind, 'manga')
             FROM tracker_links tl
             LEFT JOIN mangas m ON m.id = tl.manga_id
             WHERE tl.user_id = ?1 AND tl.manga_id = ?2 AND tl.sync_enabled = 1",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid, &mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
    })
    .await
    .unwrap_or_default();

    for (link_id, tracker, media_id, kind) in links {
        if let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
            if push_remote_update(
                http,
                direct_http,
                &tracker,
                &tok,
                &media_id,
                &kind,
                None,
                shelf_status.as_deref(),
                score_100,
            )
            .await
            {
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
            }
        }
    };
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
