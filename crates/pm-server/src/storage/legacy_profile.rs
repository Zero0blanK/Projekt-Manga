//! One-time import of Electron's local-first SQLite caches.

use crate::{db, migrations};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;

pub fn profile_key(user_id: &str) -> String {
    crate::crypto::hex_lower(&Sha256::digest(user_id.as_bytes()))
}

/// Return the active, unexpired desktop account, if any.
pub fn active_user_id(db_path: &Path) -> Result<Option<String>, rusqlite::Error> {
    let Some(session_id) = crate::auth::read_active_local_session_id(db_path) else {
        return Ok(None);
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let now_iso = db::now_iso();
    db::open_db(db_path)?
        .query_row(
            "SELECT user_id FROM sessions
             WHERE id = ?1
               AND (
                 (typeof(expires_at) IN ('integer', 'real') AND expires_at > ?2)
                 OR (typeof(expires_at) = 'text' AND expires_at > ?3)
               )",
            params![session_id, now_ms, now_iso],
            |row| row.get(0),
        )
        .optional()
}

fn open_source(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| format!("Open {}: {error}", path.display()))
}

pub fn has_prisma_database(root: &Path) -> bool {
    open_source(&root.join("projektmanga.db"))
        .and_then(|conn| has_prisma_history(&conn).map_err(|e| e.to_string()))
        .unwrap_or(false)
}

fn has_prisma_history(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_prisma_migrations')",
        [],
        |r| r.get(0),
    )
}

fn snapshot(conn: &Connection, path: &Path) -> Result<(), String> {
    // VACUUM INTO includes committed changes still in the source WAL.
    let staging = path.with_extension(format!("{}.db.tmp", db::new_id()));
    let result = (|| {
        let mut file = std::fs::OpenOptions::new();
        file.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            file.mode(0o600);
        }
        drop(file.open(&staging).map_err(|error| error.to_string())?);
        conn.execute("VACUUM INTO ?1", [staging.to_string_lossy().as_ref()])
            .map_err(|error| error.to_string())?;
        match std::fs::hard_link(&staging, path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported
                ) =>
            {
                if path.exists() {
                    Ok(())
                } else {
                    std::fs::rename(&staging, path)
                        .map_err(|rename_err| format!("Publish snapshot {}: {rename_err}", path.display()))
                }
            }
            Err(error) => Err(format!("Publish snapshot {}: {error}", path.display())),
        }
    })();
    let _ = std::fs::remove_file(&staging);
    result
}

#[derive(Debug, Default)]
pub struct ProfileImport {
    pub user_ids: Vec<String>,
    pub unmatched_caches: usize,
}

macro_rules! prisma_migrations {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_str!(concat!("../../../../apps/server/prisma/migrations/", $name, "/migration.sql")))),+]
    };
}

// These are the same migration scripts the Electron server shipped. Run only the unapplied
// suffix when the database has a recognized, contiguous Prisma history.
const PRISMA_MIGRATIONS: &[(&str, &str)] = prisma_migrations![
    "20260829113223_init_sqlite",
    "20260831101217_add_extension_listing_metadata",
    "20260926000000_history_sync_watermark",
    "20260928000000_history_source_manga_id",
    "20260928000001_source_scoped_manga_slug",
    "20260929000000_durable_restore_and_sync_generation",
    "20261010000000_installed_extension_api_version",
    "20261010010000_diagnostic_job_correlation",
    "20261015000000_sync_edited_at",
    "20261028000000_chapter_source_key",
    "20261029000000_manga_override",
    "20261029010000_source_browser_session",
    "20261030000000_manga_link",
    "20261030010000_notification_channel",
    "20261101000000_translation_setting",
    "20261105000000_per_account_categories",
    "20261105010000_index_hygiene",
    "20261105020000_unique_overrides_and_links",
    "20261110000000_restore_job_attempts",
    "20261201000000_anime_kind",
    "20261202000000_repository_format",
    "20261203000000_category_kind",
    "20261205000000_override_anilist_id",
    "20261210000000_page_translations",
    "20261214000000_audit_indexes_and_chapter_edited_at",
];

