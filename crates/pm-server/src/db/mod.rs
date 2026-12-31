//! Full SQLite read/write persistence layer directly compatible with the Prisma projektmanga.db schema.

mod categories;
mod chapters;
mod downloads;
mod extensions;
mod history;
mod manga;
mod migration;

pub use categories::*;
pub use chapters::*;
pub use downloads::*;
pub use extensions::*;
pub use history::*;
pub use manga::*;
pub use migration::*;

use chrono::Utc;
use rand::RngExt;
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::Value;
use std::path::Path;
pub fn open_db(db_path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.pragma_update(None, "temp_store", "MEMORY");
    let _ = conn.pragma_update(None, "cache_size", -16000);
    let _ = conn.pragma_update(None, "mmap_size", 67_108_864);
    let _ = conn.pragma_update(None, "busy_timeout", 10000);
    let _ = conn.pragma_update(None, "foreign_keys", "ON");
    Ok(conn)
}

pub fn new_id() -> String {
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::rng();
    let ts = Utc::now().timestamp_millis();
    let mut s = format!("c{:x}", ts);
    for _ in 0..12 {
        let idx = rng.random_range(0..CHARS.len());
        s.push(CHARS[idx] as char);
    }
    s
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn sql_timestamp(row: &rusqlite::Row<'_>, idx: usize) -> Value {
    match row.get_ref(idx) {
        Ok(ValueRef::Text(s)) => {
            let text = String::from_utf8_lossy(s);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Value::Null
            } else {
                Value::String(trimmed.to_string())
            }
        }
        Ok(ValueRef::Integer(ms)) => {
            if ms <= 0 {
                Value::Null
            } else if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
                Value::String(dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            } else {
                Value::Null
            }
        }
        _ => Value::Null,
    }
}

pub fn canonical_category_key(name: &str) -> String {
    name.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
}

pub(super) fn split_genres(raw: Option<String>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}
