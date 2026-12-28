//! Native Rust TorrServer settings, indexer store, torrent resolution, and Range-seekable stream proxy.
//!
//! Disk format matches Node `apps/server/src/services/torrent/registry.ts` (`torrent-settings.json`
//! and `torrent-indexers.json`) with encrypted credentials (`password_encrypted`, `api_key_encrypted`)
//! while remaining backwards-compatible with legacy plaintext fields.

use crate::{crypto, db};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Debug, Clone)]
pub struct TorrentSettings {
    pub enabled: bool,
    pub engine_url: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub allow_local_indexers: bool,
}

impl Default for TorrentSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            engine_url: String::new(),
            username: None,
            password: None,
            allow_local_indexers: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredTorrentSettings {
    #[serde(default, alias = "engine_url")]
    torrserver_url: String,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password_encrypted: Option<String>,
    #[serde(default, skip_serializing)]
    password: Option<String>,
    #[serde(default)]
    allow_local_indexers: bool,
}

#[derive(Debug, Clone)]
pub struct TorrentIndexer {
    pub id: String,
    pub name: String,
    pub url: String,
    pub format: String,
    pub kind: String,
    pub lang: String,
    pub is_nsfw: bool,
    pub enabled: bool,
    pub api_key: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredTorrentIndexer {
    id: String,
    name: String,
    url: String,
    #[serde(default = "default_format")]
    format: String,
    #[serde(default = "default_kind")]
    kind: String,
    #[serde(default = "default_lang")]
    lang: String,
    #[serde(default, rename = "isNSFW")]
    is_nsfw: bool,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    api_key_encrypted: Option<String>,
    #[serde(default, skip_serializing)]
    api_key: Option<String>,
    #[serde(default = "db::now_iso")]
    created_at: String,
}

fn default_format() -> String {
    "torznab".to_string()
}
fn default_kind() -> String {
    "anime".to_string()
}
fn default_lang() -> String {
    "en".to_string()
}
fn default_true() -> bool {
    true
}

pub fn load_settings(data_dir: &Path) -> TorrentSettings {
    let Ok(raw) = std::fs::read_to_string(data_dir.join("torrent-settings.json")) else {
        return TorrentSettings::default();
    };
    let Ok(stored) = serde_json::from_str::<StoredTorrentSettings>(&raw) else {
        return TorrentSettings::default();
    };
    let password = stored
        .password_encrypted
        .as_deref()
        .and_then(|enc| crypto::decrypt_secret(data_dir, enc).ok())
        .or_else(|| stored.password.filter(|p| !p.is_empty()));
    let url = stored.torrserver_url.trim().to_string();
    let enabled = stored.enabled.unwrap_or(!url.is_empty());
    TorrentSettings {
        enabled,
        engine_url: url,
        username: stored.username.filter(|u| !u.trim().is_empty()),
        password,
        allow_local_indexers: stored.allow_local_indexers,
    }
}

use std::sync::Mutex as StdMutex;
use std::sync::OnceLock;

fn indexers_lock() -> &'static StdMutex<()> {
    static LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| StdMutex::new(()))
}

pub fn validate_engine_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid TorrServer URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("TorrServer URL must use http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials are not allowed in TorrServer URL".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("TorrServer URL must not include a query string or fragment".to_string());
    }
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) if ip.is_link_local() => {
            return Err("Link-local/metadata IP addresses are not allowed".to_string());
        }
        Some(url::Host::Ipv6(ip))
            if (ip.segments()[0] & 0xffc0) == 0xfe80
                || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_link_local()) =>
        {
            return Err("Link-local IPv6 addresses are not allowed".to_string());
        }
        None => return Err("TorrServer URL missing host".to_string()),
        _ => {}
    }
    Ok(parsed)
}

