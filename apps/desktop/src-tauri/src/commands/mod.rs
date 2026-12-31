//! Tauri IPC command handlers grouped by capability area.

pub(crate) mod archives;
pub(crate) mod desktop;
pub(crate) mod lock;
pub(crate) mod updates;

pub(crate) use archives::*;
pub(crate) use desktop::*;
pub(crate) use lock::*;
pub(crate) use updates::*;
