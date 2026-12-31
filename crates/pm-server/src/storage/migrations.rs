//! Embedded SQLite DDL bootstrap matching `apps/server/prisma/schema.prisma` verbatim.
//! Safe to run on both brand-new installs and existing Prisma-created databases.

use rusqlite::Connection;

const SCHEMA_SQL: &str = r#"
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS mangas (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT 'Unknown',
    source TEXT NOT NULL,
    thumbnail_url TEXT NOT NULL DEFAULT '',
    in_library INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'manga',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS mangas_source_slug_key ON mangas(source, slug);
CREATE INDEX IF NOT EXISTS mangas_title_idx ON mangas(title);
CREATE INDEX IF NOT EXISTS mangas_slug_idx ON mangas(slug);
CREATE INDEX IF NOT EXISTS mangas_updated_at_idx ON mangas(updated_at);
CREATE INDEX IF NOT EXISTS mangas_in_library_idx ON mangas(in_library);
CREATE INDEX IF NOT EXISTS mangas_in_library_kind_updated_at_idx ON mangas(in_library, kind, updated_at);

CREATE TABLE IF NOT EXISTS manga_details (
    id TEXT PRIMARY KEY NOT NULL,
    manga_id TEXT NOT NULL UNIQUE REFERENCES mangas(id) ON DELETE CASCADE,
    artist TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    genres TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ONGOING',
    rating REAL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chapters (
    id TEXT PRIMARY KEY NOT NULL,
    source TEXT NOT NULL,
    manga_slug TEXT NOT NULL,
    source_chapter_key TEXT NOT NULL,
    manga_id TEXT REFERENCES mangas(id) ON DELETE CASCADE,
    url TEXT NOT NULL DEFAULT '',
    name TEXT,
    scanlator TEXT,
    is_read INTEGER NOT NULL DEFAULT 0,
    is_bookmark INTEGER NOT NULL DEFAULT 0,
    chapter_number REAL NOT NULL DEFAULT 0,
    last_page_read INTEGER NOT NULL DEFAULT 0,
    last_position_sec INTEGER NOT NULL DEFAULT 0,
    duration_sec INTEGER,
    page_count INTEGER,
    fetched_at TEXT,
    release_date TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS chapters_source_manga_slug_source_chapter_key_key
    ON chapters(source, manga_slug, source_chapter_key);
CREATE INDEX IF NOT EXISTS chapters_manga_id_chapter_number_idx ON chapters(manga_id, chapter_number);
CREATE INDEX IF NOT EXISTS chapters_manga_id_idx ON chapters(manga_id);
CREATE INDEX IF NOT EXISTS chapters_manga_id_read_fetched_idx ON chapters(manga_id, is_read, fetched_at);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY NOT NULL,
    sync_generation INTEGER NOT NULL DEFAULT 0,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    platform TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_sync_at TEXT
);
CREATE INDEX IF NOT EXISTS devices_user_id_idx ON devices(user_id);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'manga',
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS categories_user_id_kind_key_key ON categories(user_id, kind, key);
CREATE UNIQUE INDEX IF NOT EXISTS categories_anon_kind_key_uniq ON categories(kind, key) WHERE user_id IS NULL;

CREATE TABLE IF NOT EXISTS manga_categories (
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS manga_categories_manga_id_category_id_key ON manga_categories(manga_id, category_id);
CREATE INDEX IF NOT EXISTS manga_categories_category_id_fkey ON manga_categories(category_id);

CREATE TABLE IF NOT EXISTS manga_library (
    manga_id TEXT PRIMARY KEY NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    is_bookmarked INTEGER NOT NULL DEFAULT 0,
    shelf_status TEXT,
    notification_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS manga_library_is_bookmarked_idx ON manga_library(is_bookmarked);
CREATE INDEX IF NOT EXISTS manga_library_shelf_status_idx ON manga_library(shelf_status);

CREATE TABLE IF NOT EXISTS manga_overrides (
    id TEXT PRIMARY KEY NOT NULL,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    title TEXT,
    author TEXT,
    description TEXT,
    status TEXT,
    cover_path TEXT,
    anilist_id INTEGER,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS manga_overrides_manga_id_user_id_key ON manga_overrides(manga_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS manga_overrides_anon_manga_uniq ON manga_overrides(manga_id) WHERE user_id IS NULL;

CREATE TABLE IF NOT EXISTS manga_links (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    primary_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    linked_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    priority INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS manga_links_user_id_linked_id_key ON manga_links(user_id, linked_id);
CREATE UNIQUE INDEX IF NOT EXISTS manga_links_anon_linked_uniq ON manga_links(linked_id) WHERE user_id IS NULL;

CREATE TABLE IF NOT EXISTS downloads (
    id TEXT PRIMARY KEY NOT NULL,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL,
    request_id TEXT,
    file_path TEXT NOT NULL DEFAULT '',
    downloaded_path TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    pages_total INTEGER NOT NULL DEFAULT 0,
    pages_downloaded INTEGER NOT NULL DEFAULT 0,
    current_page INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS downloads_chapter_id_fkey ON downloads(chapter_id);
CREATE INDEX IF NOT EXISTS downloads_manga_id_fkey ON downloads(manga_id);
CREATE INDEX IF NOT EXISTS downloads_status_idx ON downloads(status);

CREATE TABLE IF NOT EXISTS histories (
    id TEXT PRIMARY KEY NOT NULL,
    source TEXT NOT NULL,
    manga_id TEXT REFERENCES mangas(id) ON DELETE CASCADE,
    manga_slug TEXT NOT NULL,
    source_manga_id TEXT,
    title TEXT,
    thumbnail_url TEXT,
    chapter_id TEXT REFERENCES chapters(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    deleted_at TEXT,
    read_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_read TEXT NOT NULL DEFAULT (datetime('now')),
    sync_updated_at TEXT,
    pages_read INTEGER NOT NULL DEFAULT 0,
    time_read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS histories_manga_slug_idx ON histories(manga_slug);
CREATE INDEX IF NOT EXISTS histories_chapter_id_idx ON histories(chapter_id);
CREATE INDEX IF NOT EXISTS histories_manga_id_fkey ON histories(manga_id);
CREATE INDEX IF NOT EXISTS histories_user_id_last_read_idx ON histories(user_id, last_read);

CREATE TABLE IF NOT EXISTS caches (
    manga_id TEXT PRIMARY KEY NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    thumbnail_url TEXT,
    sha256_url TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS caches_sha256_url_idx ON caches(sha256_url);

CREATE TABLE IF NOT EXISTS notification_channels (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    target_encrypted TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_sent_at TEXT,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS notification_channels_user_id_idx ON notification_channels(user_id);

CREATE TABLE IF NOT EXISTS translation_settings (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    url TEXT,
    key_encrypted TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS page_translations (
    id TEXT PRIMARY KEY NOT NULL,
    owner_key TEXT NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL,
    page_key TEXT NOT NULL,
    target TEXT NOT NULL,
    model TEXT NOT NULL,
    regions_json TEXT NOT NULL,
    source_texts_json TEXT NOT NULL,
    shown INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS page_translations_owner_scope_page_target_key
    ON page_translations(owner_key, scope_key, page_key, target);

CREATE TABLE IF NOT EXISTS update_logs (
    id TEXT PRIMARY KEY NOT NULL,
    source_id TEXT NOT NULL,
    manga_id TEXT REFERENCES mangas(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS update_logs_source_id_idx ON update_logs(source_id);
CREATE INDEX IF NOT EXISTS update_logs_created_at_idx ON update_logs(created_at);

CREATE TABLE IF NOT EXISTS restore_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    request_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    payload TEXT NOT NULL,
    result TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS restore_jobs_owner_state_idx ON restore_jobs(owner, state);

CREATE TABLE IF NOT EXISTS user_library (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    edited_at TEXT,
    deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_library_user_id_manga_id_key ON user_library(user_id, manga_id);

CREATE TABLE IF NOT EXISTS user_manga_state (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    is_bookmarked INTEGER NOT NULL DEFAULT 0,
    shelf_status TEXT,
    score INTEGER,
    notification_read INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    edited_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_manga_state_user_id_manga_id_key ON user_manga_state(user_id, manga_id);

CREATE TABLE IF NOT EXISTS user_chapter_state (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    is_read INTEGER NOT NULL DEFAULT 0,
    is_bookmark INTEGER NOT NULL DEFAULT 0,
    last_page_read INTEGER NOT NULL DEFAULT 0,
    last_position_sec INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    edited_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_chapter_state_user_id_chapter_id_key ON user_chapter_state(user_id, chapter_id);

CREATE TABLE IF NOT EXISTS user_manga_category (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    edited_at TEXT,
    deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_manga_category_user_manga_cat_key
    ON user_manga_category(user_id, manga_id, category_id);

CREATE TABLE IF NOT EXISTS extension_repositories (
    id TEXT PRIMARY KEY NOT NULL,
    url TEXT NOT NULL UNIQUE,
    name TEXT,
    badge_label TEXT,
    description TEXT,
    website TEXT,
    format TEXT NOT NULL DEFAULT 'projekt',
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_fetched_at TEXT,
    enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS installed_extensions (
    id TEXT PRIMARY KEY NOT NULL,
    repository_id TEXT NOT NULL REFERENCES extension_repositories(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    name TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT 'en',
    base_url TEXT NOT NULL DEFAULT '',
    is_nsfw INTEGER NOT NULL DEFAULT 0,
    content_rating TEXT,
    kind TEXT NOT NULL DEFAULT 'manga',
    allowed_hosts TEXT NOT NULL DEFAULT '[]',
    version TEXT NOT NULL DEFAULT '1.0.0',
    api_version INTEGER NOT NULL DEFAULT 1,
    version_code INTEGER,
    entry_url TEXT NOT NULL DEFAULT '',
    description TEXT,
    homepage TEXT,
    icon_url TEXT,
    source_code_hash TEXT NOT NULL,
    installed_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    enabled INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS installed_extensions_repo_source_key
    ON installed_extensions(repository_id, source_key);

CREATE TABLE IF NOT EXISTS tracker_accounts (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tracker TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at TEXT,
    tracker_user_id TEXT NOT NULL,
    tracker_username TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS tracker_accounts_user_tracker_key
    ON tracker_accounts(user_id, tracker);

CREATE TABLE IF NOT EXISTS tracker_links (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    manga_id TEXT NOT NULL REFERENCES mangas(id) ON DELETE CASCADE,
    tracker TEXT NOT NULL,
    tracker_media_id TEXT NOT NULL,
    sync_enabled INTEGER NOT NULL DEFAULT 1,
    last_synced_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS tracker_links_user_manga_tracker_key
    ON tracker_links(user_id, manga_id, tracker);

CREATE TABLE IF NOT EXISTS source_browser_sessions (
    source_key TEXT NOT NULL,
    host TEXT NOT NULL,
    cookies_encrypted TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source_key, host)
);
"#;

/// Collapses duplicate active `histories` rows sharing `(user_id, source, manga_slug, chapter_id)`
/// left behind by earlier builds that inserted a new row on every page turn. Keeps the newest
/// row per chapter, sums `time_read`, preserves any non-empty metadata, and removes duplicates.
pub fn deduplicate_history_rows(conn: &Connection) -> rusqlite::Result<usize> {
    let has_dupes: bool = conn
        .query_row(
            "SELECT 1 FROM histories
             WHERE deleted_at IS NULL AND chapter_id IS NOT NULL
             GROUP BY COALESCE(user_id, ''), source, manga_slug, chapter_id
             HAVING COUNT(*) > 1
             LIMIT 1",
            [],
            |_| Ok(true),
        )
        .unwrap_or(false);
    if !has_dupes {
        return Ok(0);
    }

    conn.execute_batch("SAVEPOINT dedup_histories;")?;
    let result = (|| -> rusqlite::Result<usize> {
        let mut group_stmt = conn.prepare(
            "SELECT user_id, source, manga_slug, chapter_id
             FROM histories
             WHERE deleted_at IS NULL AND chapter_id IS NOT NULL
             GROUP BY COALESCE(user_id, ''), source, manga_slug, chapter_id
             HAVING COUNT(*) > 1",
        )?;
        let groups: Vec<(Option<String>, String, String, String)> = group_stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .filter_map(Result::ok)
            .collect();
        drop(group_stmt);

        let mut removed = 0usize;
        let mut row_stmt = conn.prepare(
            "SELECT id, time_read, manga_id, source_manga_id, title, thumbnail_url
             FROM histories
             WHERE user_id IS ?1 AND source = ?2 AND manga_slug = ?3 AND chapter_id = ?4
               AND deleted_at IS NULL
             ORDER BY last_read DESC, id DESC",
        )?;

        for (uid, source, slug, chapter_id) in groups {
            type HistRow = (
                String,
                i64,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
            );
            let rows: Vec<HistRow> = row_stmt
                .query_map(
                    rusqlite::params![uid.as_deref(), &source, &slug, &chapter_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get::<_, i64>(1).unwrap_or(0),
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )?
                .filter_map(Result::ok)
                .collect();
            if rows.len() <= 1 {
                continue;
            }
            let keep_id = &rows[0].0;
            let total_time: i64 = rows
                .iter()
                .fold(0i64, |acc, r| acc.saturating_add(r.1.max(0)));
            let best_manga_id = rows
                .iter()
                .find_map(|r| r.2.as_deref().filter(|s| !s.trim().is_empty()));
            let best_source_manga_id = rows
                .iter()
                .find_map(|r| r.3.as_deref().filter(|s| !s.trim().is_empty()));
            let best_title = rows
                .iter()
                .find_map(|r| r.4.as_deref().filter(|s| !s.trim().is_empty()));
            let best_thumb = rows
                .iter()
                .find_map(|r| r.5.as_deref().filter(|s| !s.trim().is_empty()));

            conn.execute(
                "UPDATE histories
                 SET time_read = ?1,
                     manga_id = COALESCE(?2, manga_id),
                     source_manga_id = COALESCE(?3, source_manga_id),
                     title = COALESCE(?4, title),
                     thumbnail_url = COALESCE(?5, thumbnail_url)
                 WHERE id = ?6",
                rusqlite::params![
                    total_time,
                    best_manga_id,
                    best_source_manga_id,
                    best_title,
                    best_thumb,
                    keep_id,
                ],
            )?;
            for dup in &rows[1..] {
                removed += conn.execute("DELETE FROM histories WHERE id = ?1", [&dup.0])?;
            }
        }
        Ok(removed)
    })();

    match result {
        Ok(n) => {
            conn.execute_batch("RELEASE SAVEPOINT dedup_histories;")?;
            Ok(n)
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT dedup_histories; RELEASE SAVEPOINT dedup_histories;",
            );
            Err(err)
        }
    }
}

pub fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA_SQL)?;
    // Repair any anime rows previously saved without an explicit `kind` by `aniyomi-*` sources.
    let _ = conn.execute(
        "UPDATE mangas SET kind = 'anime' WHERE source LIKE 'aniyomi-%' AND kind != 'anime'",
        [],
    );
    // Repair legacy chapters stored with empty string release_date so SQL COALESCE / JSON null work cleanly.
    let _ = conn.execute(
        "UPDATE chapters SET release_date = NULL WHERE release_date = ''",
        [],
    );
    let _ = deduplicate_history_rows(conn);
    Ok(())
}
