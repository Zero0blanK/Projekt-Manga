//! Scheduled/manual backup exports and durable async restore job routes.

#[allow(unused_imports)]
use super::prelude::*;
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


// â”€â”€â”€ Restore Jobs â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/backup/export", get(get_backup_export))
        .route("/api/backup", get(get_backup_status).post(post_backup_now))
        .route("/api/backup/config", patch(patch_backup_config))
        .route("/api/backup/files/{name}", get(get_backup_file_route))
        .route(
            "/api/restore/preview",
            post(restore_preview).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/api/restore/jobs",
            post(restore_start).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route("/api/restore/jobs/{id}", get(restore_get).delete(restore_cancel))
}
