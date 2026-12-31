//! Unified low-RAM Rust HTTP + SQLite + QuickJS Sandbox + Static SPA server for ProjektManga.

pub mod db;
pub mod engines;
pub mod security;
pub mod services;
pub mod storage;
pub mod trackers;

mod http;
mod router;
mod routes;
mod state;
#[cfg(test)]
mod tests;

// Public server entry points & handles.
pub use http::process_rss_mb;
pub use router::{bind_server, bind_server_with_handle, build_router, build_router_with_handle};
pub use security::desktop_access::{DESKTOP_COOKIE, DESKTOP_HEADER};
pub use state::{DesktopActivateSignal, ServerConfig, ServerHandle};

// Internal crate-wide helpers used by domain modules & tests.
pub(crate) use http::err_json;
#[cfg(test)]
pub(crate) use routes::media::{
    cover_cache_control, find_cached_history_thumbnail, history_thumbnail_key,
    write_cached_history_thumbnail,
};

// Backward-compatible top-level module re-exports for internal and desktop callers.
pub(crate) use security::{desktop_access, extension_trust};
pub use security::{auth, crypto, ssrf};
pub(crate) use services::{desktop_documents, raster_image};
pub use services::{
    anilist, clearance, downloads, engine_filters, extensions, local_translation, media_proxy,
    notifications, sandbox_pool, scheduler, solver, torrents, translate,
};
pub use storage::{backup, legacy_profile, migrations, parity, restore};
