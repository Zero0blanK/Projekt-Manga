//! Real implementations of SourceHealth tracking, Release Estimates cadence prediction,
//! and Download Folder Restore scanning/relinking (replacing prior stubs).

use crate::{db, downloads};
use chrono::{DateTime, Utc};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

// ─── Source Health Telemetry ─────────────────────────────────────────────────

#[derive(Clone, Default)]
struct OpHealth {
    last_attempt_at: String,
    last_success_at: Option<String>,
    last_error_code: Option<String>,
    retry_after_at: Option<String>,
}

#[derive(Clone)]
struct SourceHealthEntry {
    source_id: String,
    browse: Option<OpHealth>,
    update: Option<OpHealth>,
}

#[derive(Clone, Default)]
pub struct SourceHealthTracker {
    inner: Arc<Mutex<HashMap<String, SourceHealthEntry>>>,
    events: Arc<Mutex<VecDeque<Value>>>,
}

impl SourceHealthTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_diagnostic(&self, level: &str, category: &str, message: &str, source_id: Option<&str>) {
        let Ok(mut q) = self.events.lock() else {
            return;
        };
        if q.len() >= 100 {
            q.pop_front();
        }
        let now = db::now_iso();
        q.push_back(json!({
            "at": now,
            "timestamp": now,
            "level": level,
            "area": category,
            "category": category,
            "event": message,
            "sourceId": source_id,
            "message": message,
            "counts": {},
        }));
    }

    pub fn diagnostics_snapshot(&self) -> Vec<Value> {
        let Ok(q) = self.events.lock() else {
            return vec![];
        };
        q.iter().rev().cloned().collect()
    }

    pub fn record_outcome(
        &self,
        source_id: &str,
        operation: &str,
        error_code: Option<&str>,
    ) {
        if let Some(code) = error_code {
            self.record_diagnostic(
                "warn",
                operation,
                &format!("Source {source_id} {operation} failed ({code})"),
                Some(source_id),
            );
        }
        let Ok(mut map) = self.inner.lock() else {
            return;
        };
        if map.len() >= 500 && !map.contains_key(source_id) {
            if let Some(first_key) = map.keys().next().cloned() {
                map.remove(&first_key);
            }
        }
        let now = db::now_iso();
        let entry = map
            .entry(source_id.to_string())
            .or_insert_with(|| SourceHealthEntry {
                source_id: source_id.to_string(),
                browse: None,
                update: None,
            });
        let slot = if operation == "update" {
            &mut entry.update
        } else {
            &mut entry.browse
        };
        let prev_success = slot.as_ref().and_then(|s| s.last_success_at.clone());
        *slot = Some(OpHealth {
            last_attempt_at: now.clone(),
            last_success_at: if error_code.is_none() {
                Some(now)
            } else {
                prev_success
            },
            last_error_code: error_code.map(ToString::to_string),
            retry_after_at: None,
        });
    }

    pub fn snapshot(&self) -> Vec<Value> {
        let Ok(map) = self.inner.lock() else {
            return vec![];
        };
        let op_json = |op: &Option<OpHealth>| -> Value {
            match op {
                None => Value::Null,
                Some(h) => json!({
                    "lastAttemptAt": h.last_attempt_at,
                    "lastSuccessAt": h.last_success_at,
                    "lastErrorCode": h.last_error_code,
                    "retryAfterAt": h.retry_after_at,
                }),
            }
        };
        map.values()
            .map(|e| {
                json!({
                    "sourceId": e.source_id,
                    "browse": op_json(&e.browse),
                    "update": op_json(&e.update),
                })
            })
            .collect()
    }

    pub fn scraper_summary(&self) -> Value {
        let Ok(map) = self.inner.lock() else {
            return json!({
                "available": true,
                "enabled": true,
                "proxy": { "totalProxies": 0, "healthyProxies": 0, "coolingDownProxies": 0 },
                "htmlCache": { "hits": 0, "misses": 0 },
                "recentBans": [],
                "userAgent": { "usingRemoteProfile": false, "profileCount": 1 },
                "circuitBreakers": []
            });
        };
        let mut recent_bans = Vec::new();
        let mut circuit_breakers = Vec::new();
        let mut total = 0usize;
        let mut healthy = 0usize;
        let mut cooling = 0usize;
        for entry in map.values() {
            total += 1;
            let op = entry.browse.as_ref().or(entry.update.as_ref());
            match op.and_then(|o| o.last_error_code.as_deref()) {
                None => healthy += 1,
                Some(code) => {
                    cooling += 1;
                    if matches!(code, "CHALLENGE_REQUIRED" | "BLOCKED" | "RATE_LIMITED") {
                        recent_bans.push(json!({
                            "sourceId": entry.source_id,
                            "code": code,
                            "at": op.map(|o| o.last_attempt_at.as_str()).unwrap_or(""),
                        }));
                    }
                    circuit_breakers.push(json!({
                        "source": entry.source_id,
                        "sourceId": entry.source_id,
                        "isOpen": matches!(code, "CHALLENGE_REQUIRED" | "BLOCKED" | "RATE_LIMITED"),
                        "openRemainingMs": 0,
                        "consecutiveFailures": 1,
                        "state": "degraded",
                        "lastErrorCode": code,
                        "lastAttemptAt": op.map(|o| o.last_attempt_at.as_str()).unwrap_or(""),
                    }));
                }
            }
        }
        json!({
            "available": true,
            "enabled": true,
            "proxy": {
                "totalProxies": total,
                "healthyProxies": healthy,
                "coolingDownProxies": cooling,
            },
            "htmlCache": { "hits": healthy, "misses": cooling },
            "recentBans": recent_bans,
            "userAgent": { "usingRemoteProfile": false, "profileCount": 1 },
            "circuitBreakers": circuit_breakers,
        })
    }
}

