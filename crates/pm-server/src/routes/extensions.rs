//! Extension repositories, installed QuickJS/APK extensions, icons, updates, and update log routes.

#[allow(unused_imports)]
use super::prelude::*;
use super::media::{build_image_request, fetch_raster_image};
use crate::raster_image::{secure_image_headers, RasterImage};
async fn list_ext_repos(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let repos = match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_repositories(&conn)
    })
    .await
    {
        Ok(Ok(r)) => r,
        _ => vec![],
    };

    let mut out = Vec::with_capacity(repos.len());
    for mut repo in repos {
        let url = repo.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !url.is_empty() {
            let current_name = repo.get("name").and_then(|v| v.as_str());
            let normalized_name = extensions::normalize_repository_display_name(current_name, &url);
            if let Some(obj) = repo.as_object_mut() {
                obj.insert("name".to_string(), json!(normalized_name));
            }
        }
        let format = repo.get("format").and_then(|v| v.as_str()).unwrap_or("projekt").to_string();
        if format == "projekt" && !url.is_empty() {
            match extensions::fetch_repo_index(&state.http, &url).await {
                Ok(fetched) => {
                    if let Some(obj) = repo.as_object_mut() {
                        obj.insert("sources".to_string(), Value::Array(fetched.sources));
                        obj.insert("fetchError".to_string(), Value::Null);
                    }
                }
                Err(err) => {
                    let msg = match err {
                        extensions::AddRepoError::Duplicate(m)
                        | extensions::AddRepoError::Invalid(m)
                        | extensions::AddRepoError::Upstream(m) => m,
                    };
                    if let Some(obj) = repo.as_object_mut() {
                        obj.insert("sources".to_string(), Value::Array(vec![]));
                        obj.insert("fetchError".to_string(), json!(msg));
                    }
                }
            }
        } else if let Some(obj) = repo.as_object_mut() {
            obj.insert("sources".to_string(), Value::Array(vec![]));
            obj.insert("fetchError".to_string(), Value::Null);
        }
        out.push(repo);
    }
    ok_json(Value::Array(out)).into_response()
}

async fn add_ext_repo(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(url) = body.get("url").and_then(|v| v.as_str()).map(ToString::to_string) else {
        return err_json(StatusCode::BAD_REQUEST, "url is required", None, None);
    };
    let name = body.get("name").and_then(|v| v.as_str()).map(ToString::to_string);
    match extensions::add_repository(&state.http, &state.config.db_path, &url, name).await {
        Ok(repo) => {
            if repo.get("format").and_then(|v| v.as_str()) == Some("mihon") {
                state.engines.sync_mihon_repos(&state.config.db_path).await;
            }
            (StatusCode::CREATED, ok_json(repo)).into_response()
        }
        Err(extensions::AddRepoError::Duplicate(msg)) => {
            err_json(StatusCode::CONFLICT, &msg, Some("DUPLICATE"), None)
        }
        Err(extensions::AddRepoError::Invalid(msg)) => {
            err_json(StatusCode::BAD_REQUEST, &msg, Some("VALIDATION_ERROR"), None)
        }
        Err(extensions::AddRepoError::Upstream(msg)) => {
            err_json(StatusCode::BAD_GATEWAY, &msg, Some("UPSTREAM_ERROR"), None)
        }
    }
}

async fn delete_ext_repo(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let was_mihon = tokio::task::spawn_blocking(move || -> bool {
        let Ok(conn) = db::open_db(&db_path) else {
            return false;
        };
        let fmt: Option<String> = conn
            .query_row(
                "SELECT format FROM extension_repositories WHERE id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .ok();
        let _ = conn.execute("DELETE FROM extension_repositories WHERE id = ?1", params![&id]);
        fmt.as_deref() == Some("mihon")
    })
    .await
    .unwrap_or(false);
    if was_mihon {
        state.engines.sync_mihon_repos(&state.config.db_path).await;
    }
    ok_json(Value::Null).into_response()
}

async fn list_installed_exts(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_extensions_raw(&conn)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(_)) => ok_json(Value::Array(vec![])).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}

pub(super) fn extension_install_error(message: &str) -> Response {
    if message.starts_with(extension_trust::UNSIGNED_REPOSITORY) {
        return err_json(StatusCode::CONFLICT, message, Some("UNSIGNED_REPOSITORY"), None);
    }
    err_json(StatusCode::BAD_REQUEST, message, None, None)
}

pub(super) fn unsigned_acknowledged(body: &Value) -> bool {
    body.get("acknowledge_unsigned").and_then(Value::as_bool) == Some(true)
}

