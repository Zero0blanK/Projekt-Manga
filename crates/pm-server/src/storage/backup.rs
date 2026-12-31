//! Native Rust reading-data export & local backup file manager.
//!
//! Layout matches Node `apps/server/src/utils/backupStore.ts`:
//! - Config: `<data_dir>/backups/config.json` (with fallback to legacy `<data_dir>/backup-config.json`)
//! - Snapshots: `<data_dir>/backups/<owner>/projektmanga-<ISO>.json` where `<owner>` is
//!   `"anonymous"` or the signed-in `user_id` (legacy flat `<data_dir>/backups/*.json` files remain
//!   readable for `"anonymous"`).

use crate::db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupConfig {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(rename = "intervalHours", alias = "interval_hours", default = "default_interval")]
    pub interval_hours: u64,
    #[serde(rename = "keep", alias = "keep_count", default = "default_keep")]
    pub keep_count: usize,
}

fn default_enabled() -> bool {
    true
}
fn default_interval() -> u64 {
    24
}
fn default_keep() -> usize {
    7
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_hours: 24,
            keep_count: 7,
        }
    }
}

pub fn owner_key(user_id: Option<&str>) -> String {
    match user_id {
        Some(uid)
            if !uid.is_empty()
                && uid.len() <= 128
                && uid
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') =>
        {
            uid.to_string()
        }
        _ => "anonymous".to_string(),
    }
}

pub fn owner_dir(data_dir: &Path, owner: &str) -> PathBuf {
    let safe = owner_key(Some(owner));
    data_dir.join("backups").join(safe)
}

fn is_valid_backup_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 160
        && name != "config.json"
        && name.ends_with(".json")
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

pub fn read_backup_file(data_dir: &Path, name: &str) -> Result<Value, String> {
    read_backup_file_for_owner(data_dir, "anonymous", name)
}

