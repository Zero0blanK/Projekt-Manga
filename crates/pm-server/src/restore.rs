//! Native Rust backup preview & durable async restore jobs matching `/api/restore/*`.
//! Supports ProjektManga JSON exports as well as Tachiyomi/Mihon JSON lists.

use crate::db;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::broadcast;

const NATIVE_JOB: &str = "pm-server-restore";
type Cancellation = Arc<Mutex<bool>>;
static CANCELLATIONS: LazyLock<Mutex<HashMap<String, Cancellation>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct RestoreInput<'a> {
    mangas: &'a [Value],
    categories: &'a [Value],
    history: &'a [Value],
    library: &'a [Value],
    replace: bool,
    version_two: bool,
}

fn field<'a>(row: &'a Value, field: &str) -> Option<&'a str> {
    row.get(field)?
        .as_str()
        .filter(|value| !value.trim().is_empty())
}

fn chapter_key(chapter: &Value) -> Option<&str> {
    field(chapter, "source_chapter_key").or_else(|| field(chapter, "id"))
}

fn backup_array<'a>(object: &'a Value, names: &[&str]) -> Result<Option<&'a [Value]>, String> {
    for name in names {
        if let Some(value) = object.get(name) {
            return value
                .as_array()
                .map(|rows| Some(rows.as_slice()))
                .ok_or_else(|| format!("Backup field {name} must be an array"));
        }
    }
    Ok(None)
}

fn restore_input<'a>(body: &'a Value, user_id: Option<&str>) -> Result<RestoreInput<'a>, String> {
    let mut payload = body.get("backup").unwrap_or(body);
    if let Some(data) = payload.get("data") {
        payload = data;
    }
    let version_two = payload.get("version").and_then(Value::as_i64) == Some(2);
    if version_two {
        match payload.get("expectedUserId") {
            Some(Value::Null) if user_id.is_none() => {}
            Some(Value::String(expected)) if Some(expected.as_str()) == user_id => {}
            _ => return Err("The active account changed before restore".to_string()),
        }
    }
    let replace = match body.get("mode").or_else(|| payload.get("mode")) {
        Some(mode) if mode.as_str() == Some("replace") => true,
        Some(mode) if mode.as_str() == Some("merge") => false,
        Some(_) => return Err("Restore mode must be merge or replace".to_string()),
        None => {
            version_two
                || body
                    .get("replace")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
        }
    };
    let mangas = backup_array(payload, &["manga", "mangas", "backupManga"])?
        .ok_or_else(|| "Backup does not contain a title list".to_string())?;
    let categories = backup_array(payload, &["categories", "backupCategories"])?.unwrap_or(&[]);
    let history = backup_array(payload, &["history", "histories"])?;
    let library = backup_array(payload, &["library", "library_states", "manga_library"])?;
    if version_two && (history.is_none() || library.is_none()) {
        return Err("Backup is missing history or library state".into());
    }
    let history = history.unwrap_or(&[]);
    let library = library.unwrap_or(&[]);
    let mut titles = HashSet::new();
    let mut ids = HashSet::new();
    let mut chapter_count = 0;
    for row in mangas {
        let source = field(row, "source").ok_or("Backup title is missing its source")?;
        let slug = field(row, "slug").ok_or("Backup title is missing its slug")?;
        let id = field(row, "id");
        let chapters = backup_array(row, &["chapters"])?;
        if version_two && (id.is_none() || field(row, "title").is_none() || chapters.is_none()) {
            return Err("Backup title is missing its ID, name, or chapters".into());
        }
        if !titles.insert((source.trim(), slug.trim())) || id.is_some_and(|id| !ids.insert(id)) {
            return Err("Duplicate title in backup".to_string());
        }
        let mut keys = HashSet::new();
        for chapter in chapters.unwrap_or(&[]) {
            let key = chapter_key(chapter).ok_or("Backup chapter is missing its source key")?;
            if !keys.insert(key) {
                return Err("Duplicate chapter in backup".to_string());
            }
            chapter_count += 1;
        }
        let links = backup_array(row, &["links"])?.unwrap_or(&[]);
        if links.len() > 20
            || links.iter().any(|link| {
                field(link, "source").is_none()
                    || field(link, "slug").is_none()
                    || field(link, "title").is_none()
            })
        {
            return Err("Backup contains an invalid linked title".into());
        }
    }
    if mangas.len() > 10_000
        || chapter_count > 50_000
        || history.len() > 50_000
        || categories.len() > 500
        || library.len() > 10_000
    {
        return Err("Backup exceeds the supported restore limits".to_string());
    }
    for category in categories {
        field(category, "name").ok_or("Backup category is missing its name")?;
        for manga in backup_array(category, &["manga_ids"])?.unwrap_or(&[]) {
            if !manga.as_str().is_some_and(|id| ids.contains(id)) {
                return Err("Backup category refers to an absent title".to_string());
            }
        }
    }
    let mut library_ids = HashSet::new();
    for state in library {
        let id = field(state, "manga_id").ok_or("Backup library state has no title")?;
        if !ids.contains(id) {
            return Err("Backup library state refers to an absent title".to_string());
        }
        if !library_ids.insert(id) {
            return Err("Duplicate library state in backup".into());
        }
    }
    if history.iter().any(|row| !row.is_object()) {
        return Err("Backup history entries must be objects".to_string());
    }
    Ok(RestoreInput {
        mangas,
        categories,
        history,
        library,
        replace,
        version_two,
    })
}

