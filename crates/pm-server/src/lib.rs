//! Unified low-RAM Rust HTTP + SQLite + QuickJS Sandbox + Static SPA server for ProjektManga.

pub mod anilist;
pub mod auth;
pub mod backup;
pub mod clearance;
pub mod crypto;
pub mod db;
mod desktop_access;
mod desktop_documents;
pub mod downloads;
pub mod engine_filters;
pub mod engines;
pub mod extensions;
mod extension_trust;
pub mod legacy_profile;
pub mod local_translation;
pub mod media_proxy;
pub mod migrations;
pub mod notifications;
pub mod parity;
mod raster_image;
pub mod restore;
mod routes_extra;
pub mod sandbox_pool;
pub mod scheduler;
pub mod solver;
pub mod ssrf;
pub mod torrents;
pub mod trackers;
pub mod translate;
#[cfg(test)]
mod tests;

use anilist::AniListClient;
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use base64::Engine;
use downloads::{build_cbz_bytes, dir_size_bytes, list_chapter_downloaded_files, DownloadManager};
use futures_util::{stream, StreamExt};
use rusqlite::{params, OptionalExtension};
use sandbox_pool::{BrowserSessionRecord, SandboxPool, SourceCallError, StoredCookie};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};
use tower_http::services::{ServeDir, ServeFile};

pub(crate) fn is_safe_path_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

const MAX_MEDIA_TICKETS: usize = 4000;

fn insert_media_ticket(tickets: &mut HashMap<String, MediaTicket>, token: String, ticket: MediaTicket) {
    tickets.retain(|_, t| t.created_at.elapsed() < Duration::from_secs(8 * 3600));
    if tickets.len() >= MAX_MEDIA_TICKETS {
        let mut by_age: Vec<(String, Instant)> =
            tickets.iter().map(|(k, v)| (k.clone(), v.created_at)).collect();
        by_age.sort_by_key(|(_, ts)| *ts);
        let remove_count = tickets.len() - MAX_MEDIA_TICKETS + 1;
        for (k, _) in by_age.into_iter().take(remove_count) {
            tickets.remove(&k);
        }
    }
    tickets.insert(token, ticket);
}

pub use desktop_access::{DESKTOP_COOKIE, DESKTOP_HEADER};
use desktop_access::{launch_token, require_desktop_access, DesktopAccess};
use raster_image::{secure_image_headers, RasterError, RasterImage, MAX_IMAGE_BYTES};
use media_proxy::{
    is_hls_playlist, safe_media_content_type, to_webvtt, MediaTicket,
    MediaTicketAudioTrack, MediaTicketKind,
};
use parity::SourceHealthTracker;

#[derive(Clone)]
pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub extensions_dir: PathBuf,
    pub thumbnails_dir: PathBuf,
    pub web_spa_dir: PathBuf,
    pub sandbox_bin: PathBuf,
}

/// Signal forwarded when a second desktop instance launches (for single-instance focus / CLI archive open).
#[derive(Clone, Debug)]
pub struct DesktopActivateSignal {
    pub archive_path: Option<PathBuf>,
}

/// Live handle returned to the Tauri desktop shell for graceful shutdown & single-instance signals.
#[derive(Clone)]
pub struct ServerHandle {
    pub port: u16,
    pub started_at: Instant,
    pub engines: engines::EngineManager,
    pub sandbox: SandboxPool,
    pub local_translation: local_translation::LocalTranslationManager,
    pub activate_token: String,
    pub webview_token: String,
    pub activate_tx: broadcast::Sender<DesktopActivateSignal>,
    pub app_locked: Arc<AtomicBool>,
}

#[derive(Clone)]
struct UpdateCheckState {
    running: bool,
    last: Option<Value>,
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) config: Arc<ServerConfig>,
    pub(crate) http: reqwest::Client,
    pub(crate) guarded_http: reqwest::Client,
    pub(crate) direct_http: reqwest::Client,
    pub(crate) sandbox: SandboxPool,
    pub(crate) anilist: AniListClient,
    pub(crate) downloads: DownloadManager,
    pub(crate) engines: engines::EngineManager,
    pub(crate) local_translation: local_translation::LocalTranslationManager,
    pub(crate) events_tx: broadcast::Sender<String>,
    pub(crate) source_health: SourceHealthTracker,
    pub(crate) started_at: Instant,
    pub(crate) port: u16,
    pub(crate) activate_token: String,
    pub(crate) activate_tx: broadcast::Sender<DesktopActivateSignal>,
    media_tickets: Arc<Mutex<HashMap<String, MediaTicket>>>,
    history_thumb_inflight: Arc<Mutex<HashSet<String>>>,
    update_check: Arc<Mutex<UpdateCheckState>>,
}

impl AppState {
    pub(crate) fn announce(&self, scope: &str) {
        let _ = self.events_tx.send(scope.to_string());
    }

    async fn resolve_source(&self, source_id: &str) -> Result<sandbox_pool::InstalledSourceSpec, Response> {
        let db_path = self.config.db_path.clone();
        let sid = source_id.to_string();
        match tokio::task::spawn_blocking(move || {
            let conn = db::open_db(&db_path)?;
            db::get_source_spec(&conn, &sid)
        })
        .await
        {
            Ok(Ok(Some(spec))) => Ok(spec),
            Ok(Ok(None)) => Err(err_json(
                StatusCode::NOT_FOUND,
                &format!("Source \"{source_id}\" is not installed"),
                Some("NOT_FOUND"),
                None,
            )),
            Ok(Err(e)) => Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None)),
            Err(e) => Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None)),
        }
    }
}

pub(crate) fn ok_json(data: Value) -> Json<Value> {
    Json(json!({ "success": true, "message": "OK", "data": data }))
}

pub(crate) fn err_json(status: StatusCode, message: &str, code: Option<&str>, url: Option<&str>) -> Response {
    let mut body = json!({ "success": false, "message": message });
    if let Some(obj) = body.as_object_mut() {
        if let Some(c) = code {
            obj.insert("code".to_string(), json!(c));
        }
        if let Some(u) = url {
            obj.insert("url".to_string(), json!(u));
        }
    }
    (status, Json(body)).into_response()
}

fn source_err_response(err: SourceCallError) -> Response {
    let status = match err.code.as_deref() {
        Some("NOT_FOUND") => StatusCode::NOT_FOUND,
        Some("CHALLENGE_REQUIRED") | Some("BLOCKED") => StatusCode::FORBIDDEN,
        Some("RATE_LIMITED") => StatusCode::TOO_MANY_REQUESTS,
        Some("TIMEOUT") => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::BAD_GATEWAY,
    };
    err_json(status, &err.message, err.code.as_deref(), err.url.as_deref())
}

// ─── Health & Auth ───────────────────────────────────────────────────────────