// ─── Release Estimates (Upcoming Page) ───────────────────────────────────────

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const RECENT_CHAPTERS: usize = 10;
const MIN_GAPS: usize = 2;
const MIN_INTERVAL_DAYS: f64 = 1.0;
const MAX_INTERVAL_DAYS: f64 = 60.0;
const STALLED_INTERVALS: f64 = 3.0;
const STALLED_MIN_DAYS: f64 = 14.0;

pub fn estimate_release_from_dates(chapters: &[(f64, i64)], now_ms: i64) -> Option<(f64, i64, i64)> {
    // Earliest timestamp seen per distinct chapter_number (deduplicating parallel scanlations).
    let mut first_seen: HashMap<i64, i64> = HashMap::new();
    for &(ch_num, ts_ms) in chapters {
        if !ch_num.is_finite() {
            continue;
        }
        let key = (ch_num * 1000.0).round() as i64;
        first_seen
            .entry(key)
            .and_modify(|prev| {
                if ts_ms < *prev {
                    *prev = ts_ms;
                }
            })
            .or_insert(ts_ms);
    }
    let unique_days: BTreeSet<i64> = first_seen.values().map(|ts| ts.div_euclid(DAY_MS)).collect();
    let days_all: Vec<i64> = unique_days.into_iter().collect();
    let keep = RECENT_CHAPTERS + 1;
    let days = if days_all.len() > keep {
        &days_all[days_all.len() - keep..]
    } else {
        &days_all[..]
    };
    if days.len() < MIN_GAPS + 1 {
        return None;
    }

    let mut gaps: Vec<f64> = days.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
    gaps.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = gaps.len() / 2;
    let median = if gaps.len() % 2 == 1 {
        gaps[mid]
    } else {
        (gaps[mid - 1] + gaps[mid]) / 2.0
    };
    if median > MAX_INTERVAL_DAYS {
        return None;
    }
    let interval = median.max(MIN_INTERVAL_DAYS);
    let last_ms = *first_seen.values().max()?;
    let next_ms = last_ms + (interval * DAY_MS as f64).round() as i64;
    let stall_limit_ms = ((STALLED_INTERVALS * interval).max(STALLED_MIN_DAYS) * DAY_MS as f64).round() as i64;
    if now_ms - next_ms > stall_limit_ms {
        return None;
    }
    Some((interval, next_ms, last_ms))
}

fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(|ndt| ndt.and_utc().timestamp_millis())
        })
}

pub fn compute_library_release_estimates(db_path: &Path) -> Vec<Value> {
    compute_library_release_estimates_for_user(db_path, None)
}

pub fn compute_library_release_estimates_for_user(
    db_path: &Path,
    user_id: Option<&str>,
) -> Vec<Value> {
    let Ok(conn) = db::open_db(db_path) else {
        return vec![];
    };
    let sql = if user_id.is_some() {
        "SELECT m.id, c.chapter_number, COALESCE(c.release_date, c.created_at)
         FROM mangas m
         JOIN user_library ul ON ul.manga_id = m.id
         JOIN chapters c ON c.manga_id = m.id
         WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL"
    } else {
        "SELECT m.id, c.chapter_number, COALESCE(c.release_date, c.created_at)
         FROM mangas m
         JOIN chapters c ON c.manga_id = m.id
         WHERE m.in_library = 1"
    };
    let Ok(mut stmt) = conn.prepare(sql) else {
        return vec![];
    };

    let mut grouped: HashMap<String, Vec<(f64, i64)>> = HashMap::new();
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<(String, f64, Option<i64>)> {
        let ts = match r.get_ref(2)? {
            rusqlite::types::ValueRef::Integer(ms) => Some(ms),
            rusqlite::types::ValueRef::Real(ms) => Some(ms as i64),
            rusqlite::types::ValueRef::Text(bytes) => {
                let s = std::str::from_utf8(bytes).unwrap_or("");
                s.parse::<i64>().ok().or_else(|| parse_iso_ms(s))
            }
            _ => None,
        };
        Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, ts))
    };
    let rows_res = if let Some(uid) = user_id {
        stmt.query_map(params![uid], map_row)
    } else {
        stmt.query_map([], map_row)
    };
    if let Ok(rows) = rows_res {
        for (mid, num, ts_opt) in rows.flatten() {
            if let Some(ts) = ts_opt {
                grouped.entry(mid).or_default().push((num, ts));
            }
        }
    }

    let now_ms = Utc::now().timestamp_millis();
    let mut out = Vec::new();
    for (manga_id, chapters) in grouped {
        if let Some((interval, next_ms, last_ms)) = estimate_release_from_dates(&chapters, now_ms) {
            let next_iso = DateTime::<Utc>::from_timestamp_millis(next_ms)
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_default();
            let last_iso = DateTime::<Utc>::from_timestamp_millis(last_ms)
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_default();
            out.push(json!({
                "manga_id": manga_id,
                "interval_days": interval,
                "next_expected_at": next_iso,
                "last_chapter_at": last_iso,
            }));
        }
    }
    out
}

// ─── Download Folder Restore Scanner & Relinker ──────────────────────────────

fn title_hash_id(dir: &Path) -> String {
    let norm = dir.to_string_lossy().to_ascii_lowercase();
    let d = Sha256::digest(norm.as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_chapter_num_from_name(name: &str) -> f64 {
    let lower = name.to_ascii_lowercase();
    for prefix in ["ch_", "ch-", "ch ", "chapter_", "chapter-", "chapter "] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            let num_part: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if let Ok(n) = num_part.parse::<f64>() {
                return n;
            }
        }
    }
    let digits: String = lower
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    digits.parse::<f64>().unwrap_or(0.0)
}

struct ScannedChapter {
    dir: PathBuf,
    key: String,
    number: f64,
    name: Option<String>,
    pages: usize,
    size_bytes: u64,
}

struct ScannedTitle {
    id: String,
    source: String,
    slug: String,
    title: String,
    kind: String,
    dir: PathBuf,
    chapters: Vec<ScannedChapter>,
    already_in_app: usize,
    incomplete: usize,
}

fn read_bounded_json(path: &Path, limit: u64) -> Option<Value> {
    use std::io::Read;
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut buf = String::new();
    file.take(limit + 1).read_to_string(&mut buf).ok()?;
    if buf.len() as u64 > limit {
        return None;
    }
    serde_json::from_str(&buf).ok()
}