pub fn read_backup_file_for_owner(
    data_dir: &Path,
    owner: &str,
    name: &str,
) -> Result<Value, String> {
    if !is_valid_backup_filename(name) {
        return Err("Invalid backup file name".to_string());
    }
    let owner_base = owner_dir(data_dir, owner);
    let owner_path = owner_base.join(name);
    let (base_dir, path) = if owner_path.is_file() {
        (owner_base, owner_path)
    } else if owner == "anonymous" {
        // Fallback for legacy flat backups written prior to owner-scoped layout.
        let legacy_base = data_dir.join("backups");
        let legacy_path = legacy_base.join(name);
        (legacy_base, legacy_path)
    } else {
        (owner_base, owner_path)
    };
    let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("Backup not found: {e}"))?;
    const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;
    if !meta.is_file() || meta.len() > MAX_BACKUP_BYTES {
        return Err("Backup file is invalid or exceeds 256 MiB".to_string());
    }
    let canon_base = std::fs::canonicalize(&base_dir).map_err(|e| format!("Backup dir error: {e}"))?;
    let canon_path = std::fs::canonicalize(&path).map_err(|e| format!("Backup not found: {e}"))?;
    if !canon_path.starts_with(&canon_base) {
        return Err("Invalid backup file path".to_string());
    }
    let raw = std::fs::read_to_string(&canon_path).map_err(|e| format!("Backup not found: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("Invalid backup JSON: {e}"))
}

pub fn load_backup_config(data_dir: &Path) -> BackupConfig {
    let primary = data_dir.join("backups").join("config.json");
    let legacy = data_dir.join("backup-config.json");
    for candidate in [&primary, &legacy] {
        if let Ok(raw) = std::fs::read_to_string(candidate) {
            if let Ok(mut cfg) = serde_json::from_str::<BackupConfig>(&raw) {
                if cfg.interval_hours == 0 {
                    cfg.enabled = false;
                }
                return cfg;
            }
        }
    }
    BackupConfig::default()
}

pub fn save_backup_config(data_dir: &Path, cfg: &BackupConfig) {
    let backups_dir = data_dir.join("backups");
    let _ = std::fs::create_dir_all(&backups_dir);
    let target = backups_dir.join("config.json");
    let tmp = backups_dir.join(format!("config.{}.tmp", db::new_id()));
    if let Ok(raw) = serde_json::to_string_pretty(cfg) {
        if std::fs::write(&tmp, &raw).is_ok() {
            let _ = std::fs::rename(&tmp, &target);
        }
    }
}

pub fn export_reading_data(db_path: &Path) -> rusqlite::Result<Value> {
    export_reading_data_for_user(db_path, None)
}

pub fn export_reading_data_for_user(
    db_path: &Path,
    user_id: Option<&str>,
) -> rusqlite::Result<Value> {
    let conn = db::open_db(db_path)?;
    let tx = conn.unchecked_transaction()?;
    let mut rows = Vec::new();
    let mut offset = 0i64;
    const MANGA_PAGE: i64 = 1000;
    loop {
        let (page, total) = db::list_library_mangas_for_user(&tx, user_id, None, None, MANGA_PAGE, offset)?;
        let count = page.len() as i64;
        rows.extend(page);
        offset += count;
        if count < MANGA_PAGE || offset >= total {
            break;
        }
    }
    let mut manga = Vec::with_capacity(rows.len());
    let mut ids = HashSet::new();
    let mut chapter_progress = HashMap::new();
    for row in rows {
        let id = row["id"].as_str().ok_or(rusqlite::Error::InvalidQuery)?;
        let mut title = db::get_manga_details_by_id_for_user(&tx, id, user_id)?
            .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        for chapter in title["chapters"].as_array().ok_or(rusqlite::Error::InvalidQuery)? {
            if let (Some(id), Some(page)) = (chapter["id"].as_str(), chapter["last_page_read"].as_i64()) {
                chapter_progress.insert(id.to_string(), page);
            }
        }
        let mut links = db::get_manga_links_for_user(&tx, user_id, id)?;
        if let Some(links) = links["linked"].as_array_mut() {
            for link in links.iter_mut() {
                // The shared link listing does not project the linked title's author.
                link["author"] = json!("");
            }
            title["links"] = json!(links);
        }
        ids.insert(id.to_string());
        manga.push(title);
    }
    let mut categories = db::list_category_state_for_user(&tx, user_id, None)?;
    for category in &mut categories {
        if let Some(members) = category["manga_ids"].as_array_mut() {
            members.retain(|member| member.as_str().is_some_and(|id| ids.contains(id)));
        }
    }
    let mut history = Vec::new();
    let mut h_offset = 0i64;
    const HISTORY_PAGE: i64 = 5000;
    loop {
        let page = db::list_history_for_user(&tx, user_id, HISTORY_PAGE, h_offset)?;
        let count = page.len() as i64;
        history.extend(page);
        h_offset += count;
        if count < HISTORY_PAGE {
            break;
        }
    }
    for entry in &mut history {
        let page = entry["chapter_id"].as_str().and_then(|id| chapter_progress.get(id)).copied();
        entry["last_page_read"] = json!(page.unwrap_or(0));
    }
    let mut library = db::get_library_states_for_user(&tx, user_id)?;
    library.retain(|state| state["manga_id"].as_str().is_some_and(|id| ids.contains(id)));
    let downloads_list: Vec<Value> = if user_id.is_none() {
        let mut dstmt = tx.prepare(
            "SELECT id, manga_id, chapter_id, source_id, status, pages_total, pages_downloaded,
                    downloaded_path, file_path, completed_at, created_at
             FROM downloads
             WHERE UPPER(status) = 'COMPLETED'",
        )?;
        let rows: Vec<Value> = dstmt
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "manga_id": r.get::<_, Option<String>>(1)?,
                    "chapter_id": r.get::<_, String>(2)?,
                    "source_id": r.get::<_, Option<String>>(3)?,
                    "status": r.get::<_, String>(4)?,
                    "pages_total": r.get::<_, Option<i64>>(5)?,
                    "pages_downloaded": r.get::<_, Option<i64>>(6)?,
                    "downloaded_path": r.get::<_, Option<String>>(7)?,
                    "file_path": r.get::<_, Option<String>>(8)?,
                    "completed_at": r.get::<_, Option<String>>(9)?,
                    "created_at": r.get::<_, Option<String>>(10)?,
                }))
            })?
            .filter_map(Result::ok)
            .collect();
        rows
    } else {
        vec![]
    };
    tx.commit()?;
    Ok(json!({
        "version": 2,
        "exportedAt": db::now_iso(),
        "manga": manga,
        "categories": categories,
        "history": history,
        "library": library,
        "downloads": downloads_list,
        "settings": null,
    }))
}

