//! Native Rust chapter download worker, offline page serving, CBZ zip streaming, and SSE events.

use crate::db;
use crate::engines::EngineManager;
use crate::media_proxy;
use crate::sandbox_pool::SandboxPool;
use crate::ssrf::{send_public_get, validate_public_http_url};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, Mutex, Semaphore};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

fn is_safe_download_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn validate_download_directory(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Download directory cannot be empty".to_string());
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err("Network/UNC download directories are not allowed".to_string());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("Download directory must be an absolute path".to_string());
    }
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err("Download directory cannot contain '..' segments".to_string());
    }
    if path.parent().is_none() {
        return Err("Download directory cannot be a filesystem root".to_string());
    }
    let norm = trimmed.replace('\\', "/").to_ascii_lowercase();
    let trimmed_norm = norm.trim_end_matches('/');
    let blocked = [
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
        "/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/lib",
        "/var",
        "/proc",
        "/sys",
        "/dev",
        "/boot",
        "/system",
        "/library",
    ];
    if blocked
        .iter()
        .any(|b| trimmed_norm == *b || trimmed_norm.starts_with(&format!("{b}/")))
    {
        return Err("System directories cannot be used as the download directory".to_string());
    }
    Ok(path)
}

pub const DEFAULT_STORAGE_LIMIT_BYTES: u64 = 10 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadSettings {
    pub directory: String,
    pub storage_limit_bytes: u64,
    pub at_once: usize,
}

fn default_download_dir(data_dir: &Path) -> PathBuf {
    if let Ok(env_dir) = std::env::var("DOWNLOAD_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        return PathBuf::from(home).join("Downloads").join("ProjektManga");
    }
    data_dir.join("downloads")
}

impl DownloadSettings {
    pub fn load(data_dir: &Path) -> Self {
        let mut out = Self {
            directory: default_download_dir(data_dir).to_string_lossy().into_owned(),
            storage_limit_bytes: DEFAULT_STORAGE_LIMIT_BYTES,
            at_once: 2,
        };
        // Legacy Rust single-file fallback first.
        if let Ok(raw) = std::fs::read_to_string(data_dir.join("download-settings.json")) {
            if let Ok(parsed) = serde_json::from_str::<Self>(&raw) {
                out = parsed;
            }
        }
        // Node shared files take precedence so Web and Desktop share identical download config.
        if let Ok(raw) = std::fs::read_to_string(data_dir.join("download-folder.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(dir) = v.get("directory").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                    out.directory = dir.to_string();
                }
            }
        }
        if let Ok(raw) = std::fs::read_to_string(data_dir.join("download-storage.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(bytes) = v.get("bytes").and_then(|x| x.as_u64()) {
                    out.storage_limit_bytes = bytes;
                }
                if let Some(at_once) = v.get("atOnce").and_then(|x| x.as_u64()) {
                    out.at_once = (at_once as usize).clamp(1, 6);
                }
            }
        }
        out
    }

    pub fn save(&self, data_dir: &Path) {
        let _ = std::fs::create_dir_all(data_dir);
        // Write Node-compatible shared files so Web and Desktop stay in sync.
        let _ = std::fs::write(
            data_dir.join("download-folder.json"),
            serde_json::to_string_pretty(&json!({ "directory": self.directory })).unwrap_or_default(),
        );
        let _ = std::fs::write(
            data_dir.join("download-storage.json"),
            serde_json::to_string_pretty(&json!({
                "bytes": self.storage_limit_bytes,
                "atOnce": self.at_once,
            }))
            .unwrap_or_default(),
        );
        if let Ok(raw) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(data_dir.join("download-settings.json"), raw);
        }
    }
}

#[derive(Debug, Clone)]
pub struct DownloadSseEvent {
    pub event: String,
    pub payload: Value,
}

#[derive(Clone)]
pub struct DownloadManager {
    db_path: PathBuf,
    data_dir: PathBuf,
    sandbox: SandboxPool,
    engines: EngineManager,
    http: reqwest::Client,
    settings: Arc<Mutex<DownloadSettings>>,
    concurrency: Arc<Mutex<Arc<Semaphore>>>,
    paused_ids: Arc<Mutex<HashSet<String>>>,
    events: broadcast::Sender<DownloadSseEvent>,
}

impl DownloadManager {
    pub fn new(
        db_path: PathBuf,
        data_dir: PathBuf,
        sandbox: SandboxPool,
        engines: EngineManager,
        http: reqwest::Client,
    ) -> Self {
        let settings = DownloadSettings::load(&data_dir);
        let permits = settings.at_once.clamp(1, 6);
        let (events, _) = broadcast::channel(256);
        Self {
            db_path,
            data_dir,
            sandbox,
            engines,
            http,
            settings: Arc::new(Mutex::new(settings)),
            concurrency: Arc::new(Mutex::new(Arc::new(Semaphore::new(permits)))),
            paused_ids: Arc::new(Mutex::new(HashSet::new())),
            events,
        }
    }

    pub async fn pause_download(&self, dl_id: &str) {
        self.paused_ids.lock().await.insert(dl_id.to_string());
    }

    pub async fn is_paused(&self, dl_id: &str) -> bool {
        self.paused_ids.lock().await.contains(dl_id)
    }

