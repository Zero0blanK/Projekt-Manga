//! Lightweight background schedulers: automatic rotating backups & orphan download discovery.

use crate::{backup, db};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Spawns a low-overhead Tokio background task that checks every 30 minutes whether an automatic
/// backup is due, writes one if overdue, and prunes older snapshots beyond `keep_count`.
pub fn spawn_backup_scheduler(db_path: PathBuf, data_dir: PathBuf) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30 * 60));
        // Skip immediate startup tick so launch latency stays zero.
        interval.tick().await;
        loop {
            interval.tick().await;
            let db_p = db_path.clone();
            let dir_p = data_dir.clone();
            let _ = tokio::task::spawn_blocking(move || run_backup_tick(&db_p, &dir_p)).await;
        }
    });
}

pub fn run_backup_tick(db_path: &Path, data_dir: &Path) {
    let cfg = backup::load_backup_config(data_dir);
    if !cfg.enabled || cfg.interval_hours == 0 || !db_path.exists() {
        return;
    }

    // Collect owners: always "anonymous", plus any registered accounts.
    let mut owners: Vec<Option<String>> = vec![None];
    if let Ok(conn) = db::open_db(db_path) {
        if let Ok(mut stmt) = conn.prepare("SELECT id FROM users") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for uid in rows.flatten() {
                    owners.push(Some(uid));
                }
            }
        }
    }

    for user_id in owners {
        let owner = backup::owner_key(user_id.as_deref());
        let owner_dir = backup::owner_dir(data_dir, &owner);
        let newest_age_secs = std::fs::read_dir(&owner_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.ends_with(".json") && n != "config.json")
            })
            .filter_map(|e| e.metadata().ok()?.modified().ok())
            .filter_map(|t| SystemTime::now().duration_since(t).ok().map(|d| d.as_secs()))
            .min();

        let due = match newest_age_secs {
            Some(age) => age >= cfg.interval_hours.saturating_mul(3600),
            None => true,
        };

        if due {
            let has_data = db::open_db(db_path)
                .ok()
                .map(|conn| {
                    let (m_count, h_count): (i64, i64) = if let Some(uid) = user_id.as_deref() {
                        let m = conn
                            .query_row(
                                "SELECT COUNT(*) FROM user_library WHERE user_id = ?1 AND deleted_at IS NULL",
                                rusqlite::params![uid],
                                |r| r.get(0),
                            )
                            .unwrap_or(0);
                        let h = conn
                            .query_row(
                                "SELECT COUNT(*) FROM histories WHERE user_id = ?1",
                                rusqlite::params![uid],
                                |r| r.get(0),
                            )
                            .unwrap_or(0);
                        (m, h)
                    } else {
                        let m = conn
                            .query_row("SELECT COUNT(*) FROM mangas WHERE in_library = 1", [], |r| r.get(0))
                            .unwrap_or(0);
                        let h = conn
                            .query_row("SELECT COUNT(*) FROM histories WHERE user_id IS NULL", [], |r| r.get(0))
                            .unwrap_or(0);
                        (m, h)
                    };
                    m_count > 0 || h_count > 0
                })
                .unwrap_or(false);
            if has_data {
                let _ = backup::create_backup_now_for_owner(db_path, data_dir, user_id.as_deref());
            }
        }
        prune_old_backups(&owner_dir, cfg.keep_count.max(1));
    }
}

pub fn prune_old_backups(backups_dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(backups_dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            if name.ends_with(".json") && name != "config.json" {
                Some((name, e.path()))
            } else {
                None
            }
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

const ORPHAN_GRACE_PERIOD: Duration = Duration::from_secs(24 * 60 * 60);

struct OrphanDownload {
    path: PathBuf,
    id: String,
    title: String,
    chapter: String,
    page_count: usize,
    size: u64,
    modified: SystemTime,
}

fn download_references(conn: &Connection, root: &Path) -> rusqlite::Result<Vec<PathBuf>> {
    let mut stmt =
        conn.prepare("SELECT manga_id, chapter_id, file_path, downloaded_path FROM downloads")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut paths = Vec::new();
    for row in rows {
        let (manga, chapter, file, completed) = row?;
        paths.push(root.join(manga).join(chapter));
        paths.extend(
            [file, completed]
                .into_iter()
                .flatten()
                .filter(|value| !value.is_empty())
                .map(|value| {
                    let p = PathBuf::from(value);
                    if p.is_absolute() { p } else { root.join(p) }
                }),
        );
    }
    Ok(paths
        .into_iter()
        .map(|path| path.canonicalize().unwrap_or(path))
        .collect())
}

fn canonical_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
        && path.canonicalize().is_ok_and(|actual| actual == path)
}

fn scan_orphan_downloads(root: &Path, references: &[PathBuf]) -> Vec<OrphanDownload> {
    let mut orphans = Vec::new();
    let now = SystemTime::now();
    for title in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let title_path = title.path();
        if !canonical_dir(&title_path) {
            continue;
        }
        for chapter in std::fs::read_dir(&title_path)
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = chapter.path();
            if !canonical_dir(&path)
                || references
                    .iter()
                    .any(|known| path.starts_with(known) || known.starts_with(&path))
            {
                continue;
            }
            let label = chapter.file_name().to_string_lossy().into_owned();
            if !path.join(".projektmanga-chapter.json").is_file() && !label.starts_with("Chapter_")
            {
                continue;
            }
            let Ok(modified) = chapter.metadata().and_then(|meta| meta.modified()) else {
                continue;
            };
            if !now
                .duration_since(modified)
                .is_ok_and(|age| age >= ORPHAN_GRACE_PERIOD)
            {
                continue;
            }
            let mut page_count = 0;
            let mut size = 0u64;
            for entry in std::fs::read_dir(&path).into_iter().flatten().flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if name.starts_with("page_") {
                    page_count += 1;
                }
                size = size.saturating_add(entry.metadata().map_or(0, |meta| meta.len()));
            }
            let mut hash = Sha256::new();
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update(format!("{modified:?}"));
            orphans.push(OrphanDownload {
                id: crate::crypto::hex_lower(&hash.finalize()),
                path,
                title: title.file_name().to_string_lossy().into_owned(),
                chapter: label,
                page_count,
                size,
                modified,
            });
        }
    }
    orphans.sort_by_key(|orphan| orphan.modified);
    orphans
}

