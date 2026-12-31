//! Health checks, diagnostics, OpenAPI docs, desktop single-instance activation, and 404 fallback.

#[allow(unused_imports)]
use super::prelude::*;
async fn health(State(state): State<AppState>) -> Json<Value> {
    ok_json(json!({
        "ok": true,
        "status": "ok",
        "timestamp": db::now_iso(),
        "endpoints": [
            "/api/manga",
            "/api/library",
            "/api/chapter",
            "/api/category",
            "/api/history",
            "/api/source",
            "/api/downloads",
            "/api/extensions",
            "/api/backup",
            "/api/restore"
        ],
        "runtime": "rust-axum",
        "sandboxReady": state.sandbox.sandbox_bin_available(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn desktop_activate_route(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let token = body.get("token").and_then(|v| v.as_str()).unwrap_or("");
    if token.is_empty() || !crypto::constant_time_eq(token.as_bytes(), state.activate_token.as_bytes()) {
        return err_json(StatusCode::FORBIDDEN, "Invalid instance token", None, None);
    }
    let archive_path = body
        .get("archivePath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let _ = state.activate_tx.send(DesktopActivateSignal { archive_path });
    ok_json(json!({ "activated": true })).into_response()
}


async fn health_ready(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let ok = tokio::task::spawn_blocking(move || {
        db::open_db(&db_path)
            .and_then(|c| c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0)))
            .is_ok()
    })
    .await
    .unwrap_or(false);
    if ok {
        ok_json(json!({ "status": "ready", "database": "ok" })).into_response()
    } else {
        err_json(StatusCode::SERVICE_UNAVAILABLE, "Database unavailable", Some("NOT_READY"), None)
    }
}

async fn docs_openapi() -> Json<Value> {
    Json(json!({
        "openapi": "3.0.3",
        "info": {
            "title": "ProjektManga API (Rust pm-server)",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "paths": {
            "/api/health": { "get": { "summary": "Server health check" } },
            "/api/health/ready": { "get": { "summary": "Database readiness check" } },
            "/api/manga": { "get": { "summary": "List library manga" } },
            "/api/sources": { "get": { "summary": "List installed sources" } },
            "/api/downloads": { "get": { "summary": "List chapter downloads" } }
        }
    }))
}

async fn api_not_found() -> Response {
    err_json(StatusCode::NOT_FOUND, "API endpoint not found", Some("NOT_FOUND"), None)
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


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api", get(health))
        .route("/api/", get(health))
        .route("/api/health", get(health))
        .route("/api/health/ready", get(health_ready))
        .route("/api/health/scraper", get(health_scraper))
        .route("/api/health/runtime", get(health_runtime))
        .route("/api/health/diagnostics", get(health_diagnostics))
        .route("/api/docs/openapi.json", get(docs_openapi))
        .route("/api/desktop/activate", post(desktop_activate_route))
}

pub(crate) async fn not_found_handler() -> Response {
    api_not_found().await
}
