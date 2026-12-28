//! Axum route handlers for Restore, Auth/Sync, Trackers, Translation, Notifications, Torrents, Suwayomi & Anime Engine.

use crate::{
    auth, err_json, notifications, ok_json, restore, scheduler, torrents, trackers, translate,
    AppState,
};
use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

fn current_user_id(state: &AppState, headers: &HeaderMap) -> Option<String> {
    auth::resolve_user_from_headers(&state.config.db_path, headers)
        .and_then(|u| u.get("id").and_then(|v| v.as_str()).map(ToString::to_string))
}

// ─── Auth & Sync ─────────────────────────────────────────────────────────────

async fn auth_me_full(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    let user = auth::resolve_user_from_headers(&state.config.db_path, &headers).map(|mut u| {
        if let Some(obj) = u.as_object_mut() {
            obj.remove("session_id");
        }
        u
    });
    ok_json(json!({ "user": user }))
}

async fn auth_register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::register(&db_path, &body, ua.as_deref())).await {
        Ok(Ok((user, token))) => {
            let mut resp = (StatusCode::CREATED, ok_json(json!({ "user": user }))).into_response();
            resp.headers_mut()
                .append(header::SET_COOKIE, auth::make_session_cookie(&token, 90 * 86400));
            resp
        }
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::login(&db_path, &body, ua.as_deref())).await {
        Ok(Ok((user, token))) => {
            let mut resp = ok_json(json!({ "user": user })).into_response();
            resp.headers_mut()
                .append(header::SET_COOKIE, auth::make_session_cookie(&token, 90 * 86400));
            resp
        }
        Ok(Err(msg)) => err_json(StatusCode::UNAUTHORIZED, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let tok = auth::extract_session_token(&headers);
    let db_path = state.config.db_path.clone();
    let _ = tokio::task::spawn_blocking(move || auth::logout(&db_path, tok.as_deref())).await;
    let mut resp = ok_json(Value::Null).into_response();
    resp.headers_mut()
        .append(header::SET_COOKIE, auth::make_session_cookie("", 0));
    resp
}

async fn auth_update_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let name = body
        .get("display_name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    if let Some(ref n) = name {
        if n.encode_utf16().count() > 255 || n.chars().any(|c| c.is_control() || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')) {
            return err_json(StatusCode::BAD_REQUEST, "Display name must be at most 255 characters and contain no control characters", None, None);
        }
    }
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::update_profile(&db_path, &uid, name.as_deref())).await {
        Ok(Ok(user)) => ok_json(json!({ "user": user })).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(u) = auth::resolve_user_from_headers(&state.config.db_path, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let uid = u["id"].as_str().unwrap_or("").to_string();
    let sid = u["session_id"].as_str().unwrap_or("").to_string();
    let Some(cur) = body
        .get("current_password")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return err_json(StatusCode::BAD_REQUEST, "Current password is required.", None, None);
    };
    let Some(next) = body
        .get("new_password")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return err_json(StatusCode::BAD_REQUEST, "New password is required.", None, None);
    };
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        auth::change_password(&db_path, &uid, &sid, &cur, &next, ua.as_deref())
    })
    .await
    {
        Ok(Ok((revoked, new_token))) => {
            let mut resp = ok_json(json!({ "revoked": revoked })).into_response();
            resp.headers_mut()
                .append(header::SET_COOKIE, auth::make_session_cookie(&new_token, 90 * 86400));
            resp
        }
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_delete_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let Some(pw) = body
        .get("password")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return err_json(StatusCode::BAD_REQUEST, "Password is required.", None, None);
    };
    let db_path = state.config.db_path.clone();
    let data_dir = state.config.data_dir.clone();
    let uid_for_backup = uid.clone();
    match tokio::task::spawn_blocking(move || auth::delete_account(&db_path, &uid, &pw)).await {
        Ok(Ok(())) => {
            let owner_dir = crate::backup::owner_dir(&data_dir, &crate::backup::owner_key(Some(&uid_for_backup)));
            let _ = std::fs::remove_dir_all(&owner_dir);
            let mut resp = ok_json(Value::Null).into_response();
            resp.headers_mut()
                .append(header::SET_COOKIE, auth::make_session_cookie("", 0));
            resp
        }
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_register_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let label: String = body
        .get("label")
        .and_then(|v| v.as_str())
        .unwrap_or("Desktop")
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    let platform: String = body
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("desktop")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(64)
        .collect();
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::register_device(&db_path, &uid, &label, &platform)).await {
        Ok(Ok(dev)) => (StatusCode::CREATED, ok_json(dev)).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn auth_revoke_others(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(u) = auth::resolve_user_from_headers(&state.config.db_path, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let uid = u["id"].as_str().unwrap_or("").to_string();
    let sid = u["session_id"].as_str().unwrap_or("").to_string();
    let db_path = state.config.db_path.clone();
    let revoked = tokio::task::spawn_blocking(move || auth::revoke_other_sessions(&db_path, &uid, &sid))
        .await
        .unwrap_or(0);
    ok_json(json!({ "revoked": revoked })).into_response()
}

#[derive(Deserialize)]
struct SyncPullQuery {
    since: Option<String>,
}

async fn sync_gen(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    ok_json(auth::sync_generation(&state.config.db_path, &uid)).into_response()
}

async fn sync_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SyncPullQuery>,
) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::sync_pull(&db_path, &uid, q.since.as_deref())).await {
        Ok(Ok(v)) => ok_json(v).into_response(),
        Ok(Err(auth::SyncPullError::InvalidCursor)) => {
            err_json(StatusCode::BAD_REQUEST, "Invalid sync cursor", Some("VALIDATION_ERROR"), None)
        }
        Ok(Err(auth::SyncPullError::Database(error))) => {
            err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {error}"), None, None)
        }
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn sync_push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(uid) = current_user_id(&state, &headers) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required", None, None);
    };
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || auth::sync_push(&db_path, &uid, &body)).await {
        Ok(Ok(v)) => ok_json(v).into_response(),
        Ok(Err(auth::SyncPushError::ResetRequired(gen))) => (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "error": "Sync generation changed; full pull required",
                "code": "SYNC_RESET_REQUIRED",
                "generation": gen,
            })),
        )
            .into_response(),
        Ok(Err(auth::SyncPushError::RestoreInProgress)) => err_json(
            StatusCode::CONFLICT,
            "A backup restore is currently in progress",
            Some("RESTORE_IN_PROGRESS"),
            None,
        ),
        Ok(Err(auth::SyncPushError::Database(e))) => {
            err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None)
        }
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Restore Jobs ────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct OwnerQuery {
    owner: Option<String>,
}