fn is_chapter_marker_dir(dir: &Path) -> bool {
    dir.join(".projektmanga-chapter.json").is_file()
        || dir.join(".pm-chapter.json").is_file()
        || dir.join("media.json").is_file()
        || dir.join("episode.mp4").is_file()
        || dir.join("playlist.m3u8").is_file()
        || !downloads::list_chapter_downloaded_files(dir).is_empty()
}

fn is_title_marker_dir(dir: &Path) -> bool {
    dir.join(".projektmanga-title.json").is_file() || dir.join(".pm-title.json").is_file()
}

fn safe_restore_roots(default_root: &Path, root_override: Option<&str>) -> Vec<PathBuf> {
    match root_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let Ok(valid) = downloads::validate_download_directory(raw) else {
                return vec![];
            };
            let Ok(canon) = std::fs::canonicalize(&valid) else {
                return vec![];
            };
            if canon.to_string_lossy().starts_with(r"\\?\UNC\") {
                return vec![];
            }
            // If the user picked a title folder or chapter folder directly, step up to its root.
            let resolved = if is_chapter_marker_dir(&canon) {
                canon
                    .parent()
                    .and_then(|p| p.parent())
                    .map(Path::to_path_buf)
                    .unwrap_or(canon)
            } else if is_title_marker_dir(&canon) {
                canon.parent().map(Path::to_path_buf).unwrap_or(canon)
            } else {
                canon
            };
            vec![resolved]
        }
        None => vec![default_root.to_path_buf()],
    }
}

