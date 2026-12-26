//! Native Rust notification channels (ntfy, Discord, Telegram, Webhook) with encrypted targets.

use crate::{crypto, db, ssrf};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_CHANNELS: i64 = 10;
const ALERT_INTERVAL: Duration = Duration::from_secs(30);
const MAX_ALERT_ENTRIES: usize = 2000;
const LISTED_TITLES: usize = 10;

fn alert_limiter() -> &'static Mutex<HashMap<String, Instant>> {
    static LIMITER: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    LIMITER.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
pub fn reset_alert_rate_limit_for_tests() {
    if let Ok(mut g) = alert_limiter().lock() {
        g.clear();
    }
}

fn alerts_allow_private_hosts() -> bool {
    std::env::var("ALERTS_ALLOW_PRIVATE_HOSTS")
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

fn destination_of(kind: &str, target: &Value) -> String {
    if kind == "telegram" {
        return "Telegram".to_string();
    }
    target
        .get("url")
        .or_else(|| target.get("webhook_url"))
        .and_then(|v| v.as_str())
        .or_else(|| target.as_str())
        .and_then(|u| url::Url::parse(u).ok())
        .and_then(|u| u.host_str().map(|h| match u.port() {
            Some(p) => format!("{h}:{p}"),
            None => h.to_string(),
        }))
        .unwrap_or_else(|| kind.to_string())
}

pub fn list_channels(db_path: &Path, data_dir: &Path, user_id: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    let conn = db::open_db(db_path)?;
    let mut stmt = conn.prepare(
        "SELECT id, kind, name, target_encrypted, enabled, created_at, last_sent_at, last_error
         FROM notification_channels
         WHERE (user_id IS NULL AND ?1 IS NULL) OR user_id = ?1
         ORDER BY created_at DESC",
    )?;
    let rows = stmt
        .query_map(params![user_id], |r| {
            let kind: String = r.get(1)?;
            let enc: String = r.get(3)?;
            let destination = crypto::decrypt_secret(data_dir, &enc)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .map(|v| destination_of(&kind, &v))
                .unwrap_or_else(|| "Unreadable: re-add this channel".to_string());
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "kind": kind,
                "name": r.get::<_, String>(2)?,
                "destination": destination,
                "target": destination,
                "enabled": r.get::<_, bool>(4)?,
                "created_at": r.get::<_, String>(5)?,
                "last_sent_at": r.get::<_, Option<String>>(6)?,
                "last_error": r.get::<_, Option<String>>(7)?,
            }))
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn create_channel(
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("webhook")
        .to_ascii_lowercase();
    if !matches!(kind.as_str(), "ntfy" | "discord" | "telegram" | "webhook") {
        return Err("Unsupported channel kind".to_string());
    }
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&kind)
        .trim()
        .to_string();
    let target_obj = body.get("target").cloned().unwrap_or_else(|| body.clone());
    let encrypted = crypto::encrypt_secret(data_dir, &target_obj.to_string())?;
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let id = db::new_id();
    let now = db::now_iso();

    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let existing_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM notification_channels
             WHERE (user_id IS NULL AND ?1 IS NULL) OR user_id = ?1",
            params![user_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if existing_count >= MAX_CHANNELS {
        return Err(format!("At most {MAX_CHANNELS} alert channels"));
    }
    conn.execute(
        "INSERT INTO notification_channels (id, user_id, kind, name, target_encrypted, enabled, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![&id, user_id, &kind, &name, &encrypted, enabled, &now],
    )
    .map_err(|e| format!("Insert channel failed: {e}"))?;

    let destination = destination_of(&kind, &target_obj);
    Ok(json!({
        "id": id,
        "kind": kind,
        "name": name,
        "destination": destination,
        "target": destination,
        "enabled": enabled,
        "created_at": now,
        "last_sent_at": Value::Null,
        "last_error": Value::Null,
    }))
}

pub fn update_channel(
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    id: &str,
    body: &Value,
) -> Result<Option<Value>, String> {
    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let existing: Option<(String, String, String, bool)> = conn
        .query_row(
            "SELECT kind, name, target_encrypted, enabled FROM notification_channels
             WHERE id = ?1 AND ((user_id IS NULL AND ?2 IS NULL) OR user_id = ?2)",
            params![id, user_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("DB error: {e}"))?;
    let Some((_kind, old_name, old_enc, old_enabled)) = existing else {
        return Ok(None);
    };
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or(old_name);
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(old_enabled);
    let enc = if let Some(target) = body.get("target") {
        crypto::encrypt_secret(data_dir, &target.to_string())?
    } else {
        old_enc
    };
    conn.execute(
        "UPDATE notification_channels SET name = ?1, target_encrypted = ?2, enabled = ?3 WHERE id = ?4",
        params![&name, &enc, enabled, id],
    )
    .map_err(|e| format!("Update failed: {e}"))?;

    let list = list_channels(db_path, data_dir, user_id).map_err(|e| format!("DB error: {e}"))?;
    Ok(list.into_iter().find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id)))
}

