//! Native Rust reader page translation settings, DeepL/LibreTranslate proxy, and saved translations.

use crate::{crypto, db, ssrf};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

fn owner_key(user_id: Option<&str>) -> String {
    match user_id {
        Some(uid) => format!("user:{uid}"),
        None => "local".to_string(),
    }
}

pub fn get_settings(db_path: &Path, data_dir: &Path, user_id: Option<&str>) -> Option<Value> {
    let id = owner_key(user_id);
    let conn = db::open_db(db_path).ok()?;
    conn.query_row(
        "SELECT provider, url, key_encrypted, updated_at FROM translation_settings WHERE id = ?1",
        params![&id],
        |r| {
            let provider: String = r.get(0)?;
            let url: Option<String> = r.get(1)?;
            let enc: Option<String> = r.get(2)?;
            let updated_at: String = r.get(3)?;
            let has_key = enc.as_deref().is_some_and(|s| !s.is_empty());
            let key_readable = enc
                .as_deref()
                .map(|s| crypto::decrypt_secret(data_dir, s).is_ok())
                .unwrap_or(true);
            Ok(json!({
                "provider": provider,
                "url": url,
                "has_key": has_key,
                "key_readable": key_readable,
                "updated_at": updated_at,
            }))
        },
    )
    .optional()
    .ok()
    .flatten()
}

