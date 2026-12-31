use super::*;

pub(crate) fn find_proma_engine_jar_asset(assets: &[Value]) -> Option<&Value> {
    for prefix in ["proma-engines-", "projektmanga-anime-engine-"] {
        if let Some(found) = assets.iter().find(|a| {
            a.get("name").and_then(|n| n.as_str()).is_some_and(|n| {
                n.starts_with(prefix)
                    && n.ends_with(".jar")
                    && !n.ends_with("-libs.jar")
                    && !n.ends_with("-all.jar")
            })
        }) {
            return Some(found);
        }
    }
    None
}

pub(crate) fn find_proma_libs_jar_asset(assets: &[Value]) -> Option<&Value> {
    for exact in ["proma-engines-libs.jar", "projektmanga-anime-engine-libs.jar"] {
        if let Some(found) = assets
            .iter()
            .find(|a| a.get("name").and_then(|n| n.as_str()) == Some(exact))
        {
            return Some(found);
        }
    }
    None
}

pub(super) fn is_safe_pkg_name(pkg: &str) -> bool {
    !pkg.is_empty()
        && pkg.len() <= 200
        && !pkg.contains("..")
        && pkg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub(super) fn is_windows_file_lock_err(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("used by another process")
        || lower.contains("filesystemexception")
        || lower.contains("accessdeniedexception")
        || lower.contains("being used")
}

pub(super) fn format_suwayomi_graphql_ext(node: &Value, base: &str) -> Option<Value> {
    let pkg = node.get("pkgName").and_then(|v| v.as_str())?;
    let raw_name = node.get("name").and_then(|v| v.as_str()).unwrap_or(pkg);
    let name = raw_name.strip_prefix("Tachiyomi:").map(str::trim).unwrap_or(raw_name);
    let repo_val = node.get("storeIndexUrl").or_else(|| node.get("repo")).cloned().unwrap_or(Value::Null);
    let icon_url = node
        .get("iconUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
        .map(|raw| {
            if raw.starts_with('/') {
                format!("{base}{raw}")
            } else {
                extensions::normalize_repo_url(raw)
            }
        })
        .or_else(|| {
            repo_val
                .as_str()
                .and_then(|repo| extensions::resolve_apk_icon_url(repo, &Value::Null, pkg))
        });
    let installed = node.get("isInstalled").and_then(|v| v.as_bool()).unwrap_or(false);
    let has_update = node.get("hasUpdate").and_then(|v| v.as_bool()).unwrap_or(false);
    let obsolete = node.get("isObsolete").and_then(|v| v.as_bool()).unwrap_or(false);
    let orphaned = installed && !obsolete && repo_val.is_null();
    let version = node.get("versionName").and_then(|v| v.as_str()).unwrap_or("");
    let status = resolve_extension_lifecycle_status(installed, has_update, orphaned, obsolete, false);
    Some(json!({
        "pkg_name": pkg,
        "name": name,
        "lang": node.get("lang").and_then(|v| v.as_str()).unwrap_or("all"),
        "version": version,
        "installed_version": if installed && !version.is_empty() { json!(version) } else { Value::Null },
        "available_version": if !orphaned && !version.is_empty() { json!(version) } else { Value::Null },
        "icon_url": icon_url,
        "is_nsfw": node.get("isNsfw").and_then(|v| v.as_bool()).unwrap_or(false),
        "installed": installed,
        "has_update": has_update,
        "obsolete": obsolete,
        "orphaned": orphaned,
        "repo_offline": false,
        "incompatible": false,
        "unverified": true,
        "status": status,
        "repo": repo_val,
    }))
}

/// Compares two extension version strings numerically by dot/dash/underscore tokens
/// (e.g. `1.4.10 > 1.4.2`, `v1.4.0 == 1.4.0`).
pub(crate) fn compare_extension_versions(a: &str, b: &str) -> std::cmp::Ordering {
    fn tokens(raw: &str) -> Vec<&str> {
        raw.trim()
            .trim_start_matches(['v', 'V'])
            .split(|c: char| matches!(c, '.' | '-' | '_' | '+'))
            .filter(|s| !s.is_empty())
            .collect()
    }
    let ta = tokens(a);
    let tb = tokens(b);
    let max_len = ta.len().max(tb.len());
    for i in 0..max_len {
        let sa = ta.get(i).copied().unwrap_or("0");
        let sb = tb.get(i).copied().unwrap_or("0");
        let ord = match (sa.parse::<u64>(), sb.parse::<u64>()) {
            (Ok(na), Ok(nb)) => na.cmp(&nb),
            _ => sa.to_ascii_lowercase().cmp(&sb.to_ascii_lowercase()),
        };
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    std::cmp::Ordering::Equal
}

pub(crate) fn extension_has_update(
    installed_ver: &str,
    available_ver: &str,
    installed_code: Option<i64>,
    available_code: Option<i64>,
) -> bool {
    if let (Some(ic), Some(ac)) = (installed_code, available_code) {
        if ic > 0 && ac > 0 {
            return ac > ic;
        }
    }
    if installed_ver.trim().is_empty() || available_ver.trim().is_empty() {
        return false;
    }
    compare_extension_versions(available_ver, installed_ver) == std::cmp::Ordering::Greater
}

pub(super) fn entry_is_obsolete(entry: &Value) -> bool {
    entry.get("obsolete").and_then(|v| v.as_bool()).unwrap_or(false)
        || entry.get("isObsolete").and_then(|v| v.as_bool()).unwrap_or(false)
        || entry.get("deprecated").and_then(|v| v.as_bool()).unwrap_or(false)
}

pub(super) fn entry_is_incompatible(entry: &Value) -> bool {
    entry.get("incompatible").and_then(|v| v.as_bool()).unwrap_or(false)
}

pub(crate) fn resolve_extension_lifecycle_status(
    installed: bool,
    has_update: bool,
    orphaned: bool,
    obsolete: bool,
    incompatible: bool,
) -> &'static str {
    if incompatible {
        "incompatible"
    } else if obsolete {
        "obsolete"
    } else if orphaned {
        "orphaned"
    } else if installed && has_update {
        "update"
    } else if installed {
        "installed"
    } else {
        "available"
    }
}

pub(super) fn extract_extension_sub_sources(
    entry: &Value,
    installed_ext: Option<&Value>,
    id_prefix: &str,
) -> Vec<Value> {
    let raw = installed_ext
        .and_then(|e| e.get("sources").and_then(|v| v.as_array()))
        .or_else(|| entry.get("sources").and_then(|v| v.as_array()));
    let Some(list) = raw else {
        return vec![];
    };
    list.iter()
        .filter_map(|s| {
            let name = s.get("name").and_then(|v| v.as_str())?.trim();
            if name.is_empty() {
                return None;
            }
            let raw_id = s
                .get("id")
                .and_then(|v| v.as_str().map(ToString::to_string).or_else(|| v.as_i64().map(|n| n.to_string())))
                .unwrap_or_else(|| name.to_string());
            let id = if raw_id.starts_with(id_prefix) {
                raw_id
            } else {
                format!("{id_prefix}{raw_id}")
            };
            let lang = s.get("lang").and_then(|v| v.as_str()).unwrap_or("all");
            let base_url = s
                .get("baseUrl")
                .or_else(|| s.get("base_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|u| !u.is_empty());
            let is_nsfw = s
                .get("nsfw")
                .or_else(|| s.get("isNsfw"))
                .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                .unwrap_or(false);
            Some(json!({
                "id": id,
                "name": name,
                "lang": lang,
                "base_url": base_url,
                "is_nsfw": is_nsfw,
            }))
        })
        .collect()
}

pub(super) fn extension_origins_path(anime_dir: &Path) -> PathBuf {
    anime_dir.join("data").join("installed-extension-origins.json")
}

pub(super) fn load_extension_origins(anime_dir: &Path) -> std::collections::HashMap<String, String> {
    std::fs::read_to_string(extension_origins_path(anime_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub(super) fn save_extension_origin(anime_dir: &Path, kind: &str, pkg: &str, repo_url: &str) {
    let path = extension_origins_path(anime_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut map = load_extension_origins(anime_dir);
    map.insert(format!("{kind}:{pkg}"), repo_url.to_string());
    if let Ok(raw) = serde_json::to_string_pretty(&map) {
        let _ = std::fs::write(path, raw);
    }
}

pub(super) fn remove_extension_origin(anime_dir: &Path, kind: &str, pkg: &str) {
    let path = extension_origins_path(anime_dir);
    let mut map = load_extension_origins(anime_dir);
    if map.remove(&format!("{kind}:{pkg}")).is_some() {
        if let Ok(raw) = serde_json::to_string_pretty(&map) {
            let _ = std::fs::write(path, raw);
        }
    }
}

pub(super) fn remove_anime_ext_files(anime_dir: &Path, pkg: &str) {
    remove_proma_ext_files(anime_dir, "anime", pkg);
}

pub(super) fn remove_proma_ext_files(anime_dir: &Path, kind: &str, pkg: &str) {
    if !is_safe_pkg_name(pkg) {
        return;
    }
    let sub = if kind == "manga" {
        "manga-extensions"
    } else {
        "extensions"
    };
    let ext_dir = anime_dir.join("data").join(sub);
    for suffix in ["jar", "jar.bak", "json", "icon"] {
        let _ = std::fs::remove_file(ext_dir.join(format!("{pkg}.{suffix}")));
    }
}

/// Reads installed extensions and their sources straight from ProMa-Engines' SQLite `data/engine.db`
/// (with legacy fallback to `data/extensions/*.json` for anime) so Discover works even when
/// ProMa-Engines is stopped or sleeping at 0 MB RAM.
pub(crate) fn read_disk_proma_extensions(anime_dir: &Path, kind: &str) -> Vec<Value> {
    let db_path = anime_dir.join("data").join("engine.db");
    if db_path.is_file() {
        if let Ok(conn) = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let mut sources_by_pkg: std::collections::HashMap<String, Vec<Value>> =
                std::collections::HashMap::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT source_id, pkg, name, lang, base_url, supports_latest, has_icon
                   FROM sources WHERE kind = ?1 ORDER BY name COLLATE NOCASE",
            ) {
                if let Ok(rows) = stmt.query_map([kind], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)? != 0,
                        r.get::<_, i64>(6)? != 0,
                    ))
                }) {
                    for (id, pkg, name, lang, base_url, supports_latest, has_icon) in rows.flatten()
                    {
                        sources_by_pkg.entry(pkg.clone()).or_default().push(json!({
                            "id": id,
                            "pkg": pkg,
                            "name": name,
                            "lang": lang,
                            "baseUrl": base_url,
                            "supportsLatest": supports_latest,
                            "hasIcon": has_icon,
                        }));
                    }
                }
            }

            if let Ok(mut stmt) = conn.prepare(
                "SELECT pkg, name, version, lib, nsfw, has_icon
                   FROM extensions WHERE kind = ?1 ORDER BY name COLLATE NOCASE",
            ) {
                if let Ok(rows) = stmt.query_map([kind], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)? != 0,
                        r.get::<_, i64>(5)? != 0,
                    ))
                }) {
                    let out: Vec<Value> = rows
                        .flatten()
                        .map(|(pkg, name, version, lib, nsfw, has_icon)| {
                            let srcs = sources_by_pkg.remove(&pkg).unwrap_or_default();
                            json!({
                                "pkg": pkg,
                                "name": name,
                                "version": version,
                                "lib": lib,
                                "nsfw": nsfw,
                                "hasIcon": has_icon,
                                "sources": srcs,
                            })
                        })
                        .collect();
                    if !out.is_empty() {
                        return out;
                    }
                }
            }
        }
    }

    if kind == "anime" {
        read_legacy_disk_anime_extensions(anime_dir)
    } else {
        vec![]
    }
}