async fn restore_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        restore::preview_restore_for_user(&db_path, uid.as_deref(), &body)
    })
    .await
    {
        Ok(Ok(v)) => ok_json(v).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn restore_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = current_user_id(&state, &headers)
        .unwrap_or_else(|| "anonymous".to_string());
    let db_path = state.config.db_path.clone();
    let events = state.events_tx.clone();
    match tokio::task::spawn_blocking(move || restore::create_restore_job(&db_path, &owner, &body, events)).await {
        Ok(Ok(job)) => (StatusCode::ACCEPTED, ok_json(job)).into_response(),
        Ok(Err(msg)) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        Err(error) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Restore task: {error}"), None, None),
    }
}

async fn restore_get(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<OwnerQuery>,
    headers: HeaderMap,
) -> Response {
    let owner = current_user_id(&state, &headers).unwrap_or_else(|| "anonymous".to_string());
    if q.owner.is_some_and(|requested| requested != owner) {
        return err_json(StatusCode::NOT_FOUND, "Restore job not found", None, None);
    }
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || restore::get_restore_job(&db_path, &id, &owner)).await {
        Ok(Ok(Some(job))) => ok_json(job).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Restore job not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn restore_cancel(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<OwnerQuery>,
    headers: HeaderMap,
) -> Response {
    let owner = current_user_id(&state, &headers).unwrap_or_else(|| "anonymous".to_string());
    if q.owner.is_some_and(|requested| requested != owner) {
        return err_json(StatusCode::NOT_FOUND, "Restore job not found", None, None);
    }
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || restore::cancel_restore_job(&db_path, &id, &owner)).await {
        Ok(Ok(Some(job))) => ok_json(job).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Restore job not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

// ─── Notification Channels ───────────────────────────────────────────────────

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

// ─── Translation ─────────────────────────────────────────────────────────────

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

// ─── Trackers ────────────────────────────────────────────────────────────────

async fn tracker_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Vec<Value>> {
        let owner = trackers::resolve_tracker_owner(&db_path, uid.as_deref())?;
        trackers::list_connected(&db_path, &owner)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        _ => ok_json(Value::Array(vec![])).into_response(),
    }
}

async fn tracker_available(State(state): State<AppState>) -> Json<Value> {
    ok_json(trackers::available_trackers(&state.config.data_dir, state.port))
}

async fn tracker_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(tracker): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required to connect a tracker", None, None);
    };
    let client = if ["komga", "kavita"].iter().any(|kind| tracker.eq_ignore_ascii_case(kind)) {
        &state.direct_http
    } else {
        &state.guarded_http
    };
    match trackers::connect_with_credentials(
        client,
        &state.config.db_path,
        &state.config.data_dir,
        &owner,
        &tracker,
        &body,
    )
    .await
    {
        Ok(row) => ok_json(row).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn tracker_disconnect(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(tracker): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    if let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) {
        let _ = trackers::disconnect(&state.config.db_path, &owner, &tracker);
    }
    ok_json(Value::Null).into_response()
}