pub fn save_settings(
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("libretranslate")
        .to_ascii_lowercase();
    let url = body
        .get("url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let id = owner_key(user_id);
    let now = db::now_iso();

    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let existing: Option<(String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT provider, url, key_encrypted FROM translation_settings WHERE id = ?1",
            params![&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .unwrap_or(None);

    let (same_target, existing_key) = match existing {
        Some((prev_provider, prev_url, prev_key)) => {
            (prev_provider == provider && prev_url == url, prev_key)
        }
        None => (false, None),
    };

    let key_encrypted = match body.get("api_key").and_then(|v| v.as_str()) {
        Some(raw) if !raw.trim().is_empty() => Some(crypto::encrypt_secret(data_dir, raw.trim())?),
        Some(_) => None,
        // Never carry a saved API key across a provider or endpoint URL change.
        None if same_target => existing_key,
        None => None,
    };

    conn.execute(
        "INSERT INTO translation_settings (id, user_id, provider, url, key_encrypted, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, url = excluded.url, key_encrypted = excluded.key_encrypted, updated_at = excluded.updated_at",
        params![&id, user_id, &provider, &url, &key_encrypted, &now],
    )
    .map_err(|e| format!("Save translation settings failed: {e}"))?;

    Ok(get_settings(db_path, data_dir, user_id).unwrap_or_else(|| json!({ "provider": provider })))
}

pub fn delete_settings(db_path: &Path, user_id: Option<&str>) -> rusqlite::Result<()> {
    let id = owner_key(user_id);
    let conn = db::open_db(db_path)?;
    conn.execute("DELETE FROM translation_settings WHERE id = ?1", params![&id])?;
    Ok(())
}

fn env_translate_config() -> Option<(String, Option<String>, Option<String>)> {
    let provider = std::env::var("TRANSLATE_PROVIDER")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "deepl" | "libretranslate"))?;
    let url = std::env::var("TRANSLATE_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let key = std::env::var("TRANSLATE_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Some((provider, url, key))
}

fn translate_allow_private_hosts() -> bool {
    std::env::var("TRANSLATE_ALLOW_PRIVATE_HOSTS")
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

fn deepl_target_lang(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "en" => "EN-US".to_string(),
        "pt" => "PT-BR".to_string(),
        "zh" => "ZH-HANS".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

pub fn status(db_path: &Path, data_dir: &Path, user_id: Option<&str>) -> Value {
    let server_configured = env_translate_config().is_some();
    if let Some(cfg) = get_settings(db_path, data_dir, user_id) {
        let provider = cfg.get("provider").and_then(|v| v.as_str()).unwrap_or("libretranslate");
        return json!({
            "enabled": true,
            "available": true,
            "provider": provider,
            "origin": "user",
            "server_configured": server_configured,
            "source": "ja",
        });
    }
    if let Some((provider, _, _)) = env_translate_config() {
        return json!({
            "enabled": true,
            "available": true,
            "provider": provider,
            "origin": "server",
            "server_configured": true,
            "source": "ja",
        });
    }
    json!({
        "enabled": false,
        "available": false,
        "provider": null,
        "origin": null,
        "server_configured": false,
        "source": "ja",
    })
}

pub async fn translate_texts(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let texts: Vec<String> = body
        .get("texts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default();
    if texts.is_empty() {
        return Ok(json!({ "translations": [] }));
    }
    if texts.len() > 200 {
        return Err("At most 200 text segments can be translated per request".to_string());
    }
    let target_lang = body
        .get("target")
        .and_then(|v| v.as_str())
        .unwrap_or("EN")
        .to_string();
    let source_lang = body
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("JA")
        .to_string();

    let id = owner_key(user_id);
    let db_p = db_path.to_path_buf();
    let db_cfg = tokio::task::spawn_blocking(move || -> Option<(String, Option<String>, Option<String>)> {
        let conn = db::open_db(&db_p).ok()?;
        conn.query_row(
            "SELECT provider, url, key_encrypted FROM translation_settings WHERE id = ?1",
            params![&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();

    let (provider, endpoint_opt, api_key) = if let Some((prov, url, enc_key)) = db_cfg {
        let key = enc_key
            .as_deref()
            .map(|enc| crypto::decrypt_secret(data_dir, enc))
            .transpose()?;
        (prov, url, key)
    } else if let Some((prov, url, key)) = env_translate_config() {
        (prov, url, key)
    } else {
        return Err(
            "No translation service configured. Add one in Settings › Reader › Page translation."
                .to_string(),
        );
    };

    let allow_private = translate_allow_private_hosts();
    let client = if allow_private {
        ssrf::direct_http_builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| http.clone())
    } else {
        http.clone()
    };

    match provider.as_str() {
        "deepl" => {
            let key = api_key.ok_or("DeepL API key is missing")?;
            let endpoint = endpoint_opt.unwrap_or_else(|| {
                if key.ends_with(":fx") {
                    "https://api-free.deepl.com/v2/translate".to_string()
                } else {
                    "https://api.deepl.com/v2/translate".to_string()
                }
            });
            let parsed = ssrf::validate_public_http_url(&endpoint).await?;
            if parsed.scheme() != "https"
                || !matches!(
                    parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
                    Some("api.deepl.com" | "api-free.deepl.com")
                )
            {
                return Err("DeepL endpoint must be https://api.deepl.com or https://api-free.deepl.com".to_string());
            }
            let resp = client
                .post(&endpoint)
                .header("Authorization", format!("DeepL-Auth-Key {key}"))
                .json(&json!({
                    "text": texts,
                    "source_lang": source_lang.to_ascii_uppercase(),
                    "target_lang": deepl_target_lang(&target_lang),
                }))
                .send()
                .await
                .map_err(|e| format!("DeepL request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("DeepL returned HTTP {}", resp.status().as_u16()));
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid DeepL JSON: {e}"))?;
            let out: Vec<String> = data
                .get("translations")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|t| t.get("text").and_then(|s| s.as_str()).unwrap_or("").to_string())
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "translations": out }))
        }
        _ => {
            let endpoint = endpoint_opt
                .unwrap_or_else(|| "https://libretranslate.com/translate".to_string());
            if !allow_private {
                ssrf::validate_public_http_url(&endpoint).await?;
            }
            // Send batch array `q: texts` first (LibreTranslate >=1.4); fall back to per-line if needed.
            let mut batch_payload = json!({
                "q": texts,
                "source": source_lang.to_ascii_lowercase(),
                "target": target_lang.to_ascii_lowercase(),
                "format": "text",
            });
            if let Some(ref key) = api_key {
                batch_payload["api_key"] = json!(key);
            }
            match client.post(&endpoint).json(&batch_payload).send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(data) = resp.json::<Value>().await {
                        if let Some(arr) = data.get("translatedText").and_then(|v| v.as_array()) {
                            let out: Vec<String> = arr
                                .iter()
                                .map(|v| v.as_str().unwrap_or("").to_string())
                                .collect();
                            if out.len() == texts.len() {
                                return Ok(json!({ "translations": out }));
                            }
                        }
                    }
                }
                Ok(resp) if matches!(resp.status().as_u16(), 400 | 422) => {
                    // Older LibreTranslate without batch array support: fall back to per-line.
                }
                Ok(resp) => {
                    return Err(format!("LibreTranslate returned HTTP {}", resp.status().as_u16()));
                }
                Err(e) => {
                    return Err(format!("LibreTranslate request failed: {e}"));
                }
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
            let mut out = Vec::with_capacity(texts.len());
            for text in &texts {
                if std::time::Instant::now() >= deadline {
                    return Err("LibreTranslate request timed out".to_string());
                }
                let mut payload = json!({
                    "q": text,
                    "source": source_lang.to_ascii_lowercase(),
                    "target": target_lang.to_ascii_lowercase(),
                    "format": "text",
                });
                if let Some(ref key) = api_key {
                    payload["api_key"] = json!(key);
                }
                let resp = client
                    .post(&endpoint)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("LibreTranslate request failed: {e}"))?;
                if !resp.status().is_success() {
                    return Err(format!("LibreTranslate returned HTTP {}", resp.status().as_u16()));
                }
                let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
                out.push(
                    data.get("translatedText")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                );
            }
            Ok(json!({ "translations": out }))
        }
    }
}

pub fn list_saved(
    db_path: &Path,
    user_id: Option<&str>,
    scope: &str,
    target: &str,
) -> rusqlite::Result<Vec<Value>> {
    let owner = owner_key(user_id);
    let conn = db::open_db(db_path)?;
    let mut stmt = conn.prepare(
        "SELECT page_key, target, model, regions_json, source_texts_json, shown, updated_at
         FROM page_translations
         WHERE owner_key = ?1 AND scope_key = ?2 AND target = ?3",
    )?;
    let rows = stmt
        .query_map(params![&owner, scope, target], |r| {
            let regions: Value = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(json!([]));
            let sources: Value = serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or(json!([]));
            Ok(json!({
                "page": r.get::<_, String>(0)?,
                "target": r.get::<_, String>(1)?,
                "model": r.get::<_, String>(2)?,
                "regions": regions,
                "source_texts": sources,
                "shown": r.get::<_, bool>(5)?,
                "updated_at": r.get::<_, String>(6)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn count_saved(db_path: &Path, user_id: Option<&str>) -> i64 {
    let owner = owner_key(user_id);
    db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COUNT(*) FROM page_translations WHERE owner_key = ?1",
                params![&owner],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or(0)
}

pub fn save_page(db_path: &Path, user_id: Option<&str>, body: &Value) -> rusqlite::Result<()> {
    let owner = owner_key(user_id);
    let scope = body.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let page = body.get("page").and_then(|v| v.as_str()).unwrap_or("");
    let target = body.get("target").and_then(|v| v.as_str()).unwrap_or("en");
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("external");
    let regions = body.get("regions").cloned().unwrap_or(json!([])).to_string();
    let sources = body.get("source_texts").cloned().unwrap_or(json!([])).to_string();
    let shown = body.get("shown").and_then(|v| v.as_bool()).unwrap_or(true);
    let id = db::new_id();
    let now = db::now_iso();

    let conn = db::open_db(db_path)?;
    conn.execute(
        "INSERT INTO page_translations (id, owner_key, user_id, scope_key, page_key, target, model, regions_json, source_texts_json, shown, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
         ON CONFLICT(owner_key, scope_key, page_key, target) DO UPDATE SET
           model = excluded.model,
           regions_json = excluded.regions_json,
           source_texts_json = excluded.source_texts_json,
           shown = excluded.shown,
           updated_at = excluded.updated_at",
        params![&id, &owner, user_id, scope, page, target, model, &regions, &sources, shown, &now],
    )?;
    Ok(())
}

pub fn set_visibility(db_path: &Path, user_id: Option<&str>, body: &Value) -> rusqlite::Result<bool> {
    let owner = owner_key(user_id);
    let scope = body.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let page = body.get("page").and_then(|v| v.as_str()).unwrap_or("");
    let target = body.get("target").and_then(|v| v.as_str()).unwrap_or("en");
    let shown = body.get("shown").and_then(|v| v.as_bool()).unwrap_or(true);
    let now = db::now_iso();
    let conn = db::open_db(db_path)?;
    let n = conn.execute(
        "UPDATE page_translations SET shown = ?1, updated_at = ?2
         WHERE owner_key = ?3 AND scope_key = ?4 AND page_key = ?5 AND target = ?6",
        params![shown, &now, &owner, scope, page, target],
    )?;
    Ok(n > 0)
}

pub fn clear_saved(
    db_path: &Path,
    user_id: Option<&str>,
    scope: Option<&str>,
    page: Option<&str>,
) -> rusqlite::Result<usize> {
    let owner = owner_key(user_id);
    let conn = db::open_db(db_path)?;
    match (scope, page) {
        (Some(s), Some(p)) => conn.execute(
            "DELETE FROM page_translations WHERE owner_key = ?1 AND scope_key = ?2 AND page_key = ?3",
            params![&owner, s, p],
        ),
        (Some(s), None) => conn.execute(
            "DELETE FROM page_translations WHERE owner_key = ?1 AND scope_key = ?2",
            params![&owner, s],
        ),
        _ => conn.execute(
            "DELETE FROM page_translations WHERE owner_key = ?1",
            params![&owner],
        ),
    }
}

pub fn local_status() -> Value {
    json!({
        "supported": false,
        "ready": false,
        "activeModel": null,
        "device": "cpu",
        "models": [],
        "download": null,
        "error": null,
    })
}
