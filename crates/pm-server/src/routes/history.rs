//! Reading & watching history endpoints.

#[allow(unused_imports)]
use super::prelude::*;
use super::media::warm_history_thumbnail_bg;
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/history", get(get_history))
        .route("/api/history/add", post(add_history_route))
        .route("/api/history/delete/{id}", delete(delete_history_route))
        .route("/api/history/delete-many", post(delete_history_many))
        .route("/api/history/{manga_slug}", get(get_history_for_manga))
}