async fn install_ext_route(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(repo_id) = body.get("repository_id").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "repository_id is required", None, None);
    };
    let Some(source_key) = body.get("source_key").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "source_key is required", None, None);
    };
    match extensions::install_extension_from_repo(
        &state.http,
        &state.config.db_path,
        &state.config.extensions_dir,
        &state.sandbox,
        repo_id,
        source_key,
        unsigned_acknowledged(&body),
    )
    .await
    {
        Ok(installed) => {
            state.announce("library");
            (StatusCode::CREATED, ok_json(installed)).into_response()
        }
        Err(msg) => extension_install_error(&msg),
    }
}

async fn delete_installed_ext(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    if !is_safe_path_id(&id) {
        return err_json(StatusCode::BAD_REQUEST, "Invalid extension ID", None, None);
    }
    let db_path = state.config.db_path.clone();
    let ext_dir = state.config.extensions_dir.clone();
    let source_key = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        let sk: Option<String> = conn
            .query_row("SELECT source_key FROM installed_extensions WHERE id = ?1", params![&id], |r| r.get(0))
            .ok();
        let deleted = conn
            .execute("DELETE FROM installed_extensions WHERE id = ?1", params![&id])
            .unwrap_or(0);
        if deleted > 0 {
            let target = ext_dir.join(&id);
            if target.parent() == Some(ext_dir.as_path()) {
                let _ = std::fs::remove_dir_all(&target);
            }
        }
        sk
    })
    .await
    .ok()
    .flatten();
    if let Some(sk) = source_key {
        state.sandbox.dispose_source(&sk).await;
    }
    state.announce("library");
    ok_json(Value::Null).into_response()
}

async fn get_ext_icon(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;
    let Some(ext_dir) = extensions::safe_extension_dir(&state.config.extensions_dir, &id) else {
        return err_json(StatusCode::NOT_FOUND, "Extension icon not found", None, None);
    };
    if let Some(path) = extensions::find_extension_icon(&state.config.extensions_dir, &id) {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.extensions_dir, &path, MAX_ICON_BYTES).await
        {
            return image.into_response("private, max-age=86400");
        }
    }

    // Fetch & cache extension icon on-demand from `installed_extensions.icon_url`, else serve clean SVG monogram.
    let db_path = state.config.db_path.clone();
    let ext_id = id.clone();
    let info = tokio::task::spawn_blocking(move || -> Option<(String, Option<String>)> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT name, icon_url FROM installed_extensions WHERE id = ?1",
            params![&ext_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();

    if let Some((name, icon_url_opt)) = info {
        if let Some(ref raw_url) = icon_url_opt {
            if let Ok(parsed) = ssrf::validate_public_http_url(raw_url).await {
                let request = build_image_request(&state, parsed, None, None).await;
                if let Ok(image) = fetch_raster_image(&state.guarded_http, request, MAX_ICON_BYTES).await {
                    let _ = tokio::fs::create_dir_all(&ext_dir).await;
                    let name = format!("icon.{}", image.kind.extension());
                    let _ = tokio::fs::write(ext_dir.join(name), &image.bytes).await;
                    return image.into_response("private, max-age=86400");
                }
            }
        }
        let initial = name
            .chars()
            .find(|c| c.is_ascii_alphanumeric())
            .unwrap_or('S')
            .to_ascii_uppercase();
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1e293b"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="30" font-weight="700" fill="#38bdf8">{initial}</text></svg>"##
        );
        let mut response = (
            [
                (header::CONTENT_TYPE, "image/svg+xml"),
                (header::CACHE_CONTROL, "private, max-age=86400"),
            ],
            svg,
        ).into_response();
        secure_image_headers(response.headers_mut());
        return response;
    }

    err_json(StatusCode::NOT_FOUND, "Icon not found", None, None)
}