async fn health(State(state): State<AppState>) -> Json<Value> {
    ok_json(json!({
        "ok": true,
        "status": "ok",
        "timestamp": db::now_iso(),
        "endpoints": [
            "/api/manga",
            "/api/library",
            "/api/chapter",
            "/api/category",
            "/api/history",
            "/api/source",
            "/api/downloads",
            "/api/extensions",
            "/api/backup",
            "/api/restore"
        ],
        "runtime": "rust-axum",
        "sandboxReady": state.sandbox.sandbox_bin_available(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

// ─── Manga & Library ─────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct MangaListQuery {
    #[serde(rename = "sortBy")]
    sort_by: Option<String>,
    #[serde(rename = "sortOrder")]
    sort_order: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
    page: Option<i64>,
}

fn current_user_id(state: &AppState, headers: &HeaderMap) -> Option<String> {
    auth::resolve_user_from_headers(&state.config.db_path, headers)
        .and_then(|u| u.get("id").and_then(|v| v.as_str()).map(ToString::to_string))
}

async fn get_mangas(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<MangaListQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let offset = q
        .offset
        .unwrap_or_else(|| (q.page.unwrap_or(1).max(1) - 1) * limit);
    let db_path = state.config.db_path.clone();
    let res = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_library_mangas_for_user(
            &conn,
            uid.as_deref(),
            q.sort_by.as_deref(),
            q.sort_order.as_deref(),
            limit,
            offset,
        )
    })
    .await;

    match res {
        Ok(Ok((items, total))) => Json(json!({
            "success": true,
            "message": "OK",
            "data": items,
            "pagination": {
                "total": total,
                "limit": limit,
                "offset": offset,
                "hasMore": offset + (items.len() as i64) < total,
            }
        }))
        .into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_manga_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::get_manga_details_by_id_for_user(&conn, &id, uid.as_deref())
    })
    .await
    {
        Ok(Ok(Some(manga))) => ok_json(manga).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Manga not found", Some("NOT_FOUND"), None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn add_manga(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::add_or_upsert_manga_for_user(&conn, &payload, uid.as_deref())
    })
    .await
    {
        Ok(Ok((row, created))) => {
            state.announce("library");
            if row.get("in_library").and_then(|v| v.as_bool()).unwrap_or(false) {
                if let Some(mid) = row.get("id").and_then(|v| v.as_str()).map(ToString::to_string) {
                    spawn_cover_cache_if_missing(state.clone(), mid);
                }
            }
            let status = if created { StatusCode::CREATED } else { StatusCode::OK };
            (status, ok_json(row)).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn set_manga_in_library(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let in_library = body
        .get("in_library")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let db_path = state.config.db_path.clone();
    let id_for_cache = id.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::set_manga_in_library_for_user(&conn, &id, in_library, uid.as_deref())
    })
    .await
    {
        Ok(Ok(Some(row))) => {
            state.announce("library");
            if in_library {
                spawn_cover_cache_if_missing(state.clone(), id_for_cache);
            }
            ok_json(row).into_response()
        }
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Manga not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_manga_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<usize> {
        let conn = db::open_db(&db_path)?;
        db::delete_manga_for_user(&conn, &id, uid.as_deref())
    })
    .await
    {
        Ok(Ok(_)) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_manga_by_category(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(category_id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Vec<Value>> {
        let conn = db::open_db(&db_path)?;
        let (all, _) = db::list_library_mangas_for_user(&conn, uid.as_deref(), None, None, 2000, 0)?;
        Ok(all
            .into_iter()
            .filter(|m| {
                m.get("manga_category")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| {
                        arr.iter()
                            .any(|c| c.get("category_id").and_then(|v| v.as_str()) == Some(&category_id))
                    })
            })
            .collect())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn add_manga_to_category_by_slug(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((category_id, manga_slug)): AxumPath<(String, String)>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Option<Value>> {
        let conn = db::open_db(&db_path)?;
        let mid: Option<String> = conn
            .query_row(
                "SELECT id FROM mangas WHERE slug = ?1 OR id = ?1 LIMIT 1",
                params![&manga_slug],
                |r| r.get(0),
            )
            .optional()?;
        let Some(manga_id) = mid else {
            return Ok(None);
        };
        db::set_category_membership_for_user(&conn, uid.as_deref(), &category_id, &manga_id, true)?;
        Ok(Some(json!({ "manga_id": manga_id, "category_id": category_id })))
    })
    .await
    {
        Ok(Ok(Some(link))) => {
            state.announce("library");
            ok_json(link).into_response()
        }
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Manga not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn patch_manga_override(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::upsert_manga_override_for_user(&conn, &manga_id, &body, uid.as_deref())
    })
    .await
    {
        Ok(Ok(rec)) => {
            state.announce("library");
            ok_json(rec).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_manga_override(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::delete_manga_override_for_user(&conn, &manga_id, uid.as_deref())
    })
    .await
    {
        Ok(Ok(())) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

const MAX_COVER_BYTES: usize = 5 * 1024 * 1024;
const MAX_COVER_BODY_BYTES: usize = MAX_COVER_BYTES.div_ceil(3) * 4 + 4096;

async fn upload_manga_cover(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    if !is_safe_path_id(&manga_id) {
        return err_json(StatusCode::BAD_REQUEST, "Invalid manga ID", None, None);
    }
    let uid = current_user_id(&state, &headers);
    let data_b64 = body.get("data").and_then(|v| v.as_str()).unwrap_or("");
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
        return err_json(StatusCode::BAD_REQUEST, "Invalid base64 image data", None, None);
    };
    let image = match RasterImage::from_bytes(bytes, MAX_COVER_BYTES) {
        Ok(image) => image,
        Err(RasterError::TooLarge) => {
            return err_json(StatusCode::PAYLOAD_TOO_LARGE, "Cover must be <= 5 MB", None, None);
        }
        Err(_) => return err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Unsupported cover image", None, None),
    };
    let ext = image.kind.extension();
    let file_name = format!("override-{}-{}.{ext}", manga_id, db::new_id());
    let dest = state.config.thumbnails_dir.join(&file_name);
    let _ = tokio::fs::create_dir_all(&state.config.thumbnails_dir).await;
    if let Err(e) = tokio::fs::write(&dest, &image.bytes).await {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Save cover failed: {e}"), None, None);
    }
    let rel_path = format!("/cache-assets/{file_name}");
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::upsert_manga_override_for_user(
            &conn,
            &manga_id,
            &json!({ "cover_path": rel_path }),
            uid.as_deref(),
        )
    })
    .await
    {
        Ok(Ok(rec)) => {
            state.announce("library");
            ok_json(rec).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn remove_manga_cover(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::upsert_manga_override_for_user(
            &conn,
            &manga_id,
            &json!({ "cover_path": Value::Null }),
            uid.as_deref(),
        )
    })
    .await
    {
        Ok(Ok(rec)) => {
            state.announce("library");
            ok_json(rec).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn migrate_manga_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(from_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let Some(to_id) = body.get("to_manga_id").and_then(|v| v.as_str()).map(ToString::to_string) else {
        return err_json(StatusCode::BAD_REQUEST, "to_manga_id is required", None, None);
    };
    if from_id == to_id {
        return err_json(
            StatusCode::BAD_REQUEST,
            "Cannot migrate a title onto itself",
            Some("VALIDATION_ERROR"),
            None,
        );
    }
    let opts_obj = body.get("options").filter(|v| v.is_object()).unwrap_or(&body);
    let options = db::MigrationOptions {
        remove_old: opts_obj
            .get("removeOld")
            .or_else(|| opts_obj.get("remove_old"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        move_history: opts_obj
            .get("moveHistory")
            .or_else(|| opts_obj.get("move_history"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
    };
    let db_path = state.config.db_path.clone();
    let check = tokio::task::spawn_blocking(move || -> Result<Result<Value, rusqlite::Error>, &'static str> {
        let conn = match db::open_db(&db_path) {
            Ok(c) => c,
            Err(e) => return Ok(Err(e)),
        };
        let from_exists: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM mangas WHERE id = ?1)", params![&from_id], |r| r.get(0))
            .unwrap_or(false);
        let to_exists: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM mangas WHERE id = ?1)", params![&to_id], |r| r.get(0))
            .unwrap_or(false);
        if !from_exists || !to_exists {
            return Err("NOT_FOUND");
        }
        Ok(db::migrate_manga_state_for_user(&conn, uid.as_deref(), &from_id, &to_id, options))
    })
    .await;

    match check {
        Ok(Ok(Ok(summary))) => {
            state.announce("library");
            ok_json(summary).into_response()
        }
        Ok(Err(_)) => err_json(StatusCode::NOT_FOUND, "Manga not found", Some("NOT_FOUND"), None),
        Ok(Ok(Err(e))) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_all_manga_links(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Vec<Value>> {
        let conn = db::open_db(&db_path)?;
        let primaries: Vec<String> = if let Some(u) = uid.as_deref() {
            let mut stmt = conn.prepare("SELECT DISTINCT primary_id FROM manga_links WHERE user_id = ?1")?;
            let rows: Vec<String> = stmt.query_map(params![u], |r| r.get(0))?.filter_map(Result::ok).collect();
            rows
        } else {
            let mut stmt = conn.prepare("SELECT DISTINCT primary_id FROM manga_links WHERE user_id IS NULL")?;
            let rows: Vec<String> = stmt.query_map([], |r| r.get(0))?.filter_map(Result::ok).collect();
            rows
        };
        let mut groups = Vec::new();
        for pid in primaries {
            if let Ok(g) = db::get_manga_links_for_user(&conn, uid.as_deref(), &pid) {
                groups.push(g);
            }
        }
        Ok(groups)
    })
    .await
    {
        Ok(Ok(groups)) => ok_json(Value::Array(groups)).into_response(),
        Ok(Err(_)) => ok_json(Value::Array(vec![])).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_manga_links_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::get_manga_links_for_user(&conn, uid.as_deref(), &manga_id)
    })
    .await
    {
        Ok(Ok(group)) => ok_json(group).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn link_manga_source_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(primary_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let Some(linked_id) = body.get("linked_manga_id").and_then(|v| v.as_str()).map(ToString::to_string) else {
        return err_json(StatusCode::BAD_REQUEST, "linked_manga_id is required", None, None);
    };
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let conn = db::open_db(&db_path)?;
        let id = db::new_id();
        let now = db::now_iso();
        let next_prio: i64 = if let Some(u) = uid.as_deref() {
            conn.query_row(
                "SELECT COALESCE(MAX(priority) + 1, 0) FROM manga_links WHERE primary_id = ?1 AND user_id = ?2",
                params![&primary_id, u],
                |r| r.get(0),
            )
            .unwrap_or(0)
        } else {
            conn.query_row(
                "SELECT COALESCE(MAX(priority) + 1, 0) FROM manga_links WHERE primary_id = ?1 AND user_id IS NULL",
                params![&primary_id],
                |r| r.get(0),
            )
            .unwrap_or(0)
        };
        conn.execute(
            "INSERT OR IGNORE INTO manga_links (id, user_id, primary_id, linked_id, priority, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![&id, uid.as_deref(), &primary_id, &linked_id, next_prio, &now],
        )?;
        db::get_manga_links_for_user(&conn, uid.as_deref(), &primary_id)
    })
    .await
    {
        Ok(Ok(group)) => {
            state.announce("library");
            ok_json(group).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn unlink_manga_source_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((primary_id, link_id)): AxumPath<(String, String)>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let conn = db::open_db(&db_path)?;
        conn.execute(
            "DELETE FROM manga_links WHERE id = ?1 AND primary_id = ?2 AND user_id IS ?3",
            params![&link_id, &primary_id, uid.as_deref()],
        )?;
        db::get_manga_links_for_user(&conn, uid.as_deref(), &primary_id)
    })
    .await
    {
        Ok(Ok(group)) => {
            state.announce("library");
            ok_json(group).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Library State ───────────────────────────────────────────────────────────

async fn get_library_state(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::get_library_states_for_user(&conn, uid.as_deref())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn patch_library_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let shelf_push = body
        .get("shelf_status")
        .or_else(|| body.get("status"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let score_push = body
        .get("score")
        .and_then(|v| v.as_f64())
        .filter(|s| s.is_finite())
        .map(|s| if s <= 10.0 { (s * 10.0).round() as i64 } else { s.round() as i64 });
    let db_path = state.config.db_path.clone();
    let uid_for_db = uid.clone();
    let mid_for_db = manga_id.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::upsert_library_state_for_user(&conn, &mid_for_db, &body, uid_for_db.as_deref())
    })
    .await
    {
        Ok(Ok(row)) => {
            state.announce("library");
            if let Some(u) = uid {
                if shelf_push.is_some() || score_push.is_some() {
                    let st = state.clone();
                    tokio::spawn(async move {
                        trackers::push_library_state_for_manga(
                            &st.guarded_http,
                            &st.direct_http,
                            &st.config.db_path,
                            &st.config.data_dir,
                            st.port,
                            &u,
                            &manga_id,
                            shelf_push,
                            score_push,
                        )
                        .await;
                    });
                }
            }
            ok_json(row).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Chapters ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ChapterSourceQuery {
    source: Option<String>,
}

async fn get_chapters_by_slug(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_slug): AxumPath<String>,
    Query(q): Query<ChapterSourceQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::get_chapters_for_manga_for_user(&conn, None, &manga_slug, q.source.as_deref(), uid.as_deref())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_recent_chapters(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::get_recent_chapters_for_user(&conn, uid.as_deref())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn mark_chapter_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((manga_slug, chapter_key)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let uid_for_db = uid.clone();
    let slug_for_db = manga_slug.clone();
    let key_for_db = chapter_key.clone();
    let source_hint = body
        .get("source")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<(usize, Option<(String, i64)>)> {
        let conn = db::open_db(&db_path)?;
        let count = db::update_chapter_state_for_user(
            &conn,
            uid_for_db.as_deref(),
            &slug_for_db,
            &key_for_db,
            &body,
            Some(true),
            None,
            None,
            None,
        )?;
        let tracker_info = if uid_for_db.is_some() {
            conn.query_row::<(Option<String>, f64), _, _>(
                "SELECT manga_id, chapter_number FROM chapters
                 WHERE manga_slug = ?1 AND source_chapter_key = ?2
                   AND (?3 IS NULL OR source = ?3)
                 LIMIT 1",
                params![&slug_for_db, &key_for_db, source_hint.as_deref()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok()
            .and_then(|(mid, num)| mid.map(|m| (m, num.floor() as i64)))
        } else {
            None
        };
        Ok((count, tracker_info))
    })
    .await
    {
        Ok(Ok((count, tracker_info))) => {
            state.announce("progress");
            if let (Some(u), Some((mid, progress))) = (uid, tracker_info) {
                if progress > 0 {
                    let st = state.clone();
                    tokio::spawn(async move {
                        trackers::push_progress_for_manga(
                            &st.guarded_http,
                            &st.direct_http,
                            &st.config.db_path,
                            &st.config.data_dir,
                            st.port,
                            &u,
                            &mid,
                            progress,
                        )
                        .await;
                    });
                }
            }
            ok_json(json!({ "count": count })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn mark_chapter_unread(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((manga_slug, chapter_key)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::update_chapter_state_for_user(&conn, uid.as_deref(), &manga_slug, &chapter_key, &body, Some(false), Some(0), None, None)
    })
    .await
    {
        Ok(Ok(count)) => {
            state.announce("progress");
            ok_json(json!({ "count": count })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn mark_chapter_by_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((manga_slug, chapter_key, page)): AxumPath<(String, String, i64)>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::update_chapter_state_for_user(&conn, uid.as_deref(), &manga_slug, &chapter_key, &body, None, Some(page), None, None)
    })
    .await
    {
        Ok(Ok(count)) => {
            state.announce("progress");
            ok_json(json!({ "count": count })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn save_chapter_position(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((manga_slug, chapter_key)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let pos = body.get("position_sec").and_then(|v| v.as_i64()).unwrap_or(0);
    let dur = body.get("duration_sec").and_then(|v| v.as_i64());
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::update_chapter_state_for_user(&conn, uid.as_deref(), &manga_slug, &chapter_key, &body, None, None, Some(pos), dur)
    })
    .await
    {
        Ok(Ok(count)) => {
            state.announce("progress");
            ok_json(json!({ "count": count })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn bulk_mark_chapters(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_slug): AxumPath<String>,
    Json(body): Json<Value>,
    is_read: bool,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let conn = db::open_db(&db_path)?;
        let chapters = body.get("chapters").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let manga_id = body.get("manga_id").and_then(|v| v.as_str()).map(ToString::to_string);
        let mut count = 0usize;
        let mut failed = Vec::<String>::new();
        for ch in chapters {
            let key = ch
                .get("id")
                .or_else(|| ch.get("source_chapter_key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut meta = ch.clone();
            if let (Some(obj), Some(ref mid)) = (meta.as_object_mut(), &manga_id) {
                obj.entry("manga_id".to_string()).or_insert(json!(mid));
            }
            if db::update_chapter_state_for_user(
                &conn,
                uid.as_deref(),
                &manga_slug,
                &key,
                &meta,
                Some(is_read),
                if is_read { None } else { Some(0) },
                None,
                None,
            )
            .is_ok()
            {
                count += 1;
            } else {
                failed.push(key);
            }
        }
        Ok(json!({ "count": count, "failed_source_chapter_keys": failed }))
    })
    .await
    {
        Ok(Ok(res)) => {
            state.announce("progress");
            ok_json(res).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn bulk_mark_read(
    state: State<AppState>,
    headers: HeaderMap,
    path: AxumPath<String>,
    body: Json<Value>,
) -> Response {
    bulk_mark_chapters(state, headers, path, body, true).await
}

async fn bulk_mark_unread(
    state: State<AppState>,
    headers: HeaderMap,
    path: AxumPath<String>,
    body: Json<Value>,
) -> Response {
    bulk_mark_chapters(state, headers, path, body, false).await
}

async fn add_chapter_as_history(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let conn = db::open_db(&db_path)?;
        let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let slug = body.get("manga_slug").and_then(|v| v.as_str()).unwrap_or("");
        let id = db::upsert_chapter_from_value(&conn, None, source, slug, &body)?;
        Ok(json!({ "id": id }))
    })
    .await
    {
        Ok(Ok(row)) => ok_json(row).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Categories ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct CategoryQuery {
    kind: Option<String>,
}

async fn get_categories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CategoryQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_categories_for_user(&conn, uid.as_deref(), q.kind.as_deref())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_category_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CategoryQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_category_state_for_user(&conn, uid.as_deref(), q.kind.as_deref())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn add_category_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let name = body
        .get("category_name")
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if name.trim().is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "category_name is required", None, None);
    }
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("manga")
        .to_string();
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::add_category_for_user(&conn, uid.as_deref(), &name, &kind)
    })
    .await
    {
        Ok(Ok(cat)) => {
            state.announce("library");
            ok_json(cat).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn update_category_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let name = body
        .get("category_name")
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::update_category_for_user(&conn, uid.as_deref(), &id, &name)
    })
    .await
    {
        Ok(Ok(Some(cat))) => {
            state.announce("library");
            ok_json(cat).into_response()
        }
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Category not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_category_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::delete_category_for_user(&conn, uid.as_deref(), &id)
    })
    .await
    {
        Ok(Ok(_)) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn put_category_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((category_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::set_category_membership_for_user(&conn, uid.as_deref(), &category_id, &manga_id, true)
    })
    .await
    {
        Ok(Ok(())) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_category_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((category_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::set_category_membership_for_user(&conn, uid.as_deref(), &category_id, &manga_id, false)
    })
    .await
    {
        Ok(Ok(())) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── History ─────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct HistoryQuery {
    limit: Option<i64>,
    offset: Option<i64>,
    page: Option<i64>,
}

async fn get_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HistoryQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let offset = q
        .offset
        .unwrap_or_else(|| (q.page.unwrap_or(1).max(1) - 1) * limit);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_history_for_user(&conn, uid.as_deref(), limit, offset)
    })
    .await
    {
        Ok(Ok(rows)) => Json(json!({
            "success": true,
            "message": "OK",
            "data": rows,
            "pagination": { "limit": limit, "offset": offset, "hasMore": (rows.len() as i64) == limit }
        }))
        .into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn add_history_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::add_history_for_user(&conn, uid.as_deref(), &body)
    })
    .await
    {
        Ok(Ok(rec)) => {
            if rec.get("manga_id").and_then(|v| v.as_str()).is_none() {
                let source = rec
                    .get("source")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let slug = rec
                    .get("manga_slug")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !source.is_empty() && !slug.is_empty() && source != "local" {
                    let hint_url = rec
                        .get("thumbnail_url")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    let hint_source_manga_id = rec
                        .get("source_manga_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    warm_history_thumbnail_bg(
                        state.clone(),
                        source,
                        slug,
                        hint_url,
                        hint_source_manga_id,
                    );
                }
            }
            state.announce("progress");
            ok_json(rec).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_history_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::delete_history_for_user(&conn, uid.as_deref(), &id)
    })
    .await
    {
        Ok(Ok(_)) => {
            state.announce("progress");
            ok_json(Value::Null).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn delete_history_many(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let ids: Vec<String> = body
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
        .unwrap_or_default();
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<usize> {
        let conn = db::open_db(&db_path)?;
        let mut total = 0;
        for id in ids {
            total += db::delete_history_for_user(&conn, uid.as_deref(), &id)?;
        }
        Ok(total)
    })
    .await
    {
        Ok(Ok(deleted)) => {
            state.announce("progress");
            ok_json(json!({ "deleted": deleted })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Sources & Sandboxed Extension Execution ─────────────────────────────────

async fn get_sources(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let specs = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_source_specs(&conn)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .unwrap_or_default();

    let mut list: Vec<Value> = specs
        .into_iter()
        .map(|s| {
            json!({
                "id": s.source_key,
                "name": s.name,
                "lang": s.lang,
                "base_url": s.base_url,
                "isNSFW": s.is_nsfw,
                "kind": s.kind,
                "provider": "extension",
                "icon_url": format!("/api/extensions/installed/{}/icon", s.installed_id),
            })
        })
        .collect();

    // Append live Anime Engine (`aniyomi-*`) and Suwayomi (`suwayomi-*`) sources when running.
    let (mut anime_srcs, mut suw_srcs) = tokio::join!(
        state.engines.list_anime_sources(),
        state.engines.list_suwayomi_sources()
    );

    // Enrich APK sources that lack an explicit icon_url/repo using enabled aniyomi/mihon repositories.
    let db_path_repos = state.config.db_path.clone();
    let repo_urls: Vec<(String, String)> = tokio::task::spawn_blocking(move || {
        let Ok(conn) = db::open_db(&db_path_repos) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT format, url FROM extension_repositories WHERE enabled = 1 AND format IN ('aniyomi', 'mihon') ORDER BY added_at ASC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect()
    })
    .await
    .unwrap_or_default();

    let first_aniyomi_repo = repo_urls
        .iter()
        .find(|(fmt, _)| fmt == "aniyomi")
        .map(|(_, url)| url.as_str());
    let first_mihon_repo = repo_urls
        .iter()
        .find(|(fmt, _)| fmt == "mihon")
        .map(|(_, url)| url.as_str());

    for src in &mut anime_srcs {
        if let Some(obj) = src.as_object_mut() {
            if obj.get("repo").and_then(|v| v.as_str()).is_none() {
                if let Some(repo) = first_aniyomi_repo {
                    obj.insert("repo".to_string(), json!(repo));
                }
            }
            if obj.get("icon_url").and_then(|v| v.as_str()).is_none() {
                if let (Some(repo), Some(pkg)) = (
                    obj.get("repo").and_then(|v| v.as_str()),
                    obj.get("pkg").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                ) {
                    if let Some(icon) = extensions::resolve_apk_icon_url(repo, &Value::Null, pkg) {
                        obj.insert("icon_url".to_string(), json!(icon));
                    }
                }
            }
        }
    }
    for src in &mut suw_srcs {
        if let Some(obj) = src.as_object_mut() {
            if obj.get("repo").and_then(|v| v.as_str()).is_none() {
                if let Some(repo) = first_mihon_repo {
                    obj.insert("repo".to_string(), json!(repo));
                }
            }
            if obj.get("icon_url").and_then(|v| v.as_str()).is_none() {
                if let (Some(repo), Some(pkg)) = (
                    obj.get("repo").and_then(|v| v.as_str()),
                    obj.get("pkg").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                ) {
                    if let Some(icon) = extensions::resolve_apk_icon_url(repo, &Value::Null, pkg) {
                        obj.insert("icon_url".to_string(), json!(icon));
                    }
                }
            }
        }
    }

    list.extend(anime_srcs);
    list.extend(suw_srcs);
    list.extend(torrents::list_torrent_sources(&state.config.data_dir));

    ok_json(Value::Array(list)).into_response()
}

async fn get_all_capabilities(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let specs = match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_source_specs(&conn)
    })
    .await
    {
        Ok(Ok(s)) => s,
        _ => vec![],
    };

    let mut out = HashMap::new();
    for spec in specs {
        if let Some(cached) = state.sandbox.read_cached_capabilities(&spec.source_code_hash) {
            out.insert(spec.source_key, cached);
        } else if let Ok(caps) = state.sandbox.call(&spec, "getCapabilities", vec![]).await {
            out.insert(spec.source_key, caps);
        }
    }
    let (anime_srcs, suw_srcs) = tokio::join!(
        state.engines.list_anime_sources(),
        state.engines.list_suwayomi_sources()
    );
    let torrent_srcs = torrents::list_torrent_sources(&state.config.data_dir);
    for s in anime_srcs.into_iter().chain(suw_srcs.into_iter()).chain(torrent_srcs.into_iter()) {
        if let Some(id) = s.get("id").and_then(|v| v.as_str()) {
            let latest = s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true);
            let is_torrent = id.starts_with("torrent-");
            out.insert(
                id.to_string(),
                json!({
                    "latest": latest,
                    "search": true,
                    "filters": !is_torrent,
                    "languageFilter": false,
                    "urlSearch": false,
                    "nativePagination": !is_torrent,
                }),
            );
        }
    }
    ok_json(json!(out)).into_response()
}

async fn get_source_capabilities(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Response {
    if source_id.starts_with("torrent-") {
        return ok_json(json!({
            "latest": true,
            "search": true,
            "filters": false,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": false,
        }))
        .into_response();
    }
    if source_id.starts_with("aniyomi-") {
        let srcs = state.engines.list_anime_sources().await;
        let latest = srcs
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(source_id.as_str()))
            .and_then(|s| s.get("supportsLatest").and_then(|v| v.as_bool()))
            .unwrap_or(true);
        return ok_json(json!({
            "latest": latest,
            "search": true,
            "filters": true,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": true,
        }))
        .into_response();
    }
    if source_id.starts_with("suwayomi-") {
        let srcs = state.engines.list_suwayomi_sources().await;
        let latest = srcs
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(source_id.as_str()))
            .and_then(|s| s.get("supportsLatest").and_then(|v| v.as_bool()))
            .unwrap_or(true);
        return ok_json(json!({
            "latest": latest,
            "search": true,
            "filters": true,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": true,
        }))
        .into_response();
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "getCapabilities", vec![]).await {
        Ok(caps) => ok_json(caps).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct CatalogueQuery {
    category: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
    query: Option<String>,
    filters: Option<String>,
}

fn parse_filters(raw: Option<String>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

fn build_page_request(cursor: Option<&str>, limit: Option<i64>) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("limit".to_string(), json!(limit.unwrap_or(20)));
    if let Some(c) = cursor.filter(|s| !s.is_empty()) {
        map.insert("cursor".to_string(), json!(c));
    }
    Value::Object(map)
}

async fn engine_err_response(state: &AppState, source_id: &str, op: &str, msg: &str) -> Response {
    let lower = msg.to_ascii_lowercase();
    let explicit_challenge = lower.contains("cloudflare")
        || lower.contains("webview (kcef)")
        || lower.contains("challenge")
        || lower.contains("no browser check has been passed")
        || lower.contains("cf_clearance");
    let mut promoted_from_clearance = false;
    let (status, code) = if explicit_challenge {
        (StatusCode::FORBIDDEN, "CHALLENGE_REQUIRED")
    } else if lower.contains("timed out") || lower.contains("timeout") {
        (StatusCode::GATEWAY_TIMEOUT, "TIMEOUT")
    } else if lower.contains("429") || lower.contains("rate limit") {
        (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED")
    } else if lower.contains("no longer has this source") || lower.contains("not found") {
        (StatusCode::NOT_FOUND, "NOT_FOUND")
    } else if state
        .engines
        .engine_asked_for_clearance_for_source(source_id)
        .await
    {
        promoted_from_clearance = true;
        (StatusCode::FORBIDDEN, "CHALLENGE_REQUIRED")
    } else {
        (StatusCode::BAD_GATEWAY, "UPSTREAM_ERROR")
    };
    state.source_health.record_outcome(source_id, op, Some(code));
    let out_msg = if promoted_from_clearance {
        "This site wants a Cloudflare check. Pass it once in the browser window the app opens, and try again."
    } else {
        msg
    };
    err_json(status, out_msg, Some(code), None)
}

async fn source_catalogue_page(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let category = q.category.as_deref().filter(|s| !s.is_empty()).unwrap_or("latest");
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            None,
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        let mode = if category == "latest" { "latest" } else { "popular" };
        return match state
            .engines
            .anime_source_page(raw_id, mode, None, q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        let mode = if category == "latest" { "LATEST" } else { "POPULAR" };
        return match state
            .engines
            .suwayomi_source_browse(raw_id, mode, None, q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let page_req = build_page_request(q.cursor.as_deref(), q.limit);
    let args = vec![json!(category), page_req, filters];
    match state.sandbox.call(&spec, "fetchMangaPage", args).await {
        Ok(v) => {
            state.source_health.record_outcome(&source_id, "browse", None);
            ok_json(v).into_response()
        }
        Err(err) => {
            state.source_health.record_outcome(
                &source_id,
                "browse",
                Some(err.code.as_deref().unwrap_or("UNCLASSIFIED")),
            );
            source_err_response(err)
        }
    }
}

async fn source_search_page(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let query = q.query.as_deref().unwrap_or("");
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            Some(query),
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state
            .engines
            .anime_source_page(raw_id, "search", Some(query), q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state
            .engines
            .suwayomi_source_browse(raw_id, "SEARCH", Some(query), q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let page_req = build_page_request(q.cursor.as_deref(), q.limit);
    let args = vec![json!(query), page_req, filters];
    match state.sandbox.call(&spec, "searchMangaPage", args).await {
        Ok(v) => {
            state.source_health.record_outcome(&source_id, "browse", None);
            ok_json(v).into_response()
        }
        Err(err) => {
            state.source_health.record_outcome(
                &source_id,
                "browse",
                Some(err.code.as_deref().unwrap_or("UNCLASSIFIED")),
            );
            source_err_response(err)
        }
    }
}

async fn source_manga_legacy(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            None,
        )
        .await
        {
            Ok(v) => ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        let mode = if q.category.as_deref() == Some("latest") { "latest" } else { "popular" };
        return match state
            .engines
            .anime_source_page(raw_id, mode, None, None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        let mode = if q.category.as_deref() == Some("latest") { "LATEST" } else { "POPULAR" };
        return match state
            .engines
            .suwayomi_source_browse(raw_id, mode, None, None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = json!({ "limit": q.limit.unwrap_or(20), "offset": q.offset.unwrap_or(0) });
    match state
        .sandbox
        .call(&spec, "fetchManga", vec![json!(q.category), pag, filters])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_search_legacy(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            q.query.as_deref(),
        )
        .await
        {
            Ok(v) => ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state
            .engines
            .anime_source_page(raw_id, "search", q.query.as_deref(), None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state
            .engines
            .suwayomi_source_browse(raw_id, "SEARCH", q.query.as_deref(), None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = json!({ "limit": q.limit.unwrap_or(20), "offset": q.offset.unwrap_or(0) });
    match state
        .sandbox
        .call(&spec, "searchManga", vec![json!(q.query), pag, filters])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_manga_details(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::torrent_source_details(
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            &manga_id,
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state
        .sandbox
        .call(&spec, "fetchMangaDetails", vec![json!(manga_id)])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_manga_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                let thumb = v
                    .get("thumbnail_url")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                ok_json(json!({ "thumbnail_url": thumb })).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                let thumb = v
                    .get("thumbnail_url")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                ok_json(json!({ "thumbnail_url": thumb })).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state
        .sandbox
        .call(&spec, "fetchMangaThumbnail", vec![json!(manga_id)])
        .await
    {
        Ok(v) => ok_json(json!({ "thumbnail_url": v })).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct ChapterPagesQuery {
    manga_slug: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn source_chapter_pages(
    State(state): State<AppState>,
    AxumPath((source_id, chapter_id)): AxumPath<(String, String)>,
    Query(q): Query<ChapterPagesQuery>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_pages(raw_id, &chapter_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = if q.limit.is_some() || q.offset.is_some() {
        json!({ "limit": q.limit, "offset": q.offset })
    } else {
        Value::Null
    };
    match state
        .sandbox
        .call(
            &spec,
            "fetchChapterPages",
            vec![json!(chapter_id), json!(q.manga_slug), pag],
        )
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct EpisodeStreamsQuery {
    manga_slug: Option<String>,
    first: Option<String>,
}

async fn source_episode_streams(
    State(state): State<AppState>,
    AxumPath((source_id, episode_id)): AxumPath<(String, String)>,
    Query(q): Query<EpisodeStreamsQuery>,
) -> Response {
    let mut val = if source_id.starts_with("torrent-") {
        match torrents::torrent_episode_streams(&episode_id) {
            Ok(v) => v,
            Err(msg) => return err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        }
    } else if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        match state
            .engines
            .anime_source_videos(raw_id, &episode_id, q.first.as_deref() == Some("1"))
            .await
        {
            Ok(v) => v,
            Err(msg) => return engine_err_response(&state, &source_id, "browse", &msg).await,
        }
    } else {
        let spec = match state.resolve_source(&source_id).await {
            Ok(s) => s,
            Err(r) => return r,
        };
        let opts = if q.first.as_deref() == Some("1") {
            json!({ "firstOnly": true })
        } else {
            Value::Null
        };
        match state
            .sandbox
            .call(
                &spec,
                "fetchEpisodeStreams",
                vec![json!(episode_id), json!(q.manga_slug), opts],
            )
            .await
        {
            Ok(v) => v,
            Err(err) => return source_err_response(err),
        }
    };

    // Treat 0 streams as a clean 404 so fast-start & the player surface a clear error immediately.
    if val
        .get("streams")
        .and_then(|v| v.as_array())
        .is_none_or(|a| a.is_empty())
    {
        return err_json(
            StatusCode::NOT_FOUND,
            "No playable streams were found for this episode. Try another source or retry later.",
            Some("NOT_FOUND"),
            None,
        );
    }

    // Wrap stream & subtitle URLs in short-lived signed tickets served by `/api/source/media-proxy`.
    let mut tickets = state.media_tickets.lock().await;
    tickets.retain(|_, t| t.created_at.elapsed() < Duration::from_secs(8 * 3600));
    let mut default_sub_headers: HashMap<String, String> = HashMap::new();
    if let Some(streams) = val.get("streams").and_then(|v| v.as_array()) {
        for s in streams {
            if let Some(h) = s
                .get("headers")
                .and_then(|v| serde_json::from_value::<HashMap<String, String>>(v.clone()).ok())
            {
                if !h.is_empty() {
                    default_sub_headers = h;
                    break;
                }
            }
        }
    }
    for (field, kind) in [
        ("streams", MediaTicketKind::Stream),
        ("subtitles", MediaTicketKind::Subtitle),
    ] {
        if let Some(arr) = val.get_mut(field).and_then(|v| v.as_array_mut()) {
            for item in arr.iter_mut() {
                let Some(raw_url) = item.get("url").and_then(|v| v.as_str()).map(ToString::to_string) else {
                    continue;
                };
                if kind == MediaTicketKind::Stream {
                    // Guarantee `type` ("hls" | "mp4") is always present for EpisodePlayer.
                    if item.get("type").and_then(|v| v.as_str()).is_none() {
                        let is_hls = item.get("isHls").and_then(|v| v.as_bool()).unwrap_or(false)
                            || raw_url.to_ascii_lowercase().contains("m3u8");
                        if let Some(obj) = item.as_object_mut() {
                            obj.insert("type".to_string(), json!(if is_hls { "hls" } else { "mp4" }));
                        }
                    }
                }
                if raw_url.starts_with('/') {
                    continue;
                }
                let mut headers: HashMap<String, String> = item
                    .get("headers")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                if kind == MediaTicketKind::Subtitle && headers.is_empty() {
                    headers = default_sub_headers.clone();
                }
                let audio_tracks: Vec<MediaTicketAudioTrack> = if kind == MediaTicketKind::Stream {
                    item.get("audioTracks")
                        .and_then(|v| v.as_array())
                        .map(|tracks| {
                            tracks
                                .iter()
                                .filter_map(|t| {
                                    let tu = t.get("url").and_then(|v| v.as_str())?.trim();
                                    if tu.is_empty() {
                                        return None;
                                    }
                                    let th = t
                                        .get("headers")
                                        .and_then(|v| {
                                            serde_json::from_value::<HashMap<String, String>>(v.clone()).ok()
                                        })
                                        .filter(|h| !h.is_empty())
                                        .unwrap_or_else(|| headers.clone());
                                    Some(MediaTicketAudioTrack {
                                        url: tu.to_string(),
                                        lang: t
                                            .get("lang")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("Audio")
                                            .to_string(),
                                        headers: th,
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                } else {
                    vec![]
                };
                let token = db::new_id();
                insert_media_ticket(
                    &mut tickets,
                    token.clone(),
                    MediaTicket {
                        url: raw_url,
                        kind,
                        headers,
                        audio_tracks,
                        created_at: Instant::now(),
                    },
                );
                if let Some(obj) = item.as_object_mut() {
                    obj.insert(
                        "url".to_string(),
                        json!(format!("/api/source/media-proxy?t={token}")),
                    );
                    obj.remove("headers");
                    obj.remove("audioTracks");
                    if kind == MediaTicketKind::Subtitle {
                        obj.insert("format".to_string(), json!("vtt"));
                    }
                }
            }
        }
    }
    ok_json(val).into_response()
}

#[derive(Deserialize)]
struct MediaProxyQuery {
    t: String,
    audio: Option<String>,
}

const DEFAULT_MEDIA_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async fn media_proxy(
    State(state): State<AppState>,
    method: Method,
    Query(q): Query<MediaProxyQuery>,
    req_headers: HeaderMap,
) -> Response {
    let ticket = {
        let guard = state.media_tickets.lock().await;
        guard.get(&q.t).cloned()
    };
    let Some(ticket) = ticket else {
        return err_json(
            StatusCode::FORBIDDEN,
            "This video link has expired. Reopen the episode.",
            None,
            None,
        );
    };
    let parsed = match ssrf::validate_public_http_url(&ticket.url).await {
        Ok(u) => u,
        Err(msg) => return err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    };
    let is_head = method == Method::HEAD;
    let audio_compat = q.audio.as_deref() == Some("compat");
    let compat_suffix = if audio_compat { "&audio=compat" } else { "" };

    // Demuxed HLS stream (video playlist + external audio renditions): synthesize a master playlist.
    if ticket.kind == MediaTicketKind::Stream && !ticket.audio_tracks.is_empty() {
        for track in &ticket.audio_tracks {
            if let Err(msg) = ssrf::validate_public_http_url(&track.url).await {
                return err_json(StatusCode::BAD_REQUEST, &msg, None, None);
            }
        }
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        if is_head {
            return (StatusCode::OK, out_headers).into_response();
        }
        let mut tickets = state.media_tickets.lock().await;
        let mut lines = vec!["#EXTM3U".to_string(), "#EXT-X-VERSION:3".to_string()];
        for (i, track) in ticket.audio_tracks.iter().enumerate() {
            let label = track
                .lang
                .replace(['\r', '\n', '"'], " ")
                .trim()
                .to_string();
            let label = if label.is_empty() {
                format!("Audio {}", i + 1)
            } else {
                label
            };
            let audio_tok = db::new_id();
            insert_media_ticket(
                &mut tickets,
                audio_tok.clone(),
                MediaTicket {
                    url: track.url.clone(),
                    kind: MediaTicketKind::Stream,
                    headers: track.headers.clone(),
                    audio_tracks: vec![],
                    created_at: Instant::now(),
                },
            );
            let is_default = if i == 0 { "YES" } else { "NO" };
            lines.push(format!(
                "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{label}\",LANGUAGE=\"{label}\",DEFAULT={is_default},AUTOSELECT=YES,URI=\"/api/source/media-proxy?t={audio_tok}{compat_suffix}\""
            ));
        }
        let video_tok = db::new_id();
        insert_media_ticket(
            &mut tickets,
            video_tok.clone(),
            MediaTicket {
                url: ticket.url.clone(),
                kind: MediaTicketKind::Stream,
                headers: ticket.headers.clone(),
                audio_tracks: vec![],
                created_at: Instant::now(),
            },
        );
        drop(tickets);
        lines.push("#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO=\"audio\"".to_string());
        lines.push(format!("/api/source/media-proxy?t={video_tok}{compat_suffix}"));
        let body = format!("{}\n", lines.join("\n"));
        return (StatusCode::OK, out_headers, body).into_response();
    }

    let build_upstream = |use_head: bool| {
        let mut req = if use_head {
            state.guarded_http.head(parsed.clone())
        } else {
            state.guarded_http.get(parsed.clone())
        };
        let mut has_ua = false;
        for (k, v) in &ticket.headers {
            let lk = k.to_ascii_lowercase();
            if !matches!(lk.as_str(), "referer" | "origin" | "user-agent") {
                continue;
            }
            if lk == "user-agent" {
                has_ua = true;
            }
            if let (Ok(name), Ok(val)) =
                (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
            {
                req = req.header(name, val);
            }
        }
        if !has_ua {
            req = req.header(header::USER_AGENT, DEFAULT_MEDIA_UA);
        }
        req = req.header(header::ACCEPT, "*/*");
        if ticket.kind == MediaTicketKind::Stream {
            if let Some(range) = req_headers.get(header::RANGE) {
                req = req.header(header::RANGE, range);
            }
        }
        req
    };

    let resp = match if is_head {
        match ssrf::send_public_get(&state.guarded_http, build_upstream(true)).await {
            Ok(r) if r.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED
                || r.status() == reqwest::StatusCode::NOT_IMPLEMENTED =>
            {
                ssrf::send_public_get(&state.guarded_http, build_upstream(false)).await
            }
            other => other,
        }
    } else {
        ssrf::send_public_get(&state.guarded_http, build_upstream(false)).await
    } {
        Ok(r) => r,
        Err(e) => {
            return err_json(
                StatusCode::BAD_GATEWAY,
                &format!("The video host could not be reached: {e}"),
                None,
                None,
            );
        }
    };

    let status_u16 = resp.status().as_u16();
    if status_u16 == 416 {
        let mut out_headers = HeaderMap::new();
        if let Some(cr) = resp.headers().get(header::CONTENT_RANGE) {
            out_headers.insert(header::CONTENT_RANGE, cr.clone());
        }
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (StatusCode::RANGE_NOT_SATISFIABLE, out_headers).into_response();
    }
    if !(200..300).contains(&status_u16) {
        if status_u16 == 404 || status_u16 == 410 {
            return err_json(
                StatusCode::NOT_FOUND,
                "The video host no longer has this file",
                None,
                None,
            );
        }
        return err_json(
            StatusCode::BAD_GATEWAY,
            &format!("The video host answered {status_u16}"),
            None,
            None,
        );
    }

    let status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::OK);
    let final_url = resp.url().clone();
    let raw_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    if is_head {
        let mut out_headers = HeaderMap::new();
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        if ticket.kind == MediaTicketKind::Subtitle {
            out_headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/vtt; charset=utf-8"),
            );
            out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return (StatusCode::OK, out_headers).into_response();
        }
        let safe_ct = safe_media_content_type(raw_ct.as_deref());
        let is_pl = safe_ct == "application/vnd.apple.mpegurl";
        out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
        for h in [
            header::CONTENT_LENGTH,
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
        ] {
            if is_pl && h == header::CONTENT_LENGTH {
                continue;
            }
            if let Some(v) = resp.headers().get(&h) {
                out_headers.insert(h, v.clone());
            }
        }
        if !is_pl && !out_headers.contains_key(header::ACCEPT_RANGES) {
            out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        }
        out_headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(if is_pl { "no-store" } else { "private, max-age=3600" }),
        );
        return (status, out_headers).into_response();
    }

    // Subtitles: convert SRT/ASS/SSA to WebVTT so HTML5 <track> renders them natively.
    if ticket.kind == MediaTicketKind::Subtitle {
        const MAX_SUBTITLE_BYTES: usize = 4 * 1024 * 1024;
        if resp.content_length().is_some_and(|n| n > MAX_SUBTITLE_BYTES as u64) {
            return err_json(StatusCode::BAD_GATEWAY, "Subtitle too large", None, None);
        }
        let mut resp = resp;
        let mut bytes = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.len() > MAX_SUBTITLE_BYTES - bytes.len() {
                        return err_json(StatusCode::BAD_GATEWAY, "Subtitle too large", None, None);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return err_json(
                        StatusCode::BAD_GATEWAY,
                        &format!("Subtitle read failed: {e}"),
                        None,
                        None,
                    );
                }
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let vtt = to_webvtt(&text);
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/vtt; charset=utf-8"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (status, out_headers, vtt).into_response();
    }

    // Peek the first bytes of the stream so disguised HLS playlists (e.g. `.txt`/`.png` or
    // extensionless URLs serving `#EXTM3U` with `text/plain` or `application/octet-stream`)
    // are always rewritten to signed proxy tickets and served as `application/vnd.apple.mpegurl`.
    let mut passthrough_headers = HeaderMap::new();
    for h in [
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(v) = resp.headers().get(&h) {
            passthrough_headers.insert(h, v.clone());
        }
    }

    let mut byte_stream = resp.bytes_stream();
    let mut prefix: Vec<u8> = Vec::with_capacity(64);
    while prefix.len() < 32 {
        match byte_stream.next().await {
            Some(Ok(chunk)) => prefix.extend_from_slice(&chunk),
            Some(Err(e)) => {
                return err_json(
                    StatusCode::BAD_GATEWAY,
                    &format!("Media stream read failed: {e}"),
                    None,
                    None,
                );
            }
            None => break,
        }
    }

    if is_hls_playlist(&prefix) {
        const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;
        while let Some(next) = byte_stream.next().await {
            match next {
                Ok(chunk) => {
                    if prefix.len() + chunk.len() > MAX_PLAYLIST_BYTES {
                        return err_json(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "The video host sent an oversized playlist",
                            None,
                            None,
                        );
                    }
                    prefix.extend_from_slice(&chunk);
                }
                Err(e) => {
                    return err_json(
                        StatusCode::BAD_GATEWAY,
                        &format!("Playlist read failed: {e}"),
                        None,
                        None,
                    );
                }
            }
        }
        let text = String::from_utf8_lossy(&prefix);
        let mut tickets = state.media_tickets.lock().await;
        let parent_headers = ticket.headers.clone();
        let rewritten = media_proxy::rewrite_hls_playlist_compat(
            &text,
            &final_url,
            audio_compat,
            |abs_url| {
                let tok = db::new_id();
                insert_media_ticket(
                    &mut tickets,
                    tok.clone(),
                    MediaTicket {
                        url: abs_url,
                        kind: MediaTicketKind::Stream,
                        headers: parent_headers.clone(),
                        audio_tracks: vec![],
                        created_at: Instant::now(),
                    },
                );
                tok
            },
        );
        drop(tickets);
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (status, out_headers, rewritten).into_response();
    }

    let safe_ct = safe_media_content_type(raw_ct.as_deref());
    if audio_compat && (safe_ct == "video/mp2t" || safe_ct == "video/mp4" || safe_ct == "application/octet-stream") {
        const MAX_COMPAT_SEG_BYTES: usize = 32 * 1024 * 1024;
        let mut buf = prefix;
        let mut within_limit = buf.len() <= MAX_COMPAT_SEG_BYTES;
        if within_limit {
            while let Some(next) = byte_stream.next().await {
                match next {
                    Ok(chunk) => {
                        if buf.len() + chunk.len() > MAX_COMPAT_SEG_BYTES {
                            within_limit = false;
                            break;
                        }
                        buf.extend_from_slice(&chunk);
                    }
                    Err(e) => {
                        return err_json(
                            StatusCode::BAD_GATEWAY,
                            &format!("Media segment read failed: {e}"),
                            None,
                            None,
                        );
                    }
                }
            }
        }
        if within_limit {
            let is_mp4 = safe_ct == "video/mp4"
                || buf.len() >= 8 && &buf[4..8] == b"ftyp";
            let final_bytes = media_proxy::transcode_compat_audio(&buf, is_mp4)
                .await
                .unwrap_or(buf);
            let mut out_headers = HeaderMap::new();
            out_headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(if is_mp4 { "video/mp4" } else { "video/mp2t" }),
            );
            out_headers.insert(header::CONTENT_LENGTH, HeaderValue::from(final_bytes.len()));
            out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
            out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
            return (status, out_headers, final_bytes).into_response();
        }
        // Oversized segment falls through without transcode
        let mut out_headers = passthrough_headers;
        out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        let prefix_chunk = axum::body::Bytes::from(buf);
        let combined = stream::once(async move { Ok::<_, reqwest::Error>(prefix_chunk) }).chain(byte_stream);
        return (status, out_headers, Body::from_stream(combined)).into_response();
    }
    let mut out_headers = passthrough_headers;
    out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
    if !out_headers.contains_key(header::ACCEPT_RANGES) {
        out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    let prefix_chunk = axum::body::Bytes::from(prefix);
    let combined = stream::once(async move { Ok::<_, reqwest::Error>(prefix_chunk) }).chain(byte_stream);
    (status, out_headers, Body::from_stream(combined)).into_response()
}

async fn source_filters(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_filters(raw_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_filters(raw_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "getFilters", vec![]).await {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn fetch_manga_updates_impl(
    state: &AppState,
    source_id: &str,
    manga_slug: &str,
    manga_id_hint: Option<&str>,
) -> Value {
    let db_path = state.config.db_path.clone();
    let sid_lookup = source_id.to_string();
    let slug_lookup = manga_slug.to_string();
    let hint_lookup = manga_id_hint.map(ToString::to_string);
    let (resolved_manga_id, manga_title) = tokio::task::spawn_blocking(move || {
        let Ok(conn) = db::open_db(&db_path) else {
            return (hint_lookup, slug_lookup);
        };
        if let Some(ref mid) = hint_lookup {
            if let Ok(title) = conn.query_row::<String, _, _>(
                "SELECT title FROM mangas WHERE id = ?1",
                params![mid],
                |r| r.get(0),
            ) {
                return (Some(mid.clone()), title);
            }
        }
        if let Ok((id, title)) = conn.query_row::<(String, String), _, _>(
            "SELECT id, title FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
            params![&sid_lookup, &slug_lookup],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ) {
            return (Some(id), title);
        }
        (hint_lookup, slug_lookup)
    })
    .await
    .unwrap_or_else(|_| (manga_id_hint.map(ToString::to_string), manga_slug.to_string()));

    let fetch_res: Result<(Vec<Value>, Option<Value>), (String, String)> =
        if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
            match state.engines.suwayomi_source_details(raw_id, manga_slug).await {
                Ok(details) => {
                    let chs = details
                        .get("chapters")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    Ok((chs, Some(details)))
                }
                Err(msg) => {
                    let code = if msg.to_ascii_lowercase().contains("cloudflare")
                        || msg.to_ascii_lowercase().contains("challenge")
                        || state
                            .engines
                            .engine_asked_for_clearance_for_source(source_id)
                            .await
                    {
                        "CHALLENGE_REQUIRED"
                    } else if msg.to_ascii_lowercase().contains("timeout") {
                        "TIMEOUT"
                    } else {
                        "UPSTREAM_ERROR"
                    };
                    Err((code.to_string(), msg))
                }
            }
        } else if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
            match state.engines.anime_source_details(raw_id, manga_slug).await {
                Ok(details) => {
                    let chs = details
                        .get("chapters")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    Ok((chs, Some(details)))
                }
                Err(msg) => {
                    let code = if msg.to_ascii_lowercase().contains("cloudflare")
                        || msg.to_ascii_lowercase().contains("challenge")
                        || state
                            .engines
                            .engine_asked_for_clearance_for_source(source_id)
                            .await
                    {
                        "CHALLENGE_REQUIRED"
                    } else if msg.to_ascii_lowercase().contains("timeout") {
                        "TIMEOUT"
                    } else {
                        "UPSTREAM_ERROR"
                    };
                    Err((code.to_string(), msg))
                }
            }
        } else {
            match state.resolve_source(source_id).await {
                Ok(spec) => match state
                    .sandbox
                    .call(&spec, "fetchMangaUpdates", vec![json!(manga_slug)])
                    .await
                {
                    Ok(v) => Ok((v.as_array().cloned().unwrap_or_default(), None)),
                    Err(err) => Err((
                        err.code.unwrap_or_else(|| "UNCLASSIFIED".to_string()),
                        err.message,
                    )),
                },
                Err(_) => Err((
                    "NOT_FOUND".to_string(),
                    format!("Source \"{source_id}\" is not installed"),
                )),
            }
        };

    match fetch_res {
        Ok((chapters, details_opt)) => {
            let db_path = state.config.db_path.clone();
            let sid = source_id.to_string();
            let slug = manga_slug.to_string();
            let mid = resolved_manga_id.clone();
            let title_for_log = manga_title.clone();
            let sync_out = tokio::task::spawn_blocking(move || -> (usize, Vec<Value>, String) {
                let Ok(conn) = db::open_db(&db_path) else {
                    return (0, vec![], String::new());
                };
                let existing_keys: std::collections::HashSet<String> = conn
                    .prepare(
                        "SELECT source_chapter_key FROM chapters WHERE source = ?1 AND manga_slug = ?2",
                    )
                    .ok()
                    .and_then(|mut s| {
                        s.query_map(params![&sid, &slug], |r| r.get::<_, String>(0))
                            .ok()
                            .map(|rows| rows.filter_map(Result::ok).collect())
                    })
                    .unwrap_or_default();

                let mut added_list = Vec::new();
                for ch in &chapters {
                    let key = ch
                        .get("source_chapter_key")
                        .or_else(|| ch.get("id"))
                        .or_else(|| ch.get("key"))
                        .or_else(|| ch.get("url"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let is_new = !key.is_empty() && !existing_keys.contains(key);
                    if db::upsert_chapter_from_value(&conn, mid.as_deref(), &sid, &slug, ch).is_ok()
                        && is_new
                    {
                        added_list.push(json!({
                            "source_chapter_key": key,
                            "chapter_number": ch.get("chapter_number").or_else(|| ch.get("number")).and_then(|v| v.as_f64()).unwrap_or(0.0),
                            "name": ch.get("name").or_else(|| ch.get("title")).cloned().unwrap_or(Value::Null),
                        }));
                    }
                }

                let mut thumb = String::new();
                if let (Some(ref m_id), Some(ref det)) = (&mid, &details_opt) {
                    let new_thumb = det
                        .get("thumbnail_url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let new_author = det
                        .get("author")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let new_status = det
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let new_desc = det
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if !new_thumb.is_empty() {
                        thumb = new_thumb.to_string();
                        let _ = conn.execute(
                            "UPDATE mangas SET thumbnail_url = ?1, updated_at = ?2 WHERE id = ?3",
                            params![new_thumb, db::now_iso(), m_id],
                        );
                    }
                    if !new_author.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET author = ?1 WHERE id = ?2 AND (author IS NULL OR author = '' OR author = 'Unknown')",
                            params![new_author, m_id],
                        );
                    }
                    if !new_status.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET status = ?1 WHERE id = ?2",
                            params![new_status, m_id],
                        );
                    }
                    if !new_desc.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET description = ?1 WHERE id = ?2 AND (description IS NULL OR description = '')",
                            params![new_desc, m_id],
                        );
                    }
                }
                if thumb.is_empty() {
                    if let Some(ref m_id) = mid {
                        thumb = conn
                            .query_row::<String, _, _>(
                                "SELECT COALESCE(thumbnail_url, '') FROM mangas WHERE id = ?1",
                                params![m_id],
                                |r| r.get(0),
                            )
                            .unwrap_or_default();
                    }
                }

                let added = added_list.len();
                if added > 0 {
                    let _ = db::record_update_log(
                        &conn,
                        &sid,
                        mid.as_deref(),
                        "new_chapters",
                        &format!("{title_for_log}: {added} new chapter(s)"),
                        "",
                    );
                    if let Some(ref m_id) = mid {
                        let now = db::now_iso();
                        let _ = conn.execute(
                            "INSERT INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
                             VALUES (?1, 0, NULL, 0, ?2, ?2)
                             ON CONFLICT(manga_id) DO UPDATE SET notification_read = 0, updated_at = ?2",
                            params![m_id, &now],
                        );
                        let _ = conn.execute(
                            "UPDATE user_manga_state SET notification_read = 0, updated_at = ?1, edited_at = ?1 WHERE manga_id = ?2",
                            params![&now, m_id],
                        );
                    }
                }
                (added, added_list, thumb)
            })
            .await
            .unwrap_or((0, vec![], String::new()));

            let (added, added_list, thumb) = sync_out;
            state.source_health.record_outcome(source_id, "update", None);
            if added > 0 {
                state.announce("library");
            }
            json!({
                "newChapters": added,
                "newChapterList": added_list,
                "changedChapters": 0,
                "thumbnail_url": thumb,
                "failed": false,
                "added": added,
                "manga_slug": manga_slug,
            })
        }
        Err((code, msg)) => {
            state
                .source_health
                .record_outcome(source_id, "update", Some(&code));
            let db_path = state.config.db_path.clone();
            let sid = source_id.to_string();
            let mid = resolved_manga_id.clone();
            let title_for_log = manga_title.clone();
            let err_detail = msg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_path) {
                    let _ = db::record_update_log(
                        &conn,
                        &sid,
                        mid.as_deref(),
                        "error",
                        &format!("{title_for_log}: update failed"),
                        &err_detail,
                    );
                }
            })
            .await;
            json!({
                "newChapters": 0,
                "newChapterList": [],
                "changedChapters": 0,
                "thumbnail_url": "",
                "failed": true,
                "errorCode": code,
                "added": 0,
                "manga_slug": manga_slug,
            })
        }
    }
}

async fn source_manga_updates(
    State(state): State<AppState>,
    AxumPath((source_id, manga_slug)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let manga_id = body
        .get("manga_id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let result = fetch_manga_updates_impl(&state, &source_id, &manga_slug, manga_id.as_deref()).await;
    ok_json(result).into_response()
}

async fn get_library_check_updates(State(state): State<AppState>) -> Json<Value> {
    let guard = state.update_check.lock().await;
    ok_json(json!({ "running": guard.running, "last": guard.last }))
}

async fn start_library_check_updates(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    {
        let mut guard = state.update_check.lock().await;
        if guard.running {
            return ok_json(json!({ "started": false }));
        }
        guard.running = true;
    }
    let uid = current_user_id(&state, &headers);
    let st = state.clone();
    tokio::spawn(async move {
        struct RunningReset(Arc<Mutex<UpdateCheckState>>);
        impl Drop for RunningReset {
            fn drop(&mut self) {
                if let Ok(mut g) = self.0.try_lock() {
                    g.running = false;
                }
            }
        }
        let _reset_guard = RunningReset(Arc::clone(&st.update_check));

        let db_path = st.config.db_path.clone();
        let uid_for_q = uid.clone();
        let titles: Vec<(String, String, String)> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_path) else {
                return vec![];
            };
            if let Some(ref u) = uid_for_q {
                let Ok(mut stmt) = conn.prepare(
                    "SELECT m.id, m.source, m.slug
                     FROM mangas m
                     JOIN user_library ul ON ul.manga_id = m.id
                     WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL",
                ) else {
                    return vec![];
                };
                stmt.query_map(params![u], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .ok()
                    .map(|rows| rows.filter_map(Result::ok).collect())
                    .unwrap_or_default()
            } else {
                let Ok(mut stmt) = conn.prepare("SELECT id, source, slug FROM mangas WHERE in_library = 1") else {
                    return vec![];
                };
                stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .ok()
                    .map(|rows| rows.filter_map(Result::ok).collect())
                    .unwrap_or_default()
            }
        })
        .await
        .unwrap_or_default();

        let checked = titles.len();
        let mut manga_with_new_chapters = 0usize;
        let mut total_new_chapters = 0usize;
        let mut failed = 0usize;
        for (mid, source_id, slug) in titles {
            let res = fetch_manga_updates_impl(&st, &source_id, &slug, Some(&mid)).await;
            if res.get("failed").and_then(|v| v.as_bool()).unwrap_or(false) {
                failed += 1;
            }
            let added = res.get("newChapters").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if added > 0 {
                manga_with_new_chapters += 1;
                total_new_chapters += added;
            }
        }
        let mut guard = st.update_check.lock().await;
        guard.running = false;
        guard.last = Some(json!({
            "checked": checked,
            "mangaWithNewChapters": manga_with_new_chapters,
            "totalNewChapters": total_new_chapters,
            "updated": manga_with_new_chapters,
            "failed": failed,
            "alreadyRunning": false,
            "finished_at": db::now_iso(),
        }));
        if manga_with_new_chapters > 0 {
            st.announce("library");
        }
    });
    ok_json(json!({ "started": true }))
}

async fn get_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Json<Value> {
    let sess = state.sandbox.get_browser_session(&source_id).await;
    match sess {
        Some(s) => {
            let cookies: Vec<Value> = s
                .cookies
                .iter()
                .map(|c| {
                    json!({
                        "name": c.name,
                        "domain": c.domain,
                        "path": c.path,
                        "expires": c.expires,
                    })
                })
                .collect();
            ok_json(json!({
                "saved": !cookies.is_empty() || s.user_agent.is_some(),
                "hasSession": !cookies.is_empty(),
                "cookieCount": cookies.len(),
                "cookies": cookies,
                "userAgent": s.user_agent,
                "updatedAt": s.updated_at,
            }))
        }
        None => ok_json(json!({
            "saved": false,
            "hasSession": false,
            "cookieCount": 0,
            "cookies": [],
            "userAgent": Value::Null,
            "updatedAt": Value::Null,
        })),
    }
}

async fn put_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let existing = state.sandbox.get_browser_session(&source_id).await;
    let cookies: Vec<StoredCookie> = match body.get("cookies") {
        Some(v) => serde_json::from_value(v.clone()).unwrap_or_default(),
        None => existing.as_ref().map(|s| s.cookies.clone()).unwrap_or_default(),
    };
    let user_agent = body
        .get("userAgent")
        .or_else(|| body.get("user_agent"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .or_else(|| existing.and_then(|s| s.user_agent));
    let now = db::now_iso();
    let rec = BrowserSessionRecord {
        user_agent: user_agent.clone(),
        cookies: cookies.clone(),
        updated_at: Some(now.clone()),
    };
    state.sandbox.save_browser_session(&source_id, rec).await;
    ok_json(json!({
        "hasSession": !cookies.is_empty(),
        "cookieCount": cookies.len(),
        "userAgent": user_agent,
        "updatedAt": now,
    }))
}

async fn delete_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Json<Value> {
    state.sandbox.clear_browser_session(&source_id).await;
    ok_json(Value::Null)
}

async fn source_keys_from_urls(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "keysFromUrls", vec![body]).await {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

// ─── Image Proxy & AniList Metadata ──────────────────────────────────────────

#[derive(Deserialize)]
struct ImageProxyQuery {
    url: String,
    source_id: Option<String>,
    referer: Option<String>,
}

const BROWSER_IMAGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async fn build_image_request(
    state: &AppState,
    parsed: url::Url,
    source_id: Option<&str>,
    explicit_referer: Option<String>,
) -> reqwest::RequestBuilder {
    let mut referer = explicit_referer;
    let mut ua = BROWSER_IMAGE_UA.to_string();
    let mut cookie_hdr: Option<String> = None;

    if let Some(sid) = source_id {
        if referer.is_none() {
            if let Ok(spec) = state.resolve_source(sid).await {
                if !spec.base_url.is_empty() {
                    referer = Some(spec.base_url);
                }
            }
        }
        if let Some(sess) = state.sandbox.get_browser_session(sid).await {
            if let Some(sua) = sess.user_agent {
                if !sua.is_empty() {
                    ua = sua;
                }
            }
            if let Some(host) = parsed.host_str() {
                let h = host.to_ascii_lowercase();
                let matching: Vec<String> = sess
                    .cookies
                    .iter()
                    .filter(|c| {
                        let d = c.domain.trim_start_matches('.').to_ascii_lowercase();
                        h == d || h.ends_with(&format!(".{d}"))
                    })
                    .map(|c| format!("{}={}", c.name, c.value))
                    .collect();
                if !matching.is_empty() {
                    cookie_hdr = Some(matching.join("; "));
                }
            }
        }
    }
    if referer.is_none() {
        if let Some(host) = parsed.host_str() {
            referer = Some(format!("{}://{host}/", parsed.scheme()));
        }
    }

    let mut req = state
        .guarded_http
        .get(parsed)
        .header(header::USER_AGENT, ua)
        .header(
            header::ACCEPT,
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        );
    if let Some(ref r) = referer {
        if let Ok(val) = HeaderValue::from_str(r) {
            req = req.header(header::REFERER, val);
        }
    }
    if let Some(ref ck) = cookie_hdr {
        if let Ok(val) = HeaderValue::from_str(ck) {
            req = req.header(header::COOKIE, val);
        }
    }
    req
}

async fn image_proxy(State(state): State<AppState>, Query(q): Query<ImageProxyQuery>) -> Response {
    let cache_control = if q.source_id.is_some() {
        "private, max-age=3600"
    } else {
        "public, max-age=86400"
    };
    stream_source_image(&state, &q.url, q.source_id.as_deref(), q.referer, cache_control).await
}

async fn stream_source_image(
    state: &AppState,
    raw_url: &str,
    source: Option<&str>,
    referer: Option<String>,
    cache_control: &'static str,
) -> Response {
    if let Some(request) = url::Url::parse(raw_url)
        .ok()
        .as_ref()
        .and_then(|url| state.engines.suwayomi_image_request(url))
    {
        return match request.send().await {
            Ok(response) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
            Err(_) => err_json(
                StatusCode::BAD_GATEWAY,
                "Configured image service is unavailable",
                None,
                None,
            ),
        };
    }
    let url = match ssrf::validate_public_http_url(raw_url).await {
        Ok(u) => u,
        Err(message) => return err_json(StatusCode::BAD_REQUEST, &message, None, None),
    };
    let request = build_image_request(state, url.clone(), source, referer.clone()).await;
    match ssrf::send_public_get(&state.guarded_http, request).await {
        Ok(response) if matches!(response.status().as_u16(), 403 | 503) => {
            let retry_ref = Some(format!(
                "{}://{}/",
                url.scheme(),
                url.host_str().unwrap_or_default()
            ));
            let retry_req = build_image_request(state, url, source, retry_ref).await;
            match ssrf::send_public_get(&state.guarded_http, retry_req).await {
                Ok(resp2) => streamed_raster_response(resp2, MAX_IMAGE_BYTES, cache_control).await,
                Err(_) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
            }
        }
        Ok(response) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
        Err(_) => err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None),
    }
}

async fn streamed_raster_response(
    response: reqwest::Response,
    limit: usize,
    cache_control: &'static str,
) -> Response {
    if !response.status().is_success() {
        return err_json(
            StatusCode::BAD_GATEWAY,
            &format!("Upstream answered {}", response.status()),
            None,
            None,
        );
    }
    match RasterImage::stream_response(response, limit, cache_control).await {
        Ok(resp) => resp,
        Err(RasterError::TooLarge) => err_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Upstream image exceeds the size limit",
            None,
            None,
        ),
        Err(RasterError::Unsupported) => err_json(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Upstream response is not a supported raster image",
            None,
            None,
        ),
        Err(RasterError::ReadFailed) => err_json(
            StatusCode::BAD_GATEWAY,
            "Failed reading the upstream image",
            None,
            None,
        ),
    }
}

async fn fetch_source_image(
    state: &AppState,
    raw_url: &str,
    source: Option<&str>,
    referer: Option<String>,
) -> Result<RasterImage, Response> {
    if let Some(request) = url::Url::parse(raw_url)
        .ok()
        .as_ref()
        .and_then(|url| state.engines.suwayomi_image_request(url))
    {
        let response = request.send().await.map_err(|_| {
            err_json(StatusCode::BAD_GATEWAY, "Configured image service is unavailable", None, None)
        })?;
        return raster_response(response, MAX_IMAGE_BYTES).await;
    }
    let url = ssrf::validate_public_http_url(raw_url).await
        .map_err(|message| err_json(StatusCode::BAD_REQUEST, &message, None, None))?;
    let request = build_image_request(state, url.clone(), source, referer).await;
    match ssrf::send_public_get(&state.guarded_http, request).await {
        Ok(response) if matches!(response.status().as_u16(), 403 | 503) => {
            let retry_ref = Some(format!(
                "{}://{}/",
                url.scheme(),
                url.host_str().unwrap_or_default()
            ));
            let retry_req = build_image_request(state, url, source, retry_ref).await;
            match ssrf::send_public_get(&state.guarded_http, retry_req).await {
                Ok(resp2) => raster_response(resp2, MAX_IMAGE_BYTES).await,
                Err(_) => raster_response(response, MAX_IMAGE_BYTES).await,
            }
        }
        Ok(response) => raster_response(response, MAX_IMAGE_BYTES).await,
        Err(_) => Err(err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None)),
    }
}

async fn fetch_raster_image(client: &reqwest::Client, req: reqwest::RequestBuilder, limit: usize) -> Result<RasterImage, Response> {
    let response = ssrf::send_public_get(client, req).await.map_err(|_| {
        err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None)
    })?;
    raster_response(response, limit).await
}

async fn raster_response(response: reqwest::Response, limit: usize) -> Result<RasterImage, Response> {
    if !response.status().is_success() {
        return Err(err_json(StatusCode::BAD_GATEWAY, &format!("Upstream answered {}", response.status()), None, None));
    }
    match RasterImage::read_response(response, limit).await {
        Ok(image) => Ok(image),
        Err(RasterError::TooLarge) => Err(err_json(StatusCode::PAYLOAD_TOO_LARGE, "Upstream image exceeds the size limit", None, None)),
        Err(RasterError::Unsupported) => Err(err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Upstream response is not a supported raster image", None, None)),
        Err(RasterError::ReadFailed) => Err(err_json(StatusCode::BAD_GATEWAY, "Failed reading the upstream image", None, None)),
    }
}

#[derive(Deserialize)]
struct TitleMetaQuery {
    title: String,
    kind: Option<String>,
    anilist_id: Option<i64>,
    manga_id: Option<String>,
}

async fn get_anime_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TitleMetaQuery>,
) -> Json<Value> {
    let kind = q.kind.as_deref().unwrap_or("manga");
    let mut resolved_anilist_id = q.anilist_id;
    let mut resolved_mal_id: Option<i64> = None;

    if resolved_anilist_id.is_none() {
        if let Some(mid) = q.manga_id.clone().filter(|s| !s.trim().is_empty()) {
            let uid = current_user_id(&state, &headers);
            let db_path = state.config.db_path.clone();
            let (ov_id, link_al, link_mal) = tokio::task::spawn_blocking(move || {
                let Ok(conn) = db::open_db(&db_path) else {
                    return (None, None, None);
                };
                let ov_id: Option<i64> = if let Some(ref u) = uid {
                    conn.query_row(
                        "SELECT anilist_id FROM manga_overrides WHERE manga_id = ?1 AND (user_id = ?2 OR user_id IS NULL) ORDER BY user_id DESC LIMIT 1",
                        rusqlite::params![mid, u],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten()
                } else {
                    conn.query_row(
                        "SELECT anilist_id FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL LIMIT 1",
                        rusqlite::params![mid],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten()
                };
                let mut link_al: Option<i64> = None;
                let mut link_mal: Option<i64> = None;
                if let Some(ref u) = uid {
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT tracker, tracker_media_id FROM tracker_links WHERE user_id = ?1 AND manga_id = ?2",
                    ) {
                        if let Ok(rows) = stmt.query_map(rusqlite::params![u, mid], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                        }) {
                            for (tr, tid) in rows.flatten() {
                                if let Ok(n) = tid.parse::<i64>() {
                                    if tr.eq_ignore_ascii_case("ANILIST") {
                                        link_al = Some(n);
                                    } else if tr.eq_ignore_ascii_case("MYANIMELIST") {
                                        link_mal = Some(n);
                                    }
                                }
                            }
                        }
                    }
                }
                (ov_id, link_al, link_mal)
            })
            .await
            .unwrap_or((None, None, None));

            if ov_id == Some(0) {
                return ok_json(Value::Null);
            }
            resolved_anilist_id = ov_id.or(link_al);
            resolved_mal_id = link_mal;
        }
    }

    let meta = state
        .anilist
        .fetch_metadata_with_mal(&q.title, kind, resolved_anilist_id, resolved_mal_id)
        .await;
    ok_json(meta.unwrap_or(Value::Null))
}

async fn search_title_metadata(
    State(state): State<AppState>,
    Query(q): Query<TitleMetaQuery>,
) -> Json<Value> {
    let kind = q.kind.as_deref().unwrap_or("manga");
    let items = state.anilist.search_metadata(&q.title, kind).await;
    ok_json(Value::Array(items))
}

#[derive(Deserialize)]
struct RelationsQuery {
    anilist_id: i64,
}

async fn get_title_relations(
    State(state): State<AppState>,
    Query(q): Query<RelationsQuery>,
) -> Json<Value> {
    let rel = state.anilist.fetch_relations(q.anilist_id).await;
    ok_json(rel.unwrap_or(Value::Null))
}

// ─── Cache / Thumbnails ──────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ThumbnailQuery {
    w: Option<u32>,
    v: Option<String>,
}

fn cover_cache_control(requested_version: Option<&str>, served_version: &str) -> &'static str {
    match requested_version.map(str::trim) {
        Some(v) if !v.is_empty() && !served_version.is_empty() && v == served_version => {
            "private, max-age=31536000, immutable"
        }
        _ => "private, max-age=86400",
    }
}

fn spawn_cover_cache_if_missing(state: AppState, manga_id: String) {
    tokio::spawn(async move {
        let db_path = state.config.db_path.clone();
        let thumbs_dir = state.config.thumbnails_dir.clone();
        let mid = manga_id.clone();
        let already_cached = tokio::task::spawn_blocking(move || -> bool {
            let Ok(conn) = db::open_db(&db_path) else {
                return false;
            };
            let rel: Option<String> = conn
                .query_row(
                    "SELECT thumbnail_url FROM caches WHERE manga_id = ?1",
                    params![&mid],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten();
            rel.and_then(|r| Path::new(&r).file_name().map(|n| thumbs_dir.join(n)))
                .is_some_and(|p| p.is_file())
        })
        .await
        .unwrap_or(false);
        if already_cached {
            return;
        }
        if let Ok((image, raw_url)) = fetch_thumbnail(&state, &manga_id, false).await {
            let _ = cache_thumbnail(&state, &manga_id, &raw_url, &image).await;
        }
    });
}

async fn get_thumbnail(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Query(q): Query<ThumbnailQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let thumbs_dir = state.config.thumbnails_dir.clone();
    let width = q.w;
    let mid1 = manga_id.clone();

    let resolved = tokio::task::spawn_blocking(move || -> Option<(PathBuf, String)> {
        let conn = db::open_db(&db_path).ok()?;
        let override_row: Option<(String, Option<String>)> = if let Some(u) = uid.as_deref() {
            conn.query_row(
                "SELECT cover_path, updated_at FROM manga_overrides WHERE manga_id = ?1 AND user_id = ?2 AND cover_path IS NOT NULL",
                params![&mid1, u],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .ok()
            .flatten()
        } else {
            conn.query_row(
                "SELECT cover_path, updated_at FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL AND cover_path IS NOT NULL",
                params![&mid1],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .ok()
            .flatten()
        };
        let (rel, served_version) = if let Some((path_rel, updated)) = override_row {
            (
                path_rel,
                format!("custom-{}", updated.unwrap_or_default()),
            )
        } else {
            let cache_row: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT thumbnail_url, sha256_url FROM caches WHERE manga_id = ?1",
                    params![&mid1],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()
                .ok()
                .flatten();
            let (path_rel, sha) = cache_row?;
            (path_rel, sha.unwrap_or_default())
        };
        let name = Path::new(&rel).file_name()?.to_str()?;
        if name.is_empty()
            || name.contains("..")
            || name.contains('/')
            || name.contains('\\')
        {
            return None;
        }
        let canonical_dir = std::fs::canonicalize(&thumbs_dir).ok()?;
        let check_in_dir = |candidate: PathBuf| -> Option<PathBuf> {
            let canonical = std::fs::canonicalize(&candidate).ok()?;
            (canonical.starts_with(&canonical_dir) && canonical.is_file()).then_some(canonical)
        };
        if let Some(w) = width.filter(|&w| (16..=4096).contains(&w)) {
            if let Some(resized) = check_in_dir(thumbs_dir.join(format!("{name}.w{w}.webp"))) {
                return Some((resized, served_version));
            }
        }
        check_in_dir(thumbs_dir.join(name)).map(|base| (base, served_version))
    })
    .await
    .ok()
    .flatten();

    if let Some((path, served_version)) = resolved {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await
        {
            return image.into_response(cover_cache_control(q.v.as_deref(), &served_version));
        }
    }

    match fetch_thumbnail(&state, &manga_id, true).await {
        Ok((image, raw_url)) => {
            // Persist to disk so future opens (including offline) serve directly from disk.
            let sha = cache_thumbnail(&state, &manga_id, &raw_url, &image)
                .await
                .unwrap_or_default();
            image.into_response(cover_cache_control(q.v.as_deref(), &sha))
        }
        Err(response) => response,
    }
}

const HISTORY_THUMB_EXTENSIONS: &[&str] = &["jpg", "png", "webp", "avif", "gif"];

pub(crate) fn history_thumbnail_key(source_id: &str, manga_slug: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"history-cover\0");
    hasher.update(source_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(manga_slug.as_bytes());
    crate::crypto::hex_lower(&hasher.finalize())
}

pub(crate) fn find_cached_history_thumbnail(
    dir: &Path,
    key: &str,
    width: Option<u32>,
) -> Option<PathBuf> {
    let valid_width = width.filter(|&w| (16..=4096).contains(&w));
    for ext in HISTORY_THUMB_EXTENSIONS {
        let base = dir.join(format!("{key}.{ext}"));
        if let Some(w) = valid_width {
            let resized = dir.join(format!("{key}.{ext}.w{w}.webp"));
            if resized.is_file() {
                return Some(resized);
            }
        }
        if base.is_file() {
            return Some(base);
        }
    }
    None
}

pub(crate) async fn write_cached_history_thumbnail(
    dir: &Path,
    key: &str,
    image: &RasterImage,
) -> std::io::Result<PathBuf> {
    tokio::fs::create_dir_all(dir).await?;
    let ext = image.kind.extension();
    let dest = dir.join(format!("{key}.{ext}"));
    let tmp = dir.join(format!("{key}.{}.{ext}.tmp", db::new_id()));
    tokio::fs::write(&tmp, &image.bytes).await?;
    if let Err(err) = tokio::fs::rename(&tmp, &dest).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err);
    }
    for other_ext in HISTORY_THUMB_EXTENSIONS {
        if *other_ext != ext {
            let stale = dir.join(format!("{key}.{other_ext}"));
            let _ = tokio::fs::remove_file(stale).await;
        }
    }
    Ok(dest)
}

async fn fetch_and_cache_history_thumbnail(
    state: &AppState,
    source_id: &str,
    manga_slug: &str,
    hint_url: Option<&str>,
    hint_source_manga_id: Option<&str>,
) -> Result<RasterImage, Response> {
    let db_path = state.config.db_path.clone();
    let thumbs_dir = state.config.thumbnails_dir.clone();
    let s_lookup = source_id.to_string();
    let m_lookup = manga_slug.to_string();
    let (manga_cached_file, db_thumb_url, db_source_manga_id) = tokio::task::spawn_blocking(
        move || -> (Option<PathBuf>, Option<String>, Option<String>) {
            let Ok(conn) = db::open_db(&db_path) else {
                return (None, None, None);
            };
            let manga_cached_file = conn
                .query_row(
                    "SELECT c.thumbnail_url
                     FROM mangas m
                     JOIN caches c ON c.manga_id = m.id
                     WHERE m.source = ?1 AND m.slug = ?2
                     LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|rel| Path::new(&rel).file_name().map(|n| thumbs_dir.join(n)))
                .filter(|p| p.is_file());

            let db_thumb_url = conn
                .query_row(
                    "SELECT thumbnail_url FROM histories
                     WHERE source = ?1 AND manga_slug = ?2
                       AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                     ORDER BY last_read DESC LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .or_else(|| {
                    conn.query_row(
                        "SELECT thumbnail_url FROM mangas
                         WHERE source = ?1 AND slug = ?2
                           AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                         LIMIT 1",
                        params![&s_lookup, &m_lookup],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });

            let db_source_manga_id = conn
                .query_row(
                    "SELECT source_manga_id FROM histories
                     WHERE source = ?1 AND manga_slug = ?2
                       AND source_manga_id IS NOT NULL AND source_manga_id != ''
                     ORDER BY last_read DESC LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten();

            (manga_cached_file, db_thumb_url, db_source_manga_id)
        },
    )
    .await
    .unwrap_or((None, None, None));

    let history_dir = state.config.thumbnails_dir.join("history");
    let key = history_thumbnail_key(source_id, manga_slug);

    if let Some(cached_path) = manga_cached_file {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &cached_path, MAX_IMAGE_BYTES)
                .await
        {
            let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
            return Ok(image);
        }
    }

    let stored_url = hint_url
        .map(str::trim)
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .map(ToString::to_string)
        .or_else(|| {
            db_thumb_url
                .as_deref()
                .map(str::trim)
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
                .map(ToString::to_string)
        });

    let mut first_err: Option<Response> = None;
    if let Some(ref raw_url) = stored_url {
        match fetch_source_image(state, raw_url, Some(source_id), None).await {
            Ok(image) => {
                let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
                return Ok(image);
            }
            Err(resp) => first_err = Some(resp),
        }
    }

    // Stored URL failed (e.g., stopped/re-ported Suwayomi, expired signed CDN URL, or missing):
    // ask the source for a fresh cover URL and persist both the image and repaired URL.
    let lookup_primary = hint_source_manga_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or(db_source_manga_id)
        .unwrap_or_else(|| manga_slug.to_string());

    let mut fresh_url = fetch_fresh_source_thumbnail_url(state, source_id, &lookup_primary).await;
    if fresh_url.is_none() && lookup_primary != manga_slug {
        fresh_url = fetch_fresh_source_thumbnail_url(state, source_id, manga_slug).await;
    }

    if let Some(fresh) = fresh_url {
        if let Ok(image) = fetch_source_image(state, &fresh, Some(source_id), None).await {
            let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
            if stored_url.as_deref() != Some(fresh.as_str()) {
                let db_path_u = state.config.db_path.clone();
                let s_u = source_id.to_string();
                let m_u = manga_slug.to_string();
                let url_u = fresh.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db::open_db(&db_path_u) {
                        let _ = conn.execute(
                            "UPDATE histories SET thumbnail_url = ?1 WHERE source = ?2 AND manga_slug = ?3",
                            params![url_u, s_u, m_u],
                        );
                    }
                })
                .await;
            }
            return Ok(image);
        }
    }

    Err(first_err
        .unwrap_or_else(|| err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None)))
}

fn warm_history_thumbnail_bg(
    state: AppState,
    source_id: String,
    manga_slug: String,
    hint_url: Option<String>,
    hint_source_manga_id: Option<String>,
) {
    tokio::spawn(async move {
        let key = history_thumbnail_key(&source_id, &manga_slug);
        let history_dir = state.config.thumbnails_dir.join("history");
        if find_cached_history_thumbnail(&history_dir, &key, None).is_some() {
            return;
        }
        {
            let mut inflight = state.history_thumb_inflight.lock().await;
            if !inflight.insert(key.clone()) {
                return;
            }
        }
        let _ = fetch_and_cache_history_thumbnail(
            &state,
            &source_id,
            &manga_slug,
            hint_url.as_deref(),
            hint_source_manga_id.as_deref(),
        )
        .await;
        let mut inflight = state.history_thumb_inflight.lock().await;
        inflight.remove(&key);
    });
}

async fn get_history_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_slug)): AxumPath<(String, String)>,
    Query(q): Query<ThumbnailQuery>,
) -> Response {
    if source_id.is_empty()
        || manga_slug.is_empty()
        || source_id.len() > 128
        || manga_slug.len() > 512
    {
        return err_json(
            StatusCode::NOT_FOUND,
            "Thumbnail not found",
            Some("NOT_FOUND"),
            None,
        );
    }
    let history_dir = state.config.thumbnails_dir.join("history");
    let key = history_thumbnail_key(&source_id, &manga_slug);
    let width = q.w;
    let cached_path = tokio::task::spawn_blocking(move || {
        find_cached_history_thumbnail(&history_dir, &key, width)
    })
    .await
    .ok()
    .flatten();

    if let Some(path) = cached_path {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await
        {
            return image.into_response(cover_cache_control(q.v.as_deref(), ""));
        }
    }

    match fetch_and_cache_history_thumbnail(&state, &source_id, &manga_slug, None, None).await {
        Ok(image) => image.into_response(cover_cache_control(q.v.as_deref(), "")),
        Err(response) => response,
    }
}

async fn fetch_fresh_source_thumbnail_url(
    state: &AppState,
    source_id: &str,
    slug: &str,
) -> Option<String> {
    let candidate = if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        state
            .engines
            .anime_source_details(raw_id, slug)
            .await
            .ok()
            .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
    } else if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        state
            .engines
            .suwayomi_source_details(raw_id, slug)
            .await
            .ok()
            .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
    } else if let Ok(spec) = state.resolve_source(source_id).await {
        let from_thumb = state
            .sandbox
            .call(&spec, "getMangaThumbnail", vec![json!(slug)])
            .await
            .ok()
            .and_then(|v| v.as_str().map(ToString::to_string))
            .filter(|u| u.starts_with("http://") || u.starts_with("https://"));
        if from_thumb.is_some() {
            from_thumb
        } else {
            state
                .sandbox
                .call(&spec, "getMangaDetails", vec![json!(slug)])
                .await
                .ok()
                .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
        }
    } else {
        None
    };
    candidate
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
}

async fn fetch_thumbnail(
    state: &AppState,
    manga_id: &str,
    allow_source_refresh: bool,
) -> Result<(RasterImage, String), Response> {
    let db_path = state.config.db_path.clone();
    let id = manga_id.to_string();
    let (raw_url, source, slug) = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        conn.query_row(
            "SELECT thumbnail_url, source, slug FROM mangas WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
    })
    .await
    .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Cover lookup failed", None, None))?
    .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Cover lookup failed", None, None))?
    .ok_or_else(|| err_json(StatusCode::NOT_FOUND, "Manga not found", None, None))?;

    let stored_valid = raw_url.starts_with("http://") || raw_url.starts_with("https://");
    let first_err = if stored_valid {
        match fetch_source_image(state, &raw_url, Some(&source), None).await {
            Ok(image) => return Ok((image, raw_url)),
            Err(resp) => Some(resp),
        }
    } else {
        None
    };

    if allow_source_refresh {
        if let Some(fresh_url) = fetch_fresh_source_thumbnail_url(state, &source, &slug).await {
            if !stored_valid || fresh_url != raw_url {
                if let Ok(image) = fetch_source_image(state, &fresh_url, Some(&source), None).await {
                    let db_path_u = state.config.db_path.clone();
                    let mid_u = manga_id.to_string();
                    let url_u = fresh_url.clone();
                    let now_u = db::now_iso();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Ok(conn) = db::open_db(&db_path_u) {
                            let _ = conn.execute(
                                "UPDATE mangas SET thumbnail_url = ?1, updated_at = ?2 WHERE id = ?3",
                                params![url_u, now_u, mid_u],
                            );
                        }
                    })
                    .await;
                    return Ok((image, fresh_url));
                }
            }
        }
    }

    Err(first_err.unwrap_or_else(|| err_json(StatusCode::NOT_FOUND, "Thumbnail not found", None, None)))
}

async fn cache_thumbnail(state: &AppState, manga_id: &str, _raw_url: &str, image: &RasterImage) -> Result<String, Response> {
    let sha_hex = crate::crypto::hex_lower(&Sha256::digest(&image.bytes));
    let filename = format!("{sha_hex}.{}", image.kind.extension());
    let cover_dir = &state.config.thumbnails_dir;
    tokio::fs::create_dir_all(cover_dir).await
        .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not create cover directory", None, None))?;
    tokio::fs::write(cover_dir.join(&filename), &image.bytes).await
        .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not write cover", None, None))?;
    let rel = format!("/cache-assets/{filename}");
    let db_path = state.config.db_path.clone();
    let now = db::now_iso();
    let sha_db = sha_hex.clone();
    let manga_id = manga_id.to_string();
    let result = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        conn.execute(
            "INSERT INTO caches (manga_id, thumbnail_url, sha256_url, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(manga_id) DO UPDATE SET thumbnail_url = excluded.thumbnail_url, sha256_url = excluded.sha256_url, updated_at = excluded.updated_at",
            params![manga_id, rel, sha_db, now],
        )
    }).await;
    if !matches!(result, Ok(Ok(_))) {
        return Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not save cover metadata", None, None));
    }
    Ok(sha_hex)
}

async fn sync_thumbnail(
    State(state): State<AppState>,
    AxumPath(manga_id): AxumPath<String>,
) -> Response {
    let (image, raw_url) = match fetch_thumbnail(&state, &manga_id, true).await {
        Ok(result) => result,
        Err(response) => return response,
    };
    match cache_thumbnail(&state, &manga_id, &raw_url, &image).await {
        Ok(sha) => {
            let encoded_id: String =
                url::form_urlencoded::byte_serialize(manga_id.as_bytes()).collect();
            ok_json(json!({
                "cached": true,
                "updated": true,
                "sha256": sha,
                "hostedUrl": format!("/api/cache/thumbnail/{encoded_id}"),
            }))
            .into_response()
        }
        Err(response) => response,
    }
}

async fn cache_asset(State(state): State<AppState>, AxumPath(filename): AxumPath<String>) -> Response {
    let mut parts = Path::new(&filename).components();
    if !matches!((parts.next(), parts.next()), (Some(std::path::Component::Normal(_)), None))
        || filename.contains(['/', '\\', ':'])
    {
        return err_json(StatusCode::NOT_FOUND, "Cover not found", None, None);
    }
    let path = state.config.thumbnails_dir.join(filename);
    match RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await {
        Ok(image) => image.into_response("private, max-age=86400"),
        Err(_) => err_json(StatusCode::NOT_FOUND, "Cover not found", None, None),
    }
}

// ─── Downloads ───────────────────────────────────────────────────────────────

async fn get_downloads(State(state): State<AppState>, Query(q): Query<HistoryQuery>) -> Response {
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let offset = q.offset.unwrap_or(0).max(0);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_downloads(&conn, limit, offset)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn post_download_chapter(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    match state.downloads.enqueue_chapters(&body).await {
        Ok(res) => (StatusCode::ACCEPTED, ok_json(res)).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn get_download_directory(State(state): State<AppState>) -> Json<Value> {
    let s = state.downloads.get_settings().await;
    ok_json(json!({ "path": s.directory }))
}

async fn patch_download_directory(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let path = body.get("path").and_then(|v| v.as_str()).map(ToString::to_string);
    match state.downloads.set_directory(path).await {
        Ok(s) => ok_json(json!({ "path": s.directory })).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, Some("VALIDATION_ERROR"), None),
    }
}

async fn get_download_stats(State(state): State<AppState>) -> Json<Value> {
    let s = state.downloads.get_settings().await;
    let dir = PathBuf::from(&s.directory);
    let db_path = state.config.db_path.clone();
    let (used, manga_bytes, anime_bytes, free_bytes, total, completed, in_progress, failed) =
        tokio::task::spawn_blocking(move || {
            let used_bytes = dir_size_bytes(&dir);
            let free_bytes = downloads::free_disk_bytes(&dir);
            let Ok(conn) = db::open_db(&db_path) else {
                return (used_bytes, used_bytes, 0u64, free_bytes, 0i64, 0i64, 0i64, 0i64);
            };
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM downloads", [], |r| r.get(0))
            .unwrap_or(0);
        let completed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM downloads WHERE UPPER(status) = 'COMPLETED'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let in_progress: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM downloads WHERE UPPER(status) IN ('PENDING', 'IN_PROGRESS', 'DOWNLOADING', 'PAUSED')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let failed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM downloads WHERE UPPER(status) = 'FAILED'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let mut manga_bytes = 0u64;
        let mut anime_bytes = 0u64;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT COALESCE(m.kind, 'manga'), COALESCE(d.downloaded_path, d.file_path)
             FROM downloads d
             LEFT JOIN mangas m ON m.id = d.manga_id
             WHERE UPPER(d.status) = 'COMPLETED' AND COALESCE(d.downloaded_path, d.file_path) IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (kind, path_str) in rows.flatten() {
                    let sz = dir_size_bytes(Path::new(&path_str));
                    if kind.eq_ignore_ascii_case("anime") {
                        anime_bytes = anime_bytes.saturating_add(sz);
                    } else {
                        manga_bytes = manga_bytes.saturating_add(sz);
                    }
                }
            }
        }
        if manga_bytes == 0 && anime_bytes == 0 && used_bytes > 0 {
            manga_bytes = used_bytes;
        }
        let free_bytes = downloads::free_disk_bytes(Path::new(&dir));
        (used_bytes, manga_bytes, anime_bytes, free_bytes, total, completed, in_progress, failed)
    })
    .await
    .unwrap_or((0, 0, 0, None, 0, 0, 0, 0));

    ok_json(json!({
        "total": total,
        "completed": completed,
        "inProgress": in_progress,
        "failed": failed,
        "totalSize": used,
        "sizeByKind": { "manga": manga_bytes, "anime": anime_bytes },
        "storageLimit": s.storage_limit_bytes,
        "atOnce": s.at_once,
        "freeBytes": free_bytes,
        "usedBytes": used,
        "limitBytes": s.storage_limit_bytes,
        "directory": s.directory,
    }))
}

async fn patch_download_limit(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let bytes = body.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
    let s = state.downloads.set_storage_limit(bytes).await;
    ok_json(json!({ "bytes": s.storage_limit_bytes }))
}

async fn patch_downloads_at_once(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let at_once = body.get("atOnce").and_then(|v| v.as_u64()).unwrap_or(2) as usize;
    let s = state.downloads.set_at_once(at_once).await;
    ok_json(json!({ "atOnce": s.at_once }))
}

async fn delete_download(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let did = id.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(conn) = db::open_db(&db_path) {
            if let Ok(path_str) = conn.query_row::<String, _, _>(
                "SELECT COALESCE(downloaded_path, file_path) FROM downloads WHERE id = ?1",
                params![&did],
                |r| r.get(0),
            ) {
                let _ = std::fs::remove_dir_all(path_str);
            }
            let _ = conn.execute("DELETE FROM downloads WHERE id = ?1", params![&did]);
        }
    })
    .await;
    ok_json(json!({ "id": id })).into_response()
}

async fn check_chapter_downloaded(
    State(state): State<AppState>,
    AxumPath(chapter_id): AxumPath<String>,
) -> Json<Value> {
    let db_path = state.config.db_path.clone();
    let ok = tokio::task::spawn_blocking(move || -> bool {
        let Ok(conn) = db::open_db(&db_path) else {
            return false;
        };
        let path: Option<String> = conn
            .query_row(
                "SELECT downloaded_path FROM downloads WHERE chapter_id = ?1 AND status = 'COMPLETED' LIMIT 1",
                params![&chapter_id],
                |r| r.get(0),
            )
            .ok();
        path.is_some_and(|p| Path::new(&p).exists())
    })
    .await
    .unwrap_or(false);
    ok_json(json!({ "isDownloaded": ok }))
}

async fn get_downloaded_chapter_pages(
    State(state): State<AppState>,
    AxumPath(chapter_id): AxumPath<String>,
) -> Response {
    let db_path = state.config.db_path.clone();
    let cid = chapter_id.clone();
    let files = tokio::task::spawn_blocking(move || -> Vec<PathBuf> {
        let Ok(conn) = db::open_db(&db_path) else {
            return vec![];
        };
        let Ok(Some(dir)) = conn
            .query_row(
                "SELECT downloaded_path FROM downloads WHERE chapter_id = ?1 AND status = 'COMPLETED' LIMIT 1",
                params![&cid],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map(|o| o.flatten())
        else {
            return vec![];
        };
        list_chapter_downloaded_files(Path::new(&dir))
    })
    .await
    .unwrap_or_default();

    let pages: Vec<Value> = files
        .iter()
        .enumerate()
        .map(|(idx, _)| {
            json!({
                "index": idx,
                "url": format!("/api/downloads/chapter/{chapter_id}/page/{idx}"),
            })
        })
        .collect();
    ok_json(Value::Array(pages)).into_response()
}

async fn get_downloaded_page_file(
    State(state): State<AppState>,
    AxumPath((chapter_id, index)): AxumPath<(String, usize)>,
) -> Response {
    let db_path = state.config.db_path.clone();
    let file_opt = tokio::task::spawn_blocking(move || -> Option<PathBuf> {
        let conn = db::open_db(&db_path).ok()?;
        let dir: String = conn
            .query_row(
                "SELECT downloaded_path FROM downloads WHERE chapter_id = ?1 AND status = 'COMPLETED' LIMIT 1",
                params![&chapter_id],
                |r| r.get(0),
            )
            .ok()?;
        list_chapter_downloaded_files(Path::new(&dir)).into_iter().nth(index)
    })
    .await
    .ok()
    .flatten();

    let Some(path) = file_opt else {
        return err_json(StatusCode::NOT_FOUND, "Downloaded page not found", None, None);
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let ct = match path.extension().and_then(|e| e.to_str()) {
                Some("webp") => "image/webp",
                Some("png") => "image/png",
                _ => "image/jpeg",
            };
            (StatusCode::OK, [(header::CONTENT_TYPE, ct)], bytes).into_response()
        }
        Err(_) => err_json(StatusCode::NOT_FOUND, "Page unreadable", None, None),
    }
}

async fn get_downloaded_cbz(
    State(state): State<AppState>,
    AxumPath(chapter_id): AxumPath<String>,
) -> Response {
    let db_path = state.config.db_path.clone();
    let cid = chapter_id.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, String), String> {
        let conn = db::open_db(&db_path).map_err(|e| e.to_string())?;
        let (dir, title, ch_num): (String, Option<String>, Option<f64>) = conn
            .query_row(
                "SELECT COALESCE(d.downloaded_path, d.file_path), m.title, c.chapter_number
                 FROM downloads d
                 LEFT JOIN chapters c ON c.id = d.chapter_id
                 LEFT JOIN mangas m ON m.id = COALESCE(d.manga_id, c.manga_id)
                 WHERE d.chapter_id = ?1 AND UPPER(d.status) = 'COMPLETED'
                 LIMIT 1",
                params![&cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| "Chapter is not downloaded".to_string())?;
        let bytes = build_cbz_bytes(Path::new(&dir))?;
        let clean = |s: &str| -> String {
            s.chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect::<String>()
                .trim()
                .to_string()
        };
        let label = match (title.as_deref().map(clean).filter(|s| !s.is_empty()), ch_num) {
            (Some(t), Some(n)) => format!("{t} - Ch. {n}"),
            (Some(t), None) => t,
            _ => format!("chapter-{}", clean(&cid)),
        };
        let safe_name: String = label.chars().take(120).collect();
        let safe_name = if safe_name.is_empty() { "download".to_string() } else { safe_name };
        Ok((bytes, format!("{safe_name}.cbz")))
    })
    .await;

    match res {
        Ok(Ok((bytes, filename))) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/vnd.comicbook+zip".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{filename}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(msg)) => err_json(StatusCode::NOT_FOUND, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn download_events_sse(
    State(state): State<AppState>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let rx = state.downloads.subscribe();
    let initial = stream::once(async {
        Ok(Event::default()
            .event("connected")
            .data(json!({ "active": 0, "queued": 0 }).to_string()))
    });
    let live = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    return Some((
                        Ok(Event::default()
                            .event(ev.event)
                            .data(ev.payload.to_string())),
                        rx,
                    ));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Sse::new(futures_util::stream::StreamExt::chain(initial, live))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(25)).text("ping"))
}

// ─── Extensions ──────────────────────────────────────────────────────────────

async fn list_ext_repos(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let repos = match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_repositories(&conn)
    })
    .await
    {
        Ok(Ok(r)) => r,
        _ => vec![],
    };

    let mut out = Vec::with_capacity(repos.len());
    for mut repo in repos {
        let url = repo.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !url.is_empty() {
            let current_name = repo.get("name").and_then(|v| v.as_str());
            let normalized_name = extensions::normalize_repository_display_name(current_name, &url);
            if let Some(obj) = repo.as_object_mut() {
                obj.insert("name".to_string(), json!(normalized_name));
            }
        }
        let format = repo.get("format").and_then(|v| v.as_str()).unwrap_or("projekt").to_string();
        if format == "projekt" && !url.is_empty() {
            match extensions::fetch_repo_index(&state.http, &url).await {
                Ok(fetched) => {
                    if let Some(obj) = repo.as_object_mut() {
                        obj.insert("sources".to_string(), Value::Array(fetched.sources));
                        obj.insert("fetchError".to_string(), Value::Null);
                    }
                }
                Err(err) => {
                    let msg = match err {
                        extensions::AddRepoError::Duplicate(m)
                        | extensions::AddRepoError::Invalid(m)
                        | extensions::AddRepoError::Upstream(m) => m,
                    };
                    if let Some(obj) = repo.as_object_mut() {
                        obj.insert("sources".to_string(), Value::Array(vec![]));
                        obj.insert("fetchError".to_string(), json!(msg));
                    }
                }
            }
        } else if let Some(obj) = repo.as_object_mut() {
            obj.insert("sources".to_string(), Value::Array(vec![]));
            obj.insert("fetchError".to_string(), Value::Null);
        }
        out.push(repo);
    }
    ok_json(Value::Array(out)).into_response()
}

async fn add_ext_repo(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(url) = body.get("url").and_then(|v| v.as_str()).map(ToString::to_string) else {
        return err_json(StatusCode::BAD_REQUEST, "url is required", None, None);
    };
    let name = body.get("name").and_then(|v| v.as_str()).map(ToString::to_string);
    match extensions::add_repository(&state.http, &state.config.db_path, &url, name).await {
        Ok(repo) => {
            if repo.get("format").and_then(|v| v.as_str()) == Some("mihon") {
                state.engines.sync_mihon_repos(&state.config.db_path).await;
            }
            (StatusCode::CREATED, ok_json(repo)).into_response()
        }
        Err(extensions::AddRepoError::Duplicate(msg)) => {
            err_json(StatusCode::CONFLICT, &msg, Some("DUPLICATE"), None)
        }
        Err(extensions::AddRepoError::Invalid(msg)) => {
            err_json(StatusCode::BAD_REQUEST, &msg, Some("VALIDATION_ERROR"), None)
        }
        Err(extensions::AddRepoError::Upstream(msg)) => {
            err_json(StatusCode::BAD_GATEWAY, &msg, Some("UPSTREAM_ERROR"), None)
        }
    }
}

async fn delete_ext_repo(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let was_mihon = tokio::task::spawn_blocking(move || -> bool {
        let Ok(conn) = db::open_db(&db_path) else {
            return false;
        };
        let fmt: Option<String> = conn
            .query_row(
                "SELECT format FROM extension_repositories WHERE id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .ok();
        let _ = conn.execute("DELETE FROM extension_repositories WHERE id = ?1", params![&id]);
        fmt.as_deref() == Some("mihon")
    })
    .await
    .unwrap_or(false);
    if was_mihon {
        state.engines.sync_mihon_repos(&state.config.db_path).await;
    }
    ok_json(Value::Null).into_response()
}

async fn list_installed_exts(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_extensions_raw(&conn)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(_)) => ok_json(Value::Array(vec![])).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

fn extension_install_error(message: &str) -> Response {
    if message.starts_with(extension_trust::UNSIGNED_REPOSITORY) {
        return err_json(StatusCode::CONFLICT, message, Some("UNSIGNED_REPOSITORY"), None);
    }
    err_json(StatusCode::BAD_REQUEST, message, None, None)
}

fn unsigned_acknowledged(body: &Value) -> bool {
    body.get("acknowledge_unsigned").and_then(Value::as_bool) == Some(true)
}

async fn install_ext_route(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(repo_id) = body.get("repository_id").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "repository_id is required", None, None);
    };
    let Some(source_key) = body.get("source_key").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "source_key is required", None, None);
    };
    match extensions::install_extension_from_repo(
        &state.http,
        &state.config.db_path,
        &state.config.extensions_dir,
        &state.sandbox,
        repo_id,
        source_key,
        unsigned_acknowledged(&body),
    )
    .await
    {
        Ok(installed) => {
            state.announce("library");
            (StatusCode::CREATED, ok_json(installed)).into_response()
        }
        Err(msg) => extension_install_error(&msg),
    }
}

async fn delete_installed_ext(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    if !is_safe_path_id(&id) {
        return err_json(StatusCode::BAD_REQUEST, "Invalid extension ID", None, None);
    }
    let db_path = state.config.db_path.clone();
    let ext_dir = state.config.extensions_dir.clone();
    let source_key = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        let sk: Option<String> = conn
            .query_row("SELECT source_key FROM installed_extensions WHERE id = ?1", params![&id], |r| r.get(0))
            .ok();
        let deleted = conn
            .execute("DELETE FROM installed_extensions WHERE id = ?1", params![&id])
            .unwrap_or(0);
        if deleted > 0 {
            let target = ext_dir.join(&id);
            if target.parent() == Some(ext_dir.as_path()) {
                let _ = std::fs::remove_dir_all(&target);
            }
        }
        sk
    })
    .await
    .ok()
    .flatten();
    if let Some(sk) = source_key {
        state.sandbox.dispose_source(&sk).await;
    }
    state.announce("library");
    ok_json(Value::Null).into_response()
}

async fn get_ext_icon(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;
    let Some(ext_dir) = extensions::safe_extension_dir(&state.config.extensions_dir, &id) else {
        return err_json(StatusCode::NOT_FOUND, "Extension icon not found", None, None);
    };
    if let Some(path) = extensions::find_extension_icon(&state.config.extensions_dir, &id) {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.extensions_dir, &path, MAX_ICON_BYTES).await
        {
            return image.into_response("private, max-age=86400");
        }
    }

    // Fetch & cache extension icon on-demand from `installed_extensions.icon_url`, else serve clean SVG monogram.
    let db_path = state.config.db_path.clone();
    let ext_id = id.clone();
    let info = tokio::task::spawn_blocking(move || -> Option<(String, Option<String>)> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT name, icon_url FROM installed_extensions WHERE id = ?1",
            params![&ext_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();

    if let Some((name, icon_url_opt)) = info {
        if let Some(ref raw_url) = icon_url_opt {
            if let Ok(parsed) = ssrf::validate_public_http_url(raw_url).await {
                let request = build_image_request(&state, parsed, None, None).await;
                if let Ok(image) = fetch_raster_image(&state.guarded_http, request, MAX_ICON_BYTES).await {
                    let _ = tokio::fs::create_dir_all(&ext_dir).await;
                    let name = format!("icon.{}", image.kind.extension());
                    let _ = tokio::fs::write(ext_dir.join(name), &image.bytes).await;
                    return image.into_response("private, max-age=86400");
                }
            }
        }
        let initial = name
            .chars()
            .find(|c| c.is_ascii_alphanumeric())
            .unwrap_or('S')
            .to_ascii_uppercase();
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1e293b"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="30" font-weight="700" fill="#38bdf8">{initial}</text></svg>"##
        );
        let mut response = (
            [
                (header::CONTENT_TYPE, "image/svg+xml"),
                (header::CACHE_CONTROL, "private, max-age=86400"),
            ],
            svg,
        ).into_response();
        secure_image_headers(response.headers_mut());
        return response;
    }

    err_json(StatusCode::NOT_FOUND, "Icon not found", None, None)
}

// ─── Backup, Source Network, Update Log, Live SSE ────────────────────────────

async fn get_backup_export(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        backup::export_reading_data_for_user(&db_path, uid.as_deref())
    })
    .await
    {
        Ok(Ok(data)) => ok_json(data).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Export failed: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_backup_status(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let owner = backup::owner_key(uid.as_deref());
    let cfg = backup::load_backup_config(&state.config.data_dir);
    let files = backup::list_backup_files_for_owner(&state.config.data_dir, &owner);
    let last_run = files
        .first()
        .and_then(|f| f.get("createdAt"))
        .cloned()
        .unwrap_or(Value::Null);
    let dir = backup::owner_dir(&state.config.data_dir, &owner)
        .to_string_lossy()
        .to_string();
    ok_json(json!({
        "config": cfg,
        "folder": dir,
        "directory": dir,
        "lastBackupAt": last_run,
        "lastRunAt": last_run,
        "files": files,
    }))
}

async fn get_backup_file_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let owner = backup::owner_key(uid.as_deref());
    match backup::read_backup_file_for_owner(&state.config.data_dir, &owner, &name) {
        Ok(data) => ok_json(data).into_response(),
        Err(msg) => err_json(StatusCode::NOT_FOUND, &msg, Some("NOT_FOUND"), None),
    }
}

async fn post_backup_now(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let data_dir = state.config.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        backup::create_backup_now_for_owner(&db_path, &data_dir, uid.as_deref())
    })
    .await
    {
        Ok(Ok(info)) => ok_json(info).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn patch_backup_config(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let mut cfg = backup::load_backup_config(&state.config.data_dir);
    if let Some(b) = body.get("enabled").and_then(|v| v.as_bool()) {
        cfg.enabled = b;
    }
    if let Some(h) = body
        .get("intervalHours")
        .or_else(|| body.get("interval_hours"))
        .and_then(|v| v.as_u64())
    {
        cfg.interval_hours = h.min(720);
        cfg.enabled = h > 0;
    }
    if let Some(k) = body
        .get("keep")
        .or_else(|| body.get("keep_count"))
        .and_then(|v| v.as_u64())
    {
        cfg.keep_count = (k as usize).clamp(1, 100);
    }
    backup::save_backup_config(&state.config.data_dir, &cfg);
    ok_json(json!(cfg))
}

async fn refresh_ext_repo(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let id_c = id.clone();
    let url_opt = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT url FROM extension_repositories WHERE id = ?1",
            params![&id_c],
            |r| r.get(0),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    let Some(url) = url_opt else {
        return err_json(StatusCode::NOT_FOUND, "Repository not found", None, None);
    };
    match extensions::fetch_repo_index(&state.http, &url).await {
        Ok(fetched) => {
            let db_path = state.config.db_path.clone();
            let now = db::now_iso();
            let name = fetched
                .name
                .unwrap_or_else(|| extensions::repository_name_from_url(&url));
            let fmt = fetched.format;
            let name_c = name.clone();
            let fmt_c = fmt.clone();
            let id_u = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_path) {
                    let _ = conn.execute(
                        "UPDATE extension_repositories SET name = ?1, format = ?2, last_fetched_at = ?3 WHERE id = ?4",
                        params![&name_c, &fmt_c, &now, &id_u],
                    );
                }
            })
            .await;
            ok_json(json!({
                "id": id,
                "name": name,
                "url": url,
                "format": fmt,
                "sources": fetched.sources,
                "fetchError": Value::Null,
            }))
            .into_response()
        }
        Err(err) => {
            let msg = match err {
                extensions::AddRepoError::Duplicate(m)
                | extensions::AddRepoError::Invalid(m)
                | extensions::AddRepoError::Upstream(m) => m,
            };
            err_json(StatusCode::BAD_GATEWAY, &msg, None, None)
        }
    }
}

async fn update_installed_ext(State(state): State<AppState>, AxumPath(id): AxumPath<String>, body: Option<Json<Value>>) -> Response {
    let db_path = state.config.db_path.clone();
    let info = tokio::task::spawn_blocking(move || -> Option<(String, String, Option<String>)> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT repository_id, source_key, source_code_hash FROM installed_extensions WHERE id = ?1",
            params![&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    let Some((repo_id, source_key, existing_hash)) = info else {
        return err_json(StatusCode::NOT_FOUND, "Extension not found", None, None);
    };
    match extensions::install_extension_from_repo(
        &state.http,
        &state.config.db_path,
        &state.config.extensions_dir,
        &state.sandbox,
        &repo_id,
        &source_key,
        body.is_some_and(|Json(body)| unsigned_acknowledged(&body)),
    )
    .await
    {
        Ok(updated) => {
            state.announce("library");
            let changed = updated["source_code_hash"].as_str() != existing_hash.as_deref();
            ok_json(json!({ "installed": updated, "changed": changed })).into_response()
        }
        Err(msg) => extension_install_error(&msg),
    }
}

async fn get_cache_status(State(state): State<AppState>, AxumPath(manga_id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let row = tokio::task::spawn_blocking(move || -> Option<Value> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT manga_id, thumbnail_url, sha256_url, updated_at FROM caches WHERE manga_id = ?1",
            params![&manga_id],
            |r| {
                Ok(json!({
                    "cached": true,
                    "manga_id": r.get::<_, String>(0)?,
                    "thumbnail_url": r.get::<_, Option<String>>(1)?,
                    "sha256_url": r.get::<_, Option<String>>(2)?,
                    "updated_at": r.get::<_, Option<String>>(3)?,
                }))
            },
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    ok_json(row.unwrap_or_else(|| json!({ "cached": false }))).into_response()
}

async fn get_history_for_manga(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_slug): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Vec<Value>> {
        let conn = db::open_db(&db_path)?;
        let all = db::list_history_for_user(&conn, uid.as_deref(), 500, 0)?;
        Ok(all
            .into_iter()
            .filter(|h| {
                h.get("manga_slug")
                    .and_then(|v| v.as_str())
                    .or_else(|| h.get("manga").and_then(|m| m.get("slug")).and_then(|v| v.as_str()))
                    == Some(manga_slug.as_str())
            })
            .collect())
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn get_download_by_id(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Option<Value>> {
        let conn = db::open_db(&db_path)?;
        let all = db::list_downloads(&conn, 500, 0)?;
        Ok(all
            .into_iter()
            .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(id.as_str())))
    })
    .await
    {
        Ok(Ok(Some(row))) => ok_json(row).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Download not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn pause_download_route(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    state.downloads.pause_download(&id).await;
    let db_path = state.config.db_path.clone();
    let res = tokio::task::spawn_blocking(move || -> rusqlite::Result<usize> {
        let conn = db::open_db(&db_path)?;
        conn.execute(
            "UPDATE downloads SET status = 'PAUSED' WHERE id = ?1",
            params![&id],
        )
    })
    .await;
    match res {
        Ok(Ok(0)) => err_json(StatusCode::NOT_FOUND, "Download not found", None, None),
        Ok(Ok(_)) => ok_json(json!({ "status": "PAUSED" })).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn resume_download_route(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    match state.downloads.resume_download(&id).await {
        Ok(true) => ok_json(json!({ "status": "PENDING" })).into_response(),
        Ok(false) => err_json(StatusCode::NOT_FOUND, "Download not found", None, None),
        Err(msg) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &msg, None, None),
    }
}

async fn get_source_network(State(state): State<AppState>) -> Json<Value> {
    let path = state.config.data_dir.join("source-network.json");
    let val: Value = std::fs::read_to_string(path)
        .ok()
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!({ "userAgent": null, "dohUrl": null }));
    ok_json(val)
}

async fn patch_source_network(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let path = state.config.data_dir.join("source-network.json");
    let mut current: Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!({ "userAgent": null, "dohUrl": null }));
    if let (Some(dst), Some(src)) = (current.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let _ = std::fs::create_dir_all(&state.config.data_dir);
    if let Ok(raw) = serde_json::to_string_pretty(&current) {
        let _ = std::fs::write(&path, raw);
    }
    state
        .sandbox
        .set_network_user_agent(
            current
                .get("userAgent")
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
        )
        .await;
    ok_json(current)
}

#[derive(Deserialize)]
struct LimitQuery {
    limit: Option<i64>,
}

async fn get_update_log(State(state): State<AppState>, Query(q): Query<LimitQuery>) -> Response {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_update_logs(&conn, limit)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(_)) => ok_json(Value::Array(vec![])).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn library_events_sse(
    State(state): State<AppState>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let rx = state.events_tx.subscribe();
    let initial = stream::once(async { Ok(Event::default().event("connected").data("{}")) });
    let live = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(scope) => {
                    return Some((
                        Ok(Event::default()
                            .event("change")
                            .data(json!({ "scope": scope }).to_string())),
                        rx,
                    ));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Sse::new(futures_util::stream::StreamExt::chain(initial, live))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(25)).text("ping"))
}

async fn get_library_release_estimates(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let uid_clone = uid.clone();
    let (mut rows, anime_items) = tokio::task::spawn_blocking(move || {
        let base = parity::compute_library_release_estimates_for_user(&db_path, uid_clone.as_deref());
        let mut animes: Vec<(String, String, Option<i64>, Option<i64>, Option<String>)> = Vec::new();
        if let Ok(conn) = db::open_db(&db_path) {
            let sql = if uid_clone.is_some() {
                "SELECT m.id, m.title,
                        (SELECT anilist_id FROM manga_overrides mo WHERE mo.manga_id = m.id AND (mo.user_id = ?1 OR mo.user_id IS NULL) ORDER BY mo.user_id DESC LIMIT 1),
                        (SELECT MAX(COALESCE(c.release_date, c.created_at)) FROM chapters c WHERE c.manga_id = m.id)
                 FROM mangas m
                 JOIN user_library ul ON ul.manga_id = m.id
                 WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL AND m.kind = 'anime'"
            } else {
                "SELECT m.id, m.title,
                        (SELECT anilist_id FROM manga_overrides mo WHERE mo.manga_id = m.id AND mo.user_id IS NULL LIMIT 1),
                        (SELECT MAX(COALESCE(c.release_date, c.created_at)) FROM chapters c WHERE c.manga_id = m.id)
                 FROM mangas m
                 WHERE m.in_library = 1 AND m.kind = 'anime'"
            };
            if let Ok(mut stmt) = conn.prepare(sql) {
                let mapper = |r: &rusqlite::Row<'_>| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<i64>>(2).ok().flatten(),
                        r.get::<_, Option<String>>(3).ok().flatten(),
                    ))
                };
                let iter = if let Some(ref u) = uid_clone {
                    stmt.query_map(rusqlite::params![u], mapper).ok()
                } else {
                    stmt.query_map([], mapper).ok()
                };
                if let Some(it) = iter {
                    for (id, title, ov_id, last_at) in it.flatten() {
                        animes.push((id, title, ov_id, None, last_at));
                    }
                }
            }
        }
        (base, animes)
    })
    .await
    .unwrap_or_default();

    let now_secs = chrono::Utc::now().timestamp();
    for (mid, title, ov_id, mal_id, last_at) in anime_items {
        if ov_id == Some(0) {
            continue;
        }
        if let Some(airing_at) = state.anilist.peek_next_airing_at(&title, ov_id, mal_id).await {
            if airing_at > now_secs {
                let next_iso = chrono::DateTime::<chrono::Utc>::from_timestamp(airing_at, 0)
                    .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                    .unwrap_or_default();
                if let Some(existing) = rows
                    .iter_mut()
                    .find(|r| r.get("manga_id").and_then(|v| v.as_str()) == Some(mid.as_str()))
                {
                    if let Some(obj) = existing.as_object_mut() {
                        obj.insert("next_expected_at".to_string(), json!(next_iso));
                    }
                } else {
                    rows.push(json!({
                        "manga_id": mid,
                        "interval_days": 7,
                        "next_expected_at": next_iso,
                        "last_chapter_at": last_at.unwrap_or_else(db::now_iso),
                    }));
                }
            }
        }
    }
    ok_json(Value::Array(rows))
}

/// Returns the current process resident set size (RSS) in MiB.
pub fn process_rss_mb() -> u64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct ProcessMemoryCounters {
            cb: u32,
            PageFaultCount: u32,
            PeakWorkingSetSize: usize,
            WorkingSetSize: usize,
            QuotaPeakPagedPoolUsage: usize,
            QuotaPagedPoolUsage: usize,
            QuotaPeakNonPagedPoolUsage: usize,
            QuotaNonPagedPoolUsage: usize,
            PagefileUsage: usize,
            PeakPagefileUsage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn K32GetProcessMemoryInfo(
                process: *mut std::ffi::c_void,
                ppsmem_counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }
        let mut pmc = std::mem::MaybeUninit::<ProcessMemoryCounters>::zeroed();
        let size = std::mem::size_of::<ProcessMemoryCounters>() as u32;
        let ok = unsafe {
            (*pmc.as_mut_ptr()).cb = size;
            K32GetProcessMemoryInfo(GetCurrentProcess(), pmc.as_mut_ptr(), size)
        };
        if ok != 0 {
            let ws = unsafe { pmc.assume_init().WorkingSetSize };
            return (ws as u64) / (1024 * 1024);
        }
        0
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(rss_pages) = statm.split_whitespace().nth(1).and_then(|s| s.parse::<u64>().ok()) {
                return (rss_pages * 4096) / (1024 * 1024);
            }
        }
        0
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        0
    }
}

async fn get_source_health(State(state): State<AppState>) -> Json<Value> {
    ok_json(Value::Array(state.source_health.snapshot()))
}

async fn desktop_activate_route(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let token = body.get("token").and_then(|v| v.as_str()).unwrap_or("");
    if token.is_empty() || !crypto::constant_time_eq(token.as_bytes(), state.activate_token.as_bytes()) {
        return err_json(StatusCode::FORBIDDEN, "Invalid instance token", None, None);
    }
    let archive_path = body
        .get("archivePath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let _ = state.activate_tx.send(DesktopActivateSignal { archive_path });
    ok_json(json!({ "activated": true })).into_response()
}

async fn anime_extensions_list(State(state): State<AppState>) -> Json<Value> {
    ok_json(
        state
            .engines
            .list_anime_extensions(&state.config.db_path)
            .await,
    )
}

async fn anime_ext_install_route(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(repo_id) = body.get("repository_id").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "repository_id is required", None, None);
    };
    let Some(pkg) = body.get("pkg").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "pkg is required", None, None);
    };
    if !unsigned_acknowledged(&body) {
        return extension_install_error("Unsigned repository: confirm you trust this APK to run on your computer.");
    }
    match state
        .engines
        .install_anime_extension(&state.config.db_path, repo_id, pkg)
        .await
    {
        Ok(v) => {
            state.announce("library");
            ok_json(v).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn anime_ext_remove_route(
    State(state): State<AppState>,
    AxumPath(pkg): AxumPath<String>,
) -> Response {
    match state.engines.remove_anime_extension(&pkg).await {
        Ok(()) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn get_legacy_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if source_id.is_empty() || manga_id.is_empty() || source_id.len() > 128 || manga_id.len() > 512 {
        return err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None);
    }
    let db_path = state.config.db_path.clone();
    let s_lookup = source_id.clone();
    let m_lookup = manga_id.clone();
    let mut source_url = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT thumbnail_url FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
            rusqlite::params![&s_lookup, &m_lookup],
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
    })
    .await
    .ok()
    .flatten();

    if !source_url
        .as_deref()
        .is_some_and(|u| u.starts_with("http://") || u.starts_with("https://"))
    {
        if let Ok(spec) = state.resolve_source(&source_id).await {
            if let Ok(val) = state
                .sandbox
                .call(&spec, "fetchMangaDetails", vec![json!(manga_id)])
                .await
            {
                if let Some(u) = val
                    .get("thumbnail_url")
                    .or_else(|| val.get("cover"))
                    .and_then(|v| v.as_str())
                {
                    source_url = Some(u.to_string());
                }
            }
        }
    }

    let Some(url) = source_url.filter(|u| u.starts_with("http://") || u.starts_with("https://")) else {
        return err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None);
    };
    let mut loc = String::from("/api/source/image-proxy?");
    loc.push_str(
        &url::form_urlencoded::Serializer::new(String::new())
            .append_pair("url", &url)
            .append_pair("source_id", &source_id)
            .finish(),
    );
    axum::response::Redirect::temporary(&loc).into_response()
}

async fn get_downloaded_chapter_file(
    State(state): State<AppState>,
    method: Method,
    req_headers: HeaderMap,
    AxumPath((chapter_id, filename)): AxumPath<(String, String)>,
) -> Response {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains(':')
        || filename.contains("..")
    {
        return err_json(StatusCode::BAD_REQUEST, "Invalid filename", None, None);
    }
    let db_path = state.config.db_path.clone();
    let cid = chapter_id.clone();
    let fname = filename.clone();
    let file_path = tokio::task::spawn_blocking(move || -> Option<std::path::PathBuf> {
        let conn = db::open_db(&db_path).ok()?;
        let base_dir: String = conn
            .query_row(
                "SELECT COALESCE(downloaded_path, file_path) FROM downloads
                 WHERE chapter_id = ?1 AND UPPER(status) = 'COMPLETED'
                 ORDER BY completed_at DESC LIMIT 1",
                rusqlite::params![&cid],
                |r| r.get(0),
            )
            .ok()?;
        let canon_base = std::fs::canonicalize(&base_dir).ok()?;
        let canon_file = std::fs::canonicalize(canon_base.join(&fname)).ok()?;
        if canon_file.starts_with(&canon_base) && canon_file.is_file() {
            Some(canon_file)
        } else {
            None
        }
    })
    .await
    .ok()
    .flatten();

    let Some(path) = file_path else {
        return err_json(StatusCode::NOT_FOUND, "Downloaded file not found", Some("NOT_FOUND"), None);
    };
    let Ok(meta) = tokio::fs::metadata(&path).await else {
        return err_json(StatusCode::NOT_FOUND, "Downloaded file unreadable", Some("NOT_FOUND"), None);
    };
    let total_len = meta.len();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ct = match ext.as_str() {
        "mp4" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "m3u8" => "application/vnd.apple.mpegurl",
        "ts" => "video/mp2t",
        "vtt" => "text/vtt; charset=utf-8",
        "srt" => "application/x-subrip; charset=utf-8",
        "ass" | "ssa" => "text/plain; charset=utf-8",
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => "application/octet-stream",
    };

    let mut start = 0u64;
    let mut end = total_len.saturating_sub(1);
    let mut partial = false;
    if let Some(range_str) = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_str.strip_prefix("bytes=") {
            if let Some((s, e)) = spec.split(',').next().and_then(|p| p.trim().split_once('-')) {
                if total_len == 0 {
                    return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                }
                if s.is_empty() {
                    if let Ok(suffix) = e.parse::<u64>() {
                        start = total_len.saturating_sub(suffix);
                        end = total_len - 1;
                        partial = true;
                    }
                } else if let Ok(parsed_start) = s.parse::<u64>() {
                    if parsed_start >= total_len {
                        let mut h = HeaderMap::new();
                        if let Ok(v) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                            h.insert(header::CONTENT_RANGE, v);
                        }
                        return (StatusCode::RANGE_NOT_SATISFIABLE, h).into_response();
                    }
                    start = parsed_start;
                    end = if e.is_empty() {
                        total_len - 1
                    } else {
                        e.parse::<u64>().unwrap_or(total_len - 1).min(total_len - 1)
                    };
                    if start > end {
                        return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                    }
                    partial = true;
                }
            }
        }
    }

    let length = if total_len == 0 { 0 } else { end - start + 1 };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    if let Ok(v) = HeaderValue::from_str(&length.to_string()) {
        headers.insert(header::CONTENT_LENGTH, v);
    }
    let status = if partial {
        if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total_len}")) {
            headers.insert(header::CONTENT_RANGE, v);
        }
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    if method == Method::HEAD {
        return (status, headers).into_response();
    }

    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return err_json(StatusCode::NOT_FOUND, "Downloaded file unreadable", Some("NOT_FOUND"), None);
    };
    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, "Seek failed", None, None);
    }
    let limited = file.take(length);
    let body_stream = stream::unfold(limited, |mut reader| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match reader.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), reader))
            }
            Err(e) => Some((Err(e), reader)),
        }
    });
    (status, headers, Body::from_stream(body_stream)).into_response()
}

