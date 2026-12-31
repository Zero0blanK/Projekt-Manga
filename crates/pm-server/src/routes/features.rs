//! Notification channels, page translation (online & local), torrents, and shared UI settings routes.

#[allow(unused_imports)]
use super::prelude::*;
// â”€â”€â”€ Notification Channels â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async fn notif_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let data_dir = state.config.data_dir.clone();
    match tokio::task::spawn_blocking(move || notifications::list_channels(&db_path, &data_dir, uid.as_deref())).await {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        _ => ok_json(Value::Array(vec![])).into_response(),
    }
}

async fn notif_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let data_dir = state.config.data_dir.clone();
    match tokio::task::spawn_blocking(move || notifications::create_channel(&db_path, &data_dir, uid.as_deref(), &body)).await {
        Ok(Ok(row)) => (StatusCode::CREATED, ok_json(row)).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn notif_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let data_dir = state.config.data_dir.clone();
    match tokio::task::spawn_blocking(move || notifications::update_channel(&db_path, &data_dir, uid.as_deref(), &id, &body)).await {
        Ok(Ok(Some(row))) => ok_json(row).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Channel not found", None, None),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn notif_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let _ = tokio::task::spawn_blocking(move || notifications::delete_channel(&db_path, uid.as_deref(), &id)).await;
    ok_json(Value::Null).into_response()
}

async fn notif_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    match notifications::test_channel(&state.guarded_http, &state.config.db_path, &state.config.data_dir, uid.as_deref(), &id).await {
        Ok(ch) => ok_json(ch).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn notif_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let res = notifications::dispatch_chapter_alert(
        &state.guarded_http,
        &state.config.db_path,
        &state.config.data_dir,
        uid.as_deref(),
        &body,
    )
    .await;
    ok_json(res)
}

// â”€â”€â”€ Translation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async fn tr_status(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let user_status = translate::status(&state.config.db_path, &state.config.data_dir, uid.as_deref());
    if user_status.get("available").and_then(|v| v.as_bool()) == Some(true) {
        return ok_json(user_status);
    }
    let local = state.local_translation.status().await;
    if local.get("enabled").and_then(|v| v.as_bool()) == Some(true) {
        return ok_json(json!({
            "enabled": true,
            "available": true,
            "provider": "local",
            "origin": "local",
            "server_configured": false,
            "source": "ja",
        }));
    }
    ok_json(user_status)
}

async fn tr_get_settings(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    ok_json(
        translate::get_settings(&state.config.db_path, &state.config.data_dir, uid.as_deref())
            .unwrap_or(Value::Null),
    )
}

async fn tr_put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    match translate::save_settings(&state.config.db_path, &state.config.data_dir, uid.as_deref(), &body) {
        Ok(v) => ok_json(v).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn tr_del_settings(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let _ = translate::delete_settings(&state.config.db_path, uid.as_deref());
    ok_json(Value::Null)
}

async fn tr_translate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    if translate::get_settings(&state.config.db_path, &state.config.data_dir, uid.as_deref()).is_some() {
        return match translate::translate_texts(
            &state.guarded_http,
            &state.config.db_path,
            &state.config.data_dir,
            uid.as_deref(),
            &body,
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        };
    }
    let texts: Vec<String> = body
        .get("texts")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
        .unwrap_or_default();
    let target = body.get("target").and_then(|v| v.as_str()).unwrap_or("en");
    let context = body.get("context").and_then(|v| v.as_str());
    match state
        .local_translation
        .translate_locally_with_context(&texts, target, context)
        .await
    {
        Ok(translations) => ok_json(json!({ "translations": translations })).into_response(),
        Err(msg) => err_json(StatusCode::SERVICE_UNAVAILABLE, &msg, None, None),
    }
}

#[derive(Deserialize)]
struct SavedQuery {
    scope: Option<String>,
    target: Option<String>,
    page: Option<String>,
}

