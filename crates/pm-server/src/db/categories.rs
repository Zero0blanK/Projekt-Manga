use super::{canonical_category_key, new_id, now_iso, sql_timestamp};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
pub fn list_categories(conn: &Connection, kind: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    list_categories_for_user(conn, None, kind)
}

pub fn list_categories_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    kind: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "key": r.get::<_, String>(2)?,
            "kind": r.get::<_, String>(3)?,
            "created_at": sql_timestamp(r, 4),
            "updated_at": sql_timestamp(r, 5),
        }))
    };
    if let Some(uid) = user_id {
        return if let Some(k) = kind {
            let mut stmt = conn.prepare(
                "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id = ?1 AND kind = ?2 ORDER BY name ASC",
            )?;
            let rows = stmt.query_map(params![uid, k], map_row)?.filter_map(Result::ok).collect();
            Ok(rows)
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id = ?1 ORDER BY name ASC",
            )?;
            let rows = stmt.query_map(params![uid], map_row)?.filter_map(Result::ok).collect();
            Ok(rows)
        };
    }
    let sql = if kind.is_some() {
        "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id IS NULL AND kind = ?1 ORDER BY name ASC"
    } else {
        "SELECT id, name, key, kind, created_at, updated_at FROM categories WHERE user_id IS NULL ORDER BY name ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows: Vec<Value> = if let Some(k) = kind {
        stmt.query_map(params![k], map_row)?.filter_map(Result::ok).collect()
    } else {
        stmt.query_map([], map_row)?.filter_map(Result::ok).collect()
    };
    Ok(rows)
}

pub fn list_category_state(conn: &Connection, kind: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    list_category_state_for_user(conn, None, kind)
}

pub fn list_category_state_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    kind: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let cats = list_categories_for_user(conn, user_id, kind)?;
    let mut members: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT category_id, manga_id FROM user_manga_category WHERE user_id = ?1 AND deleted_at IS NULL",
        )?;
        for pair in stmt
            .query_map(params![uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            members.entry(pair.0).or_default().push(pair.1);
        }
    } else {
        let mut stmt = conn.prepare("SELECT category_id, manga_id FROM manga_categories")?;
        for pair in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            members.entry(pair.0).or_default().push(pair.1);
        }
    }
    Ok(cats
        .into_iter()
        .map(|mut c| {
            let cid = c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let ids = members.remove(&cid).unwrap_or_default();
            if let Some(obj) = c.as_object_mut() {
                obj.insert("manga_ids".to_string(), json!(ids));
            }
            c
        })
        .collect())
}

pub fn add_category(conn: &Connection, name: &str, kind: &str) -> rusqlite::Result<Value> {
    add_category_for_user(conn, None, name, kind)
}

pub fn add_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    name: &str,
    kind: &str,
) -> rusqlite::Result<Value> {
    let trimmed = name.trim();
    let key = canonical_category_key(trimmed);
    let now = now_iso();
    let existing_id: Option<String> = if let Some(uid) = user_id {
        conn.query_row(
            "SELECT id FROM categories WHERE user_id = ?1 AND kind = ?2 AND key = ?3",
            params![uid, kind, &key],
            |r| r.get(0),
        )
        .optional()?
    } else {
        conn.query_row(
            "SELECT id FROM categories WHERE user_id IS NULL AND kind = ?1 AND key = ?2",
            params![kind, &key],
            |r| r.get(0),
        )
        .optional()?
    };
    if let Some(existing_id) = existing_id {
        return Ok(json!({
            "id": existing_id,
            "name": trimmed,
            "key": key,
            "kind": kind,
            "created_at": now,
            "updated_at": now,
        }));
    }
    let id = new_id();
    conn.execute(
        "INSERT INTO categories (id, user_id, kind, name, key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![&id, user_id, kind, trimmed, &key, &now],
    )?;
    Ok(json!({
        "id": id,
        "name": trimmed,
        "key": key,
        "kind": kind,
        "created_at": now,
        "updated_at": now,
    }))
}

pub fn update_category(conn: &Connection, id: &str, name: &str) -> rusqlite::Result<Option<Value>> {
    update_category_for_user(conn, None, id, name)
}

pub fn update_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    id: &str,
    name: &str,
) -> rusqlite::Result<Option<Value>> {
    let trimmed = name.trim();
    let key = canonical_category_key(trimmed);
    let now = now_iso();
    let n = conn.execute(
        "UPDATE categories SET name = ?1, key = ?2, updated_at = ?3 WHERE id = ?4 AND user_id IS ?5",
        params![trimmed, &key, &now, id, user_id],
    )?;
    if n == 0 {
        return Ok(None);
    }
    let kind: String = conn
        .query_row("SELECT kind FROM categories WHERE id = ?1", params![id], |r| r.get(0))
        .unwrap_or_else(|_| "manga".to_string());
    Ok(Some(json!({
        "id": id,
        "name": trimmed,
        "key": key,
        "kind": kind,
        "updated_at": now,
    })))
}

pub fn delete_category(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    delete_category_for_user(conn, None, id)
}

pub fn delete_category_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    id: &str,
) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM categories WHERE id = ?1 AND user_id IS ?2",
        params![id, user_id],
    )
}

pub fn set_category_membership(
    conn: &Connection,
    category_id: &str,
    manga_id: &str,
    member: bool,
) -> rusqlite::Result<()> {
    set_category_membership_for_user(conn, None, category_id, manga_id, member)
}

pub fn set_category_membership_for_user(
    conn: &Connection,
    user_id: Option<&str>,
    category_id: &str,
    manga_id: &str,
    member: bool,
) -> rusqlite::Result<()> {
    let owned: bool = conn
        .query_row(
            "SELECT 1 FROM categories WHERE id = ?1 AND user_id IS ?2",
            params![category_id, user_id],
            |_| Ok(true),
        )
        .optional()?
        .unwrap_or(false);
    if !owned {
        return Ok(());
    }
    if let Some(uid) = user_id {
        let now = now_iso();
        let deleted_at = if member { None } else { Some(now.as_str()) };
        conn.execute(
            "INSERT INTO user_manga_category (id, user_id, manga_id, category_id, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_id, manga_id, category_id) DO UPDATE SET
               updated_at = excluded.updated_at,
               deleted_at = excluded.deleted_at",
            params![new_id(), uid, manga_id, category_id, &now, deleted_at],
        )?;
        return Ok(());
    }
    if member {
        conn.execute(
            "INSERT OR IGNORE INTO manga_categories (manga_id, category_id) VALUES (?1, ?2)",
            params![manga_id, category_id],
        )?;
    } else {
        conn.execute(
            "DELETE FROM manga_categories WHERE manga_id = ?1 AND category_id = ?2",
            params![manga_id, category_id],
        )?;
    }
    Ok(())
}

