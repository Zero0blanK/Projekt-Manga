//! External media tracker accounts, OAuth callbacks, search, linking, and sync routes.

#[allow(unused_imports)]
use super::prelude::*;
// â”€â”€â”€ Trackers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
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
}