pub fn delete_channel(db_path: &Path, user_id: Option<&str>, id: &str) -> rusqlite::Result<usize> {
    let conn = db::open_db(db_path)?;
    conn.execute(
        "DELETE FROM notification_channels WHERE id = ?1 AND ((user_id IS NULL AND ?2 IS NULL) OR user_id = ?2)",
        params![id, user_id],
    )
}

async fn send_to_channel(
    http: &reqwest::Client,
    kind: &str,
    target: &Value,
    title: &str,
    message: &str,
    titles: &[Value],
) -> Result<(), String> {
    let allow_private = alerts_allow_private_hosts();
    let send_client = if allow_private {
        ssrf::direct_http_builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| http.clone())
    } else {
        http.clone()
    };

    match kind {
        "discord" => {
            let url = target
                .get("url")
                .or_else(|| target.get("webhook_url"))
                .and_then(|v| v.as_str())
                .or_else(|| target.as_str())
                .ok_or("Missing Discord webhook URL")?;
            if !allow_private {
                ssrf::validate_public_http_url(url).await?;
            }
            let content: String = format!("**{title}**\n{message}").chars().take(2000).collect();
            let resp = send_client
                .post(url)
                .json(&json!({
                    "content": content,
                    "allowed_mentions": { "parse": [] },
                }))
                .send()
                .await
                .map_err(|e| format!("Discord send failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
        "ntfy" => {
            let url = target
                .get("url")
                .and_then(|v| v.as_str())
                .or_else(|| target.as_str())
                .ok_or("Missing ntfy URL")?;
            if !allow_private {
                ssrf::validate_public_http_url(url).await?;
            }
            let ascii_title: String = title
                .chars()
                .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
                .collect();
            let mut req = send_client
                .post(url)
                .header("Title", ascii_title)
                .header("Tags", "books")
                .body(message.to_string());
            if let Some(tok) = target.get("token").and_then(|v| v.as_str()) {
                if !tok.is_empty() {
                    req = req.header("Authorization", format!("Bearer {tok}"));
                }
            }
            let resp = req.send().await.map_err(|e| format!("ntfy send failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
        "telegram" => {
            let token = target
                .get("bot_token")
                .or_else(|| target.get("token"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .ok_or("Missing Telegram bot token")?;
            let valid_token = token
                .split_once(':')
                .is_some_and(|(id_part, secret_part)| {
                    !id_part.is_empty()
                        && id_part.bytes().all(|b| b.is_ascii_digit())
                        && secret_part.len() >= 20
                        && secret_part.len() <= 128
                        && secret_part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                });
            if !valid_token {
                return Err("Invalid Telegram bot token format".to_string());
            }
            let chat_id = target
                .get("chat_id")
                .and_then(|v| v.as_str())
                .ok_or("Missing Telegram chat_id")?;
            let url = format!("https://api.telegram.org/bot{token}/sendMessage");
            let text: String = format!("{title}\n{message}").chars().take(4096).collect();
            let resp = send_client
                .post(&url)
                .json(&json!({
                    "chat_id": chat_id,
                    "text": text,
                    "disable_web_page_preview": true,
                }))
                .send()
                .await
                .map_err(|e| format!("Telegram send failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
        _ => {
            let url = target
                .get("url")
                .and_then(|v| v.as_str())
                .or_else(|| target.as_str())
                .ok_or("Missing webhook URL")?;
            if !allow_private {
                ssrf::validate_public_http_url(url).await?;
            }
            let resp = send_client
                .post(url)
                .json(&json!({
                    "event": "new-chapters",
                    "title": title,
                    "body": message,
                    "message": message,
                    "titles": titles,
                    "source": "ProjektManga",
                }))
                .send()
                .await
                .map_err(|e| format!("Webhook send failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
    }
}

pub async fn test_channel(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    id: &str,
) -> Result<Value, String> {
    let db_p = db_path.to_path_buf();
    let uid = user_id.map(ToString::to_string);
    let cid = id.to_string();
    let row = tokio::task::spawn_blocking(move || -> Option<(String, String)> {
        let conn = db::open_db(&db_p).ok()?;
        conn.query_row(
            "SELECT kind, target_encrypted FROM notification_channels
             WHERE id = ?1 AND ((user_id IS NULL AND ?2 IS NULL) OR user_id = ?2)",
            params![&cid, &uid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| "Channel not found".to_string())?;

    let target_raw = crypto::decrypt_secret(data_dir, &row.1)?;
    let target: Value = serde_json::from_str(&target_raw).unwrap_or(Value::String(target_raw));
    let test_titles = vec![json!({ "title": "Projekt Manga test alert", "count": 1 })];
    let send_res = send_to_channel(
        http,
        &row.0,
        &target,
        "1 new chapter",
        "• Projekt Manga test alert: 1 new",
        &test_titles,
    )
    .await;

    let now = db::now_iso();
    let err_msg = send_res.as_ref().err().cloned();
    let db_p2 = db_path.to_path_buf();
    let cid2 = id.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(conn) = db::open_db(&db_p2) {
            if let Some(ref e) = err_msg {
                let _ = conn.execute(
                    "UPDATE notification_channels SET last_error = ?1 WHERE id = ?2",
                    params![e, &cid2],
                );
            } else {
                let _ = conn.execute(
                    "UPDATE notification_channels SET last_sent_at = ?1, last_error = NULL WHERE id = ?2",
                    params![&now, &cid2],
                );
            }
        }
    })
    .await;

    if let Err(e) = send_res {
        return Err(e);
    }

    let list = list_channels(db_path, data_dir, user_id).map_err(|e| format!("DB error: {e}"))?;
    list.into_iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id))
        .ok_or_else(|| "Channel not found".to_string())
}

pub async fn dispatch_chapter_alert(
    http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
    body: &Value,
) -> Value {
    let raw_items = body
        .get("titles")
        .or_else(|| body.get("updates"))
        .or_else(|| body.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if raw_items.is_empty() {
        return json!({ "sent": 0, "skipped": true });
    }

    let owner = user_id.unwrap_or("anonymous").to_string();
    {
        let now = Instant::now();
        if let Ok(mut guard) = alert_limiter().lock() {
            if guard.len() >= MAX_ALERT_ENTRIES {
                guard.retain(|_, ts| now.saturating_duration_since(*ts) < ALERT_INTERVAL);
                while guard.len() >= MAX_ALERT_ENTRIES {
                    if let Some(oldest) = guard.iter().min_by_key(|(_, ts)| *ts).map(|(k, _)| k.clone()) {
                        guard.remove(&oldest);
                    } else {
                        break;
                    }
                }
            }
            if guard
                .get(&owner)
                .is_some_and(|last| now.saturating_duration_since(*last) < ALERT_INTERVAL)
            {
                return json!({ "sent": 0, "skipped": true });
            }
            guard.insert(owner, now);
        }
    }

    let mut total_count = 0i64;
    let mut kinds: HashSet<&str> = HashSet::new();
    let mut normalized_titles = Vec::new();
    for item in &raw_items {
        let Some(t) = item.get("title").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let n = item
            .get("count")
            .or_else(|| item.get("added"))
            .or_else(|| item.get("newChapters"))
            .and_then(|v| v.as_i64())
            .unwrap_or(1)
            .max(1);
        let k = item.get("kind").and_then(|v| v.as_str()).unwrap_or("manga");
        total_count += n;
        kinds.insert(if k == "anime" { "anime" } else { "manga" });
        normalized_titles.push(json!({ "title": t, "count": n, "kind": k }));
    }
    if normalized_titles.is_empty() {
        return json!({ "sent": 0, "skipped": true });
    }

    let units = if kinds.len() > 1 {
        "chapters and episodes"
    } else if kinds.contains("anime") {
        if total_count == 1 { "episode" } else { "episodes" }
    } else if total_count == 1 {
        "chapter"
    } else {
        "chapters"
    };
    let headline = format!("{total_count} new {units}");
    let mut summary_lines: Vec<String> = normalized_titles
        .iter()
        .take(LISTED_TITLES)
        .filter_map(|i| {
            let t = i.get("title").and_then(|v| v.as_str())?;
            let n = i.get("count").and_then(|v| v.as_i64()).unwrap_or(1);
            Some(format!("• {t}: {n} new"))
        })
        .collect();
    if normalized_titles.len() > LISTED_TITLES {
        summary_lines.push(format!(
            "and {} more titles",
            normalized_titles.len() - LISTED_TITLES
        ));
    }
    let message = summary_lines.join("\n");

    let db_p = db_path.to_path_buf();
    let uid = user_id.map(ToString::to_string);
    let enabled_rows = tokio::task::spawn_blocking(move || -> Vec<(String, String, String)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, kind, target_encrypted FROM notification_channels
             WHERE enabled = 1 AND ((user_id IS NULL AND ?1 IS NULL) OR user_id = ?1)",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
    })
    .await
    .unwrap_or_default();

    let mut sent = 0usize;
    for (cid, kind, enc) in enabled_rows {
        let Ok(raw) = crypto::decrypt_secret(data_dir, &enc) else {
            continue;
        };
        let target: Value = serde_json::from_str(&raw).unwrap_or(Value::String(raw));
        let res = send_to_channel(http, &kind, &target, &headline, &message, &normalized_titles).await;
        let now = db::now_iso();
        let db_p2 = db_path.to_path_buf();
        let err_opt = res.as_ref().err().cloned();
        if res.is_ok() {
            sent += 1;
        }
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(conn) = db::open_db(&db_p2) {
                if let Some(ref e) = err_opt {
                    let _ = conn.execute(
                        "UPDATE notification_channels SET last_error = ?1 WHERE id = ?2",
                        params![e, &cid],
                    );
                } else {
                    let _ = conn.execute(
                        "UPDATE notification_channels SET last_sent_at = ?1, last_error = NULL WHERE id = ?2",
                        params![&now, &cid],
                    );
                }
            }
        })
        .await;
    }

    json!({ "sent": sent, "skipped": false })
}