#[derive(Deserialize)]
struct TrackerSearchQuery {
    query: String,
    kind: Option<String>,
}

async fn tracker_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(tracker): AxumPath<String>,
    Query(q): Query<TrackerSearchQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    match trackers::search_media_for_user(
        &state.guarded_http,
        &state.direct_http,
        &state.config.db_path,
        &state.config.data_dir,
        state.port,
        uid.as_deref(),
        &tracker,
        &q.query,
        q.kind.as_deref().unwrap_or("manga"),
    )
    .await
    {
        Ok(rows) => ok_json(Value::Array(rows)).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn tracker_sync(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) else {
        return ok_json(json!({ "synced": 0, "failed": 0 })).into_response();
    };
    let res = trackers::sync_all_links(
        &state.guarded_http,
        &state.direct_http,
        &state.config.db_path,
        &state.config.data_dir,
        state.port,
        &owner,
    )
    .await;
    ok_json(res).into_response()
}

async fn manga_tracker_links_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let rows = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref())
        .and_then(|owner| trackers::list_manga_links(&state.config.db_path, &owner, &manga_id))
        .unwrap_or_default();
    ok_json(Value::Array(rows))
}

async fn manga_tracker_entries_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) else {
        return ok_json(Value::Array(vec![]));
    };
    let rows = trackers::list_manga_entries_live(
        &state.guarded_http,
        &state.direct_http,
        &state.config.db_path,
        &state.config.data_dir,
        state.port,
        &owner,
        &manga_id,
    )
    .await
    .unwrap_or_default();
    ok_json(Value::Array(rows))
}

async fn manga_tracker_links_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required to connect a tracker", None, None);
    };
    match trackers::link_manga(&state.config.db_path, &owner, &manga_id, &body) {
        Ok(row) => {
            if let (Some(tr), Some(mid)) = (
                row.get("tracker").and_then(|v| v.as_str()).map(ToString::to_string),
                row.get("tracker_media_id").and_then(|v| v.as_str()).map(ToString::to_string),
            ) {
                let st = state.clone();
                let own = owner.clone();
                let manga_id_bg = manga_id.clone();
                tokio::spawn(async move {
                    trackers::pull_progress_after_link(
                        &st.guarded_http,
                        &st.direct_http,
                        &st.config.db_path,
                        &st.config.data_dir,
                        st.port,
                        &own,
                        &manga_id_bg,
                        &tr,
                        &mid,
                    )
                    .await;
                });
            }
            (StatusCode::CREATED, ok_json(row)).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn manga_tracker_links_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((manga_id, tracker)): AxumPath<(String, String)>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    if let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) {
        let _ = trackers::unlink_manga(&state.config.db_path, &owner, &manga_id, &tracker);
    }
    ok_json(Value::Null)
}

// ─── Torrents ────────────────────────────────────────────────────────────────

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

// ─── Suwayomi & Anime Engines ────────────────────────────────────────────────

async fn suw_get_settings(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.public_suwayomi_settings())
}

async fn suw_put_settings(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let mut s = state.engines.load_suwayomi_settings();
    if let Some(u) = body.get("url").and_then(|v| v.as_str()) {
        let trimmed = u.trim();
        if !trimmed.is_empty() {
            if let Err(msg) = torrents::validate_engine_url(trimmed) {
                return err_json(StatusCode::BAD_REQUEST, &msg.replace("TorrServer", "Suwayomi"), None, None);
            }
        }
        s.url = trimmed.to_string();
    }
    if let Some(u) = body.get("username").and_then(|v| v.as_str()) {
        s.username = if u.is_empty() { None } else { Some(u.to_string()) };
    }
    if let Some(p) = body.get("password").and_then(|v| v.as_str()) {
        s.password = if p.is_empty() { None } else { Some(p.to_string()) };
    }
    if s.mode == "off" && !s.url.is_empty() {
        s.mode = "external".to_string();
    }
    state.engines.save_suwayomi_settings(&s);
    ok_json(state.engines.public_suwayomi_settings()).into_response()
}

async fn suw_del_settings(State(state): State<AppState>) -> Json<Value> {
    let mut s = state.engines.load_suwayomi_settings();
    s.mode = "off".to_string();
    s.username = None;
    s.password = None;
    state.engines.save_suwayomi_settings(&s);
    let _ = state.engines.stop_suwayomi().await;
    ok_json(Value::Null)
}

