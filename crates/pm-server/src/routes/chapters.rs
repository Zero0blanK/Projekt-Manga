//! Chapter listing, reading progress, bulk mark read/unread, and chapter history routes.

#[allow(unused_imports)]
use super::prelude::*;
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/chapter/recent", get(get_recent_chapters))
        .route("/api/chapter/add-history", post(add_chapter_as_history))
        .route("/api/chapter/{chapter_id}/progress", get(chapter_progress_by_id))
        .route("/api/chapter/status/{chapter_id}", get(chapter_progress_by_id))
        .route("/api/chapter/{manga_slug}", get(get_chapters_by_slug))
        .route("/api/chapter/{manga_slug}/bulk-mark-read", post(bulk_mark_read))
        .route("/api/chapter/{manga_slug}/bulk-mark-unread", post(bulk_mark_unread))
        .route("/api/chapter/{manga_slug}/{chapter_key}/mark-read", post(mark_chapter_read))
        .route("/api/chapter/{manga_slug}/{chapter_key}/mark-unread", post(mark_chapter_unread))
        .route(
            "/api/chapter/{manga_slug}/{chapter_key}/{page}/mark-by-page",
            post(mark_chapter_by_page),
        )
        .route("/api/chapter/{manga_slug}/{chapter_key}/position", post(save_chapter_position))
}