async fn tr_saved_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SavedQuery>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let pages = translate::list_saved(
        &state.config.db_path,
        uid.as_deref(),
        q.scope.as_deref().unwrap_or(""),
        q.target.as_deref().unwrap_or("en"),
    )
    .unwrap_or_default();
    ok_json(json!({ "pages": pages }))
}

async fn tr_saved_count(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let count = translate::count_saved(&state.config.db_path, uid.as_deref());
    ok_json(json!({ "count": count }))
}

async fn tr_saved_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    match translate::save_page(&state.config.db_path, uid.as_deref(), &body) {
        Ok(()) => ok_json(Value::Null).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
    }
}

async fn tr_saved_vis(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let saved = translate::set_visibility(&state.config.db_path, uid.as_deref(), &body).unwrap_or(false);
    ok_json(json!({ "saved": saved }))
}

async fn tr_saved_clear(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SavedQuery>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let removed = translate::clear_saved(
        &state.config.db_path,
        uid.as_deref(),
        q.scope.as_deref(),
        q.page.as_deref(),
    )
    .unwrap_or(0);
    ok_json(json!({ "removed": removed }))
}

#[derive(Deserialize)]
struct LocalModelQuery {
    model: Option<String>,
}

async fn tr_local_status(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.local_translation.status().await)
}