fn apply_prisma_upgrades(conn: &Connection) -> rusqlite::Result<()> {
    if !has_prisma_history(conn)? {
        return Ok(());
    }
    // Table rebuild migrations need to toggle foreign keys outside the transaction. Validate
    // every foreign key before publishing the schema and always restore the connection setting.
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let result = (|| {
        let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let mut stmt = tx.prepare(
            "SELECT migration_name, finished_at IS NOT NULL FROM _prisma_migrations WHERE rolled_back_at IS NULL",
        )?;
        let applied = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        let names: HashSet<_> = applied.iter().map(|(name, _)| name.as_str()).collect();
        if applied.iter().any(|(_, finished)| !finished)
            || names.len() != applied.len()
            || names.len() > PRISMA_MIGRATIONS.len()
            || PRISMA_MIGRATIONS[..names.len()]
                .iter()
                .any(|(name, _)| !names.contains(name))
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        if names.len() == PRISMA_MIGRATIONS.len() {
            return Ok(());
        }
        for (name, sql) in &PRISMA_MIGRATIONS[names.len()..] {
            tx.execute_batch(sql)?;
            let time = chrono::Utc::now().timestamp_millis();
            let checksum = crate::crypto::hex_lower(&Sha256::digest(sql.as_bytes()));
            tx.execute(
                "INSERT INTO _prisma_migrations
                   (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
                 VALUES (?1, ?2, ?3, ?4, ?4, 1)",
                params![db::new_id(), checksum, name, time],
            )?;
        }
        let violation = tx
            .query_row("PRAGMA foreign_key_check", [], |_| Ok(()))
            .optional()?;
        if violation.is_some() {
            return Err(rusqlite::Error::InvalidQuery);
        }
        tx.commit()
    })();
    conn.pragma_update(None, "foreign_keys", "ON")?;
    result
}

pub fn import(db_path: &Path, electron_root: &Path) -> Result<ProfileImport, String> {
    let parent = db_path
        .parent()
        .ok_or("Missing destination data directory")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let legacy_server = electron_root.join("projektmanga.db");
    if !db_path.exists() && legacy_server.is_file() {
        snapshot(&open_source(&legacy_server)?, db_path)?;
    }
    let backup = parent.join("projektmanga.before-electron-import.db");
    let conn = db::open_db(db_path).map_err(|error| error.to_string())?;
    if !backup.exists() {
        snapshot(&conn, &backup)?;
    }
    apply_prisma_upgrades(&conn)
        .map_err(|error| format!("Upgrade the existing Prisma database: {error}"))?;
    migrations::ensure_schema(&conn)
        .map_err(|error| format!("Prepare destination schema: {error}"))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS electron_profile_imports (
            profile_key TEXT PRIMARY KEY,
            imported_at TEXT NOT NULL
        )",
    )
    .map_err(|error| error.to_string())?;

    let user_ids = {
        let mut users = conn
            .prepare("SELECT id FROM users")
            .map_err(|e| e.to_string())?;
        let rows = users
            .query_map([], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<String>, _>>()
            .map_err(|e| e.to_string())?
    };
    let known_keys: HashSet<_> = user_ids.iter().map(|id| profile_key(id)).collect();
    let unmatched_caches = std::fs::read_dir(electron_root)
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.strip_prefix("local-user-")
                .and_then(|s| s.strip_suffix(".db"))
                .is_some_and(|key| !known_keys.contains(key))
        })
        .count();
    drop(conn);

    import_cache(
        db_path,
        &electron_root.join("local-anonymous.db"),
        "anonymous",
        None,
    )?;
    for id in &user_ids {
        let key = profile_key(id);
        import_cache(
            db_path,
            &electron_root.join(format!("local-user-{key}.db")),
            &key,
            Some(id),
        )?;
    }
    Ok(ProfileImport {
        user_ids,
        unmatched_caches,
    })
}

fn columns(conn: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    let mut stmt = conn.prepare("SELECT name FROM pragma_table_info(?1, 'legacy')")?;
    let rows = stmt.query_map([table], |r| r.get(0))?;
    rows.collect()
}