pub fn preview_restore(db_path: &Path, body: &Value) -> Result<Value, String> {
    preview_restore_for_user(db_path, None, body)
}

pub fn preview_restore_for_user(
    db_path: &Path,
    user_id: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let input = restore_input(body, user_id)?;
    let mangas = input.mangas;
    let categories = input.categories;
    let history = input.history;
    let mut chapter_count = 0usize;
    for m in mangas {
        if let Some(chs) = m.get("chapters").and_then(|v| v.as_array()) {
            chapter_count += chs.len();
        }
    }

    let conn = db::open_db(db_path).map_err(|e| format!("DB error: {e}"))?;
    let existing_mangas: i64 = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT COUNT(*) FROM user_library WHERE user_id = ?1 AND deleted_at IS NULL",
            params![uid],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        conn.query_row(
            "SELECT COUNT(*) FROM mangas WHERE in_library = 1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    let existing_chapters: i64 = conn
        .query_row("SELECT COUNT(*) FROM chapters", [], |r| r.get(0))
        .unwrap_or(0);
    let existing_categories: i64 = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT COUNT(*) FROM categories WHERE user_id = ?1",
            params![uid],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        conn.query_row(
            "SELECT COUNT(*) FROM categories WHERE user_id IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    let existing_history: i64 = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT COUNT(*) FROM histories WHERE user_id = ?1 AND deleted_at IS NULL",
            params![uid],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        conn.query_row(
            "SELECT COUNT(*) FROM histories WHERE user_id IS NULL AND deleted_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };

    let mut matched = 0usize;
    let mut added = 0usize;
    for m in mangas {
        let source = m.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let slug = m.get("slug").and_then(|v| v.as_str()).unwrap_or("");
        if source.is_empty() || slug.is_empty() {
            continue;
        }
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM mangas WHERE source = ?1 AND slug = ?2",
                params![source, slug],
                |_| Ok(true),
            )
            .optional()
            .unwrap_or(None)
            .unwrap_or(false);
        if exists {
            matched += 1;
        } else {
            added += 1;
        }
    }

    Ok(json!({
        "incoming": {
            "mangas": mangas.len(),
            "chapters": chapter_count,
            "categories": categories.len(),
            "history": history.len(),
        },
        "current": {
            "mangas": existing_mangas,
            "chapters": existing_chapters,
            "categories": existing_categories,
            "history": existing_history,
        },
        "willAdd": added,
        "willUpdate": matched,
        "willRemove": (existing_mangas as usize).saturating_sub(matched),
        "warnings": [],
        "matchingTitles": matched,
        "addedTitles": added,
        "importedTitles": mangas.len(),
        "catalogRowsUpdated": 0,
        "catalogUpdateExamples": [],
        "retainedHistory": if input.replace { 0 } else { existing_history },
        "addedHistory": history.len(),
    }))
}

pub fn create_restore_job(
    db_path: &Path,
    owner: &str,
    body: &Value,
    events_tx: broadcast::Sender<String>,
) -> Result<Value, String> {
    let input = restore_input(body, restore_user(owner))?;
    let id = if input.version_two {
        let id = field(body, "jobId").ok_or("Restore job ID is required")?;
        let valid = id.split('-').map(str::len).eq([8, 4, 4, 4, 12])
            && id
                .bytes()
                .all(|byte| byte == b'-' || byte.is_ascii_hexdigit());
        if !valid {
            return Err("Invalid restore job ID".to_string());
        }
        id.to_string()
    } else {
        db::new_id()
    };
    let mut conn = db::open_db(db_path).map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if let Some((existing_owner, state)) = tx
        .query_row(
            "SELECT owner, state FROM restore_jobs WHERE id = ?1",
            params![&id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        if owner != existing_owner {
            return Err("Restore job ID is already in use".to_string());
        }
        return Ok(json!({ "id": id, "state": state }));
    }

    let active = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM restore_jobs WHERE owner = ?1 AND state IN ('queued', 'running'))",
        params![owner],
        |row| row.get::<_, bool>(0),
    ).map_err(|e| e.to_string())?;
    if active {
        return Err("A restore is already queued or running for this account".to_string());
    }
    let now = db::now_iso();
    tx.execute(
        "INSERT INTO restore_jobs (id, owner, request_id, attempts, state, payload, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, 'queued', ?4, ?5, ?5)",
        params![&id, owner, NATIVE_JOB, body.to_string(), &now],
    ).map_err(|e| format!("Insert job failed: {e}"))?;
    let cancellation = Arc::new(Mutex::new(false));
    CANCELLATIONS
        .lock()
        .unwrap()
        .insert(id.clone(), cancellation.clone());
    if let Err(error) = tx.commit() {
        CANCELLATIONS.lock().unwrap().remove(&id);
        return Err(format!("Commit job failed: {error}"));
    }

    let db_path = db_path.to_path_buf();
    let job_id = id.clone();
    let owner = owner.to_string();
    let body = body.clone();
    tokio::spawn(async move {
        // Provide the renderer a short cancellation window before the write transaction starts.
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        let _ = tokio::task::spawn_blocking(move || {
            run_restore_job(&db_path, &job_id, &owner, &body, &cancellation, &events_tx);
            CANCELLATIONS.lock().unwrap().remove(&job_id);
        })
        .await;
    });
    Ok(json!({ "id": id, "state": "queued" }))
}

fn restore_user(owner: &str) -> Option<&str> {
    (!matches!(owner, "anonymous" | "local" | "")).then_some(owner)
}

fn run_restore_job(
    db_path: &Path,
    id: &str,
    owner: &str,
    body: &Value,
    cancellation: &Mutex<bool>,
    events: &broadcast::Sender<String>,
) {
    let result = (|| -> Result<bool, String> {
        let input = restore_input(body, restore_user(owner))?;
        let mut conn = db::open_db(db_path).map_err(|e| e.to_string())?;
        let started = conn.execute(
            "UPDATE restore_jobs SET attempts = attempts + 1, state = 'running', updated_at = ?1
             WHERE id = ?2 AND state = 'queued'",
            params![db::now_iso(), id],
        ).map_err(|e| e.to_string())?;
        if started == 0 {
            return Ok(false);
        }
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        // In case a separate process cancelled the job between the claim and write lock.
        let running = tx
            .query_row(
                "SELECT state = 'running' FROM restore_jobs WHERE id = ?1",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?;
        if !running {
            return Ok(false);
        }
        let result = execute_restore(&tx, restore_user(owner), &input, || {
            !*cancellation.lock().unwrap()
        })
        .map_err(|e| format!("Restore transaction failed: {e}"))?;
        // Serialize the final commit decision with cancellation. The transaction contains
        // both the last data mutation and the job state, including on process restart.
        let cancelled = cancellation.lock().unwrap();
        if *cancelled {
            return Err("Restore cancelled".to_string());
        }
        let done = if input.version_two {
            "succeeded"
        } else {
            "completed"
        };
        tx.execute(
            "UPDATE restore_jobs SET state = ?1, result = ?2, updated_at = ?3 WHERE id = ?4",
            params![done, result.to_string(), db::now_iso(), id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        drop(cancelled);
        Ok(true)
    })();

    match result {
        Ok(true) => {
            let _ = events.send("library".to_string());
        }
        Ok(false) => {}
        Err(message) => {
            let state = if *cancellation.lock().unwrap() {
                "cancelled"
            } else {
                "failed"
            };
            let detail = (state == "failed").then(|| json!({ "error": message }).to_string());
            if let Err(error) = db::open_db(db_path).and_then(|conn| {
                conn.execute(
                    "UPDATE restore_jobs SET state = ?1, result = ?2, updated_at = ?3
                 WHERE id = ?4 AND state IN ('queued', 'running')",
                    params![state, detail, db::now_iso(), id],
                )
            }) {
                eprintln!("Could not record restore job {id} outcome: {error}");
            }
        }
    }
}

pub(crate) fn recover_interrupted_restore_jobs(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE restore_jobs SET state = 'failed', result = ?1, updated_at = ?2
         WHERE request_id = ?3 AND state IN ('queued', 'running')",
        params![
            json!({"error": "Restore interrupted. Start a new restore."}).to_string(),
            db::now_iso(),
            NATIVE_JOB
        ],
    )?;
    Ok(())
}

fn execute_restore(
    conn: &Connection,
    user_id: Option<&str>,
    input: &RestoreInput<'_>,
    can_continue: impl Fn() -> bool,
) -> rusqlite::Result<Value> {
    let check = || {
        if can_continue() {
            Ok(())
        } else {
            Err(rusqlite::Error::ExecuteReturnedResults)
        }
    };
    check()?;
    let now = db::now_iso();
    if input.replace {
        if let Some(uid) = user_id {
            conn.execute(
                "UPDATE user_library SET deleted_at = ?1, updated_at = ?1 WHERE user_id = ?2 AND deleted_at IS NULL",
                params![&now, uid],
            )?;
            conn.execute(
                "UPDATE user_manga_category SET deleted_at = ?1, updated_at = ?1 WHERE user_id = ?2 AND deleted_at IS NULL",
                params![&now, uid],
            )?;
            conn.execute(
                "DELETE FROM user_manga_state WHERE user_id = ?1",
                params![uid],
            )?;
            conn.execute(
                "DELETE FROM user_chapter_state WHERE user_id = ?1",
                params![uid],
            )?;
            conn.execute(
                "UPDATE histories SET deleted_at = ?1, sync_updated_at = ?1 WHERE user_id = ?2 AND deleted_at IS NULL",
                params![&now, uid],
            )?;
            conn.execute(
                "UPDATE users SET sync_generation = sync_generation + 1 WHERE id = ?1",
                params![uid],
            )?;
        } else {
            conn.execute("UPDATE mangas SET in_library = 0 WHERE in_library = 1", [])?;
            conn.execute("DELETE FROM manga_library", [])?;
            conn.execute("DELETE FROM manga_categories WHERE category_id IN (SELECT id FROM categories WHERE user_id IS NULL)", [])?;
            conn.execute(
                "UPDATE chapters SET is_read = 0, is_bookmark = 0, last_page_read = 0, last_position_sec = 0
                 WHERE is_read <> 0 OR is_bookmark <> 0 OR last_page_read <> 0 OR last_position_sec <> 0",
                [],
            )?;
            conn.execute("DELETE FROM histories WHERE user_id IS NULL", [])?;
        }
        if let Some(uid) = user_id {
            // Preserve categories referenced by soft-deleted sync tombstones so other devices receive them.
            conn.execute(
                "DELETE FROM categories WHERE user_id = ?1 AND id NOT IN (SELECT DISTINCT category_id FROM user_manga_category WHERE user_id = ?1)",
                params![uid],
            )?;
        } else {
            conn.execute("DELETE FROM categories WHERE user_id IS NULL", [])?;
        }
        conn.execute("DELETE FROM manga_overrides WHERE user_id IS ?1", [user_id])?;
        conn.execute("DELETE FROM manga_links WHERE user_id IS ?1", [user_id])?;
    }

    let mut chapter_count = 0;
    let mut old_manga = HashMap::new();
    let mut old_chapter = HashMap::new();
    for manga in input.mangas {
        check()?;
        let mut metadata = manga.clone();
        let object = metadata.as_object_mut().unwrap();
        object.remove("chapters");
        let in_library = object
            .get("in_library")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        // Signed-in restore writes only the account's membership. The catalog row is shared.
        if user_id.is_some() {
            object.insert("in_library".into(), json!(false));
        }
        let (row, _) = db::add_or_upsert_manga(conn, &metadata)?;
        let new_id = field(&row, "id").ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        if user_id.is_some() && in_library {
            db::set_manga_in_library_for_user(conn, new_id, true, user_id)?;
        }
        if let Some(old_id) = field(manga, "id") {
            old_manga.insert(old_id, new_id.to_string());
        }
        let source = field(manga, "source").unwrap().trim();
        let slug = field(manga, "slug").unwrap().trim();
        if let Some(chapters) = manga.get("chapters").and_then(Value::as_array) {
            for chapter in chapters {
                check()?;
                let id = db::upsert_chapter_from_value(conn, Some(new_id), source, slug, chapter)?;
                if let Some(old_id) = field(chapter, "id") {
                    old_chapter.insert((source, slug, old_id), id.clone());
                }
                restore_chapter_progress(conn, user_id, &id, chapter, &now)?;
                chapter_count += 1;
            }
        }
        if let Some(state) = manga
            .get("manga_library")
            .or_else(|| manga.get("library"))
            .filter(|v| v.is_object())
        {
            db::upsert_library_state_for_user(conn, new_id, state, user_id)?;
        }
        if let Some(overrides) = manga.get("override").filter(|v| v.is_object()) {
            db::upsert_manga_override_for_user(conn, new_id, overrides, user_id)?;
        }
        if let Some(links) = manga.get("links").and_then(Value::as_array) {
            for link in links {
                check()?;
                let mut linked = link.clone();
                linked["in_library"] = json!(false);
                let (row, _) = db::add_or_upsert_manga(conn, &linked)?;
                let linked_id = field(&row, "id").ok_or(rusqlite::Error::QueryReturnedNoRows)?;
                if linked_id != new_id {
                    conn.execute(
                        "INSERT INTO manga_links (id,user_id,primary_id,linked_id,priority,created_at)
                         VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT DO NOTHING",
                        params![db::new_id(), user_id, new_id, linked_id, link["priority"].as_i64().unwrap_or(0), now],
                    )?;
                }
            }
        }
    }

    for state in input.library {
        check()?;
        let id = &old_manga[field(state, "manga_id").unwrap()];
        db::upsert_library_state_for_user(conn, id, state, user_id)?;
    }
    for category in input.categories {
        check()?;
        let name = field(category, "name").unwrap().trim();
        let kind = field(category, "kind").unwrap_or("manga");
        let result = db::add_category_for_user(conn, user_id, name, kind)?;
        let id = field(&result, "id").ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        if let Some(members) = category.get("manga_ids").and_then(Value::as_array) {
            for member in members {
                check()?;
                db::set_category_membership_for_user(
                    conn,
                    user_id,
                    id,
                    &old_manga[member.as_str().unwrap()],
                    true,
                )?;
            }
        }
    }
    for history in input.history {
        check()?;
        let mut row = history.clone();
        let object = row.as_object_mut().unwrap();
        if let Some(id) = field(history, "manga_id").and_then(|key| old_manga.get(key)) {
            object.insert("manga_id".to_string(), json!(id));
        } else {
            object.remove("manga_id");
        }
        if let Some(old) = field(history, "chapter_id") {
            let source = field(history, "source").unwrap_or("");
            let slug = field(history, "manga_slug").unwrap_or("");
            if let Some(id) = old_chapter.get(&(source, slug, old)) {
                object.insert("chapter_id".to_string(), json!(id));
            } else {
                object.remove("chapter_id");
                if !object.contains_key("source_chapter_key") {
                    object.insert("source_chapter_key".to_string(), json!(old));
                }
            }
        }
        let inserted = db::add_history_for_user(conn, user_id, &row)?;
        conn.execute(
            "UPDATE histories SET read_at = COALESCE(?1, read_at), last_read = COALESCE(?2, last_read)
             WHERE id = ?3",
            params![field(history, "read_at"), field(history, "last_read"), field(&inserted, "id")],
        )?;
    }
    Ok(json!({
        "mangas": input.mangas.len(),
        "chapters": chapter_count,
        "categories": input.categories.len(),
        "history": input.history.len(),
        "restoredManga": input.mangas.len(),
        "restoredProgress": chapter_count,
        "restoredHistory": input.history.len(),
    }))
}

fn restore_chapter_progress(
    conn: &Connection,
    user_id: Option<&str>,
    chapter_id: &str,
    chapter: &Value,
    now: &str,
) -> rusqlite::Result<()> {
    let read = chapter
        .get("is_read")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let bookmark = chapter
        .get("is_bookmark")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let page = chapter
        .get("last_page_read")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let position = chapter
        .get("last_position_sec")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let duration = chapter
        .get("duration_sec")
        .and_then(Value::as_i64)
        .filter(|duration| *duration > 0);
    if let Some(uid) = user_id {
        conn.execute(
            "INSERT INTO user_chapter_state
             (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(user_id, chapter_id) DO UPDATE SET
               is_read = MAX(user_chapter_state.is_read, excluded.is_read),
               is_bookmark = MAX(user_chapter_state.is_bookmark, excluded.is_bookmark),
               last_page_read = MAX(user_chapter_state.last_page_read, excluded.last_page_read),
               last_position_sec = MAX(user_chapter_state.last_position_sec, excluded.last_position_sec),
               updated_at = excluded.updated_at, edited_at = excluded.edited_at",
            params![db::new_id(), uid, chapter_id, read, bookmark, page, position, now],
        )?;
    } else {
        conn.execute(
            "UPDATE chapters SET is_read = MAX(is_read, ?1), is_bookmark = MAX(is_bookmark, ?2),
             last_page_read = MAX(last_page_read, ?3), last_position_sec = MAX(last_position_sec, ?4),
             duration_sec = COALESCE(?5, duration_sec), updated_at = ?6 WHERE id = ?7",
            params![read, bookmark, page, position, duration, now, chapter_id],
        )?;
    }
    Ok(())
}

pub fn get_restore_job(db_path: &Path, id: &str, owner: &str) -> rusqlite::Result<Option<Value>> {
    let conn = db::open_db(db_path)?;
    conn.query_row(
        "SELECT id, owner, state, result, created_at, updated_at
         FROM restore_jobs
         WHERE id = ?1 AND owner = ?2",
        params![id, owner],
        |r| {
            let result_raw: Option<String> = r.get(3)?;
            let result = result_raw
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "owner": r.get::<_, String>(1)?,
                "state": r.get::<_, String>(2)?,
                "error": result.as_ref().and_then(|value| value.get("error")),
                "result": result,
                "created_at": r.get::<_, String>(4)?,
                "updated_at": r.get::<_, String>(5)?,
            }))
        },
    )
    .optional()
}

pub fn cancel_restore_job(
    db_path: &Path,
    id: &str,
    owner: &str,
) -> rusqlite::Result<Option<Value>> {
    let Some(job) = get_restore_job(db_path, id, owner)? else {
        return Ok(None);
    };
    if !matches!(field(&job, "state"), Some("queued" | "running")) {
        return Ok(Some(job));
    }
    let cancellation = CANCELLATIONS.lock().unwrap().get(id).cloned();
    if let Some(cancellation) = cancellation {
        *cancellation.lock().unwrap() = true;
    }
    let conn = db::open_db(db_path)?;
    let now = db::now_iso();
    conn.execute(
        "UPDATE restore_jobs SET state = 'cancelled', updated_at = ?1
         WHERE id = ?2 AND owner = ?3 AND state IN ('queued', 'running')",
        params![&now, id, owner],
    )?;
    get_restore_job(db_path, id, owner)
}

#[cfg(test)]
mod transaction_tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture() -> (PathBuf, Connection) {
        let root = std::env::temp_dir().join(format!("pm-restore-fixture-{}", db::new_id()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("projektmanga.db");
        let conn = db::open_db(&path).unwrap();
        crate::migrations::ensure_schema(&conn).unwrap();
        db::add_or_upsert_manga(
            &conn,
            &json!({"source":"fixture","slug":"original","title":"Original"}),
        )
        .unwrap();
        (path, conn)
    }

    fn backup(owner: Option<&str>) -> Value {
        json!({
            "jobId": "642e2a42-12f7-45c6-8bb3-89c104ce65ab",
            "mode": "replace",
            "expectedUserId": owner,
            "version": 2,
            "manga": [{
                "id":"old-title", "source":"fixture", "slug":"imported", "title":"Imported",
                "chapters":[{
                    "id":"chapter", "source_chapter_key":"chapter-key", "url":"https://example.test/1",
                    "chapter_number":1, "is_read":true, "is_bookmark":true, "last_page_read":7
                }]
            }],
            "library":[{"manga_id":"old-title","is_bookmarked":true,"shelf_status":"READING","notification_read":true}],
            "categories":[{"name":"Saved","kind":"manga","manga_ids":["old-title"]}],
            "history":[]
        })
    }

    fn queue(conn: &Connection, id: &str, owner: &str, body: &Value) {
        conn.execute(
            "INSERT INTO restore_jobs (id, owner, request_id, attempts, state, payload, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, 'queued', ?4, ?5, ?5)",
            params![id, owner, NATIVE_JOB, body.to_string(), db::now_iso()],
        ).unwrap();
    }

    fn original_membership(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT in_library FROM mangas WHERE slug='original'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn failed_replace_rolls_back_and_remains_failed_after_restart() {
        let (path, conn) = fixture();
        conn.execute_batch(
            "CREATE TRIGGER fixture_failure BEFORE INSERT ON categories
             BEGIN SELECT RAISE(ABORT, 'fixture category failure'); END;",
        )
        .unwrap();
        let body = backup(None);
        queue(&conn, "fail", "anonymous", &body);
        let (events, _) = broadcast::channel(1);
        run_restore_job(
            &path,
            "fail",
            "anonymous",
            &body,
            &Mutex::new(false),
            &events,
        );
        drop(conn);
        let reopened = db::open_db(&path).unwrap();
        recover_interrupted_restore_jobs(&reopened).unwrap();
        let job = get_restore_job(&path, "fail", "anonymous")
            .unwrap()
            .unwrap();
        assert_eq!(job["state"], "failed");
        assert!(job["error"]
            .as_str()
            .unwrap()
            .contains("fixture category failure"));
        assert_eq!(original_membership(&reopened), 1);
        let imported: i64 = reopened
            .query_row(
                "SELECT count(*) FROM mangas WHERE slug='imported'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(imported, 0);
        drop(reopened);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn cancelled_restore_leaves_existing_library_intact() {
        let (path, conn) = fixture();
        let body = backup(None);
        queue(&conn, "cancel", "anonymous", &body);
        assert!(cancel_restore_job(&path, "cancel", "different-account")
            .unwrap()
            .is_none());
        assert_eq!(
            cancel_restore_job(&path, "cancel", "anonymous")
                .unwrap()
                .unwrap()["state"],
            "cancelled"
        );
        let (events, _) = broadcast::channel(1);
        run_restore_job(
            &path,
            "cancel",
            "anonymous",
            &body,
            &Mutex::new(false),
            &events,
        );
        assert_eq!(original_membership(&conn), 1);

        // Exercise cancellation after the transaction has begun mutating the destination.
        let mut conn = conn;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let input = restore_input(&body, None).unwrap();
        let calls = std::cell::Cell::new(0);
        assert!(execute_restore(&tx, None, &input, || {
            calls.set(calls.get() + 1);
            calls.get() <= 2
        })
        .is_err());
        assert_eq!(original_membership(&tx), 0);
        tx.rollback().unwrap();
        assert_eq!(original_membership(&conn), 1);
        drop(conn);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn canonical_replace_is_account_scoped_and_durable() {
        let (path, conn) = fixture();
        conn.execute("INSERT INTO users (id,email,password_hash) VALUES ('owner','fixture@example.test','unused')", []).unwrap();
        let body = backup(Some("owner"));
        assert!(restore_input(&body, None).is_err());
        queue(&conn, "success", "owner", &body);
        queue(&conn, "interrupted", "anonymous", &backup(None));
        let (events, _) = broadcast::channel(1);
        run_restore_job(
            &path,
            "success",
            "owner",
            &body,
            &Mutex::new(false),
            &events,
        );
        drop(conn);
        let conn = db::open_db(&path).unwrap();
        recover_interrupted_restore_jobs(&conn).unwrap();
        let job = get_restore_job(&path, "success", "owner").unwrap().unwrap();
        assert_eq!(job["state"], "succeeded");
        assert_eq!(job["result"]["restoredManga"], 1);
        assert_eq!(
            get_restore_job(&path, "interrupted", "anonymous")
                .unwrap()
                .unwrap()["state"],
            "failed"
        );
        assert_eq!(original_membership(&conn), 1);
        let state: (i64, i64, i64) = conn.query_row(
            "SELECT m.in_library,s.last_page_read,s.is_bookmark
             FROM mangas m JOIN chapters c ON c.manga_id=m.id
             JOIN user_chapter_state s ON s.chapter_id=c.id WHERE m.slug='imported' AND s.user_id='owner'",
            [],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        ).unwrap();
        assert_eq!(state, (0, 7, 1));
        drop(conn);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