async fn suw_put_mode(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let raw_mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("off");
    let mode = if raw_mode == "engine" {
        "built-in"
    } else {
        raw_mode
    };
    let mut s = state.engines.load_suwayomi_settings();
    s.mode = mode.to_string();
    state.engines.save_suwayomi_settings(&s);
    if mode != "built-in" {
        let _ = state.engines.stop_suwayomi().await;
    }
    ok_json(state.engines.public_suwayomi_settings())
}

async fn suw_test(State(state): State<AppState>) -> Response {
    match state.engines.test_suwayomi_connection().await {
        Ok(v) => ok_json(v).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn suw_import(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let uid = current_user_id(&state, &headers);
    match state
        .engines
        .import_suwayomi_library(&state.config.db_path, uid.as_deref())
        .await
    {
        Ok(v) => {
            state.announce("library");
            ok_json(v).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn suw_extensions(State(state): State<AppState>) -> Json<Value> {
    ok_json(Value::Array(
        state
            .engines
            .list_suwayomi_extensions(&state.config.db_path)
            .await,
    ))
}

async fn suw_change_ext(
    State(state): State<AppState>,
    AxumPath(pkg_name): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    if matches!(action, "install" | "update") && !crate::unsigned_acknowledged(&body) {
        return crate::extension_install_error("Unsigned repository: confirm you trust this APK to run on your computer.");
    }
    match state
        .engines
        .change_suwayomi_extension(&state.config.db_path, &pkg_name, action)
        .await
    {
        Ok(v) => {
            state.announce("library");
            ok_json(v).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

#[derive(Deserialize)]
struct KeepDataQuery {
    keep_data: Option<String>,
}

async fn suw_engine_status(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.suwayomi_engine_status().await)
}

async fn suw_engine_install(State(state): State<AppState>) -> Response {
    match state.engines.install_suwayomi().await {
        Ok(v) => (StatusCode::ACCEPTED, ok_json(v)).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn suw_engine_start(State(state): State<AppState>) -> Response {
    match state.engines.start_suwayomi().await {
        Ok(v) => {
            let st = state.clone();
            tokio::spawn(async move {
                st.engines.sync_mihon_repos(&st.config.db_path).await;
            });
            ok_json(v).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn suw_engine_stop(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.stop_suwayomi().await)
}

async fn suw_engine_cancel(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.cancel_suwayomi_download().await)
}

async fn suw_engine_check_updates(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.check_suwayomi_updates().await)
}

async fn suw_engine_cf_enable(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.set_suwayomi_cloudflare_bypass(true).await)
}

async fn suw_engine_cf_disable(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.set_suwayomi_cloudflare_bypass(false).await)
}

async fn suw_engine_remove(
    State(state): State<AppState>,
    Query(q): Query<KeepDataQuery>,
) -> Json<Value> {
    let keep = q.keep_data.as_deref() == Some("true");
    ok_json(state.engines.remove_suwayomi(keep).await)
}

async fn suw_engine_settings(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let mut s = state.engines.load_suwayomi_settings();
    if let Some(b) = body.get("start_with_server").and_then(|v| v.as_bool()) {
        s.start_with_server = b;
    }
    if let Some(b) = body.get("auto_update").and_then(|v| v.as_bool()) {
        s.auto_update = b;
    }
    if let Some(b) = body.get("cloudflare_bypass").and_then(|v| v.as_bool()) {
        s.cloudflare_bypass = b;
    }
    if let Some(mb) = body.get("memory_mb").and_then(|v| v.as_u64()) {
        s.memory_mb = (mb as u32).clamp(256, 8192);
    }
    state.engines.save_suwayomi_settings(&s);
    ok_json(state.engines.suwayomi_engine_status().await)
}

async fn anime_engine_get(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.anime_engine_status().await)
}

async fn anime_engine_install(State(state): State<AppState>) -> Response {
    match state.engines.install_anime_engine().await {
        Ok(v) => (StatusCode::ACCEPTED, ok_json(v)).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn anime_engine_start(State(state): State<AppState>) -> Response {
    match state.engines.start_anime_engine().await {
        Ok(v) => ok_json(v).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
    }
}

async fn anime_engine_stop(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.stop_anime_engine().await)
}

async fn anime_engine_cancel(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.cancel_anime_engine_download().await)
}

async fn anime_engine_check_updates(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.engines.check_anime_engine_updates().await)
}

async fn anime_engine_remove(
    State(state): State<AppState>,
    Query(q): Query<KeepDataQuery>,
) -> Json<Value> {
    let keep = q.keep_data.as_deref() == Some("true");
    ok_json(state.engines.remove_anime_engine(keep).await)
}

async fn anime_engine_settings(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let mut c = state.engines.load_anime_config();
    let mut engine_changed = false;
    if let Some(b) = body.get("start_with_server").and_then(|v| v.as_bool()) {
        c.start_with_server = b;
        engine_changed = true;
    }
    if let Some(b) = body.get("auto_update").and_then(|v| v.as_bool()) {
        c.auto_update = b;
        engine_changed = true;
    }
    if engine_changed {
        state.engines.save_anime_config(&c);
    }

    if let Some(solver_patch) = body.get("solver").filter(|v| v.is_object()) {
        if let Err(msg) = state.engines.solver.update_settings(solver_patch).await {
            return err_json(StatusCode::BAD_REQUEST, &msg, Some("VALIDATION_ERROR"), None);
        }
        state.engines.sync_solver_to_running_proma().await;
    }

    ok_json(state.engines.anime_engine_status().await).into_response()
}

async fn anime_engine_solver_install(State(state): State<AppState>) -> Response {
    let engines = state.engines.clone();
    match state
        .engines
        .solver
        .install_managed_flaresolverr(move || async move {
            engines.sync_solver_to_running_proma().await;
        })
        .await
    {
        Ok(()) => (StatusCode::ACCEPTED, ok_json(state.engines.anime_engine_status().await)).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, Some("UNSUPPORTED"), None),
    }
}

async fn anime_engine_solver_uninstall(State(state): State<AppState>) -> Json<Value> {
    state.engines.solver.uninstall_managed_flaresolverr().await;
    state.engines.sync_solver_to_running_proma().await;
    ok_json(state.engines.anime_engine_status().await)
}

async fn anime_engine_solver_test(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Response {
    let payload = body.map(|Json(v)| v).unwrap_or(Value::Null);
    let provider = payload.get("provider").and_then(|v| v.as_str());
    let url = payload.get("url").and_then(|v| v.as_str());
    match state.engines.solver.test_connection(provider, url).await {
        Ok(res) => ok_json(res).into_response(),
        Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, Some("SOLVER_UNREACHABLE"), None),
    }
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

async fn health_scraper(State(state): State<AppState>) -> Json<Value> {
    ok_json(state.source_health.scraper_summary())
}

async fn health_runtime(State(state): State<AppState>) -> Json<Value> {
    let db_path = state.config.db_path.clone();
    let (counts, dl_counts) = tokio::task::spawn_blocking(move || -> (Value, Value) {
        let Ok(conn) = crate::db::open_db(&db_path) else {
            return (json!({}), Value::Null);
        };
        let count_tbl = |tbl: &str| -> Option<i64> {
            conn.query_row(&format!("SELECT COUNT(*) FROM {tbl}"), [], |r| r.get(0))
                .ok()
        };
        let counts = json!({
            "mangas": count_tbl("mangas"),
            "chapters": count_tbl("chapters"),
            "categories": count_tbl("categories"),
            "history": count_tbl("histories").or_else(|| count_tbl("history")),
            "downloads": count_tbl("downloads").or_else(|| count_tbl("chapter_downloads")),
            "extensions": count_tbl("installed_extensions"),
        });
        let mut dl_map = serde_json::Map::new();
        if let Ok(mut stmt) = conn.prepare("SELECT status, COUNT(*) FROM downloads GROUP BY status") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
                for (st, cnt) in rows.flatten() {
                    dl_map.insert(st, json!(cnt));
                }
            }
        }
        (counts, Value::Object(dl_map))
    })
    .await
    .unwrap_or_else(|_| (json!({}), Value::Null));

    let rss_mb = crate::process_rss_mb();
    let tr_stat = translate::status(&state.config.db_path, &state.config.data_dir, None);
    let translate_feature = if tr_stat.get("available").and_then(|v| v.as_bool()) == Some(true) {
        tr_stat.get("provider").cloned().unwrap_or(Value::Null)
    } else if state
        .local_translation
        .status()
        .await
        .get("enabled")
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        json!("local")
    } else {
        Value::Null
    };

    ok_json(json!({
        "node": format!("rust-pm-server-{}", env!("CARGO_PKG_VERSION")),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "nodeEnv": "production",
        "uptimeSeconds": state.started_at.elapsed().as_secs(),
        "memoryMb": { "rss": rss_mb, "heapUsed": rss_mb, "heapTotal": rss_mb },
        "features": {
            "adminToken": false,
            "tokenEncryptionKey": true,
            "clientUrl": true,
            "trustProxy": false,
            "translate": translate_feature
        },
        "migrations": { "applied": 1, "latest": "pm-server-embedded", "failed": 0 },
        "counts": counts,
        "downloads": dl_counts,
        "runtime": "rust-axum",
        "sandboxReady": state.sandbox.sandbox_bin_available(),
    }))
}

async fn tracker_authorize(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(tracker): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let Ok(owner) = trackers::resolve_tracker_owner(&state.config.db_path, uid.as_deref()) else {
        return err_json(StatusCode::UNAUTHORIZED, "Sign in required to connect a tracker", None, None);
    };
    match trackers::build_authorize_url(&state.config.data_dir, state.port, &owner, &tracker) {
        Ok(url) => ok_json(json!({ "url": url })).into_response(),
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, Some("OAUTH_NOT_CONFIGURED"), None),
    }
}

#[derive(Deserialize)]
struct TrackerCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

async fn tracker_callback(
    State(state): State<AppState>,
    AxumPath(tracker): AxumPath<String>,
    Query(q): Query<TrackerCallbackQuery>,
) -> Response {
    let settings_url = |qs: &str| format!("http://127.0.0.1:{}/settings#sync?{qs}", state.port);
    if let Some(err) = q.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let msg = if err == "access_denied" {
            "Authorization was cancelled"
        } else {
            "Couldn't connect that tracker"
        };
        let qs = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("tracker_error", msg)
            .finish();
        return axum::response::Redirect::temporary(&settings_url(&qs)).into_response();
    }
    let (Some(code), Some(oauth_state)) = (q.code.as_deref(), q.state.as_deref()) else {
        let qs = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("tracker_error", "Invalid callback parameters")
            .finish();
        return axum::response::Redirect::temporary(&settings_url(&qs)).into_response();
    };
    match trackers::handle_oauth_callback(
        &state.guarded_http,
        &state.config.db_path,
        &state.config.data_dir,
        state.port,
        &tracker,
        code,
        oauth_state,
    )
    .await
    {
        Ok(_) => {
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("tracker_connected", &tracker)
                .finish();
            axum::response::Redirect::temporary(&settings_url(&qs)).into_response()
        }
        Err(msg) => {
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("tracker_error", &msg)
                .finish();
            axum::response::Redirect::temporary(&settings_url(&qs)).into_response()
        }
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

async fn health_diagnostics(State(state): State<AppState>) -> Json<Value> {
    let mut events = state.source_health.diagnostics_snapshot();
    let db_path = state.config.db_path.clone();
    let db_events = tokio::task::spawn_blocking(move || -> Vec<Value> {
        let Ok(conn) = crate::db::open_db(&db_path) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT source_id, kind, message, detail, created_at
             FROM update_logs
             ORDER BY created_at DESC LIMIT 50",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            let source_id: String = r.get(0)?;
            let kind: String = r.get(1)?;
            let message: String = r.get(2)?;
            let detail: String = r.get(3)?;
            let created_at: String = r.get(4)?;
            Ok(json!({
                "at": created_at,
                "timestamp": created_at,
                "level": "warn",
                "area": kind,
                "category": kind,
                "event": format!("{source_id}: {message}"),
                "sourceId": source_id,
                "message": message,
                "detail": detail,
                "counts": {},
            }))
        })
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .collect()
    })
    .await
    .unwrap_or_default();
    events.extend(db_events);
    events.truncate(100);
    ok_json(Value::Array(events))
}