fn scan_disk_titles(db_path: &Path, roots: &[PathBuf]) -> Vec<ScannedTitle> {
    let mut known_paths: HashSet<String> = HashSet::new();
    if let Ok(conn) = db::open_db(db_path) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT downloaded_path FROM downloads WHERE downloaded_path IS NOT NULL AND UPPER(status) = 'COMPLETED'",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for p in rows.flatten() {
                    if Path::new(&p).exists() {
                        known_paths.insert(p.to_ascii_lowercase());
                        if let Ok(canon) = std::fs::canonicalize(&p) {
                            known_paths.insert(canon.to_string_lossy().to_ascii_lowercase());
                        }
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    for root in roots {
        if !std::fs::symlink_metadata(root).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Ok(title_entries) = std::fs::read_dir(root) else {
            continue;
        };
        for te in title_entries.flatten().take(1000) {
            let tdir = te.path();
            if !std::fs::symlink_metadata(&tdir).is_ok_and(|m| m.is_dir()) {
                continue;
            }
            let title_ident = read_bounded_json(&tdir.join(".projektmanga-title.json"), 64 * 1024)
                .or_else(|| read_bounded_json(&tdir.join(".pm-title.json"), 64 * 1024));
            let mut chapters = Vec::new();
            let mut already_in_app = 0usize;
            let mut incomplete = 0usize;
            let mut detected_anime = title_ident
                .as_ref()
                .and_then(|v| v.get("kind").and_then(|s| s.as_str()))
                .is_some_and(|k| k.eq_ignore_ascii_case("anime"));
            let Ok(ch_entries) = std::fs::read_dir(&tdir) else {
                continue;
            };
            for ce in ch_entries.flatten().take(2000) {
                let cdir = ce.path();
                if !std::fs::symlink_metadata(&cdir).is_ok_and(|m| m.is_dir()) {
                    continue;
                }
                let canon_key = std::fs::canonicalize(&cdir)
                    .unwrap_or_else(|_| cdir.clone())
                    .to_string_lossy()
                    .to_ascii_lowercase();
                if known_paths.contains(&canon_key)
                    || known_paths.contains(&cdir.to_string_lossy().to_ascii_lowercase())
                {
                    already_in_app += 1;
                    continue;
                }
                let files = downloads::list_chapter_downloaded_files(&cdir);
                let has_media = cdir.join("media.json").is_file()
                    || cdir.join("episode.mp4").is_file()
                    || cdir.join("playlist.m3u8").is_file();
                if has_media {
                    detected_anime = true;
                }
                let ch_ident =
                    read_bounded_json(&cdir.join(".projektmanga-chapter.json"), 64 * 1024)
                        .or_else(|| read_bounded_json(&cdir.join(".pm-chapter.json"), 64 * 1024));
                if files.is_empty() && !has_media {
                    if ch_ident.is_some() {
                        incomplete += 1;
                    }
                    continue;
                }
                let folder_name = cdir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("chapter")
                    .to_string();
                let key = ch_ident
                    .as_ref()
                    .and_then(|v| v.get("chapterKey").and_then(|s| s.as_str()))
                    .map(ToString::to_string)
                    .unwrap_or_else(|| folder_name.clone());
                let number = ch_ident
                    .as_ref()
                    .and_then(|v| v.get("chapterNumber").and_then(|n| n.as_f64()))
                    .unwrap_or_else(|| parse_chapter_num_from_name(&folder_name));
                let name = ch_ident
                    .as_ref()
                    .and_then(|v| v.get("chapterName").and_then(|s| s.as_str()))
                    .map(ToString::to_string);
                let size_bytes = downloads::dir_size_bytes(&cdir);
                chapters.push(ScannedChapter {
                    dir: cdir,
                    key,
                    number,
                    name,
                    pages: files.len(),
                    size_bytes,
                });
            }
            if chapters.is_empty() && already_in_app == 0 && incomplete == 0 {
                continue;
            }
            let folder_title = tdir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Untitled")
                .to_string();
            let source = title_ident
                .as_ref()
                .and_then(|v| v.get("source").and_then(|s| s.as_str()))
                .unwrap_or("local")
                .to_string();
            let slug = title_ident
                .as_ref()
                .and_then(|v| v.get("slug").and_then(|s| s.as_str()))
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    folder_title
                        .to_ascii_lowercase()
                        .replace(' ', "-")
                });
            let title = title_ident
                .as_ref()
                .and_then(|v| v.get("title").and_then(|s| s.as_str()))
                .unwrap_or(&folder_title)
                .to_string();
            out.push(ScannedTitle {
                id: title_hash_id(&tdir),
                source,
                slug,
                title,
                kind: if detected_anime { "anime" } else { "manga" }.to_string(),
                dir: tdir,
                chapters,
                already_in_app,
                incomplete,
            });
        }
    }
    out
}

pub fn scan_downloads_to_restore(
    db_path: &Path,
    default_root: &Path,
    root_override: Option<&str>,
) -> Value {
    let roots = safe_restore_roots(default_root, root_override);
    let found = scan_disk_titles(db_path, &roots);
    let restorable_chapters: usize = found.iter().map(|t| t.chapters.len()).sum();
    let titles: Vec<Value> = found
        .into_iter()
        .map(|t| {
            let ready = t.chapters.len();
            let size_bytes: u64 = t.chapters.iter().map(|c| c.size_bytes).sum();
            let status = if ready > 0 {
                "ready"
            } else if t.already_in_app > 0 {
                "already"
            } else {
                "incomplete"
            };
            json!({
                "id": t.id,
                "source": t.source,
                "sourceName": t.source,
                "title": t.title,
                "kind": t.kind,
                "thumbnailUrl": Value::Null,
                "folder": t.dir.to_string_lossy(),
                "status": status,
                "chapters": {
                    "ready": ready,
                    "incomplete": t.incomplete,
                    "alreadyInApp": t.already_in_app,
                    "unmatched": 0,
                },
                "sizeBytes": size_bytes,
            })
        })
        .collect();
    json!({
        "roots": roots.iter().map(|r| r.to_string_lossy().to_string()).collect::<Vec<_>>(),
        "titles": titles,
        "restorableChapters": restorable_chapters,
        "scanned": titles.len(),
    })
}

