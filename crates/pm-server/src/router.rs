//! Top-level Axum router assembly, middleware stack, and TCP listener binding.

use crate::anilist::AniListClient;
use crate::desktop_access::{launch_token, require_desktop_access, DesktopAccess};
use crate::downloads::DownloadManager;
use crate::parity::SourceHealthTracker;
use crate::sandbox_pool::SandboxPool;
use crate::state::{AppState, ServerConfig, ServerHandle, UpdateCheckState};
use crate::{
    db, desktop_documents, engines, local_translation, migrations, restore, routes, scheduler, ssrf,
};
use axum::Router;
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};
use tower_http::services::{ServeDir, ServeFile};

pub fn build_router(config: ServerConfig) -> Router {
    build_router_with_handle(config, 0).0
}

pub fn build_router_with_handle(config: ServerConfig, port: u16) -> (Router, ServerHandle) {
    try_build_router(config, port).expect("initialize the Projekt Manga database")
}
fn try_build_router(config: ServerConfig, port: u16) -> std::io::Result<(Router, ServerHandle)> {
    let conn = db::open_db(&config.db_path)
        .map_err(|error| std::io::Error::other(format!("Open the Projekt Manga database: {error}")))?;
    migrations::ensure_schema(&conn)
        .map_err(|error| std::io::Error::other(format!("Initialize the Projekt Manga database: {error}")))?;
    restore::recover_interrupted_restore_jobs(&conn)
        .map_err(|error| std::io::Error::other(format!("Recover interrupted restore jobs: {error}")))?;
    drop(conn);
    let http = ssrf::public_download_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build reqwest client");
    let guarded_http = ssrf::public_http_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build guarded reqwest client");
    let direct_http = ssrf::direct_http_builder()
        .timeout(Duration::from_secs(25))
        .user_agent("ProjektManga/2.0")
        .build()
        .expect("build configured-service client");

    let sandbox = SandboxPool::new(
        config.sandbox_bin.clone(),
        config.extensions_dir.clone(),
        config.data_dir.clone(),
    )
    .with_db_path(config.db_path.clone());
    let anilist = AniListClient::new(http.clone());
    let engines = engines::EngineManager::new(config.data_dir.clone(), http.clone());
    engines.attach_browser_sessions(sandbox.clone());
    let downloads = DownloadManager::new(
        config.db_path.clone(),
        config.data_dir.clone(),
        sandbox.clone(),
        engines.clone(),
        guarded_http.clone(),
    );
    let local_translation =
        local_translation::LocalTranslationManager::new(config.data_dir.clone(), direct_http.clone());
    scheduler::spawn_backup_scheduler(config.db_path.clone(), config.data_dir.clone());
    let (events_tx, _) = broadcast::channel(128);
    let (activate_tx, _) = broadcast::channel(16);
    let activate_token = launch_token();
    let webview_token = launch_token();
    let app_locked = Arc::new(AtomicBool::new(false));
    let desktop_access =
        DesktopAccess::new(port, &activate_token, &webview_token, Arc::clone(&app_locked));
    let started_at = Instant::now();
    let source_health = SourceHealthTracker::new();

    let handle = ServerHandle {
        port,
        started_at,
        engines: engines.clone(),
        sandbox: sandbox.clone(),
        local_translation: local_translation.clone(),
        activate_token: activate_token.clone(),
        webview_token,
        activate_tx: activate_tx.clone(),
        app_locked,
    };

    let index_html = config.web_spa_dir.join("index.html");
    let static_service =
        ServeDir::new(&config.web_spa_dir).fallback(ServeFile::new(index_html));

    let state = AppState {
        config: Arc::new(config),
        http,
        guarded_http,
        direct_http,
        sandbox,
        anilist,
        downloads,
        engines,
        local_translation,
        events_tx,
        source_health,
        started_at,
        port,
        activate_token,
        activate_tx,
        media_tickets: Arc::new(Mutex::new(HashMap::new())),
        history_thumb_inflight: Arc::new(Mutex::new(HashSet::new())),
        update_check: Arc::new(Mutex::new(UpdateCheckState {
            running: false,
            last: None,
        })),
    };
    let router = routes::api_router()
        .fallback_service(static_service)
        .layer(axum::middleware::from_fn_with_state(desktop_access, require_desktop_access))
        .layer(axum::middleware::from_fn(desktop_documents::protect_desktop_documents))
        .with_state(state);

    Ok((router, handle))
}

/// Binds on `127.0.0.1:<preferred_port>` (falling back to any free port) and returns `(port, future)`.
pub async fn bind_server(
    config: ServerConfig,
    preferred_port: u16,
) -> std::io::Result<(u16, impl std::future::Future<Output = ()>)> {
    let (handle, fut) = bind_server_with_handle(config, preferred_port).await?;
    Ok((handle.port, fut))
}

/// Binds on `127.0.0.1:<preferred_port>` and returns `(ServerHandle, future)` for shell lifecycle control.
pub async fn bind_server_with_handle(
    config: ServerConfig,
    preferred_port: u16,
) -> std::io::Result<(ServerHandle, impl std::future::Future<Output = ()>)> {
    let listener = match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], preferred_port))).await
    {
        Ok(l) => l,
        Err(_) => TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?,
    };
    let port = listener.local_addr()?.port();
    let (app, handle) = try_build_router(config, port)?;
    handle.engines.boot_installed_engines();
    let fut = async move {
        let _ = axum::serve(listener, app).await;
    };
    Ok((handle, fut))
}
