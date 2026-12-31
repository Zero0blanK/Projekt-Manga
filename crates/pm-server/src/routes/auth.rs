//! User authentication, account management, device sessions, and multi-device library sync routes.

#[allow(unused_imports)]
use super::prelude::*;
// â”€â”€â”€ Auth & Sync â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/auth/me",
            get(auth_me_full)
                .patch(auth_update_profile)
                .delete(auth_delete_account),
        )
        .route("/api/auth/register", post(auth_register))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/password", post(auth_change_password))
        .route("/api/auth/devices/register", post(auth_register_device))
        .route("/api/auth/sessions/revoke-others", post(auth_revoke_others))
        .route("/api/sync/generation", get(sync_gen))
        .route("/api/sync/pull", get(sync_pull))
        .route("/api/sync/push", post(sync_push))
}