    pub async fn resume_download(&self, dl_id: &str) -> Result<bool, String> {
        self.paused_ids.lock().await.remove(dl_id);
        let db_path = self.db_path.clone();
        let did = dl_id.to_string();
        let info = tokio::task::spawn_blocking(move || -> rusqlite::Result<Option<(String, String, String, String)>> {
            let mut conn = db::open_db(&db_path)?;
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let changed = tx.execute(
                "UPDATE downloads SET status = 'PENDING' WHERE id = ?1 AND status IN ('PAUSED', 'FAILED')",
                params![&did],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            let row = tx
                .query_row(
                    "SELECT d.source_id, d.chapter_id, COALESCE(c.source_chapter_key, d.chapter_id), COALESCE(c.manga_slug, d.manga_id)
                     FROM downloads d
                     LEFT JOIN chapters c ON c.id = d.chapter_id
                     WHERE d.id = ?1",
                    params![&did],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            tx.commit()?;
            Ok(row)
        })
        .await
        .map_err(|e| format!("Task error: {e}"))?
        .map_err(|e| format!("DB error: {e}"))?;

        let Some((source_id, chapter_id, chapter_key, manga_slug)) = info else {
            return Ok(false);
        };
        let mgr = self.clone();
        let id_owned = dl_id.to_string();
        tokio::spawn(async move {
            mgr.run_download_job(id_owned, source_id, chapter_id, chapter_key, manga_slug)
                .await;
        });
        Ok(true)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DownloadSseEvent> {
        self.events.subscribe()
    }

    pub async fn get_settings(&self) -> DownloadSettings {
        self.settings.lock().await.clone()
    }

    pub async fn set_directory(&self, dir: Option<String>) -> Result<DownloadSettings, String> {
        let validated = match dir {
            Some(ref d) if !d.trim().is_empty() => validate_download_directory(d)?
                .to_string_lossy()
                .into_owned(),
            _ => default_download_dir(&self.data_dir)
                .to_string_lossy()
                .into_owned(),
        };
        let mut s = self.settings.lock().await;
        s.directory = validated;
        s.save(&self.data_dir);
        Ok(s.clone())
    }

    pub async fn set_storage_limit(&self, bytes: u64) -> DownloadSettings {
        let mut s = self.settings.lock().await;
        s.storage_limit_bytes = bytes;
        s.save(&self.data_dir);
        s.clone()
    }

    pub async fn set_at_once(&self, at_once: usize) -> DownloadSettings {
        let clamped = at_once.clamp(1, 6);
        let mut s = self.settings.lock().await;
        s.at_once = clamped;
        s.save(&self.data_dir);
        *self.concurrency.lock().await = Arc::new(Semaphore::new(clamped));
        s.clone()
    }

    pub async fn enqueue_chapters(&self, body: &Value) -> Result<Value, String> {
        let source_id = body
            .get("sourceId")
            .or_else(|| body.get("source_id"))
            .or_else(|| body.get("source"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "sourceId is required".to_string())?
            .to_string();
        let manga_id_opt = body
            .get("manga_id")
            .or_else(|| body.get("mangaId"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string);
        let manga_slug_opt = body
            .get("mangaSlug")
            .or_else(|| body.get("manga_slug"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string);
        let manga_title_opt = body
            .get("mangaTitle")
            .or_else(|| body.get("manga_title"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string);

        let mut chapters: Vec<Value> = body
            .get("chapters")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if chapters.is_empty() {
            if let Some(single) = body.get("chapter").filter(|v| v.is_object()) {
                chapters.push(single.clone());
            }
        }
        if chapters.is_empty() {
            return Err("chapter or chapters is required".to_string());
        }

        let custom_dir = match body
            .get("downloadPath")
            .or_else(|| body.get("download_path"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            Some(raw) => Some(validate_download_directory(raw)?),
            None => None,
        };
        let root_dir = match custom_dir {
            Some(d) => d,
            None => PathBuf::from(self.settings.lock().await.directory.clone()),
        };
        let db_path = self.db_path.clone();
        let source_id_c = source_id.clone();

        let created = tokio::task::spawn_blocking(move || -> rusqlite::Result<Vec<(String, String, String, String)>> {
            let mut raw_conn = db::open_db(&db_path)?;
            let conn = raw_conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            // Resolve manga_id and manga_slug (either passed directly or looked up / upserted by source+slug).
            let (manga_id_c, manga_slug) = if let Some(mid) = manga_id_opt {
                let slug: String = conn
                    .query_row("SELECT slug FROM mangas WHERE id = ?1", params![&mid], |r| r.get(0))
                    .unwrap_or_else(|_| manga_slug_opt.clone().unwrap_or_else(|| mid.clone()));
                (mid, slug)
            } else if let Some(slug) = manga_slug_opt {
                let existing_id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
                        params![&source_id_c, &slug],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(mid) = existing_id {
                    (mid, slug)
                } else {
                    let (row, _) = db::add_or_upsert_manga(
                        &conn,
                        &json!({
                            "source": &source_id_c,
                            "slug": &slug,
                            "title": manga_title_opt.as_deref().unwrap_or(&slug),
                            "in_library": false,
                            "kind": "manga",
                        }),
                    )?;
                    let mid = row
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    (mid, slug)
                }
            } else {
                return Err(rusqlite::Error::InvalidParameterName("manga_id or mangaSlug is required".into()));
            };

            let now = db::now_iso();
            let mut out = Vec::new();
            for ch in &chapters {
                let ch_key = ch
                    .get("source_chapter_key")
                    .or_else(|| ch.get("chapter_key"))
                    .or_else(|| ch.get("id"))
                    .or_else(|| ch.get("chapter_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if ch_key.is_empty() {
                    continue;
                }
                let ch_id = if let Some(existing) = ch.get("chapter_id").and_then(|v| v.as_str()) {
                    let exists: bool = conn
                        .query_row("SELECT 1 FROM chapters WHERE id = ?1", params![existing], |_| Ok(true))
                        .optional()?
                        .unwrap_or(false);
                    if exists {
                        existing.to_string()
                    } else {
                        db::upsert_chapter_from_value(&conn, Some(&manga_id_c), &source_id_c, &manga_slug, ch)?
                    }
                } else {
                    db::upsert_chapter_from_value(&conn, Some(&manga_id_c), &source_id_c, &manga_slug, ch)?
                };
                if !is_safe_download_id(&manga_id_c) || !is_safe_download_id(&ch_id) {
                    return Err(rusqlite::Error::InvalidParameterName(
                        "Invalid manga_id or chapter_id for download path".into(),
                    ));
                }
                let already_active: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM downloads WHERE chapter_id = ?1 AND status IN ('PENDING', 'IN_PROGRESS'))",
                        params![&ch_id],
                        |r| r.get(0),
                    )
                    .unwrap_or(false);
                if already_active {
                    continue;
                }
                let dl_id = db::new_id();
                let target_dir = root_dir.join(&manga_id_c).join(&ch_id);
                let target_str = target_dir.to_string_lossy().into_owned();
                conn.execute(
                    "INSERT INTO downloads (id, manga_id, chapter_id, source_id, file_path, status,
                                            pages_total, pages_downloaded, current_page, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'PENDING', 0, 0, 0, ?6)",
                    params![&dl_id, &manga_id_c, &ch_id, &source_id_c, &target_str, &now],
                )?;
                out.push((dl_id, ch_id, ch_key.to_string(), manga_slug.clone()));
            }
            conn.commit()?;
            Ok(out)
        })
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| format!("DB error: {e}"))?;

        let mut download_ids = Vec::new();
        let mut first_chapter_id: Option<String> = None;
        for (dl_id, ch_id, ch_key, manga_slug) in created {
            if first_chapter_id.is_none() {
                first_chapter_id = Some(ch_id.clone());
            }
            download_ids.push(dl_id.clone());
            let mgr = self.clone();
            let src_id = source_id.clone();
            tokio::spawn(async move {
                mgr.run_download_job(dl_id, src_id, ch_id, ch_key, manga_slug)
                    .await;
            });
        }

        let primary_id = download_ids.first().cloned().unwrap_or_default();
        Ok(json!({
            "id": primary_id,
            "chapter_id": first_chapter_id,
            "status": "PENDING",
            "progress": 0,
            "message": "Download queued",
            "queued": download_ids.len(),
            "download_ids": download_ids,
        }))
    }

    async fn run_download_job(
        &self,
        dl_id: String,
        source_id: String,
        chapter_id: String,
        chapter_key: String,
        manga_slug: String,
    ) {
        // Respect `at_once` concurrency setting via semaphore.
        let sem = self.concurrency.lock().await.clone();
        let _permit = match sem.acquire_owned().await {
            Ok(p) => p,
            Err(_) => {
                self.mark_failed(&dl_id).await;
                return;
            }
        };

        // Respect `storage_limit_bytes` when configured (> 0).
        let current_settings = self.get_settings().await;
        if current_settings.storage_limit_bytes > 0 {
            let root = PathBuf::from(&current_settings.directory);
            let used = tokio::task::spawn_blocking(move || dir_size_bytes(&root))
                .await
                .unwrap_or(0);
            if used >= current_settings.storage_limit_bytes {
                self.mark_failed(&dl_id).await;
                return;
            }
        }

        let now = db::now_iso();
        let (spec_opt, out_dir_opt, meta_opt) = {
            let db_path = self.db_path.clone();
            let src = source_id.clone();
            let did = dl_id.clone();
            let cid = chapter_id.clone();
            let started = now.clone();
            tokio::task::spawn_blocking(move || {
                let Ok(conn) = db::open_db(&db_path) else {
                    return (None, None, None);
                };
                let _ = conn.execute(
                    "UPDATE downloads SET status = 'IN_PROGRESS', started_at = ?1 WHERE id = ?2",
                    params![&started, &did],
                );
                let spec = db::get_source_spec(&conn, &src).ok().flatten();
                let dir: Option<String> = conn
                    .query_row(
                        "SELECT file_path FROM downloads WHERE id = ?1",
                        params![&did],
                        |r| r.get(0),
                    )
                    .ok();
                let meta: Option<(String, String, f64, Option<String>)> = conn
                    .query_row(
                        "SELECT m.title, m.kind, c.chapter_number, c.name
                         FROM chapters c
                         LEFT JOIN mangas m ON m.id = c.manga_id
                         WHERE c.id = ?1",
                        params![&cid],
                        |r| Ok((r.get::<_, Option<String>>(0)?.unwrap_or_default(), r.get::<_, Option<String>>(1)?.unwrap_or_else(|| "manga".to_string()), r.get::<_, f64>(2).unwrap_or(0.0), r.get(3)?)),
                    )
                    .ok();
                (spec, dir, meta)
            })
            .await
            .unwrap_or((None, None, None))
        };

        let Some(out_dir_str) = out_dir_opt else {
            self.mark_failed(&dl_id).await;
            return;
        };

        let out_dir = PathBuf::from(&out_dir_str);
        if tokio::fs::create_dir_all(&out_dir).await.is_err() {
            self.mark_failed(&dl_id).await;
            return;
        }

        // Write Node-compatible `.projektmanga-title.json` and `.projektmanga-chapter.json` markers
        // so Download Folder Restore works seamlessly across Web and Desktop.
        if let Some((title_name, kind, ch_num, ch_name)) = meta_opt.clone() {
            if let Some(title_dir) = out_dir.parent() {
                let _ = tokio::fs::write(
                    title_dir.join(".projektmanga-title.json"),
                    serde_json::to_string_pretty(&json!({
                        "version": 1,
                        "source": &source_id,
                        "slug": &manga_slug,
                        "title": title_name,
                        "kind": kind,
                    }))
                    .unwrap_or_default(),
                )
                .await;
            }
            let _ = tokio::fs::write(
                out_dir.join(".projektmanga-chapter.json"),
                serde_json::to_string_pretty(&json!({
                    "version": 1,
                    "source": &source_id,
                    "mangaSlug": &manga_slug,
                    "chapterKey": &chapter_key,
                    "chapterNumber": ch_num,
                    "chapterName": ch_name,
                }))
                .unwrap_or_default(),
            )
            .await;
        }

        // Branch 1: Anime episode downloads (`aniyomi-*`) — stream MP4 or HLS + VTT subtitles + media.json.
        if let Some(raw_anime_id) = source_id.strip_prefix("aniyomi-") {
            if let Ok(total_units) = self
                .download_anime_episode(&dl_id, &chapter_id, raw_anime_id, &chapter_key, &out_dir)
                .await
            {
                self.mark_completed(&dl_id, &chapter_id, &out_dir_str, total_units)
                    .await;
            } else {
                self.mark_failed(&dl_id).await;
            }
            return;
        }

        // Branch 2: Suwayomi / ProMa-Engines Manga (`suwayomi-*`) vs QuickJS extensions.
        let (pages_val, referer_base, session_key) = if let Some(raw_suw_id) = source_id.strip_prefix("suwayomi-") {
            match self.engines.suwayomi_source_pages(raw_suw_id, &chapter_key).await {
                Ok(v) => (v, String::new(), source_id.clone()),
                Err(_) => {
                    self.mark_failed(&dl_id).await;
                    return;
                }
            }
        } else {
            let Some(spec) = spec_opt else {
                self.mark_failed(&dl_id).await;
                return;
            };
            match self
                .sandbox
                .call(
                    &spec,
                    "fetchChapterPages",
                    vec![json!(chapter_key), json!(manga_slug), Value::Null],
                )
                .await
            {
                Ok(v) => (v, spec.base_url.clone(), spec.source_key.clone()),
                Err(_) => {
                    self.mark_failed(&dl_id).await;
                    return;
                }
            }
        };

        let pages: Vec<String> = pages_val
            .get("items")
            .or_else(|| pages_val.get("pages"))
            .and_then(|v| v.as_array())
            .or_else(|| pages_val.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| {
                        p.get("image_url")
                            .or_else(|| p.get("url"))
                            .or_else(|| p.get("img"))
                            .or_else(|| p.get("image"))
                            .and_then(|s| s.as_str())
                            .map(ToString::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();

        let total = pages.len() as i64;
        if total == 0 {
            self.mark_failed(&dl_id).await;
            return;
        }

        let session = self.sandbox.get_browser_session(&session_key).await;
        let ua = session
            .as_ref()
            .and_then(|s| s.user_agent.clone())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| {
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36".to_string()
            });

        let mut downloaded = 0i64;
        for (idx, page_url) in pages.iter().enumerate() {
            if self.is_paused(&dl_id).await {
                return;
            }
            let parsed = match url::Url::parse(page_url) {
                Ok(url) => url,
                Err(_) => {
                    self.mark_failed(&dl_id).await;
                    return;
                }
            };
            let direct_request = source_id.starts_with("suwayomi-")
                .then(|| self.engines.suwayomi_image_request(&parsed))
                .flatten();
            let response = if let Some(request) = direct_request {
                request.send().await.map_err(|error| error.to_string())
            } else {
                let mut request = self.http.get(parsed.clone())
                    .header(reqwest::header::USER_AGENT, &ua)
                    .header(reqwest::header::ACCEPT, "image/avif,image/webp,image/*");
                if !referer_base.is_empty() {
                    request = request.header(reqwest::header::REFERER, &referer_base);
                }
                if let (Some(session), Some(host)) = (&session, parsed.host_str()) {
                    let host = host.to_ascii_lowercase();
                    let cookies: Vec<_> = session.cookies.iter()
                        .filter(|cookie| {
                            let domain = cookie.domain.trim_start_matches('.').to_ascii_lowercase();
                            host == domain || host.ends_with(&format!(".{domain}"))
                        })
                        .map(|cookie| format!("{}={}", cookie.name, cookie.value))
                        .collect();
                    if !cookies.is_empty() {
                        request = request.header(reqwest::header::COOKIE, cookies.join("; "));
                    }
                }
                send_public_get(&self.http, request).await
            };
            let Ok(resp) = response else {
                self.mark_failed(&dl_id).await;
                return;
            };
            if !resp.status().is_success() {
                self.mark_failed(&dl_id).await;
                return;
            }
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("image/jpeg")
                .to_string();
            let ext = if ct.contains("webp") {
                "webp"
            } else if ct.contains("png") {
                "png"
            } else {
                "jpg"
            };
            let Ok(bytes) = resp.bytes().await else {
                self.mark_failed(&dl_id).await;
                return;
            };
            let file_name = format!("{:04}.{ext}", idx + 1);
            if tokio::fs::write(out_dir.join(&file_name), &bytes)
                .await
                .is_err()
            {
                self.mark_failed(&dl_id).await;
                return;
            }
            downloaded += 1;

            let db_path = self.db_path.clone();
            let did = dl_id.clone();
            let cur = downloaded;
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_path) {
                    let _ = conn.execute(
                        "UPDATE downloads SET pages_total = ?1, pages_downloaded = ?2, current_page = ?2 WHERE id = ?3",
                        params![total, cur, &did],
                    );
                }
            })
            .await;

            let _ = self.events.send(DownloadSseEvent {
                event: "progress".to_string(),
                payload: json!({
                    "downloadId": dl_id,
                    "chapterId": chapter_id,
                    "pagesTotal": total,
                    "pagesDownloaded": downloaded,
                    "status": "IN_PROGRESS",
                }),
            });
        }

        self.mark_completed(&dl_id, &chapter_id, &out_dir_str, total).await;
    }

    async fn download_anime_episode(
        &self,
        dl_id: &str,
        chapter_id: &str,
        raw_anime_id: &str,
        episode_key: &str,
        out_dir: &Path,
    ) -> Result<i64, String> {
        let videos = self
            .engines
            .anime_source_videos(raw_anime_id, episode_key, false)
            .await?;
        let streams = videos
            .get("streams")
            .and_then(|v| v.as_array())
            .ok_or("No streams returned")?;
        // Order streams by resolution (highest first), matching Node's `orderStreamsByQuality`.
        let resolution_rank = |s: &Value| -> u32 {
            let q = s
                .get("quality")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let mut best = 0u32;
            for tok in q.split(|c: char| !c.is_ascii_digit()) {
                if let Ok(n) = tok.parse::<u32>() {
                    if (240..=4320).contains(&n) {
                        best = best.max(n);
                    }
                }
            }
            best
        };
        let mut ranked: Vec<&Value> = streams.iter().collect();
        ranked.sort_by(|a, b| resolution_rank(b).cmp(&resolution_rank(a)));
        let chosen = ranked
            .iter()
            .copied()
            .find(|s| s.get("type").and_then(|v| v.as_str()) == Some("mp4"))
            .or_else(|| ranked.first().copied())
            .ok_or("No playable stream found")?;
        let stream_url = chosen
            .get("url")
            .and_then(|v| v.as_str())
            .ok_or("Stream URL missing")?;
        let stream_type = chosen
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("hls");
        let quality = chosen.get("quality").and_then(|v| v.as_str()).map(ToString::to_string);
        let headers_map = chosen.get("headers").and_then(|v| v.as_object());
        let stream_origin = validate_public_http_url(stream_url).await?.origin();

        let upstream = |url: url::Url| {
            let same_origin = url.origin() == stream_origin;
            let mut request = self.http.get(url).header(
                reqwest::header::USER_AGENT,
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            );
            if same_origin {
                if let Some(headers) = headers_map {
                    for (key, value) in headers {
                        let lower = key.to_ascii_lowercase();
                        if !matches!(lower.as_str(), "user-agent" | "referer" | "origin" | "cookie" | "authorization" | "accept") {
                            continue;
                        }
                        if let Some(value) = value.as_str() {
                            request = request.header(key.as_str(), value);
                        }
                    }
                }
            }
            request
        };

        let (kind, media_file, total_units) = if stream_type == "mp4" {
            let parsed = validate_public_http_url(stream_url).await?;
            let mut resp = send_public_get(&self.http, upstream(parsed).timeout(std::time::Duration::from_secs(300)))
                .await
                .map_err(|e| format!("MP4 request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("MP4 HTTP {}", resp.status().as_u16()));
            }
            const MAX_MP4_BYTES: u64 = 4 * 1024 * 1024 * 1024; // 4 GiB safety cap
            let dest = out_dir.join("episode.mp4");
            let mut file = tokio::fs::File::create(&dest)
                .await
                .map_err(|e| format!("Create episode.mp4 failed: {e}"))?;
            let mut written = 0u64;
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("MP4 read failed: {e}"))?
            {
                if self.is_paused(dl_id).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(&dest).await;
                    return Err("Download paused".to_string());
                }
                written = written.saturating_add(chunk.len() as u64);
                if written > MAX_MP4_BYTES {
                    drop(file);
                    let _ = tokio::fs::remove_file(&dest).await;
                    return Err("MP4 exceeds 4 GiB limit".to_string());
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|e| format!("Write episode.mp4 failed: {e}"))?;
            }
            file.flush()
                .await
                .map_err(|e| format!("Flush episode.mp4 failed: {e}"))?;
            ("mp4", "episode.mp4", 1i64)
        } else {
            let playlist = send_public_get(&self.http, upstream(validate_public_http_url(stream_url).await?))
                .await
                .map_err(|e| format!("HLS fetch failed: {e}"))?;
            let mut playlist_url = playlist.url().clone();
            let mut playlist_text = playlist.text()
                .await
                .map_err(|e| format!("HLS read failed: {e}"))?;

            // Capture any demuxed `#EXT-X-MEDIA:TYPE=AUDIO` track before switching to variant.
            let mut master_audio_track: Option<(String, String)> = None;
            if playlist_text.contains("#EXT-X-STREAM-INF") {
                let audio_tracks = media_proxy::parse_hls_master_audio_tracks(&playlist_text, &playlist_url);
                master_audio_track = audio_tracks.into_iter().next();

                let mut best_bw = 0u64;
                let mut best_uri: Option<String> = None;
                let mut next_bw: Option<u64> = None;
                for line in playlist_text.lines() {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix("#EXT-X-STREAM-INF:") {
                        let bw = rest
                            .split(',')
                            .find_map(|p| p.trim().strip_prefix("BANDWIDTH="))
                            .and_then(|n| n.parse::<u64>().ok())
                            .unwrap_or(1);
                        next_bw = Some(bw);
                    } else if !trimmed.is_empty() && !trimmed.starts_with('#') {
                        if let Some(bw) = next_bw.take() {
                            if bw >= best_bw {
                                best_bw = bw;
                                best_uri = Some(trimmed.to_string());
                            }
                        }
                    }
                }
                if let Some(uri) = best_uri {
                    playlist_url = playlist_url
                        .join(&uri)
                        .map_err(|e| format!("Variant URL join: {e}"))?;
                    playlist_url = validate_public_http_url(playlist_url.as_str()).await?;
                    let variant = send_public_get(&self.http, upstream(playlist_url.clone()))
                        .await
                        .map_err(|e| format!("Variant fetch failed: {e}"))?;
                    playlist_url = variant.url().clone();
                    playlist_text = variant.text()
                        .await
                        .map_err(|e| format!("Variant read failed: {e}"))?;
                }
            }

            let seg_urls: Vec<String> = playlist_text
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty() && !l.starts_with('#'))
                .map(ToString::to_string)
                .collect();
            let total = seg_urls.len() as i64;
            if total == 0 {
                return Err("Empty HLS playlist".to_string());
            }

            let settings_snap = self.get_settings().await;
            let limit_bytes = settings_snap.storage_limit_bytes;
            let root_dir = PathBuf::from(&settings_snap.directory);

            let mut rewritten = String::new();
            let mut seg_idx = 0usize;
            let mut key_idx = 0usize;
            let mut map_idx = 0usize;
            for line in playlist_text.lines() {
                if self.is_paused(dl_id).await {
                    return Err("Download paused".to_string());
                }
                let trimmed = line.trim();
                // Download `#EXT-X-KEY` (AES-128) and `#EXT-X-MAP` (fMP4 init) locally so offline
                // playback works with zero upstream dependency.
                if (trimmed.starts_with("#EXT-X-KEY:") || trimmed.starts_with("#EXT-X-MAP:"))
                    && trimmed.contains("URI=\"")
                {
                    if let Some(start_u) = trimmed.find("URI=\"") {
                        let after = &trimmed[start_u + 5..];
                        if let Some(end_u) = after.find('"') {
                            let raw_uri = &after[..end_u];
                            if let Ok(resolved) = playlist_url.join(raw_uri) {
                                if let Ok(safe_url) = validate_public_http_url(resolved.as_str()).await {
                                    if let Ok(resp) = send_public_get(&self.http, upstream(safe_url)).await {
                                        if resp.status().is_success() {
                                            if let Ok(bytes) = resp.bytes().await {
                                                let local_name = if trimmed.starts_with("#EXT-X-KEY:") {
                                                    let n = format!("key_{key_idx}.key");
                                                    key_idx += 1;
                                                    n
                                                } else {
                                                    let n = format!("init_{map_idx}.mp4");
                                                    map_idx += 1;
                                                    n
                                                };
                                                if tokio::fs::write(out_dir.join(&local_name), &bytes).await.is_ok() {
                                                    let replaced = format!(
                                                        "{}URI=\"{}\"{}",
                                                        &trimmed[..start_u],
                                                        local_name,
                                                        &after[end_u + 1..]
                                                    );
                                                    rewritten.push_str(&replaced);
                                                    rewritten.push('\n');
                                                    continue;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    rewritten.push_str(line);
                    rewritten.push('\n');
                    continue;
                }
                if !trimmed.is_empty() && !trimmed.starts_with('#') {
                    if limit_bytes > 0 && seg_idx % 20 == 0 && dir_size_bytes(&root_dir) >= limit_bytes {
                        return Err("Download storage limit reached".to_string());
                    }
                    let resolved = playlist_url
                        .join(trimmed)
                        .map_err(|e| format!("Segment URL join: {e}"))?;
                    let safe_url = validate_public_http_url(resolved.as_str()).await?;
                    // Retry transient segment failures up to 3 times with short backoff.
                    let mut seg_bytes = None;
                    let mut last_err = String::new();
                    for attempt in 0..3u64 {
                        match send_public_get(&self.http, upstream(safe_url.clone())).await {
                            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                                Ok(b) => {
                                    seg_bytes = Some(b);
                                    break;
                                }
                                Err(e) => last_err = format!("Segment {seg_idx} read: {e}"),
                            },
                            Ok(resp) => last_err = format!("Segment {seg_idx} HTTP {}", resp.status().as_u16()),
                            Err(e) => last_err = format!("Segment {seg_idx} failed: {e}"),
                        }
                        if attempt < 2 {
                            tokio::time::sleep(std::time::Duration::from_millis(400 * (attempt + 1))).await;
                        }
                    }
                    let bytes = seg_bytes.ok_or(last_err)?;
                    let fname = format!("seg_{seg_idx:05}.ts");
                    tokio::fs::write(out_dir.join(&fname), &bytes)
                        .await
                        .map_err(|e| format!("Write {fname}: {e}"))?;
                    rewritten.push_str(&fname);
                    rewritten.push('\n');
                    seg_idx += 1;

                    let cur = seg_idx as i64;
                    let db_path = self.db_path.clone();
                    let did = dl_id.to_string();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Ok(conn) = db::open_db(&db_path) {
                            let _ = conn.execute(
                                "UPDATE downloads SET pages_total = ?1, pages_downloaded = ?2, current_page = ?2 WHERE id = ?3",
                                params![total, cur, &did],
                            );
                        }
                    })
                    .await;
                    let _ = self.events.send(DownloadSseEvent {
                        event: "progress".to_string(),
                        payload: json!({
                            "downloadId": dl_id,
                            "chapterId": chapter_id,
                            "pagesTotal": total,
                            "pagesDownloaded": cur,
                            "status": "IN_PROGRESS",
                        }),
                    });
                } else {
                    rewritten.push_str(line);
                    rewritten.push('\n');
                }
            }
            tokio::fs::write(out_dir.join("playlist.m3u8"), rewritten)
                .await
                .map_err(|e| format!("Write playlist.m3u8 failed: {e}"))?;

            // If the master playlist had a demuxed audio rendition, download it and emit a local master.m3u8.
            let mut final_media_file = "playlist.m3u8";
            if let Some((audio_url_str, audio_label)) = master_audio_track {
                if let Ok(a_url) = validate_public_http_url(&audio_url_str).await {
                    if let Ok(a_resp) = send_public_get(&self.http, upstream(a_url.clone())).await {
                        if a_resp.status().is_success() {
                            let a_base = a_resp.url().clone();
                            if let Ok(a_text) = a_resp.text().await {
                                let mut a_rewritten = String::new();
                                let mut a_idx = 0usize;
                                let mut a_ok = true;
                                for line in a_text.lines() {
                                    let t = line.trim();
                                    if !t.is_empty() && !t.starts_with('#') {
                                        let Ok(r_url) = a_base.join(t) else { a_ok = false; break; };
                                        let Ok(s_url) = validate_public_http_url(r_url.as_str()).await else { a_ok = false; break; };
                                        match send_public_get(&self.http, upstream(s_url)).await {
                                            Ok(r) if r.status().is_success() => {
                                                if let Ok(b) = r.bytes().await {
                                                    let af = format!("aud_{a_idx:05}.ts");
                                                    if tokio::fs::write(out_dir.join(&af), &b).await.is_ok() {
                                                        a_rewritten.push_str(&af);
                                                        a_rewritten.push('\n');
                                                        a_idx += 1;
                                                    } else {
                                                        a_ok = false;
                                                        break;
                                                    }
                                                } else {
                                                    a_ok = false;
                                                    break;
                                                }
                                            }
                                            _ => {
                                                a_ok = false;
                                                break;
                                            }
                                        }
                                    } else {
                                        a_rewritten.push_str(line);
                                        a_rewritten.push('\n');
                                    }
                                }
                                if a_ok && a_idx > 0
                                    && tokio::fs::write(out_dir.join("audio.m3u8"), a_rewritten).await.is_ok()
                                {
                                    let safe_label = audio_label.replace('"', "");
                                    let master = format!(
                                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{safe_label}\",DEFAULT=YES,AUTOSELECT=YES,URI=\"audio.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO=\"audio\"\nplaylist.m3u8\n"
                                    );
                                    if tokio::fs::write(out_dir.join("master.m3u8"), master).await.is_ok() {
                                        final_media_file = "master.m3u8";
                                    }
                                }
                            }
                        }
                    }
                }
            }
            ("hls", final_media_file, total)
        };

        // Download & convert subtitles to VTT (`sub_0.vtt`, ...).
        let mut saved_subs = Vec::new();
        if let Some(subs) = videos.get("subtitles").and_then(|v| v.as_array()) {
            for (i, sub) in subs.iter().enumerate() {
                let Some(su) = sub.get("url").and_then(|v| v.as_str()) else {
                    continue;
                };
                let lang = sub.get("lang").and_then(|v| v.as_str()).unwrap_or("Subtitle");
                let Ok(parsed) = validate_public_http_url(su).await else {
                    continue;
                };
                if let Ok(resp) = send_public_get(&self.http, upstream(parsed)).await {
                    if resp.status().is_success() {
                        if let Ok(raw) = resp.text().await {
                            let vtt = if raw.trim_start().starts_with("WEBVTT") {
                                raw
                            } else {
                                media_proxy::to_webvtt(&raw)
                            };
                            let fname = format!("sub_{i}.vtt");
                            if tokio::fs::write(out_dir.join(&fname), vtt).await.is_ok() {
                                saved_subs.push(json!({ "file": fname, "lang": lang }));
                            }
                        }
                    }
                }
            }
        }

        // Write Node-compatible `media.json` manifest.
        let manifest = json!({
            "version": 1,
            "kind": kind,
            "mediaFile": media_file,
            "remuxed": false,
            "quality": quality,
            "subtitles": saved_subs,
        });
        tokio::fs::write(
            out_dir.join("media.json"),
            serde_json::to_string_pretty(&manifest).unwrap_or_default(),
        )
        .await
        .map_err(|e| format!("Write media.json failed: {e}"))?;
        Ok(total_units)
    }

    async fn mark_completed(&self, dl_id: &str, chapter_id: &str, saved_path: &str, total: i64) {
        let done_at = db::now_iso();
        let db_path = self.db_path.clone();
        let did = dl_id.to_string();
        let path_owned = saved_path.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(conn) = db::open_db(&db_path) {
                let _ = conn.execute(
                    "UPDATE downloads SET status = 'COMPLETED', downloaded_path = ?1, completed_at = ?2,
                     pages_total = ?3, pages_downloaded = ?3 WHERE id = ?4",
                    params![&path_owned, &done_at, total, &did],
                );
            }
        })
        .await;

        let _ = self.events.send(DownloadSseEvent {
            event: "complete".to_string(),
            payload: json!({ "downloadId": dl_id, "chapterId": chapter_id }),
        });
    }

    async fn mark_failed(&self, dl_id: &str) {
        let db_path = self.db_path.clone();
        let did = dl_id.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(conn) = db::open_db(&db_path) {
                let _ = conn.execute(
                    "UPDATE downloads SET status = 'FAILED' WHERE id = ?1",
                    params![&did],
                );
            }
        })
        .await;
        let _ = self.events.send(DownloadSseEvent {
            event: "failed".to_string(),
            payload: json!({ "downloadId": dl_id }),
        });
    }
}

pub fn list_chapter_downloaded_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| {
            p.is_file()
                && matches!(
                    p.extension()
                        .and_then(|e| e.to_str())
                        .map(|s| s.to_ascii_lowercase())
                        .as_deref(),
                    Some("jpg" | "jpeg" | "png" | "webp" | "avif" | "gif")
                )
        })
        .collect();
    files.sort();
    files
}

pub fn build_cbz_bytes(dir: &Path) -> Result<Vec<u8>, String> {
    let files = list_chapter_downloaded_files(dir);
    if files.is_empty() {
        return Err("No downloaded pages found".to_string());
    }
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for file in files {
            let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let bytes = std::fs::read(&file).map_err(|e| format!("Read page failed: {e}"))?;
            zip.start_file(name, opts)
                .map_err(|e| format!("Zip start failed: {e}"))?;
            zip.write_all(&bytes)
                .map_err(|e| format!("Zip write failed: {e}"))?;
        }
        zip.finish().map_err(|e| format!("Zip finish failed: {e}"))?;
    }
    Ok(cursor.into_inner())
}