async fn tr_local_download(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Response {
    let model = body
        .as_ref()
        .and_then(|b| b.0.get("model").and_then(|v| v.as_str()));
    match state.local_translation.start_download(model).await {
        Ok(st) => ok_json(st).into_response(),
        Err(msg) => {
            let code = if msg.contains("Another translation model is downloading") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            err_json(code, &msg, None, None)
        }
    }
}

async fn tr_local_config(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    match state.local_translation.configure(&body).await {
        Ok(st) => ok_json(st).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn tr_local_delete(
    State(state): State<AppState>,
    Query(q): Query<LocalModelQuery>,
) -> Response {
    match state.local_translation.remove(q.model.as_deref()).await {
        Ok(st) => ok_json(st).into_response(),
        Err(msg) => {
            let code = if msg.contains("still downloading") {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            err_json(code, &msg, None, None)
        }
    }
}


// â”€â”€â”€ Torrents â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async fn torrent_get_settings(State(state): State<AppState>) -> Json<Value> {
    let s = torrents::load_settings(&state.config.data_dir);
    ok_json(torrents::public_settings(&s))
}

async fn torrent_patch_settings(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let mut s = torrents::load_settings(&state.config.data_dir);
    if let Some(u) = body
        .get("torrserver_url")
        .or_else(|| body.get("engine_url"))
        .and_then(|v| v.as_str())
    {
        s.engine_url = u.trim().to_string();
        if body.get("enabled").is_none() {
            s.enabled = !s.engine_url.is_empty();
        }
    }
    if let Some(e) = body.get("enabled").and_then(|v| v.as_bool()) {
        s.enabled = e;
    }
    if let Some(u) = body.get("username").and_then(|v| v.as_str()) {
        s.username = if u.trim().is_empty() {
            None
        } else {
            Some(u.trim().to_string())
        };
    } else if body.get("username").is_some_and(|v| v.is_null()) {
        s.username = None;
    }
    if body.get("clear_password").and_then(|v| v.as_bool()) == Some(true) {
        s.password = None;
    } else if let Some(p) = body.get("password").and_then(|v| v.as_str()) {
        s.password = if p.is_empty() { None } else { Some(p.to_string()) };
    }
    if let Some(allow) = body.get("allow_local_indexers").and_then(|v| v.as_bool()) {
        s.allow_local_indexers = allow;
    }
    torrents::save_settings(&state.config.data_dir, &s);
    ok_json(torrents::public_settings(&s))
}

async fn torrent_status(State(state): State<AppState>) -> Json<Value> {
    let s = torrents::load_settings(&state.config.data_dir);
    ok_json(torrents::probe_engine(&state.direct_http, &s).await)
}

async fn torrent_indexers_list(State(state): State<AppState>) -> Json<Value> {
    let list: Vec<Value> = torrents::load_indexers(&state.config.data_dir)
        .iter()
        .map(torrents::public_indexer)
        .collect();
    ok_json(Value::Array(list))
}

async fn torrent_indexers_create(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    match torrents::create_indexer(&state.config.data_dir, &body) {
        Ok(item) => (StatusCode::CREATED, ok_json(torrents::public_indexer(&item))).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn torrent_indexers_patch(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    match torrents::update_indexer(&state.config.data_dir, &id, &body) {
        Some(item) => ok_json(torrents::public_indexer(&item)).into_response(),
        None => err_json(StatusCode::NOT_FOUND, "Indexer not found", None, None),
    }
}

async fn torrent_indexers_delete(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<Value> {
    let _ = torrents::delete_indexer(&state.config.data_dir, &id);
    ok_json(Value::Null)
}

async fn torrent_resolve(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let s = torrents::load_settings(&state.config.data_dir);
    match torrents::resolve_magnet(&state.direct_http, &s, &body).await {
        Ok(v) => ok_json(v).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

#[derive(Deserialize)]
struct TorrentStreamQuery {
    t: Option<String>,
}

async fn torrent_stream(
    State(state): State<AppState>,
    method: axum::http::Method,
    AxumPath((hash, index)): AxumPath<(String, String)>,
    Query(q): Query<TorrentStreamQuery>,
    req_headers: HeaderMap,
) -> Response {
    let s = torrents::load_settings(&state.config.data_dir);
    if !s.enabled {
        return err_json(StatusCode::SERVICE_UNAVAILABLE, "Torrent streaming disabled", None, None);
    }
    if hash.is_empty()
        || hash.len() > 128
        || !hash.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return err_json(StatusCode::BAD_REQUEST, "Invalid torrent hash", None, None);
    }
    let Ok(file_index) = index.parse::<u32>() else {
        return err_json(StatusCode::BAD_REQUEST, "Invalid torrent file index", None, None);
    };
    if let Some(tok) = q.t.as_deref() {
        if !torrents::verify_stream_token(&hash, file_index, tok) {
            return err_json(StatusCode::FORBIDDEN, "Invalid or expired torrent stream token", None, None);
        }
    } else if current_user_id(&state, &req_headers).is_none() {
        return err_json(StatusCode::FORBIDDEN, "Signed torrent stream token required", None, None);
    }
    let Ok(base_url) = torrents::validate_engine_url(&s.engine_url) else {
        return err_json(StatusCode::BAD_REQUEST, "Invalid TorrServer URL", None, None);
    };
    let stream_url = format!("{}/stream", base_url.as_str().trim_end_matches('/'));
    let mut req = if method == axum::http::Method::HEAD {
        state.direct_http.head(&stream_url)
    } else {
        state.direct_http.get(&stream_url)
    }
    .query(&[
        ("link", hash.as_str()),
        ("index", &file_index.to_string()),
        ("play", ""),
    ]);
    if let (Some(u), Some(p)) = (&s.username, &s.password) {
        req = req.basic_auth(u, Some(p));
    }
    if let Some(range) = req_headers.get(header::RANGE) {
        req = req.header(header::RANGE, range);
    }
    match req.send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let mut out_headers = HeaderMap::new();
            let raw_ct = resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok());
            let safe_ct = crate::media_proxy::safe_media_content_type(raw_ct);
            out_headers.insert(header::CONTENT_TYPE, axum::http::HeaderValue::from_static(safe_ct));
            out_headers.insert(
                header::CONTENT_SECURITY_POLICY,
                axum::http::HeaderValue::from_static("sandbox"),
            );
            out_headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                axum::http::HeaderValue::from_static("nosniff"),
            );
            for name in [
                header::CONTENT_LENGTH,
                header::CONTENT_RANGE,
                header::ACCEPT_RANGES,
            ] {
                if let Some(val) = resp.headers().get(&name) {
                    out_headers.insert(name, val.clone());
                }
            }
            let stream = resp.bytes_stream();
            (status, out_headers, Body::from_stream(stream)).into_response()
        }
        Err(e) => err_json(StatusCode::BAD_GATEWAY, &format!("Stream failed: {e}"), None, None),
    }
}


async fn tr_ocr_unavailable() -> Response {
    // Returning 404 lets `apps/web/src/lib/page-translation.ts` fall back cleanly to
    // built-in client-side WebView OCR, then translate locally via `llama-server`.
    err_json(
        StatusCode::NOT_FOUND,
        "Server-side ONNX OCR is not bundled in this build; using client-side OCR.",
        Some("NOT_FOUND"),
        None,
    )
}


// â”€â”€â”€ Shared UI Settings â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

fn ui_settings_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join("ui-settings.json")
}

fn sanitize_ui_settings_payload(body: &Value) -> Result<Value, &'static str> {
    let Some(obj) = body.as_object() else {
        return Err("Invalid UI settings payload");
    };
    let mut settings_map = serde_json::Map::new();
    if let Some(raw_settings) = obj.get("settings").and_then(|v| v.as_object()) {
        for (k, v) in raw_settings {
            if settings_map.len() >= 256 {
                break;
            }
            if k.len() > 256 || matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
                continue;
            }
            if let Some(s) = v.as_str() {
                if s.len() <= 4096 {
                    settings_map.insert(k.clone(), v.clone());
                }
            } else if v.is_boolean() || v.is_number() {
                settings_map.insert(k.clone(), v.clone());
            }
        }
    }
    let mut out = serde_json::Map::new();
    out.insert("settings".to_string(), Value::Object(settings_map));
    if let Some(view) = obj.get("view").and_then(|v| v.as_str()) {
        if matches!(view, "grid" | "compact" | "list") {
            out.insert("view".to_string(), Value::String(view.to_string()));
        }
    }
    if let Some(sort) = obj.get("sort").and_then(|v| v.as_str()) {
        if matches!(sort, "latest" | "title" | "rating" | "progress" | "lastRead") {
            out.insert("sort".to_string(), Value::String(sort.to_string()));
        }
    }
    if let Some(sort_dir) = obj.get("sortDir").and_then(|v| v.as_str()) {
        if matches!(sort_dir, "asc" | "desc") {
            out.insert("sortDir".to_string(), Value::String(sort_dir.to_string()));
        }
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let max_ts = now_ms.saturating_add(60_000);
    let updated_at = obj
        .get("updatedAt")
        .and_then(|v| v.as_i64())
        .filter(|&ts| ts > 0)
        .map(|ts| ts.min(max_ts))
        .unwrap_or(now_ms);
    out.insert("updatedAt".to_string(), json!(updated_at));
    Ok(Value::Object(out))
}

async fn ui_settings_get(State(state): State<AppState>) -> Json<Value> {
    let path = ui_settings_path(&state.config.data_dir);
    let data = tokio::task::spawn_blocking(move || {
        let raw = std::fs::read_to_string(&path).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        sanitize_ui_settings_payload(&parsed).ok()
    })
    .await
    .ok()
    .flatten();
    ok_json(data.unwrap_or(Value::Null))
}

fn ui_settings_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

async fn ui_settings_put(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let clean = match sanitize_ui_settings_payload(&body) {
        Ok(v) => v,
        Err(msg) => return err_json(StatusCode::BAD_REQUEST, msg, None, None),
    };
    let path = ui_settings_path(&state.config.data_dir);
    let saved = clean.clone();
    let incoming_ts = clean
        .get("updatedAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let res = tokio::task::spawn_blocking(move || -> Result<Option<Value>, String> {
        let _guard = ui_settings_lock().lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(existing) = serde_json::from_str::<Value>(&raw) {
                let existing_ts = existing
                    .get("updatedAt")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                if existing_ts > incoming_ts {
                    return Ok(Some(existing));
                }
            }
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let serialized = serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())?;
        let tmp = path.with_extension(format!(
            "json.{}.{}.tmp",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::write(&tmp, serialized).map_err(|e| e.to_string())?;
        if let Err(err) = std::fs::rename(&tmp, &path) {
            // On Windows, rename over an existing file can fail if concurrently opened; retry once via copy+remove.
            std::fs::copy(&tmp, &path).map_err(|e| format!("{err}; fallback copy failed: {e}"))?;
            let _ = std::fs::remove_file(&tmp);
        }
        Ok(None)
    })
    .await;
    match res {
        Ok(Ok(None)) => ok_json(clean).into_response(),
        Ok(Ok(Some(existing))) => (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "message": "UI settings conflict: newer settings already saved",
                "code": "CONFLICT",
                "data": existing,
            })),
        )
            .into_response(),
        Ok(Err(e)) => err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Could not save UI settings: {e}"),
            None,
            None,
        ),
        Err(e) => err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Task error: {e}"),
            None,
            None,
        ),
    }
}