async fn category_get_by_id(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<Option<Value>> {
        let conn = crate::db::open_db(&db_path)?;
        let cats = crate::db::list_categories_for_user(&conn, uid.as_deref(), None)?;
        Ok(cats
            .into_iter()
            .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id.as_str())))
    })
    .await
    {
        Ok(Ok(Some(c))) => ok_json(c).into_response(),
        Ok(Ok(None)) => err_json(StatusCode::NOT_FOUND, "Category not found", None, None),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn category_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || -> rusqlite::Result<(usize, usize)> {
        let conn = crate::db::open_db(&db_path)?;
        let list = body
            .get("categories")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut cats = 0usize;
        let mut assigns = 0usize;
        for c in list {
            let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            let kind = c.get("kind").and_then(|v| v.as_str()).unwrap_or("manga");
            if let Ok(created) = crate::db::add_category_for_user(&conn, uid.as_deref(), name, kind) {
                cats += 1;
                if let Some(cid) = created.get("id").and_then(|v| v.as_str()) {
                    if let Some(mids) = c.get("manga_ids").and_then(|v| v.as_array()) {
                        for m in mids.iter().filter_map(|v| v.as_str()) {
                            if crate::db::set_category_membership_for_user(&conn, uid.as_deref(), cid, m, true).is_ok() {
                                assigns += 1;
                            }
                        }
                    }
                }
            }
        }
        Ok((cats, assigns))
    })
    .await
    {
        Ok(Ok((categories, assignments))) => {
            state.announce("library");
            ok_json(json!({ "categories": categories, "assignments": assignments })).into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("DB error: {e}"), None, None),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

async fn chapter_progress_by_id(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(chapter_id): AxumPath<String>,
) -> Json<Value> {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let row = tokio::task::spawn_blocking(move || -> Option<Value> {
        let conn = crate::db::open_db(&db_path).ok()?;
        if let Some(u) = uid.as_deref() {
            conn.query_row(
                "SELECT c.id, COALESCE(ucs.is_read, 0), COALESCE(ucs.last_page_read, 0),
                        COALESCE(ucs.last_position_sec, 0), c.duration_sec, c.page_count
                 FROM chapters c
                 LEFT JOIN user_chapter_state ucs ON ucs.chapter_id = c.id AND ucs.user_id = ?2
                 WHERE c.id = ?1",
                rusqlite::params![&chapter_id, u],
                |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "is_read": r.get::<_, bool>(1)?,
                        "last_page_read": r.get::<_, i64>(2)?,
                        "last_position_sec": r.get::<_, i64>(3)?,
                        "duration_sec": r.get::<_, Option<i64>>(4)?,
                        "page_count": r.get::<_, Option<i64>>(5)?,
                    }))
                },
            )
            .ok()
        } else {
            conn.query_row(
                "SELECT id, is_read, last_page_read, last_position_sec, duration_sec, page_count
                 FROM chapters WHERE id = ?1",
                rusqlite::params![&chapter_id],
                |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "is_read": r.get::<_, bool>(1)?,
                        "last_page_read": r.get::<_, i64>(2)?,
                        "last_position_sec": r.get::<_, i64>(3)?,
                        "duration_sec": r.get::<_, Option<i64>>(4)?,
                        "page_count": r.get::<_, Option<i64>>(5)?,
                    }))
                },
            )
            .ok()
        }
    })
    .await
    .ok()
    .flatten();
    ok_json(row.unwrap_or(Value::Null))
}