/// Lists only chapter folders matching the downloader layout.
pub fn find_orphan_downloads(
    db_path: &Path,
    downloads_root: &Path,
) -> rusqlite::Result<Vec<Value>> {
    let Ok(root) = downloads_root.canonicalize() else {
        return Ok(Vec::new());
    };
    let conn = db::open_db(db_path)?;
    let known = download_references(&conn, &root)?;
    Ok(scan_orphan_downloads(&root, &known)
        .into_iter()
        .map(|orphan| {
            json!({
                "id": orphan.id,
                "title": orphan.title,
                "chapterFolder": orphan.chapter,
                "pageCount": orphan.page_count,
                "sizeBytes": orphan.size,
                "modifiedAt": chrono::DateTime::<chrono::Utc>::from(orphan.modified).to_rfc3339(),
            })
        })
        .collect())
}

pub(crate) fn cleanup_orphan_downloads(
    db_path: &Path,
    downloads_root: &Path,
    ids: &[String],
) -> rusqlite::Result<(usize, u64)> {
    if ids.is_empty() {
        return Ok((0, 0));
    }
    let Ok(root) = downloads_root.canonicalize() else {
        return Ok((0, 0));
    };
    let mut conn = db::open_db(db_path)?;
    // Enqueue registers the chapter before writing its files. Keep the SQLite writer
    // lock across the ownership check and deletion so it cannot claim a stale selection.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let known = download_references(&tx, &root)?;
    let requested: HashSet<_> = ids.iter().map(String::as_str).collect();
    let mut removed = 0;
    let mut freed = 0u64;
    for candidate in scan_orphan_downloads(&root, &known) {
        if requested.contains(candidate.id.as_str())
            && canonical_dir(&candidate.path)
            && std::fs::remove_dir_all(&candidate.path).is_ok()
        {
            removed += 1;
            freed = freed.saturating_add(candidate.size);
        }
    }
    tx.commit()?;
    Ok((removed, freed))
}

#[cfg(test)]
mod orphan_tests {
    use super::*;

    #[test]
    fn cleanup_preserves_owned_and_newly_claimed_chapters() {
        let dir = std::env::temp_dir().join(format!("pm-orphan-test-{}", db::new_id()));
        let root = dir.join("downloads").join("Fixture Title");
        let (valid, orphan, claimed) = (
            root.join("valid"),
            root.join("orphan"),
            root.join("claimed"),
        );
        for chapter in [&valid, &orphan, &claimed] {
            std::fs::create_dir_all(chapter).unwrap();
            std::fs::write(chapter.join(".projektmanga-chapter.json"), "{}").unwrap();
            std::fs::write(chapter.join("page_001.jpg"), "fixture").unwrap();
            // The scanner uses the directory mtime. A file handle to a directory is opened
            // with backup semantics on Windows.
            let mut options = std::fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                // FILE_FLAG_BACKUP_SEMANTICS; FILE_WRITE_ATTRIBUTES.
                options.custom_flags(0x0200_0000).access_mode(0x100);
            }
            options
                .open(chapter)
                .unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(
                    SystemTime::now() - ORPHAN_GRACE_PERIOD - Duration::from_secs(60),
                ))
                .unwrap();
        }
        let db_path = dir.join("projektmanga.db");
        let conn = db::open_db(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE downloads (manga_id TEXT, chapter_id TEXT, file_path TEXT, downloaded_path TEXT)",
        ).unwrap();
        let register = |name: &str, path: &Path| {
            conn.execute(
                "INSERT INTO downloads VALUES ('fixture', ?1, ?2, NULL)",
                rusqlite::params![name, path.to_string_lossy()],
            )
            .unwrap();
        };
        register("valid", &valid);
        let scan = find_orphan_downloads(&db_path, &dir.join("downloads")).unwrap();
        assert_eq!(scan.len(), 2);
        let ids = scan
            .iter()
            .map(|row| row["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        register("claimed", &claimed);
        let (removed, freed) =
            cleanup_orphan_downloads(&db_path, &dir.join("downloads"), &ids).unwrap();
        assert_eq!(removed, 1);
        assert_eq!(freed, 9);
        assert!(valid.is_dir());
        assert!(claimed.is_dir());
        assert!(!orphan.exists());
        drop(conn);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
