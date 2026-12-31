//! HTTP route handlers grouped by feature domain.

pub(crate) mod auth;
pub(crate) mod backup;
pub(crate) mod categories;
pub(crate) mod chapters;
pub(crate) mod downloads;
pub(crate) mod engines;
pub(crate) mod extensions;
pub(crate) mod features;
pub(crate) mod health;
pub(crate) mod history;
pub(crate) mod manga;
pub(crate) mod media;
pub(crate) mod sources;
pub(crate) mod trackers;

pub(super) mod prelude {
    pub(crate) use crate::http::{
        current_user_id, err_json, is_safe_path_id, ok_json, source_err_response, HistoryQuery,
    };
    pub(crate) use crate::state::{
        insert_media_ticket, AppState, DesktopActivateSignal, UpdateCheckState,
    };
    pub(crate) use crate::{
        auth, backup, crypto, db, downloads, extension_trust, extensions, media_proxy,
        notifications, parity, restore, scheduler, ssrf, torrents, trackers, translate,
    };
    pub(crate) use axum::{
        body::Body,
        extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
        http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
        response::{
            sse::{Event, KeepAlive, Sse},
            IntoResponse, Response,
        },
        routing::{delete, get, patch, post, put},
        Json, Router,
    };
    pub(crate) use base64::Engine;
    pub(crate) use futures_util::{stream, StreamExt};
    pub(crate) use rusqlite::{params, OptionalExtension};
    pub(crate) use serde::Deserialize;
    pub(crate) use serde_json::{json, Value};
    pub(crate) use std::collections::HashMap;
    pub(crate) use std::convert::Infallible;
    pub(crate) use std::path::{Path, PathBuf};
    pub(crate) use std::sync::Arc;
    pub(crate) use std::time::{Duration, Instant};
    pub(crate) use tokio::sync::{broadcast, Mutex};
}

use crate::state::AppState;
use axum::Router;

pub(crate) fn api_router() -> Router<AppState> {
    Router::new()
        .merge(health::router())
        .merge(manga::router())
        .merge(chapters::router())
        .merge(categories::router())
        .merge(history::router())
        .merge(sources::router())
        .merge(media::router())
        .merge(downloads::router())
        .merge(extensions::router())
        .merge(auth::router())
        .merge(backup::router())
        .merge(trackers::router())
        .merge(engines::router())
        .merge(features::router())
        .route("/api/{*rest}", axum::routing::any(health::not_found_handler))
}