async fn manga_links_reorder(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let ids: Vec<String> = body
        .get("link_ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
        .unwrap_or_default();
    let db_path = state.config.db_path.clone();
    let mid = manga_id.clone();
    let uid_for_update = uid.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(conn) = crate::db::open_db(&db_path) {
            for (idx, lid) in ids.iter().enumerate() {
                let _ = conn.execute(
                    "UPDATE manga_links SET priority = ?1 WHERE id = ?2 AND primary_id = ?3 AND user_id IS ?4",
                    rusqlite::params![idx as i64, lid, &mid, uid_for_update.as_deref()],
                );
            }
        }
    })
    .await;
    let db_path2 = state.config.db_path.clone();
    let group = tokio::task::spawn_blocking(move || -> Option<Value> {
        let conn = crate::db::open_db(&db_path2).ok()?;
        crate::db::get_manga_links_for_user(&conn, uid.as_deref(), &manga_id).ok()
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| json!({ "primary_id": Value::Null, "linked": [] }));
    ok_json(group).into_response()
}

pub(crate) fn extra_routes() -> Router<AppState> {
    Router::new()
        // Auth & Sync
        .route("/api/auth/me", get(auth_me_full).patch(auth_update_profile).delete(auth_delete_account))
        .route("/api/auth/register", post(auth_register))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/password", post(auth_change_password))
        .route("/api/auth/devices/register", post(auth_register_device))
        .route("/api/auth/sessions/revoke-others", post(auth_revoke_others))
        .route("/api/sync/generation", get(sync_gen))
        .route("/api/sync/pull", get(sync_pull))
        .route("/api/sync/push", post(sync_push))
        // Backup Restore Jobs
        .route("/api/restore/preview", post(restore_preview).layer(axum::extract::DefaultBodyLimit::max(10 * 1024 * 1024)))
        .route("/api/restore/jobs", post(restore_start).layer(axum::extract::DefaultBodyLimit::max(10 * 1024 * 1024)))
        .route("/api/restore/jobs/{id}", get(restore_get).delete(restore_cancel))
        // Notification Channels
        .route("/api/notification-channels", get(notif_list).post(notif_create))
        .route("/api/notification-channels/alert", post(notif_alert))
        .route("/api/notification-channels/{id}", patch(notif_update).delete(notif_delete))
        .route("/api/notification-channels/{id}/test", post(notif_test))
        // Reader Page Translation
        .route("/api/translate", post(tr_translate))
        .route("/api/translate/status", get(tr_status))
        .route(
            "/api/translate/settings",
            get(tr_get_settings).put(tr_put_settings).delete(tr_del_settings),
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
        // Trackers
        .route("/api/trackers", get(tracker_list))
        .route("/api/trackers/accounts", get(tracker_list))
        .route("/api/trackers/available", get(tracker_available))
        .route("/api/trackers/sync", post(tracker_sync))
        .route("/api/trackers/{tracker}/connect", post(tracker_connect))
        .route("/api/trackers/{tracker}/authorize", get(tracker_authorize))
        .route("/api/trackers/{tracker}/callback", get(tracker_callback))
        .route("/api/trackers/{tracker}", delete(tracker_disconnect))
        .route("/api/trackers/{tracker}/search", get(tracker_search))
        .route(
            "/api/manga/{manga_id}/tracker-link",
            get(manga_tracker_links_get).post(manga_tracker_links_post),
        )
        .route("/api/manga/{manga_id}/tracker-entries", get(manga_tracker_entries_get))
        .route(
            "/api/manga/{manga_id}/tracker-link/{tracker}",
            delete(manga_tracker_links_delete),
        )
        // Torrents
        .route("/api/torrents/settings", get(torrent_get_settings).patch(torrent_patch_settings))
        .route("/api/torrents/status", get(torrent_status))
        .route("/api/torrents/test", post(torrent_status))
        .route("/api/torrents/indexers", get(torrent_indexers_list).post(torrent_indexers_create))
        .route(
            "/api/torrents/indexers/{id}",
            patch(torrent_indexers_patch).delete(torrent_indexers_delete),
        )
        .route("/api/torrents/resolve", post(torrent_resolve))
        .route(
            "/api/torrents/stream/{hash}/{index}",
            get(torrent_stream).head(torrent_stream),
        )
        // Suwayomi & Anime Engines
        .route(
            "/api/suwayomi/settings",
            get(suw_get_settings).put(suw_put_settings).delete(suw_del_settings),
        )
        .route("/api/suwayomi/mode", put(suw_put_mode))
        .route("/api/suwayomi/test", post(suw_test))
        .route("/api/suwayomi/import", post(suw_import))
        .route("/api/suwayomi/extensions", get(suw_extensions))
        .route("/api/suwayomi/extensions/{pkg_name}", post(suw_change_ext))
        .route("/api/suwayomi/engine", get(suw_engine_status).delete(suw_engine_remove))
        .route("/api/suwayomi/engine/install", post(suw_engine_install))
        .route("/api/suwayomi/engine/update", post(suw_engine_install))
        .route("/api/suwayomi/engine/cancel", post(suw_engine_cancel))
        .route("/api/suwayomi/engine/check-updates", post(suw_engine_check_updates))
        .route("/api/suwayomi/engine/start", post(suw_engine_start))
        .route("/api/suwayomi/engine/stop", post(suw_engine_stop))
        .route("/api/suwayomi/engine/settings", put(suw_engine_settings))
        .route(
            "/api/suwayomi/engine/cloudflare-bypass",
            post(suw_engine_cf_enable).delete(suw_engine_cf_disable),
        )
        .route("/api/anime-engine", get(anime_engine_get).delete(anime_engine_remove))
        .route("/api/anime-engine/status", get(anime_engine_get))
        .route("/api/anime-engine/install", post(anime_engine_install))
        .route("/api/anime-engine/cancel", post(anime_engine_cancel))
        .route("/api/anime-engine/check-updates", post(anime_engine_check_updates))
        .route("/api/anime-engine/update", post(anime_engine_install))
        .route("/api/anime-engine/start", post(anime_engine_start))
        .route("/api/anime-engine/stop", post(anime_engine_stop))
        .route("/api/anime-engine/settings", put(anime_engine_settings))
        .route(
            "/api/anime-engine/solver",
            post(anime_engine_solver_install).delete(anime_engine_solver_uninstall),
        )
        .route("/api/anime-engine/solver/install", post(anime_engine_solver_install))
        .route("/api/anime-engine/solver/test", post(anime_engine_solver_test))
        // Real orphan downloads scanner & extra health/category/chapter/link routes
        .route("/api/downloads/orphans", get(download_orphans))
        .route("/api/downloads/orphans/cleanup", post(download_orphans_cleanup))
        .route("/api/downloads/restore/scan", get(download_restore_scan))
        .route("/api/downloads/restore", post(download_restore_run))
        .route("/api/downloads/chapter/{chapter_id}/media", get(download_chapter_media))
        .route("/api/health/scraper", get(health_scraper))
        .route("/api/health/runtime", get(health_runtime))
        .route("/api/health/diagnostics", get(health_diagnostics))
        .route("/api/category/import", post(category_import))
        .route("/api/category/{id}", get(category_get_by_id))
        .route("/api/chapter/{chapter_id}/progress", get(chapter_progress_by_id))
        .route("/api/chapter/status/{chapter_id}", get(chapter_progress_by_id))
        .route("/api/manga/{id}/links/order", put(manga_links_reorder))
        // Shared UI settings (theme, layout, reader/player/library prefs) stored in data_dir
        .route("/api/ui-settings", get(ui_settings_get).put(ui_settings_put))
}

// ─── Shared UI Settings ──────────────────────────────────────────────────────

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