fn validate_indexer_url(raw: &str) -> Result<String, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid indexer URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Indexer URL must use http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials are not allowed in indexer URL".to_string());
    }
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) if ip.is_link_local() => {
            return Err("Link-local/metadata IP addresses are not allowed".to_string());
        }
        Some(url::Host::Ipv6(ip))
            if (ip.segments()[0] & 0xffc0) == 0xfe80
                || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_link_local()) =>
        {
            return Err("Link-local IPv6 addresses are not allowed".to_string());
        }
        None => return Err("Indexer URL missing host".to_string()),
        _ => {}
    }
    Ok(parsed.to_string())
}

pub fn save_settings(data_dir: &Path, settings: &TorrentSettings) {
    let _ = std::fs::create_dir_all(data_dir);
    let password_encrypted = match settings.password.as_deref().filter(|p| !p.is_empty()) {
        Some(p) => match crypto::encrypt_secret(data_dir, p) {
            Ok(enc) => Some(enc),
            Err(_) => return,
        },
        None => None,
    };
    let clean_url = if settings.engine_url.trim().is_empty() {
        String::new()
    } else if let Ok(valid) = validate_engine_url(&settings.engine_url) {
        valid.as_str().trim_end_matches('/').to_string()
    } else {
        return;
    };
    let stored = StoredTorrentSettings {
        torrserver_url: clean_url,
        enabled: Some(settings.enabled),
        username: settings.username.clone().filter(|u| !u.trim().is_empty()),
        password_encrypted,
        password: None,
        allow_local_indexers: settings.allow_local_indexers,
    };
    if let Ok(raw) = serde_json::to_string_pretty(&stored) {
        let target = data_dir.join("torrent-settings.json");
        let tmp = data_dir.join(format!("torrent-settings.{}.tmp", db::new_id()));
        if std::fs::write(&tmp, raw).is_ok() {
            if std::fs::rename(&tmp, &target).is_err() {
                let _ = std::fs::copy(&tmp, &target);
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

pub fn public_settings(settings: &TorrentSettings) -> Value {
    let has_pw = settings.password.as_deref().is_some_and(|p| !p.is_empty());
    json!({
        "enabled": settings.enabled,
        "engine_url": settings.engine_url,
        "torrserver_url": settings.engine_url,
        "username": settings.username,
        "has_password": has_pw,
        "has_auth": has_pw,
        "allow_local_indexers": settings.allow_local_indexers,
    })
}

pub fn public_indexer(item: &TorrentIndexer) -> Value {
    json!({
        "id": item.id,
        "name": item.name,
        "url": item.url,
        "format": item.format,
        "kind": item.kind,
        "lang": item.lang,
        "isNSFW": item.is_nsfw,
        "enabled": item.enabled,
        "has_api_key": item.api_key.as_deref().is_some_and(|k| !k.is_empty()),
        "created_at": item.created_at,
    })
}

fn try_load_indexers(data_dir: &Path) -> Result<Vec<TorrentIndexer>, String> {
    let path = data_dir.join("torrent-indexers.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("Could not read torrent indexers: {e}")),
    };
    let list = serde_json::from_str::<Vec<StoredTorrentIndexer>>(&raw)
        .map_err(|e| format!("Corrupt torrent-indexers.json: {e}"))?;
    Ok(list
        .into_iter()
        .map(|s| {
            let api_key = s
                .api_key_encrypted
                .as_deref()
                .and_then(|enc| crypto::decrypt_secret(data_dir, enc).ok())
                .or_else(|| s.api_key.filter(|k| !k.is_empty()));
            TorrentIndexer {
                id: s.id,
                name: s.name,
                url: s.url,
                format: s.format,
                kind: s.kind,
                lang: s.lang,
                is_nsfw: s.is_nsfw,
                enabled: s.enabled,
                api_key,
                created_at: s.created_at,
            }
        })
        .collect())
}

pub fn load_indexers(data_dir: &Path) -> Vec<TorrentIndexer> {
    try_load_indexers(data_dir).unwrap_or_default()
}

pub fn save_indexers(data_dir: &Path, list: &[TorrentIndexer]) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|e| format!("Create data dir: {e}"))?;
    let mut stored = Vec::with_capacity(list.len());
    for i in list {
        let api_key_encrypted = match i.api_key.as_deref().filter(|k| !k.is_empty()) {
            Some(k) => Some(crypto::encrypt_secret(data_dir, k)?),
            None => None,
        };
        stored.push(StoredTorrentIndexer {
            id: i.id.clone(),
            name: i.name.clone(),
            url: i.url.clone(),
            format: i.format.clone(),
            kind: i.kind.clone(),
            lang: i.lang.clone(),
            is_nsfw: i.is_nsfw,
            enabled: i.enabled,
            api_key_encrypted,
            api_key: None,
            created_at: i.created_at.clone(),
        });
    }
    let raw = serde_json::to_string_pretty(&stored).map_err(|e| e.to_string())?;
    let target = data_dir.join("torrent-indexers.json");
    let tmp = data_dir.join(format!("torrent-indexers.{}.tmp", db::new_id()));
    std::fs::write(&tmp, raw).map_err(|e| format!("Write temp indexers: {e}"))?;
    if std::fs::rename(&tmp, &target).is_err() {
        let copy_res = std::fs::copy(&tmp, &target);
        let _ = std::fs::remove_file(&tmp);
        copy_res.map_err(|e| format!("Save indexers failed: {e}"))?;
    }
    Ok(())
}

pub fn create_indexer(data_dir: &Path, body: &Value) -> Result<TorrentIndexer, String> {
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or("name is required")?
        .trim()
        .to_string();
    let raw_url = body
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or("url is required")?;
    let url = validate_indexer_url(raw_url)?;
    let format = body
        .get("format")
        .and_then(|v| v.as_str())
        .unwrap_or("torznab")
        .to_string();
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("anime")
        .to_string();
    let lang = body
        .get("lang")
        .and_then(|v| v.as_str())
        .unwrap_or("en")
        .to_string();
    let is_nsfw = body
        .get("isNSFW")
        .or_else(|| body.get("is_nsfw"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let api_key = body
        .get("api_key")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let item = TorrentIndexer {
        id: db::new_id(),
        name,
        url,
        format,
        kind,
        lang,
        is_nsfw,
        enabled,
        api_key,
        created_at: db::now_iso(),
    };
    let _guard = indexers_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut list = try_load_indexers(data_dir)?;
    list.push(item.clone());
    save_indexers(data_dir, &list)?;
    Ok(item)
}

pub fn update_indexer(data_dir: &Path, id: &str, body: &Value) -> Option<TorrentIndexer> {
    let _guard = indexers_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut list = try_load_indexers(data_dir).ok()?;
    let item = list.iter_mut().find(|i| i.id == id)?;
    if let Some(n) = body.get("name").and_then(|v| v.as_str()) {
        item.name = n.trim().to_string();
    }
    if let Some(u) = body.get("url").and_then(|v| v.as_str()) {
        if let Ok(valid) = validate_indexer_url(u) {
            item.url = valid;
        }
    }
    if let Some(f) = body.get("format").and_then(|v| v.as_str()) {
        item.format = f.to_string();
    }
    if let Some(k) = body.get("kind").and_then(|v| v.as_str()) {
        item.kind = k.to_string();
    }
    if let Some(l) = body.get("lang").and_then(|v| v.as_str()) {
        item.lang = l.to_string();
    }
    if let Some(n) = body
        .get("isNSFW")
        .or_else(|| body.get("is_nsfw"))
        .and_then(|v| v.as_bool())
    {
        item.is_nsfw = n;
    }
    if let Some(e) = body.get("enabled").and_then(|v| v.as_bool()) {
        item.enabled = e;
    }
    if body.get("clear_api_key").and_then(|v| v.as_bool()) == Some(true) {
        item.api_key = None;
    } else if let Some(k) = body.get("api_key").and_then(|v| v.as_str()) {
        item.api_key = if k.trim().is_empty() {
            None
        } else {
            Some(k.trim().to_string())
        };
    }
    let updated = item.clone();
    save_indexers(data_dir, &list).ok()?;
    Some(updated)
}

pub fn delete_indexer(data_dir: &Path, id: &str) -> bool {
    let _guard = indexers_lock().lock().unwrap_or_else(|e| e.into_inner());
    let Ok(mut list) = try_load_indexers(data_dir) else {
        return false;
    };
    let before = list.len();
    list.retain(|i| i.id != id);
    if list.len() != before {
        save_indexers(data_dir, &list).is_ok()
    } else {
        false
    }
}

pub async fn probe_engine(http: &reqwest::Client, settings: &TorrentSettings) -> Value {
    if !settings.enabled || settings.engine_url.trim().is_empty() {
        return json!({
            "enabled": settings.enabled,
            "configured": false,
            "reachable": false,
            "version": null,
            "error": null,
        });
    }
    let base_url = match validate_engine_url(&settings.engine_url) {
        Ok(u) => u,
        Err(msg) => {
            return json!({
                "enabled": true,
                "configured": true,
                "reachable": false,
                "version": null,
                "error": msg,
            });
        }
    };
    let base = base_url.as_str().trim_end_matches('/');
    let mut req = http.get(format!("{base}/echo"));
    if let (Some(u), Some(p)) = (&settings.username, &settings.password) {
        req = req.basic_auth(u, Some(p));
    }
    match req.send().await {
        Ok(mut resp) if resp.status().is_success() => {
            let mut buf = Vec::new();
            while let Ok(Some(chunk)) = resp.chunk().await {
                let take = (64 * 1024usize).saturating_sub(buf.len());
                if take == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..chunk.len().min(take)]);
            }
            let ver = String::from_utf8_lossy(&buf);
            json!({
                "enabled": true,
                "configured": true,
                "reachable": true,
                "version": ver.trim(),
                "error": null,
            })
        }
        Ok(resp) => json!({
            "enabled": true,
            "configured": true,
            "reachable": false,
            "version": null,
            "error": format!("TorrServer returned HTTP {}", resp.status().as_u16()),
        }),
        Err(e) => json!({
            "enabled": true,
            "configured": true,
            "reachable": false,
            "version": null,
            "error": format!("Cannot reach TorrServer: {e}"),
        }),
    }
}

pub async fn resolve_magnet(
    http: &reqwest::Client,
    settings: &TorrentSettings,
    body: &Value,
) -> Result<Value, String> {
    if !settings.enabled || settings.engine_url.trim().is_empty() {
        return Err("Torrent streaming is not enabled in Settings".to_string());
    }
    let link = body
        .get("magnet")
        .or_else(|| body.get("link"))
        .and_then(|v| v.as_str())
        .ok_or("magnet or link is required")?;
    let base_url = validate_engine_url(&settings.engine_url)?;
    let base = base_url.as_str().trim_end_matches('/');
    let mut req = http.post(format!("{base}/torrents")).json(&json!({
        "action": "add",
        "link": link,
        "save_to_db": false,
    }));
    if let (Some(u), Some(p)) = (&settings.username, &settings.password) {
        req = req.basic_auth(u, Some(p));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("TorrServer request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("TorrServer returned HTTP {}", resp.status().as_u16()));
    }
    let data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid TorrServer JSON: {e}"))?;
    let hash = data
        .get("hash")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title = data
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let files: Vec<Value> = data
        .get("file_stats")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    let id = f.get("id").and_then(|v| v.as_i64()).unwrap_or(1);
                    let tok = sign_stream_token(&hash, id.max(0) as u32);
                    json!({
                        "index": id,
                        "path": f.get("path").and_then(|v| v.as_str()).unwrap_or(""),
                        "length": f.get("length").and_then(|v| v.as_i64()).unwrap_or(0),
                        "stream_url": format!("/api/torrents/stream/{hash}/{id}?t={tok}"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({
        "hash": hash,
        "title": title,
        "files": files,
    }))
}

// ─── Signed Stream Tokens & Torrent-as-Source Integration ────────────────────

fn stream_hmac_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut buf = [0u8; 32];
        rand::Rng::fill_bytes(&mut rand::rng(), &mut buf);
        buf
    })
}

pub fn sign_stream_token(hash: &str, index: u32) -> String {
    use base64::Engine;
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    let exp = chrono::Utc::now().timestamp() + 8 * 3600;
    let payload = format!("{}:{}:{exp}", hash.to_ascii_lowercase(), index);
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(stream_hmac_key()).expect("hmac key");
    mac.update(payload.as_bytes());
    let sig = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{exp}.{sig}")
}

pub fn verify_stream_token(hash: &str, index: u32, token: &str) -> bool {
    use base64::Engine;
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    let Some((exp_str, sig_b64)) = token.split_once('.') else {
        return false;
    };
    let Ok(exp) = exp_str.parse::<i64>() else {
        return false;
    };
    if chrono::Utc::now().timestamp() > exp {
        return false;
    }
    let payload = format!("{}:{}:{exp}", hash.to_ascii_lowercase(), index);
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(stream_hmac_key()).expect("hmac key");
    mac.update(payload.as_bytes());
    let expected = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    crypto::constant_time_eq(expected.as_bytes(), sig_b64.as_bytes())
}

pub fn list_torrent_sources(data_dir: &Path) -> Vec<Value> {
    let settings = load_settings(data_dir);
    if !settings.enabled || settings.engine_url.trim().is_empty() {
        return vec![];
    }
    load_indexers(data_dir)
        .into_iter()
        .filter(|i| i.enabled)
        .map(|i| {
            json!({
                "id": format!("torrent-{}", i.id),
                "name": i.name,
                "lang": i.lang,
                "base_url": i.url,
                "isNSFW": i.is_nsfw,
                "kind": i.kind,
                "provider": "torrent",
                "icon_url": Value::Null,
                "supportsLatest": true,
            })
        })
        .collect()
}

fn extract_xml_tag(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let start_idx = block.find(&open)?;
    let after_open = &block[start_idx + open.len()..];
    let gt = after_open.find('>')?;
    let content = &after_open[gt + 1..];
    let close = format!("</{tag}>");
    let end_idx = content.find(&close)?;
    let raw = content[..end_idx].trim();
    let un_cdata = raw
        .strip_prefix("<![CDATA[")
        .and_then(|s| s.strip_suffix("]]>"))
        .unwrap_or(raw);
    Some(
        un_cdata
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .trim()
            .to_string(),
    )
}

fn extract_xml_attr(block: &str, needle: &str) -> Option<String> {
    let idx = block.find(needle)?;
    let after = &block[idx + needle.len()..];
    let end = after.find('"')?;
    Some(after[..end].replace("&amp;", "&"))
}

pub async fn browse_torrent_indexer(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    data_dir: &Path,
    indexer_id: &str,
    query: Option<&str>,
) -> Result<Value, String> {
    let settings = load_settings(data_dir);
    let indexer = load_indexers(data_dir)
        .into_iter()
        .find(|i| i.id == indexer_id && i.enabled)
        .ok_or_else(|| format!("Torrent indexer \"{indexer_id}\" not found or disabled"))?;

    let mut url = url::Url::parse(&indexer.url).map_err(|_| "Invalid indexer URL".to_string())?;
    {
        let mut pairs = url.query_pairs_mut();
        if indexer.format.eq_ignore_ascii_case("torznab") {
            pairs.append_pair("t", if query.is_some_and(|q| !q.trim().is_empty()) { "search" } else { "tvsearch" });
            if let Some(ref key) = indexer.api_key {
                pairs.append_pair("apikey", key);
            }
            if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
                pairs.append_pair("q", q);
            }
        } else if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
            pairs.append_pair("q", q);
        }
    }

    let client = if settings.allow_local_indexers {
        direct_http
    } else {
        crate::ssrf::validate_public_http_url(url.as_str()).await?;
        http
    };
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Indexer request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Indexer returned HTTP {}", resp.status().as_u16()));
    }
    const MAX_RSS_BYTES: usize = 10 * 1024 * 1024;
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Indexer read failed: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_RSS_BYTES {
            return Err("Indexer response exceeds 10 MiB limit".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    let xml = String::from_utf8_lossy(&buf).into_owned();
    let mut items = Vec::new();
    let mut rest = xml.as_str();
    while let Some(start) = rest.find("<item>") {
        rest = &rest[start + 6..];
        let Some(end) = rest.find("</item>") else {
            break;
        };
        let block = &rest[..end];
        rest = &rest[end + 7..];
        let Some(title) = extract_xml_tag(block, "title").filter(|s| !s.is_empty()) else {
            continue;
        };
        let magnet = extract_xml_attr(block, "name=\"magneturl\" value=\"")
            .or_else(|| extract_xml_tag(block, "link").filter(|l| l.starts_with("magnet:")))
            .or_else(|| extract_xml_attr(block, "enclosure url=\""))
            .or_else(|| extract_xml_tag(block, "link"));
        let Some(link) = magnet.filter(|s| !s.is_empty()) else {
            continue;
        };
        use base64::Engine;
        let slug = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(link.as_bytes());
        items.push(json!({
            "id": slug,
            "slug": slug,
            "title": title,
            "thumbnail_url": "",
            "author": indexer.name,
            "status": "ONGOING",
            "source": format!("torrent-{}", indexer.id),
            "kind": indexer.kind,
        }));
        if items.len() >= 40 {
            break;
        }
    }
    Ok(json!({
        "items": items,
        "hasMore": false,
        "nextCursor": Value::Null,
    }))
}

pub async fn torrent_source_details(
    direct_http: &reqwest::Client,
    data_dir: &Path,
    indexer_id: &str,
    slug_b64: &str,
) -> Result<Value, String> {
    use base64::Engine;
    let raw_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(slug_b64.as_bytes())
        .map_err(|_| "Invalid torrent item slug".to_string())?;
    let link = String::from_utf8(raw_bytes).map_err(|_| "Invalid UTF-8 torrent link".to_string())?;
    let settings = load_settings(data_dir);
    let resolved = resolve_magnet(direct_http, &settings, &json!({ "link": link })).await?;
    let hash = resolved["hash"].as_str().unwrap_or("");
    let title = resolved["title"].as_str().filter(|s| !s.is_empty()).unwrap_or("Torrent");
    let chapters: Vec<Value> = resolved["files"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(i, f)| {
            let idx = f["index"].as_u64().unwrap_or((i + 1) as u64) as u32;
            let path = f["path"].as_str().unwrap_or("");
            let ep_key = format!("{hash}:{idx}");
            json!({
                "id": ep_key,
                "source_chapter_key": ep_key,
                "name": path.rsplit('/').next().unwrap_or(path),
                "chapter_number": (i + 1) as f64,
                "url": format!("/api/torrents/stream/{hash}/{idx}?t={}", sign_stream_token(hash, idx)),
            })
        })
        .collect();
    Ok(json!({
        "id": slug_b64,
        "slug": slug_b64,
        "source": format!("torrent-{indexer_id}"),
        "title": title,
        "author": "Torrent",
        "description": "",
        "thumbnail_url": "",
        "status": "ONGOING",
        "kind": "anime",
        "chapters": chapters,
    }))
}

pub fn torrent_episode_streams(episode_key: &str) -> Result<Value, String> {
    let (hash, idx_str) = episode_key
        .split_once(':')
        .ok_or_else(|| "Invalid torrent episode key".to_string())?;
    let idx: u32 = idx_str
        .parse()
        .map_err(|_| "Invalid torrent file index".to_string())?;
    let tok = sign_stream_token(hash, idx);
    Ok(json!({
        "streams": [{
            "url": format!("/api/torrents/stream/{hash}/{idx}?t={tok}"),
            "type": "mp4",
            "quality": "Torrent",
        }],
        "subtitles": [],
    }))
}