async fn health_ready(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let ok = tokio::task::spawn_blocking(move || {
        db::open_db(&db_path)
            .and_then(|c| c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0)))
            .is_ok()
    })
    .await
    .unwrap_or(false);
    if ok {
        ok_json(json!({ "status": "ready", "database": "ok" })).into_response()
    } else {
        err_json(StatusCode::SERVICE_UNAVAILABLE, "Database unavailable", Some("NOT_READY"), None)
    }
}

async fn docs_openapi() -> Json<Value> {
    Json(json!({
        "openapi": "3.0.3",
        "info": {
            "title": "ProjektManga API (Rust pm-server)",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "paths": {
            "/api/health": { "get": { "summary": "Server health check" } },
            "/api/health/ready": { "get": { "summary": "Database readiness check" } },
            "/api/manga": { "get": { "summary": "List library manga" } },
            "/api/sources": { "get": { "summary": "List installed sources" } },
            "/api/downloads": { "get": { "summary": "List chapter downloads" } }
        }
    }))
}

async fn api_not_found() -> Response {
    err_json(StatusCode::NOT_FOUND, "API endpoint not found", Some("NOT_FOUND"), None)
}

// ─── Router & Server Binding ─────────────────────────────────────────────────

pub fn build_router(config: ServerConfig) -> Router {
    build_router_with_handle(config, 0).0
}

pub fn build_router_with_handle(config: ServerConfig, port: u16) -> (Router, ServerHandle) {
    try_build_router(config, port).expect("initialize the Projekt Manga database")
}

fn try_build_router(config: ServerConfig, port: u16) -> std::io::Result<(Router, ServerHandle)> {
    let conn = db::open_db(&config.db_path)
        .map_err(|error| std::io::Error::other(format!("Open the Projekt Manga database: {error}")))?;
    migrations::ensure_schema(&conn)
        .map_err(|error| std::io::Error::other(format!("Initialize the Projekt Manga database: {error}")))?;
    restore::recover_interrupted_restore_jobs(&conn)
        .map_err(|error| std::io::Error::other(format!("Recover interrupted restore jobs: {error}")))?;
    drop(conn);
    let http = ssrf::public_download_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build reqwest client");
    let guarded_http = ssrf::public_http_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build guarded reqwest client");
    let direct_http = ssrf::direct_http_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build configured-service client");

    let sandbox = SandboxPool::new(
        config.sandbox_bin.clone(),
        config.extensions_dir.clone(),
        config.data_dir.clone(),
    )
    .with_db_path(config.db_path.clone());
    let anilist = AniListClient::new(http.clone());
    let engines = engines::EngineManager::new(config.data_dir.clone(), http.clone());
    engines.attach_browser_sessions(sandbox.clone());
    let downloads = DownloadManager::new(
        config.db_path.clone(),
        config.data_dir.clone(),
        sandbox.clone(),
        engines.clone(),
        guarded_http.clone(),
    );
    let local_translation =
        local_translation::LocalTranslationManager::new(config.data_dir.clone(), direct_http.clone());
    scheduler::spawn_backup_scheduler(config.db_path.clone(), config.data_dir.clone());
    let (events_tx, _) = broadcast::channel(128);
    let (activate_tx, _) = broadcast::channel(16);
    let activate_token = launch_token();
    let webview_token = launch_token();
    let app_locked = Arc::new(AtomicBool::new(false));
    let desktop_access =
        DesktopAccess::new(port, &activate_token, &webview_token, Arc::clone(&app_locked));
    let started_at = Instant::now();
    let source_health = SourceHealthTracker::new();

    let handle = ServerHandle {
        port,
        started_at,
        engines: engines.clone(),
        sandbox: sandbox.clone(),
        local_translation: local_translation.clone(),
        activate_token: activate_token.clone(),
        webview_token,
        activate_tx: activate_tx.clone(),
        app_locked,
    };

    let index_html = config.web_spa_dir.join("index.html");
    let static_service =
        ServeDir::new(&config.web_spa_dir).fallback(ServeFile::new(index_html));

    let state = AppState {
        config: Arc::new(config),
        http,
        guarded_http,
        direct_http,
        sandbox,
        anilist,
        downloads,
        engines,
        local_translation,
        events_tx,
        source_health,
        started_at,
        port,
        activate_token,
        activate_tx,
        media_tickets: Arc::new(Mutex::new(HashMap::new())),
        history_thumb_inflight: Arc::new(Mutex::new(HashSet::new())),
        update_check: Arc::new(Mutex::new(UpdateCheckState {
            running: false,
            last: None,
        })),
    };

    let router = Router::new()
        // Health & Docs
        .route("/api", get(health))
        .route("/api/", get(health))
        .route("/api/health", get(health))
        .route("/api/health/ready", get(health_ready))
        .route("/api/docs/openapi.json", get(docs_openapi))
        // Manga & Library CRUD
        .route("/api/manga", get(get_mangas))
        .route("/api/manga/add", post(add_manga))
        .route("/api/manga/details/{id}", get(get_manga_detail))
        .route("/api/manga/category/{category_id}", get(get_manga_by_category))
        .route("/api/manga/links/all", get(get_all_manga_links))
        .route("/api/manga/{id}", get(get_manga_detail))
        .route("/api/manga/{id}/library", patch(set_manga_in_library))
        .route("/api/manga/{id}/delete", delete(delete_manga_route))
        .route("/api/manga/{id}/override", patch(patch_manga_override).delete(delete_manga_override))
        .route(
            "/api/manga/{id}/override/cover",
            post(upload_manga_cover).delete(remove_manga_cover)
                .layer(DefaultBodyLimit::max(MAX_COVER_BODY_BYTES)),
        )
        .route("/api/manga/{id}/migrate", post(migrate_manga_route))
        .route("/api/manga/{id}/links", get(get_manga_links_route).post(link_manga_source_route))
        .route("/api/manga/{id}/links/{link_id}", delete(unlink_manga_source_route))
        .route("/api/manga/{category_id}/{manga_slug}/add", post(add_manga_to_category_by_slug))
        // Library state
        .route("/api/library", get(get_library_state))
        .route("/api/library/release-estimates", get(get_library_release_estimates))
        .route("/api/library/{manga_id}", patch(patch_library_state))
        // Chapters
        .route("/api/chapter/recent", get(get_recent_chapters))
        .route("/api/chapter/add-history", post(add_chapter_as_history))
        .route("/api/chapter/{manga_slug}", get(get_chapters_by_slug))
        .route("/api/chapter/{manga_slug}/bulk-mark-read", post(bulk_mark_read))
        .route("/api/chapter/{manga_slug}/bulk-mark-unread", post(bulk_mark_unread))
        .route("/api/chapter/{manga_slug}/{chapter_key}/mark-read", post(mark_chapter_read))
        .route("/api/chapter/{manga_slug}/{chapter_key}/mark-unread", post(mark_chapter_unread))
        .route("/api/chapter/{manga_slug}/{chapter_key}/{page}/mark-by-page", post(mark_chapter_by_page))
        .route("/api/chapter/{manga_slug}/{chapter_key}/position", post(save_chapter_position))
        // Categories
        .route("/api/category", get(get_categories))
        .route("/api/category/state", get(get_category_state))
        .route("/api/category/add", post(add_category_route))
        .route("/api/category/update/{id}", put(update_category_route))
        .route("/api/category/delete/{id}", delete(delete_category_route))
        .route(
            "/api/category/{category_id}/manga/{manga_id}",
            put(put_category_member).delete(delete_category_member),
        )
        // History
        .route("/api/history", get(get_history))
        .route("/api/history/add", post(add_history_route))
        .route("/api/history/delete/{id}", delete(delete_history_route))
        .route("/api/history/delete-many", post(delete_history_many))
        .route("/api/history/{manga_slug}", get(get_history_for_manga))
        // Sources & Extensions execution
        .route("/api/source/sources", get(get_sources))
        .route("/api/source/list", get(get_sources))
        .route("/api/source/health", get(get_source_health))
        .route("/api/source/capabilities", get(get_all_capabilities))
        .route("/api/source/image-proxy", get(image_proxy))
        .route("/api/source/media-proxy", get(media_proxy).head(media_proxy))
        .route("/api/source/anime-metadata", get(get_anime_metadata))
        .route("/api/source/title-metadata/search", get(search_title_metadata))
        .route("/api/source/title-metadata/relations", get(get_title_relations))
        .route(
            "/api/source/library/check-updates",
            get(get_library_check_updates).post(start_library_check_updates),
        )
        .route("/api/source/{source_id}/capabilities", get(get_source_capabilities))
        .route("/api/source/{source_id}/catalogue", get(source_catalogue_page))
        .route("/api/source/{source_id}/search-page", get(source_search_page))
        .route("/api/source/{source_id}/manga", get(source_manga_legacy))
        .route("/api/source/{source_id}/search", get(source_search_legacy))
        .route("/api/source/{source_id}/manga/{manga_id}", get(source_manga_details))
        .route("/api/source/{source_id}/manga/{manga_id}/thumbnail", get(source_manga_thumbnail))
        .route("/api/source/{source_id}/manga/{manga_slug}/updates", post(source_manga_updates))
        .route("/api/source/{source_id}/chapter/{chapter_id}/pages", get(source_chapter_pages))
        .route("/api/source/{source_id}/episode/{episode_id}/streams", get(source_episode_streams))
        .route("/api/source/{source_id}/filters", get(source_filters))
        .route(
            "/api/source/{source_id}/browser-session",
            get(get_browser_session).put(put_browser_session).delete(delete_browser_session),
        )
        .route("/api/source/{source_id}/keys-from-urls", post(source_keys_from_urls))
        // Cache / Thumbnails
        .route("/api/cache/thumbnail/{manga_id}", get(get_thumbnail))
        .route(
            "/api/cache/history-thumbnail/{source_id}/{manga_slug}",
            get(get_history_thumbnail),
        )
        .route(
            "/api/cache/legacy-thumbnail/{source_id}/{manga_id}",
            get(get_legacy_thumbnail),
        )
        .route("/api/cache/sync/{manga_id}", post(sync_thumbnail))
        .route("/api/cache/status/{manga_id}", get(get_cache_status))
        // Downloads
        .route("/api/downloads/events", get(download_events_sse))
        .route("/api/downloads", get(get_downloads))
        .route("/api/downloads/chapter", post(post_download_chapter))
        .route("/api/downloads/directory", get(get_download_directory).patch(patch_download_directory))
        .route("/api/downloads/stats", get(get_download_stats))
        .route("/api/downloads/storage-limit", patch(patch_download_limit))
        .route("/api/downloads/at-once", patch(patch_downloads_at_once))
        .route("/api/downloads/chapter/{chapter_id}/check", get(check_chapter_downloaded))
        .route("/api/downloads/chapter/{chapter_id}/pages", get(get_downloaded_chapter_pages))
        .route("/api/downloads/chapter/{chapter_id}/page/{index}", get(get_downloaded_page_file))
        .route(
            "/api/downloads/chapter/{chapter_id}/file/{filename}",
            get(get_downloaded_chapter_file).head(get_downloaded_chapter_file),
        )
        .route("/api/downloads/chapter/{chapter_id}/cbz", get(get_downloaded_cbz))
        .route("/api/downloads/{id}", get(get_download_by_id).delete(delete_download))
        .route("/api/downloads/{id}/pause", patch(pause_download_route))
        .route("/api/downloads/{id}/resume", patch(resume_download_route))
        // Extensions management
        .route("/api/extensions/repositories", get(list_ext_repos).post(add_ext_repo))
        .route("/api/extensions/repositories/{id}", delete(delete_ext_repo))
        .route("/api/extensions/repositories/{id}/refresh", post(refresh_ext_repo))
        .route("/api/extensions/installed", get(list_installed_exts).post(install_ext_route))
        .route("/api/extensions/installed/{id}", delete(delete_installed_ext))
        .route("/api/extensions/installed/{id}/update", post(update_installed_ext))
        .route("/api/extensions/installed/{id}/icon", get(get_ext_icon))
        .route("/api/extensions/anime", get(anime_extensions_list))
        .route("/api/extensions/anime/install", post(anime_ext_install_route))
        .route("/api/extensions/anime/{pkg}", delete(anime_ext_remove_route))
        // Backup, Settings, Update Log, Live SSE
        .route("/api/backup/export", get(get_backup_export))
        .route("/api/backup", get(get_backup_status).post(post_backup_now))
        .route("/api/backup/config", patch(patch_backup_config))
        .route("/api/backup/files/{name}", get(get_backup_file_route))
        .route("/api/source-network", get(get_source_network).patch(patch_source_network))
        .route("/api/update-log", get(get_update_log))
        .route("/api/library-events/stream", get(library_events_sse))
        .route("/api/desktop/activate", post(desktop_activate_route))
        .merge(routes_extra::extra_routes())
        .route("/api/{*rest}", axum::routing::any(api_not_found))
        .route("/cache-assets/{filename}", get(cache_asset))
        .fallback_service(static_service)
        .layer(axum::middleware::from_fn_with_state(desktop_access, require_desktop_access))
        .layer(axum::middleware::from_fn(desktop_documents::protect_desktop_documents))
        .with_state(state);

    Ok((router, handle))
}

/// Binds on `127.0.0.1:<preferred_port>` (falling back to any free port) and returns `(port, future)`.
pub async fn bind_server(
    config: ServerConfig,
    preferred_port: u16,
) -> std::io::Result<(u16, impl std::future::Future<Output = ()>)> {
    let (handle, fut) = bind_server_with_handle(config, preferred_port).await?;
    Ok((handle.port, fut))
}

/// Binds on `127.0.0.1:<preferred_port>` and returns `(ServerHandle, future)` for shell lifecycle control.
pub async fn bind_server_with_handle(
    config: ServerConfig,
    preferred_port: u16,
) -> std::io::Result<(ServerHandle, impl std::future::Future<Output = ()>)> {
    let listener = match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], preferred_port))).await
    {
        Ok(l) => l,
        Err(_) => TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?,
    };
    let port = listener.local_addr()?.port();
    let (app, handle) = try_build_router(config, port)?;
    handle.engines.boot_installed_engines();
    let fut = async move {
        let _ = axum::serve(listener, app).await;
    };
    Ok((handle, fut))
}