pub fn dir_size_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total += dir_size_bytes(&p);
        } else if let Ok(meta) = entry.metadata() {
            total += meta.len();
        }
    }
    total
}

/// Returns available disk space in bytes for the volume containing `path` (or its existing ancestor).
pub fn free_disk_bytes(path: &Path) -> Option<u64> {
    let mut probe = path;
    while !probe.exists() {
        probe = probe.parent()?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetDiskFreeSpaceExW(
                lp_directory_name: *const u16,
                lp_free_bytes_available_to_caller: *mut u64,
                lp_total_number_of_bytes: *mut u64,
                lp_total_number_of_free_bytes: *mut u64,
            ) -> i32;
        }
        let wide: Vec<u16> = probe.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut free_avail = 0u64;
        let mut total = 0u64;
        let mut total_free = 0u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_avail, &mut total, &mut total_free)
        };
        if ok != 0 {
            Some(free_avail)
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        let out = std::process::Command::new("df")
            .args(["-kP"])
            .arg(probe)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().nth(1)?;
        let avail_kb: u64 = line.split_whitespace().nth(3)?.parse().ok()?;
        Some(avail_kb.saturating_mul(1024))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_id_and_directory_validation_reject_unsafe_paths() {
        assert!(is_safe_download_id("dl_123-abc"));
        assert!(!is_safe_download_id(""));
        assert!(!is_safe_download_id("../escape"));
        assert!(!is_safe_download_id("a/b"));
        assert!(!is_safe_download_id("dl:ads"));

        assert!(validate_download_directory("").is_err());
        assert!(validate_download_directory("relative/dir").is_err());
        assert!(validate_download_directory(r"\\server\share\dl").is_err());
        assert!(validate_download_directory("//server/share/dl").is_err());
        assert!(validate_download_directory(r"C:\Windows\Temp").is_err());
        assert!(validate_download_directory("/etc/passwd").is_err());

        let ok_dir = std::env::temp_dir().join("pm-dl-valid-test");
        assert!(validate_download_directory(&ok_dir.to_string_lossy()).is_ok());
    }

    #[test]
    fn download_settings_defaults_to_10gb_and_persists_unlimited_zero_storage_limit() {
        let dir = std::env::temp_dir().join(format!("pm-dl-cfg-{}", crate::db::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("chapters");
        std::fs::create_dir_all(&target).unwrap();

        let fresh = DownloadSettings::load(&dir);
        assert_eq!(fresh.storage_limit_bytes, DEFAULT_STORAGE_LIMIT_BYTES);

        let limited = DownloadSettings {
            directory: target.to_string_lossy().into_owned(),
            storage_limit_bytes: 1_073_741_824,
            at_once: 3,
        };
        limited.save(&dir);
        let loaded = DownloadSettings::load(&dir);
        assert_eq!(loaded.storage_limit_bytes, 1_073_741_824);
        assert_eq!(loaded.at_once, 3);

        // Clearing back to 0 (unlimited) must overwrite download-storage.json, not leave stale cap.
        let unlimited = DownloadSettings {
            directory: target.to_string_lossy().into_owned(),
            storage_limit_bytes: 0,
            at_once: 4,
        };
        unlimited.save(&dir);
        let reloaded = DownloadSettings::load(&dir);
        assert_eq!(reloaded.storage_limit_bytes, 0);
        assert_eq!(reloaded.at_once, 4);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
