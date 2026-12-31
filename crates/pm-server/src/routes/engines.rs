//! Managed Suwayomi and ProMa-Engines (anime + manga APK) lifecycle, settings, and solver routes.

#[allow(unused_imports)]
use super::prelude::*;
// â”€â”€â”€ Suwayomi & Anime Engines â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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
    if matches!(action, "install" | "update") && !super::extensions::unsigned_acknowledged(&body) {
        return super::extensions::extension_install_error("Unsigned repository: confirm you trust this APK to run on your computer.");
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/suwayomi/settings",
            get(suw_get_settings)
                .put(suw_put_settings)
                .delete(suw_del_settings),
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
}