async fn refresh_ext_repo(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let id_c = id.clone();
    let url_opt = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT url FROM extension_repositories WHERE id = ?1",
            params![&id_c],
            |r| r.get(0),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    let Some(url) = url_opt else {
        return err_json(StatusCode::NOT_FOUND, "Repository not found", None, None);
    };
    match extensions::fetch_repo_index(&state.http, &url).await {
        Ok(fetched) => {
            let db_path = state.config.db_path.clone();
            let now = db::now_iso();
            let name = fetched
                .name
                .unwrap_or_else(|| extensions::repository_name_from_url(&url));
            let fmt = fetched.format;
            let name_c = name.clone();
            let fmt_c = fmt.clone();
            let id_u = id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_path) {
                    let _ = conn.execute(
                        "UPDATE extension_repositories SET name = ?1, format = ?2, last_fetched_at = ?3 WHERE id = ?4",
                        params![&name_c, &fmt_c, &now, &id_u],
                    );
                }
            })
            .await;
            ok_json(json!({
                "id": id,
                "name": name,
                "url": url,
                "format": fmt,
                "sources": fetched.sources,
                "fetchError": Value::Null,
            }))
            .into_response()
        }
        Err(err) => {
            let msg = match err {
                extensions::AddRepoError::Duplicate(m)
                | extensions::AddRepoError::Invalid(m)
                | extensions::AddRepoError::Upstream(m) => m,
            };
            err_json(StatusCode::BAD_GATEWAY, &msg, None, None)
        }
    }
}

async fn update_installed_ext(State(state): State<AppState>, AxumPath(id): AxumPath<String>, body: Option<Json<Value>>) -> Response {
    let db_path = state.config.db_path.clone();
    let info = tokio::task::spawn_blocking(move || -> Option<(String, String, Option<String>)> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT repository_id, source_key, source_code_hash FROM installed_extensions WHERE id = ?1",
            params![&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    let Some((repo_id, source_key, existing_hash)) = info else {
        return err_json(StatusCode::NOT_FOUND, "Extension not found", None, None);
    };
    match extensions::install_extension_from_repo(
        &state.http,
        &state.config.db_path,
        &state.config.extensions_dir,
        &state.sandbox,
        &repo_id,
        &source_key,
        body.is_some_and(|Json(body)| unsigned_acknowledged(&body)),
    )
    .await
    {
        Ok(updated) => {
            state.announce("library");
            let changed = updated["source_code_hash"].as_str() != existing_hash.as_deref();
            ok_json(json!({ "installed": updated, "changed": changed })).into_response()
        }
        Err(msg) => extension_install_error(&msg),
    }
}


#[derive(Deserialize)]
struct LimitQuery {
    limit: Option<i64>,
}

async fn get_update_log(State(state): State<AppState>, Query(q): Query<LimitQuery>) -> Response {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let db_path = state.config.db_path.clone();
    match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_update_logs(&conn, limit)
    })
    .await
    {
        Ok(Ok(rows)) => ok_json(Value::Array(rows)).into_response(),
        Ok(Err(_)) => ok_json(Value::Array(vec![])).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, &format!("Task error: {e}"), None, None),
    }
}


async fn anime_extensions_list(State(state): State<AppState>) -> Json<Value> {
    ok_json(
        state
            .engines
            .list_anime_extensions(&state.config.db_path)
            .await,
    )
}

async fn anime_ext_install_route(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(repo_id) = body.get("repository_id").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "repository_id is required", None, None);
    };
    let Some(pkg) = body.get("pkg").and_then(|v| v.as_str()) else {
        return err_json(StatusCode::BAD_REQUEST, "pkg is required", None, None);
    };
    if !unsigned_acknowledged(&body) {
        return extension_install_error("Unsigned repository: confirm you trust this APK to run on your computer.");
    }
    match state
        .engines
        .install_anime_extension(&state.config.db_path, repo_id, pkg)
        .await
    {
        Ok(v) => {
            state.announce("library");
            ok_json(v).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}

async fn anime_ext_remove_route(
    State(state): State<AppState>,
    AxumPath(pkg): AxumPath<String>,
) -> Response {
    match state.engines.remove_anime_extension(&pkg).await {
        Ok(()) => {
            state.announce("library");
            ok_json(Value::Null).into_response()
        }
        Err(msg) => err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    }
}


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/extensions/repositories", get(list_ext_repos).post(add_ext_repo))
        .route("/api/extensions/repositories/{id}", delete(delete_ext_repo))
        .route("/api/extensions/repositories/{id}/refresh", post(refresh_ext_repo))
        .route("/api/extensions/installed", get(list_installed_exts).post(install_ext_route))
        .route("/api/extensions/installed/{id}", delete(delete_installed_ext))
        .route("/api/extensions/installed/{id}/update", post(update_installed_ext))
        .route("/api/extensions/installed/{id}/icon", get(get_ext_icon))
        .route("/api/extensions/anime", get(anime_extensions_list))
        .route("/api/extensions/anime/install", post(anime_ext_install_route))
        .route("/api/extensions/anime/{pkg}", delete(anime_ext_remove_route))
        .route("/api/update-log", get(get_update_log))
}
