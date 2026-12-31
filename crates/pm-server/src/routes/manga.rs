//! Manga & library CRUD, overrides, custom covers, migration, source links, release estimates, and live SSE.

#[allow(unused_imports)]
use super::prelude::*;
use super::media::spawn_cover_cache_if_missing;
use crate::raster_image::{RasterError, RasterImage};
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

// â”€â”€â”€ Library State â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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
                        (SELECT MAX(COALESCE(NULLIF(c.release_date, ''), c.created_at)) FROM chapters c WHERE c.manga_id = m.id)
                 FROM mangas m
                 JOIN user_library ul ON ul.manga_id = m.id
                 WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL AND m.kind = 'anime'"
            } else {
                "SELECT m.id, m.title,
                        (SELECT anilist_id FROM manga_overrides mo WHERE mo.manga_id = m.id AND mo.user_id IS NULL LIMIT 1),
                        (SELECT MAX(COALESCE(NULLIF(c.release_date, ''), c.created_at)) FROM chapters c WHERE c.manga_id = m.id)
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/manga", get(get_mangas))
        .route("/api/manga/add", post(add_manga))
        .route("/api/manga/details/{id}", get(get_manga_detail))
        .route("/api/manga/category/{category_id}", get(get_manga_by_category))
        .route("/api/manga/links/all", get(get_all_manga_links))
        .route("/api/manga/{id}", get(get_manga_detail))
        .route("/api/manga/{id}/library", patch(set_manga_in_library))
        .route("/api/manga/{id}/delete", delete(delete_manga_route))
        .route(
            "/api/manga/{id}/override",
            patch(patch_manga_override).delete(delete_manga_override),
        )
        .route(
            "/api/manga/{id}/override/cover",
            post(upload_manga_cover)
                .delete(remove_manga_cover)
                .layer(DefaultBodyLimit::max(MAX_COVER_BODY_BYTES)),
        )
        .route("/api/manga/{id}/migrate", post(migrate_manga_route))
        .route("/api/manga/{id}/links", get(get_manga_links_route).post(link_manga_source_route))
        .route("/api/manga/{id}/links/order", put(manga_links_reorder))
        .route("/api/manga/{id}/links/{link_id}", delete(unlink_manga_source_route))
        .route("/api/manga/{category_id}/{manga_slug}/add", post(add_manga_to_category_by_slug))
        .route("/api/library", get(get_library_state))
        .route("/api/library/release-estimates", get(get_library_release_estimates))
        .route("/api/library/{manga_id}", patch(patch_library_state))
        .route("/api/library-events/stream", get(library_events_sse))
}