pub(super) fn read_disk_anime_extensions(anime_dir: &Path) -> Vec<Value> {
    read_disk_proma_extensions(anime_dir, "anime")
}

pub(super) fn read_legacy_disk_anime_extensions(anime_dir: &Path) -> Vec<Value> {
    let ext_dir = anime_dir.join("data").join("extensions");
    let Ok(rd) = std::fs::read_dir(&ext_dir) else {
        return vec![];
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&p) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
                if v.get("pkg").and_then(|s| s.as_str()).is_some() {
                    if v.get("sources").is_none() {
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert("sources".to_string(), json!([]));
                        }
                    }
                    out.push(v);
                }
            }
        }
    }
    out
}

pub(super) fn pid_matches_engine(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let Ok(out) = std::process::Command::new("tasklist.exe")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return false;
        };
        let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        text.contains("proma-engines")
            || text.contains("projektmanga-anime-engine")
            || text.contains("java.exe")
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(cmd) = std::fs::read_to_string(format!("/proc/{pid}/cmdline")) else {
            return false;
        };
        let lower = cmd.to_ascii_lowercase();
        lower.contains("proma-engines")
            || lower.contains("projektmanga-anime-engine")
            || lower.contains("proma-engines.jar")
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let Ok(out) = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .output()
        else {
            return false;
        };
        let lower = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        lower.contains("proma-engines")
            || lower.contains("projektmanga-anime-engine")
            || lower.contains("proma-engines.jar")
    }
}