fn import_cache(db_path: &Path, path: &Path, key: &str, user: Option<&str>) -> Result<(), String> {
    if !path.is_file() {
        return Ok(());
    }
    let result = (|| -> rusqlite::Result<()> {
        let mut conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let source = path
            .canonicalize()
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(e.into()))?;
        let mut uri =
            url::Url::from_file_path(&source).map_err(|()| rusqlite::Error::InvalidPath(source))?;
        uri.set_query(Some("mode=ro"));
        conn.execute("ATTACH DATABASE ?1 AS legacy", [uri.as_str()])?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let already_done = tx
            .query_row(
                "SELECT 1 FROM electron_profile_imports WHERE profile_key = ?1",
                [key],
                |_| Ok(()),
            )
            .optional()?;
        if already_done.is_some() {
            return Ok(());
        }
        import_rows(&tx, user)?;
        tx.execute(
            "INSERT INTO electron_profile_imports (profile_key, imported_at) VALUES (?1, ?2)",
            params![key, db::now_iso()],
        )?;
        tx.commit()
    })();
    result.map_err(|error| format!("Import {}: {error}", path.display()))
}

fn import_rows(tx: &Connection, user: Option<&str>) -> rusqlite::Result<()> {
    let manga = columns(tx, "manga")?;
    let chapter = columns(tx, "chapter")?;
    let progress = columns(tx, "chapter_state")?;
    let category = columns(tx, "category")?;
    let history = columns(tx, "history")?;
    let kind = if manga.contains("kind") {
        "m.kind"
    } else {
        "'manga'"
    };
    let category_kind = if category.contains("kind") {
        "c.kind"
    } else {
        "'manga'"
    };
    let source = if chapter.contains("source") {
        "COALESCE(NULLIF(c.source, ''), lm.source)"
    } else {
        "lm.source"
    };
    let slug = if chapter.contains("manga_slug") {
        "COALESCE(NULLIF(c.manga_slug, ''), lm.slug)"
    } else {
        "lm.slug"
    };
    let key = if chapter.contains("source_chapter_key") {
        "c.source_chapter_key"
    } else {
        "c.id"
    };
    let duration = if chapter.contains("duration_sec") {
        "c.duration_sec"
    } else {
        "NULL"
    };
    let position = if progress.contains("last_position_sec") {
        "s.last_position_sec"
    } else {
        "0"
    };
    let history_source_id = if history.contains("source_manga_id") {
        "h.source_manga_id"
    } else {
        "NULL"
    };

    tx.execute_batch(&format!(
        "INSERT INTO mangas (id, source, slug, title, author, thumbnail_url, in_library, kind, created_at, updated_at)
         SELECT lower(hex(randomblob(16))), m.source, m.slug, m.title, COALESCE(m.author, 'Unknown'),
                COALESCE(m.thumbnail_url, ''), 0,
                CASE WHEN {kind} = 'anime' OR m.source LIKE 'aniyomi-%' THEN 'anime' ELSE 'manga' END,
                m.updated_at, m.updated_at
         FROM legacy.manga m WHERE length(m.source) > 0 AND length(m.slug) > 0
         ON CONFLICT(source, slug) DO NOTHING;

         CREATE TEMP TABLE imported_manga AS
         SELECT lm.id AS old_id, m.id AS id
         FROM legacy.manga lm JOIN mangas m ON (m.source, m.slug) = (lm.source, lm.slug);

         INSERT INTO manga_details (id, manga_id, artist, description, genres, status, created_at, updated_at)
         SELECT lower(hex(randomblob(16))), mm.id, COALESCE(m.artist, ''), COALESCE(m.description, ''),
                COALESCE(m.genres, ''), COALESCE(m.status, 'ONGOING'), m.updated_at, m.updated_at
         FROM legacy.manga m JOIN imported_manga mm ON mm.old_id = m.id WHERE true
         ON CONFLICT(manga_id) DO NOTHING;

         CREATE TEMP TABLE legacy_chapters AS
         SELECT c.*, mm.id AS target_manga, {source} AS target_source, {slug} AS target_slug,
                {key} AS target_key, {duration} AS target_duration
         FROM legacy.chapter c
         LEFT JOIN legacy.manga lm ON lm.id = c.manga_id
         LEFT JOIN imported_manga mm ON mm.old_id = c.manga_id;

         INSERT INTO chapters (id, source, manga_slug, source_chapter_key, manga_id, url, name, scanlator,
                               chapter_number, page_count, release_date, duration_sec, created_at, updated_at)
         SELECT lower(hex(randomblob(16))), target_source, target_slug, target_key, target_manga,
                COALESCE(url, ''), name, scanlator, chapter_number, page_count, release_date,
                target_duration, lc.updated_at, COALESCE(ps.updated_at, lc.updated_at)
         FROM legacy_chapters lc LEFT JOIN legacy.chapter_state ps ON ps.chapter_id = lc.id
         WHERE length(target_source) > 0 AND length(target_slug) > 0
         ON CONFLICT(source, manga_slug, source_chapter_key) DO NOTHING;

         CREATE TEMP TABLE imported_chapter AS
         SELECT lc.id AS old_id, c.id
         FROM legacy_chapters lc JOIN chapters c
         ON (c.source, c.manga_slug, c.source_chapter_key) = (lc.target_source, lc.target_slug, lc.target_key);"
    ))?;

    let now = db::now_iso();
    if let Some(user) = user {
        tx.execute(
            "INSERT INTO user_library (id, user_id, manga_id, created_at, updated_at, edited_at, deleted_at)
             SELECT lower(hex(randomblob(16))), ?1, m.id, s.updated_at, ?2, s.updated_at,
                    CASE WHEN s.in_library = 0 THEN s.updated_at END
             FROM legacy.manga_state s JOIN imported_manga m ON m.old_id = s.manga_id WHERE true
             ON CONFLICT(user_id, manga_id) DO UPDATE SET
                 updated_at = excluded.updated_at, edited_at = excluded.edited_at, deleted_at = excluded.deleted_at
             WHERE julianday(excluded.edited_at) > COALESCE(
                 julianday(COALESCE(user_library.edited_at, user_library.updated_at)),
                 julianday(COALESCE(user_library.edited_at, user_library.updated_at) / 1000.0, 'unixepoch'))",
            params![user, now],
        )?;
        tx.execute(
            "INSERT INTO user_manga_state (id, user_id, manga_id, is_bookmarked, shelf_status, notification_read, updated_at, edited_at)
             SELECT lower(hex(randomblob(16))), ?1, m.id, s.is_bookmarked, s.shelf_status, s.notification_read, ?2, s.updated_at
             FROM legacy.manga_state s JOIN imported_manga m ON m.old_id = s.manga_id WHERE true
             ON CONFLICT(user_id, manga_id) DO UPDATE SET is_bookmarked = excluded.is_bookmarked,
                 shelf_status = excluded.shelf_status, notification_read = excluded.notification_read,
                 updated_at = excluded.updated_at, edited_at = excluded.edited_at
             WHERE julianday(excluded.edited_at) > COALESCE(
                 julianday(COALESCE(user_manga_state.edited_at, user_manga_state.updated_at)),
                 julianday(COALESCE(user_manga_state.edited_at, user_manga_state.updated_at) / 1000.0, 'unixepoch'))",
            params![user, now],
        )?;
        tx.execute(
            &format!("INSERT INTO user_chapter_state (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
             SELECT lower(hex(randomblob(16))), ?1, c.id, s.is_read, s.is_bookmark, s.last_page_read, {position}, ?2, s.updated_at
             FROM legacy.chapter_state s JOIN imported_chapter c ON c.old_id = s.chapter_id WHERE true
             ON CONFLICT(user_id, chapter_id) DO UPDATE SET is_read = excluded.is_read, is_bookmark = excluded.is_bookmark,
                 last_page_read = excluded.last_page_read, last_position_sec = excluded.last_position_sec,
                 updated_at = excluded.updated_at, edited_at = excluded.edited_at
             WHERE julianday(excluded.edited_at) > COALESCE(
                 julianday(COALESCE(user_chapter_state.edited_at, user_chapter_state.updated_at)),
                 julianday(COALESCE(user_chapter_state.edited_at, user_chapter_state.updated_at) / 1000.0, 'unixepoch'))"),
            params![user, now],
        )?;
    } else {
        tx.execute_batch(&format!(
            "UPDATE mangas SET in_library = 1
             WHERE id IN (SELECT m.id FROM legacy.manga_state s JOIN imported_manga m ON m.old_id = s.manga_id WHERE s.in_library = 1);
             INSERT INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
             SELECT m.id, s.is_bookmarked, s.shelf_status, s.notification_read, s.updated_at, s.updated_at
             FROM legacy.manga_state s JOIN imported_manga m ON m.old_id = s.manga_id WHERE true
             ON CONFLICT(manga_id) DO UPDATE SET is_bookmarked = excluded.is_bookmarked,
                 shelf_status = excluded.shelf_status, notification_read = excluded.notification_read, updated_at = excluded.updated_at
             WHERE julianday(excluded.updated_at) > COALESCE(julianday(manga_library.updated_at),
                 julianday(manga_library.updated_at / 1000.0, 'unixepoch'));
             UPDATE chapters AS c SET (is_read, is_bookmark, last_page_read, last_position_sec, updated_at) =
                 (s.is_read, s.is_bookmark, s.last_page_read, {position}, s.updated_at)
             FROM imported_chapter cm JOIN legacy.chapter_state s ON s.chapter_id = cm.old_id
             WHERE c.id = cm.id AND julianday(s.updated_at) >= COALESCE(julianday(c.updated_at),
                 julianday(c.updated_at / 1000.0, 'unixepoch'));"
        ))?;
    }
    import_categories(tx, user, category_kind, &now)?;
    tx.execute(
        &format!(
            "INSERT INTO histories (id, user_id, source, manga_id, manga_slug, source_manga_id, title, thumbnail_url,
                                    chapter_id, read_at, last_read, pages_read, time_read, deleted_at, sync_updated_at)
             SELECT CASE WHEN EXISTS (SELECT 1 FROM histories d WHERE d.id = h.id AND d.user_id IS NOT ?1)
                         THEN lower(hex(randomblob(16))) ELSE h.id END,
                    ?1, h.source, m.id, h.manga_slug, {history_source_id}, h.title, h.thumbnail_url,
                    c.id, h.read_at, h.last_read, h.pages_read, h.time_read, h.deleted_at, ?2
             FROM legacy.history h LEFT JOIN imported_manga m ON m.old_id = h.manga_id
                                   LEFT JOIN imported_chapter c ON c.old_id = h.chapter_id WHERE true
             ON CONFLICT(id) DO UPDATE SET last_read = excluded.last_read, pages_read = excluded.pages_read,
                 time_read = excluded.time_read, deleted_at = excluded.deleted_at, sync_updated_at = excluded.sync_updated_at
             WHERE julianday(excluded.last_read) > COALESCE(julianday(histories.last_read),
                 julianday(histories.last_read / 1000.0, 'unixepoch'))"
        ),
        params![user, now],
    )?;
    Ok(())
}