pub fn restore_downloads_from_disk(
    db_path: &Path,
    default_root: &Path,
    title_ids: &[String],
    root_override: Option<&str>,
) -> Value {
    let roots = safe_restore_roots(default_root, root_override);
    let wanted: HashSet<&str> = title_ids.iter().map(String::as_str).collect();
    let found = scan_disk_titles(db_path, &roots);
    let Ok(conn) = db::open_db(db_path) else {
        return json!({ "restored": 0, "relinked": 0, "titles": [] });
    };

    let mut restored = 0usize;
    let mut relinked = 0usize;
    let mut restored_titles = Vec::new();
    let now = db::now_iso();

    for t in found {
        if !wanted.is_empty() && !wanted.contains(t.id.as_str()) {
            continue;
        }
        if t.chapters.is_empty() {
            continue;
        }
        let Ok((manga, _)) = db::add_or_upsert_manga(
            &conn,
            &json!({
                "source": t.source,
                "slug": t.slug,
                "title": t.title,
                "author": "Unknown",
                "thumbnail_url": "",
                "in_library": false,
                "kind": t.kind,
            }),
        ) else {
            continue;
        };
        let Some(manga_id) = manga.get("id").and_then(|v| v.as_str()).map(ToString::to_string) else {
            continue;
        };
        let mut title_touched = 0usize;
        for ch in &t.chapters {
            let ch_id = db::new_id();
            let _ = conn.execute(
                "INSERT OR IGNORE INTO chapters (id, source, manga_slug, source_chapter_key, manga_id, url, name, chapter_number, page_count, fetched_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?7, ?8, ?9, ?9, ?9)",
                params![
                    &ch_id,
                    &t.source,
                    &t.slug,
                    &ch.key,
                    &manga_id,
                    &ch.name,
                    ch.number,
                    ch.pages as i64,
                    &now,
                ],
            );
            let actual_ch_id: String = conn
                .query_row(
                    "SELECT id FROM chapters WHERE source = ?1 AND manga_slug = ?2 AND source_chapter_key = ?3",
                    params![&t.source, &t.slug, &ch.key],
                    |r| r.get(0),
                )
                .unwrap_or(ch_id);
            let dl_path = ch.dir.to_string_lossy().to_string();
            let existing_dl: Option<(String, String, Option<String>)> = conn
                .query_row(
                    "SELECT id, status, COALESCE(downloaded_path, file_path) FROM downloads WHERE chapter_id = ?1 LIMIT 1",
                    params![&actual_ch_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .ok();
            if let Some((existing_id, status, old_path)) = existing_dl {
                if status.eq_ignore_ascii_case("COMPLETED")
                    && old_path.as_deref().is_some_and(|p| Path::new(p).exists())
                {
                    continue;
                }
                if conn
                    .execute(
                        "UPDATE downloads
                         SET status = 'COMPLETED', pages_total = ?1, pages_downloaded = ?1, current_page = ?1,
                             file_path = ?2, downloaded_path = ?2, completed_at = ?3
                         WHERE id = ?4",
                        params![ch.pages as i64, &dl_path, &now, &existing_id],
                    )
                    .is_ok()
                {
                    relinked += 1;
                    title_touched += 1;
                }
            } else {
                let dl_id = db::new_id();
                if conn
                    .execute(
                        "INSERT INTO downloads (id, manga_id, chapter_id, source_id, status, pages_total, pages_downloaded, current_page, file_path, downloaded_path, completed_at, created_at)
                         VALUES (?1, ?2, ?3, ?4, 'COMPLETED', ?5, ?5, ?5, ?6, ?6, ?7, ?7)",
                        params![
                            &dl_id,
                            &manga_id,
                            &actual_ch_id,
                            &t.source,
                            ch.pages as i64,
                            &dl_path,
                            &now,
                        ],
                    )
                    .is_ok()
                {
                    restored += 1;
                    title_touched += 1;
                }
            }
        }
        if title_touched > 0 {
            restored_titles.push(json!({
                "id": t.id,
                "mangaId": manga_id,
                "title": t.title,
            }));
        }
    }

    json!({
        "restored": restored,
        "relinked": relinked,
        "titles": restored_titles,
    })
}