pub(super) fn suwayomi_peer_pid_alive(dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(dir.join("engine.pid")) else {
        return false;
    };
    let pid = serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("pid").and_then(|p| p.as_u64()))
        .and_then(|p| u32::try_from(p).ok())
        .or_else(|| raw.trim().parse::<u32>().ok());
    let Some(pid) = pid else {
        return false;
    };
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    pid_matches_suwayomi(pid)
}

pub(super) fn pid_matches_suwayomi(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let Ok(out) = std::process::Command::new("tasklist.exe")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return false;
        };
        let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        text.contains("java.exe") || text.contains("javaw.exe")
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(cmd) = std::fs::read_to_string(format!("/proc/{pid}/cmdline")) else {
            return false;
        };
        let lower = cmd.to_ascii_lowercase();
        lower.contains("suwayomi-server") || lower.contains("java")
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let Ok(out) = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .output()
        else {
            return false;
        };
        let lower = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        lower.contains("suwayomi-server") || lower.contains("java")
    }
}

pub(super) fn cleanup_stale_pid_file(pid_path: &Path) {
    let Ok(raw) = std::fs::read_to_string(pid_path) else {
        return;
    };
    let Ok(pid) = raw.trim().parse::<u32>() else {
        let _ = std::fs::remove_file(pid_path);
        return;
    };
    if pid == 0 || pid == std::process::id() || !pid_matches_engine(pid) {
        let _ = std::fs::remove_file(pid_path);
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
    }
    let _ = std::fs::remove_file(pid_path);
}

