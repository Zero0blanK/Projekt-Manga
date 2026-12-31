//! Chapter & episode download queue, storage settings, CBZ/page/media serving, orphan cleanup, and SSE.

#[allow(unused_imports)]
use super::prelude::*;
use crate::downloads::{build_cbz_bytes, dir_size_bytes, list_chapter_downloaded_files};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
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


async fn download_orphans(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let dl_root = std::path::PathBuf::from(state.downloads.get_settings().await.directory);
    match tokio::task::spawn_blocking(move || scheduler::find_orphan_downloads(&db_path, &dl_root)).await {
        Ok(Ok(list)) => ok_json(Value::Array(list)).into_response(),
        _ => err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not check download ownership", None, None),
    }
}

async fn download_orphans_cleanup(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let ids: Vec<String> = body
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
        .unwrap_or_default();
    let db_path = state.config.db_path.clone();
    let dl_root = std::path::PathBuf::from(state.downloads.get_settings().await.directory);
    match tokio::task::spawn_blocking(move || scheduler::cleanup_orphan_downloads(&db_path, &dl_root, &ids)).await {
        Ok(Ok((removed, freed))) => ok_json(json!({ "removed": removed, "freedBytes": freed })).into_response(),
        _ => err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not verify download ownership", None, None),
    }
}

#[derive(Deserialize)]
struct RestoreScanQuery {
    root: Option<String>,
}

async fn download_restore_scan(
    State(state): State<AppState>,
    Query(q): Query<RestoreScanQuery>,
) -> Json<Value> {
    let db_path = state.config.db_path.clone();
    let dl_root = std::path::PathBuf::from(state.downloads.get_settings().await.directory);
    let root_opt = q.root;
    let res = tokio::task::spawn_blocking(move || {
        crate::parity::scan_downloads_to_restore(&db_path, &dl_root, root_opt.as_deref())
    })
    .await
    .unwrap_or_else(|_| json!({ "roots": [], "titles": [], "restorableChapters": 0, "scanned": 0 }));
    ok_json(res)
}

async fn download_restore_run(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let title_ids: Vec<String> = body
        .get("titles")
        .or_else(|| body.get("titleIds"))
        .or_else(|| body.get("title_ids"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
        .unwrap_or_default();
    let root_opt = body
        .get("root")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let db_path = state.config.db_path.clone();
    let dl_root = std::path::PathBuf::from(state.downloads.get_settings().await.directory);
    let res = tokio::task::spawn_blocking(move || {
        crate::parity::restore_downloads_from_disk(
            &db_path,
            &dl_root,
            &title_ids,
            root_opt.as_deref(),
        )
    })
    .await
    .unwrap_or_else(|_| json!({ "restored": 0, "relinked": 0, "titles": [] }));
    if res.get("restored").and_then(|v| v.as_u64()).unwrap_or(0) > 0
        || res.get("relinked").and_then(|v| v.as_u64()).unwrap_or(0) > 0
    {
        state.announce("library");
    }
    ok_json(res)
}

async fn download_chapter_media(
    State(state): State<AppState>,
    AxumPath(chapter_id): AxumPath<String>,
) -> Response {
    let db_path = state.config.db_path.clone();
    let cid = chapter_id.clone();
    let manifest_opt = tokio::task::spawn_blocking(move || -> Option<Value> {
        let conn = crate::db::open_db(&db_path).ok()?;
        let dl_dir: String = conn
            .query_row(
                "SELECT COALESCE(downloaded_path, file_path) FROM downloads
                 WHERE chapter_id = ?1 AND status = 'COMPLETED'
                 ORDER BY completed_at DESC LIMIT 1",
                rusqlite::params![&cid],
                |r| r.get(0),
            )
            .ok()?;
        let raw = std::fs::read_to_string(std::path::Path::new(&dl_dir).join("media.json")).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let media_file = parsed.get("mediaFile").and_then(|v| v.as_str())?;
        let kind = parsed.get("kind").and_then(|v| v.as_str()).unwrap_or("hls");
        let remuxed = parsed.get("remuxed").and_then(|v| v.as_bool()).unwrap_or(false);
        let quality = parsed.get("quality").and_then(|v| v.as_str());
        let enc_ch: String = url::form_urlencoded::byte_serialize(cid.as_bytes()).collect();
        let build_url = |fname: &str| {
            let enc_f: String = url::form_urlencoded::byte_serialize(fname.as_bytes()).collect();
            format!("/api/downloads/chapter/{enc_ch}/file/{enc_f}")
        };
        let mut stream = json!({
            "url": build_url(media_file),
            "type": kind,
        });
        if let Some(q) = quality {
            stream["quality"] = json!(q);
        }
        let subtitles: Vec<Value> = parsed
            .get("subtitles")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|s| {
                        let file = s.get("file").and_then(|v| v.as_str())?;
                        let lang = s.get("lang").and_then(|v| v.as_str()).unwrap_or("Subtitle");
                        Some(json!({
                            "url": build_url(file),
                            "lang": lang,
                            "format": "vtt",
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(json!({
            "chapterId": cid,
            "offline": true,
            "remuxed": remuxed,
            "streams": [stream],
            "subtitles": subtitles,
        }))
    })
    .await
    .ok()
    .flatten();

    match manifest_opt {
        Some(m) => ok_json(m).into_response(),
        None => ok_json(Value::Null).into_response(),
    }
}


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/downloads/events", get(download_events_sse))
        .route("/api/downloads", get(get_downloads))
        .route("/api/downloads/chapter", post(post_download_chapter))
        .route(
            "/api/downloads/directory",
            get(get_download_directory).patch(patch_download_directory),
        )
        .route("/api/downloads/stats", get(get_download_stats))
        .route("/api/downloads/storage-limit", patch(patch_download_limit))
        .route("/api/downloads/at-once", patch(patch_downloads_at_once))
        .route("/api/downloads/orphans", get(download_orphans))
        .route("/api/downloads/orphans/cleanup", post(download_orphans_cleanup))
        .route("/api/downloads/restore/scan", get(download_restore_scan))
        .route("/api/downloads/restore", post(download_restore_run))
        .route("/api/downloads/chapter/{chapter_id}/check", get(check_chapter_downloaded))
        .route("/api/downloads/chapter/{chapter_id}/pages", get(get_downloaded_chapter_pages))
        .route("/api/downloads/chapter/{chapter_id}/page/{index}", get(get_downloaded_page_file))
        .route(
            "/api/downloads/chapter/{chapter_id}/file/{filename}",
            get(get_downloaded_chapter_file).head(get_downloaded_chapter_file),
        )
        .route("/api/downloads/chapter/{chapter_id}/media", get(download_chapter_media))
        .route("/api/downloads/chapter/{chapter_id}/cbz", get(get_downloaded_cbz))
        .route("/api/downloads/{id}", get(get_download_by_id).delete(delete_download))
        .route("/api/downloads/{id}/pause", patch(pause_download_route))
        .route("/api/downloads/{id}/resume", patch(resume_download_route))
}
