use super::*;
use crate::crypto;
use base64::Engine;
use rand::Rng;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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

pub(super) fn random_b64url(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&buf)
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

pub(super) async fn save_tracker_account(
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

pub(super) fn validate_self_hosted_tracker_url(raw: &str) -> Result<String, String> {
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
