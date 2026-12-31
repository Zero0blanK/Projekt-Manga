//! Category CRUD, membership toggles, and bulk category import routes.

#[allow(unused_imports)]
use super::prelude::*;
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/category", get(get_categories))
        .route("/api/category/state", get(get_category_state))
        .route("/api/category/add", post(add_category_route))
        .route("/api/category/import", post(category_import))
        .route("/api/category/update/{id}", put(update_category_route))
        .route("/api/category/delete/{id}", delete(delete_category_route))
        .route("/api/category/{id}", get(category_get_by_id))
        .route(
            "/api/category/{category_id}/manga/{manga_id}",
            put(put_category_member).delete(delete_category_member),
        )
}