fn import_categories(
    tx: &Connection,
    user: Option<&str>,
    kind: &str,
    now: &str,
) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TEMP TABLE imported_category (old_id TEXT PRIMARY KEY, id TEXT NOT NULL)",
    )?;
    let mut categories = tx.prepare(&format!(
        "SELECT c.id, {kind}, c.name, c.updated_at FROM legacy.category c"
    ))?;
    let mut rows = categories.query([])?;
    while let Some(row) = rows.next()? {
        let old_id: String = row.get(0)?;
        let kind: String = row.get(1)?;
        let name: String = row.get(2)?;
        let updated_at: String = row.get(3)?;
        let key = db::canonical_category_key(&name);
        tx.execute(
            "INSERT INTO categories (id, user_id, kind, name, key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6) ON CONFLICT DO NOTHING",
            params![db::new_id(), user, kind, name, key, updated_at],
        )?;
        tx.execute(
            "INSERT INTO imported_category SELECT ?1, id FROM categories WHERE user_id IS ?2 AND kind = ?3 AND key = ?4",
            params![old_id, user, kind, key],
        )?;
    }
    if let Some(user) = user {
        tx.execute(
            "INSERT INTO user_manga_category (id, user_id, manga_id, category_id, created_at, updated_at, edited_at)
             SELECT lower(hex(randomblob(16))), ?1, m.id, c.id, mc.updated_at, ?2, mc.updated_at
             FROM legacy.manga_category mc JOIN imported_manga m ON m.old_id = mc.manga_id
                                           JOIN imported_category c ON c.old_id = mc.category_id WHERE true
             ON CONFLICT(user_id, manga_id, category_id) DO UPDATE SET
                 updated_at = excluded.updated_at, edited_at = excluded.edited_at, deleted_at = NULL
             WHERE julianday(excluded.edited_at) > COALESCE(
                 julianday(COALESCE(user_manga_category.edited_at, user_manga_category.updated_at)),
                 julianday(COALESCE(user_manga_category.edited_at, user_manga_category.updated_at) / 1000.0, 'unixepoch'))",
            params![user, now],
        )?;
    } else {
        tx.execute_batch(
            "INSERT INTO manga_categories (manga_id, category_id)
             SELECT m.id, c.id FROM legacy.manga_category mc JOIN imported_manga m ON m.old_id = mc.manga_id
                                                            JOIN imported_category c ON c.old_id = mc.category_id WHERE true
             ON CONFLICT(manga_id, category_id) DO NOTHING;",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!("pm-electron-upgrade-{}", db::new_id()));
        std::fs::create_dir(&path).unwrap();
        path
    }

    fn make_cache(path: &Path, manga: &str, progress: i64) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE manga (id TEXT, source TEXT, slug TEXT, title TEXT, author TEXT,
                thumbnail_url TEXT, artist TEXT, description TEXT, genres TEXT, status TEXT, updated_at TEXT);
             CREATE TABLE manga_state (manga_id TEXT, in_library INTEGER, is_bookmarked INTEGER,
                shelf_status TEXT, notification_read INTEGER, updated_at TEXT);
             CREATE TABLE chapter (id TEXT, manga_id TEXT, url TEXT, name TEXT, scanlator TEXT,
                chapter_number REAL, page_count INTEGER, release_date TEXT, updated_at TEXT);
             CREATE TABLE chapter_state (chapter_id TEXT, is_read INTEGER, is_bookmark INTEGER,
                last_page_read INTEGER, updated_at TEXT);
             CREATE TABLE history (id TEXT, source TEXT, manga_id TEXT, manga_slug TEXT, title TEXT,
                thumbnail_url TEXT, chapter_id TEXT, read_at TEXT, last_read TEXT, pages_read INTEGER,
                time_read INTEGER, deleted_at TEXT);
             CREATE TABLE category (id TEXT, name TEXT, updated_at TEXT);
             CREATE TABLE manga_category (manga_id TEXT, category_id TEXT, updated_at TEXT);
             INSERT INTO manga_state VALUES ('m1',1,1,'reading',1,'2026-12-05T00:00:00Z');
             INSERT INTO chapter VALUES ('chapter-key','m1','https://example.test/ch','Chapter',NULL,1,20,NULL,'2026-12-06T00:00:00Z');
             INSERT INTO history VALUES ('history-1','fixture','m1','fixture-title','Fixture',NULL,
                'chapter-key','2026-12-04T00:00:00Z','2026-12-05T00:00:00Z',12,15,NULL);
             INSERT INTO category VALUES ('cat1','Favorites','2026-12-05T00:00:00Z');
             INSERT INTO manga_category VALUES ('m1','cat1','2026-12-05T00:00:00Z');",
        ).unwrap();
        conn.execute(
            "INSERT INTO manga VALUES ('m1','fixture',?1,'Fixture',NULL,NULL,NULL,NULL,NULL,NULL,'2026-12-06T00:00:00Z')",
            [manga],
        ).unwrap();
        conn.execute(
            "INSERT INTO chapter_state VALUES ('chapter-key',1,1,?1,'2026-12-05T00:00:00Z')",
            [progress],
        )
        .unwrap();
    }

    #[test]
    fn imports_anon_and_scoped_account_caches_once_with_backup() {
        let root = temp_dir();
        let old = root.join("electron");
        std::fs::create_dir(&old).unwrap();
        let source = old.join("projektmanga.db");
        let db_path = root.join("tauri").join("projektmanga.db");
        let conn = db::open_db(&source).unwrap();
        migrations::ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO users (id,email,password_hash) VALUES ('owner','fixture@example.test','unused')",
            [],
        ).unwrap();
        conn.execute_batch(
            "INSERT INTO mangas (id,source,slug,title,in_library)
             VALUES ('shared-title','fixture','fixture-title','Shared catalog title',0);
             INSERT INTO chapters (id,source,manga_slug,source_chapter_key,manga_id,updated_at)
             VALUES ('shared-chapter','fixture','fixture-title','chapter-key','shared-title',1700000000000);
             INSERT INTO user_chapter_state (id,user_id,chapter_id,last_page_read,updated_at)
             VALUES ('shared-state','owner','shared-chapter',1,1700000000000);",
        ).unwrap();
        make_cache(&old.join("local-anonymous.db"), "fixture-title", 3);
        make_cache(
            &old.join(format!("local-user-{}.db", profile_key("owner"))),
            "fixture-title",
            12,
        );
        make_cache(
            &old.join(format!("local-user-{}.db", profile_key("other"))),
            "unmatched",
            17,
        );
        assert_eq!(import(&db_path, &old).unwrap().unmatched_caches, 1);
        let target = db::open_db(&db_path).unwrap();
        let scalar = |sql: &str| target.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(scalar("SELECT last_page_read FROM chapters"), 3);
        assert_eq!(
            scalar("SELECT last_page_read FROM user_chapter_state WHERE user_id='owner'"),
            12
        );
        assert_eq!(
            scalar("SELECT is_bookmarked FROM user_manga_state WHERE user_id='owner'"),
            1
        );
        assert_eq!(scalar("SELECT count(*) FROM manga_categories"), 1);
        assert_eq!(
            scalar("SELECT count(*) FROM user_manga_category WHERE user_id='owner'"),
            1
        );
        assert_eq!(
            scalar("SELECT count(*) FROM histories WHERE user_id IS NULL"),
            1
        );
        assert_eq!(
            scalar("SELECT count(*) FROM histories WHERE user_id='owner'"),
            1
        );
        assert_eq!(
            scalar("SELECT count(*) FROM mangas WHERE slug='unmatched'"),
            0
        );
        assert_eq!(scalar("SELECT count(*) FROM electron_profile_imports"), 2);
        assert!(root
            .join("tauri/projektmanga.before-electron-import.db")
            .is_file());
        assert!(source.is_file());
        import(&db_path, &old).unwrap();
        assert_eq!(scalar("SELECT count(*) FROM histories"), 2);
        assert_eq!(scalar("SELECT count(*) FROM electron_profile_imports"), 2);
        drop(target);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_cache_write_rolls_back_and_retries() {
        let root = temp_dir();
        let db_path = root.join("projektmanga.db");
        make_cache(&root.join("local-anonymous.db"), "fixture-title", 3);
        let conn = db::open_db(&db_path).unwrap();
        migrations::ensure_schema(&conn).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_import BEFORE INSERT ON histories
             BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;",
        )
        .unwrap();
        assert!(import(&db_path, &root)
            .unwrap_err()
            .contains("fixture failure"));
        for table in [
            "electron_profile_imports",
            "mangas",
            "chapters",
            "categories",
            "histories",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
        conn.execute_batch("DROP TRIGGER fail_import").unwrap();
        import(&db_path, &root).unwrap();
        let count: i64 = conn
            .query_row("SELECT count(*) FROM histories", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn upgrades_every_prisma_migration_boundary() {
        for boundary in 1..=PRISMA_MIGRATIONS.len() {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(
                "CREATE TABLE _prisma_migrations (
                   id TEXT PRIMARY KEY, checksum TEXT NOT NULL, migration_name TEXT NOT NULL,
                   started_at DATETIME NOT NULL, finished_at DATETIME, rolled_back_at DATETIME,
                   applied_steps_count INTEGER NOT NULL
                 )",
            )
            .unwrap();
            for (name, sql) in &PRISMA_MIGRATIONS[..boundary] {
                conn.execute_batch(sql).unwrap();
                conn.execute(
                    "INSERT INTO _prisma_migrations VALUES (?1,'fixture',?1,1,1,NULL,1)",
                    [name],
                )
                .unwrap();
            }
            apply_prisma_upgrades(&conn).unwrap_or_else(|e| panic!("migration {boundary}: {e}"));
            migrations::ensure_schema(&conn)
                .unwrap_or_else(|e| panic!("bootstrap {boundary}: {e}"));
            let count: i64 = conn
                .query_row("SELECT count(*) FROM _prisma_migrations", [], |r| r.get(0))
                .unwrap();
            assert_eq!(count as usize, PRISMA_MIGRATIONS.len());
        }
    }
}