#[cfg(test)]
mod ui_settings_tests {
    use super::*;

    #[test]
    fn sanitize_ui_settings_keeps_valid_values_and_drops_invalid_ones() {
        let input = json!({
            "settings": {
                "theme": "obsidian",
                "navLabels": true,
                "preloadPages": 4,
                "badNested": { "a": 1 }
            },
            "view": "compact",
            "sort": "title",
            "sortDir": "asc",
            "updatedAt": 1700000000000i64
        });
        let clean = sanitize_ui_settings_payload(&input).expect("valid payload");
        assert_eq!(clean["settings"]["theme"], "obsidian");
        assert_eq!(clean["settings"]["navLabels"], true);
        assert_eq!(clean["settings"]["preloadPages"], 4);
        assert!(clean["settings"].get("badNested").is_none());
        assert_eq!(clean["view"], "compact");
        assert_eq!(clean["sort"], "title");
        assert_eq!(clean["sortDir"], "asc");
        assert_eq!(clean["updatedAt"], 1700000000000i64);
    }

    #[test]
    fn sanitize_ui_settings_rejects_non_object_payload() {
        assert!(sanitize_ui_settings_payload(&json!("nope")).is_err());
    }
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/notification-channels", get(notif_list).post(notif_create))
        .route("/api/notification-channels/alert", post(notif_alert))
        .route("/api/notification-channels/{id}", patch(notif_update).delete(notif_delete))
        .route("/api/notification-channels/{id}/test", post(notif_test))
        .route("/api/translate", post(tr_translate))
        .route("/api/translate/status", get(tr_status))
        .route(
            "/api/translate/settings",
            get(tr_get_settings)
                .put(tr_put_settings)
                .delete(tr_del_settings),
        )
        .route(
            "/api/translate/saved",
            get(tr_saved_list).put(tr_saved_put).delete(tr_saved_clear),
        )
        .route("/api/translate/saved/count", get(tr_saved_count))
        .route("/api/translate/saved/visibility", patch(tr_saved_vis))
        .route("/api/translate/local", get(tr_local_status).delete(tr_local_delete))
        .route("/api/translate/local/download", post(tr_local_download))
        .route("/api/translate/local/config", put(tr_local_config))
        .route("/api/translate/read", post(tr_ocr_unavailable))
        .route("/api/translate/page", post(tr_ocr_unavailable))
        .route("/api/torrents/settings", get(torrent_get_settings).patch(torrent_patch_settings))
        .route("/api/torrents/status", get(torrent_status))
        .route("/api/torrents/test", post(torrent_status))
        .route("/api/torrents/indexers", get(torrent_indexers_list).post(torrent_indexers_create))
        .route(
            "/api/torrents/indexers/{id}",
            patch(torrent_indexers_patch).delete(torrent_indexers_delete),
        )
        .route("/api/torrents/resolve", post(torrent_resolve))
        .route("/api/torrents/stream/{hash}/{index}", get(torrent_stream).head(torrent_stream))
        .route("/api/ui-settings", get(ui_settings_get).put(ui_settings_put))
}