fn collect_backup_dir(dir: &Path, seen: &mut HashSet<String>, out: &mut Vec<(String, u64, String)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let Ok(name) = e.file_name().into_string() else {
            continue;
        };
        if !is_valid_backup_filename(&name) {
            continue;
        }
        let Ok(meta) = e.metadata() else {
            continue;
        };
        if !meta.is_file() || !seen.insert(name.clone()) {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
            .unwrap_or_default();
        out.push((name, meta.len(), modified));
    }
}

pub fn list_backup_files(data_dir: &Path) -> Vec<Value> {
    list_backup_files_for_owner(data_dir, "anonymous")
}

pub fn list_backup_files_for_owner(data_dir: &Path, owner: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut files: Vec<(String, u64, String)> = Vec::new();
    collect_backup_dir(&owner_dir(data_dir, owner), &mut seen, &mut files);
    if owner == "anonymous" {
        collect_backup_dir(&data_dir.join("backups"), &mut seen, &mut files);
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files
        .into_iter()
        .map(|(name, size, created_at)| {
            json!({
                "name": name,
                "size": size,
                "sizeBytes": size,
                "createdAt": created_at,
            })
        })
        .collect()
}

pub fn create_backup_now(db_path: &Path, data_dir: &Path) -> Result<Value, String> {
    create_backup_now_for_owner(db_path, data_dir, None)
}

pub fn create_backup_now_for_owner(
    db_path: &Path,
    data_dir: &Path,
    user_id: Option<&str>,
) -> Result<Value, String> {
    let owner = owner_key(user_id);
    let data = export_reading_data_for_user(db_path, user_id)
        .map_err(|e| format!("Export failed: {e}"))?;
    let dir = owner_dir(data_dir, &owner);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Create backup dir failed: {e}"))?;
    let now = chrono::Utc::now();
    // Matches Node `BACKUP_FILE_NAME_PATTERN`: `projektmanga-YYYY-MM-DDTHH-MM-SS-MMMZ.json`.
    let name = format!(
        "projektmanga-{}.json",
        now.format("%Y-%m-%dT%H-%M-%S-%3fZ")
    );
    let bytes = serde_json::to_vec_pretty(&data).map_err(|e| format!("Serialize failed: {e}"))?;
    let target = dir.join(&name);
    let tmp = dir.join(format!("{name}.{}.tmp", db::new_id()));
    std::fs::write(&tmp, &bytes).map_err(|e| format!("Write failed: {e}"))?;
    std::fs::rename(&tmp, &target).map_err(|e| format!("Rename failed: {e}"))?;

    let cfg = load_backup_config(data_dir);
    crate::scheduler::prune_old_backups(&dir, cfg.keep_count.max(1));

    Ok(json!({
        "name": name,
        "size": bytes.len(),
        "sizeBytes": bytes.len(),
        "createdAt": now.to_rfc3339(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_key_and_backup_filename_validation_block_traversal_and_ads() {
        assert_eq!(owner_key(Some("user_123-abc")), "user_123-abc");
        assert_eq!(owner_key(Some("../escape")), "anonymous");
        assert_eq!(owner_key(Some("a/b")), "anonymous");
        assert_eq!(owner_key(Some("")), "anonymous");
        assert_eq!(owner_key(None), "anonymous");

        assert!(is_valid_backup_filename("projektmanga-2026-01-01.json"));
        assert!(!is_valid_backup_filename("config.json"));
        assert!(!is_valid_backup_filename("../secret.json"));
        assert!(!is_valid_backup_filename("a/b.json"));
        assert!(!is_valid_backup_filename("backup.json:stream"));
        assert!(!is_valid_backup_filename("backup.txt"));
        assert!(!is_valid_backup_filename(""));
    }
}
