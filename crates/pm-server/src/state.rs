//! Shared server configuration, live handle, and Axum application state.

use crate::anilist::AniListClient;
use crate::downloads::DownloadManager;
use crate::http::err_json;
use crate::media_proxy::MediaTicket;
use crate::parity::SourceHealthTracker;
use crate::sandbox_pool::SandboxPool;
use crate::{db, engines, local_translation, sandbox_pool};
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Mutex};

const MAX_MEDIA_TICKETS: usize = 4000;

pub(crate) fn insert_media_ticket(
    tickets: &mut HashMap<String, MediaTicket>,
    token: String,
    ticket: MediaTicket,
) {
    tickets.retain(|_, t| t.created_at.elapsed() < Duration::from_secs(8 * 3600));
    if tickets.len() >= MAX_MEDIA_TICKETS {
        let mut by_age: Vec<(String, Instant)> =
            tickets.iter().map(|(k, v)| (k.clone(), v.created_at)).collect();
        by_age.sort_by_key(|(_, ts)| *ts);
        let remove_count = tickets.len() - MAX_MEDIA_TICKETS + 1;
        for (k, _) in by_age.into_iter().take(remove_count) {
            tickets.remove(&k);
        }
    }
    tickets.insert(token, ticket);
}

#[derive(Clone)]
pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub extensions_dir: PathBuf,
    pub thumbnails_dir: PathBuf,
    pub web_spa_dir: PathBuf,
    pub sandbox_bin: PathBuf,
}

/// Signal forwarded when a second desktop instance launches (for single-instance focus / CLI archive open).
#[derive(Clone, Debug)]
pub struct DesktopActivateSignal {
    pub archive_path: Option<PathBuf>,
}

/// Live handle returned to the Tauri desktop shell for graceful shutdown & single-instance signals.
#[derive(Clone)]
pub struct ServerHandle {
    pub port: u16,
    pub started_at: Instant,
    pub engines: engines::EngineManager,
    pub sandbox: SandboxPool,
    pub local_translation: local_translation::LocalTranslationManager,
    pub activate_token: String,
    pub webview_token: String,
    pub activate_tx: broadcast::Sender<DesktopActivateSignal>,
    pub app_locked: Arc<AtomicBool>,
}

#[derive(Clone)]
pub(crate) struct UpdateCheckState {
    pub(crate) running: bool,
    pub(crate) last: Option<Value>,
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) config: Arc<ServerConfig>,
    pub(crate) http: reqwest::Client,
    pub(crate) guarded_http: reqwest::Client,
    pub(crate) direct_http: reqwest::Client,
    pub(crate) sandbox: SandboxPool,
    pub(crate) anilist: AniListClient,
    pub(crate) downloads: DownloadManager,
    pub(crate) engines: engines::EngineManager,
    pub(crate) local_translation: local_translation::LocalTranslationManager,
    pub(crate) events_tx: broadcast::Sender<String>,
    pub(crate) source_health: SourceHealthTracker,
    pub(crate) started_at: Instant,
    pub(crate) port: u16,
    pub(crate) activate_token: String,
    pub(crate) activate_tx: broadcast::Sender<DesktopActivateSignal>,
    pub(crate) media_tickets: Arc<Mutex<HashMap<String, MediaTicket>>>,
    pub(crate) history_thumb_inflight: Arc<Mutex<HashSet<String>>>,
    pub(crate) update_check: Arc<Mutex<UpdateCheckState>>,
}

impl AppState {
    pub(crate) fn announce(&self, scope: &str) {
        let _ = self.events_tx.send(scope.to_string());
    }

    pub(crate) async fn resolve_source(
        &self,
        source_id: &str,
    ) -> Result<sandbox_pool::InstalledSourceSpec, Response> {
        let db_path = self.config.db_path.clone();
        let sid = source_id.to_string();
        match tokio::task::spawn_blocking(move || {
            let conn = db::open_db(&db_path)?;
            db::get_source_spec(&conn, &sid)
        })
        .await
        {
            Ok(Ok(Some(spec))) => Ok(spec),
            Ok(Ok(None)) => Err(err_json(
                StatusCode::NOT_FOUND,
                &format!("Source \"{source_id}\" is not installed"),
                Some("NOT_FOUND"),
                None,
            )),
            Ok(Err(e)) => Err(err_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("DB error: {e}"),
                None,
                None,
            )),
            Err(e) => Err(err_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("Task error: {e}"),
                None,
                None,
            )),
        }
    }
}
