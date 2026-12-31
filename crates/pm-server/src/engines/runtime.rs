use super::*;


pub(super) fn find_file_recursive(dir: &Path, max_depth: usize, pred: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.is_file() && pred(&p) {
            return Some(p);
        }
        if p.is_dir() && max_depth > 0 {
            subdirs.push(p);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_file_recursive(&sub, max_depth - 1, pred) {
            return Some(found);
        }
    }
    None
}

pub(super) fn find_java_in_dir(dir: &Path) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    for sub in ["runtime", "jre", "jdk"] {
        let root = dir.join(sub);
        if let Some(found) = find_file_recursive(&root, 4, &|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case(exe))
                && p.parent()
                    .and_then(|par| par.file_name())
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("bin"))
        }) {
            return Some(found);
        }
    }
    None
}

pub(super) fn is_java_21_or_newer(java: &Path) -> bool {
    let mut cmd = std::process::Command::new(java);
    cmd.arg("-version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(out) = cmd.output() else {
        return false;
    };
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    parse_java_major_version(&text).is_some_and(|major| major >= 21)
}

pub(crate) fn parse_java_major_version(version_output: &str) -> Option<u32> {
    for line in version_output.lines() {
        if let Some((_, quoted)) = line.split_once('"') {
            if let Some((ver, _)) = quoted.split_once('"') {
                let first = ver.split(['.', '-', '_', '+']).next()?;
                if let Ok(major) = first.parse::<u32>() {
                    return Some(major);
                }
            }
        }
    }
    None
}

pub(super) fn find_java_system() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    if let Ok(jh) = std::env::var("JAVA_HOME") {
        let p = PathBuf::from(jh).join("bin").join(exe);
        if p.is_file() && is_java_21_or_newer(&p) {
            return Some(p);
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for part in std::env::split_paths(&path_var) {
            let p = part.join(exe);
            if p.is_file() && is_java_21_or_newer(&p) {
                return Some(p);
            }
        }
    }
    None
}

pub(super) fn read_json_file(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

pub(super) fn find_suwayomi_jar(dir: &Path) -> Option<(PathBuf, String, Option<String>)> {
    if let Some(rec) = read_json_file(&dir.join("engine.json")) {
        let server_ver = rec
            .pointer("/active/server")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let runtime_ver = rec
            .pointer("/active/runtime")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        if let Some(ref sv) = server_ver {
            let ver_dir = dir.join("server").join(sv);
            if let Some(jar) = find_file_recursive(&ver_dir, 1, &|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
            }) {
                return Some((jar, sv.clone(), runtime_ver));
            }
        }
    }
    if let Some(jar) = find_file_recursive(&dir.join("server"), 2, &|p| {
        p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
    }) {
        let ver = jar
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("installed")
            .to_string();
        return Some((jar, ver, None));
    }
    if let Some(jar) = find_file_recursive(dir, 0, &|p| {
        p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
    }) {
        let ver = jar
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("suwayomi")
            .to_string();
        return Some((jar, ver, None));
    }
    None
}

pub(super) fn platform_proma_asset_name() -> Option<&'static str> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("proma-engines-windows-x86_64.exe")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("proma-engines-linux-x86_64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("proma-engines-linux-aarch64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("proma-engines-macos-aarch64")
    } else {
        None
    }
}

/// Locates the native Rust ProMa-Engines binary (env override -> managed install -> exe sibling -> dev sibling repo).
pub(super) fn find_proma_engines_bin(dir: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("PROMA_ENGINES_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let names: &[&str] = if cfg!(windows) {
        &[
            "proma-engines-windows-x86_64.exe",
            "proma-engines.exe",
            "projektmanga-anime-engine.exe",
        ]
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        &[
            "proma-engines-linux-aarch64",
            "proma-engines",
            "projektmanga-anime-engine",
        ]
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        &[
            "proma-engines-linux-x86_64",
            "proma-engines",
            "projektmanga-anime-engine",
        ]
    } else {
        &[
            "proma-engines-macos-aarch64",
            "proma-engines",
            "projektmanga-anime-engine",
        ]
    };
    for sub in [dir.join("bin"), dir.to_path_buf()] {
        for name in names {
            let p = sub.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for name in names {
                let p = parent.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    // Dev sibling checkout fallback (`../ProMa-Engines/target/release/` or `../projektmanga-anime-engine/target/release/`)
    let dev_bin_names: &[&str] = if cfg!(windows) {
        &["proma-engines.exe", "projektmanga-anime-engine.exe"]
    } else {
        &["proma-engines", "projektmanga-anime-engine"]
    };
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for rel_dir in [
        "../../../ProMa-Engines/target/release",
        "../../../projektmanga-anime-engine/target/release",
    ] {
        let base = manifest_root.join(rel_dir);
        for bin_name in dev_bin_names {
            let candidate = base.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn find_anime_jars(dir: &Path) -> Option<(PathBuf, Option<PathBuf>, String, Option<String>)> {
    if let Some(rec) = read_json_file(&dir.join("anime-engine.json")) {
        let ver = rec
            .get("version")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let runtime = rec
            .get("runtime")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let libs_sha = rec
            .get("libsSha256")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        if let Some(ref v) = ver {
            let eng_dir = dir.join("engine").join(v);
            if let Some(jar) = find_file_recursive(&eng_dir, 1, &|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
            }) {
                let libs_jar = libs_sha
                    .as_deref()
                    .and_then(|sha| {
                        let short = &sha[..sha.len().min(16)];
                        let sha_dir = dir.join("libs").join(short);
                        for name in ["proma-engines-libs.jar", "projektmanga-anime-engine-libs.jar"] {
                            let p = sha_dir.join(name);
                            if p.is_file() {
                                return Some(p);
                            }
                        }
                        None
                    })
                    .or_else(|| {
                        find_file_recursive(&dir.join("libs"), 2, &|p| {
                            p.extension()
                                .and_then(|e| e.to_str())
                                .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
                        })
                    });
                return Some((jar, libs_jar, v.clone(), runtime));
            }
        }
    }
    if let Some(jar) = find_file_recursive(&dir.join("engine"), 2, &|p| {
        p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
    }) {
        let ver = jar
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("installed")
            .to_string();
        let libs = find_file_recursive(&dir.join("libs"), 2, &|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
        });
        return Some((jar, libs, ver, None));
    }
    if let Some(jar) = find_file_recursive(dir, 0, &|p| {
        p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
    }) {
        let ver = jar
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("anime-engine")
            .to_string();
        return Some((jar, None, ver, None));
    }
    None
}

pub(super) fn write_standby_json(path: &Path, val: &Value) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension(format!("json.{}.tmp", db::new_id()));
    if let Ok(raw) = serde_json::to_string_pretty(val) {
        if std::fs::write(&tmp, raw).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

pub(super) fn is_loopback_http_url(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1"))
        .unwrap_or(false)
}

pub(super) fn extract_suwayomi_pkg_from_icon_url(raw: &str) -> Option<String> {
    let (_, tail) = raw.split_once("/extension/icon/")?;
    let seg = tail.split(['?', '#']).next().unwrap_or("").trim();
    let trimmed = seg.strip_suffix(".png").unwrap_or(seg);
    if trimmed.is_empty() || trimmed.ends_with(".apk") || !trimmed.contains('.') {
        return None;
    }
    Some(trimmed.to_string())
}

pub(super) fn read_cached_suwayomi_sources(suw_dir: &Path) -> Vec<Value> {
    let Some(Value::Array(arr)) = read_json_file(&suw_dir.join("cached-sources.json")) else {
        return vec![];
    };
    let mut pkg_by_icon: HashMap<String, (String, Option<String>)> = HashMap::new();
    if let Some(Value::Array(exts)) = read_json_file(&suw_dir.join("cached-extensions.json")) {
        for ext in exts {
            let Some(icon) = ext
                .get("iconUrl")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(pkg) = ext
                .get("pkgName")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let repo = ext
                .get("repo")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            pkg_by_icon.insert(icon.to_string(), (pkg.to_string(), repo));
        }
    }
    arr.into_iter()
        .filter_map(|s| {
            let raw_id = s.get("id").and_then(|v| v.as_str())?;
            if raw_id == "0" || raw_id.is_empty() {
                return None;
            }
            let raw_icon = s
                .get("iconUrl")
                .or_else(|| s.get("icon_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|u| !u.is_empty());
            let ext_match = raw_icon.and_then(|u| pkg_by_icon.get(u));
            let icon_url = raw_icon
                .filter(|u| !u.starts_with('/') && !is_loopback_http_url(u))
                .map(extensions::normalize_repo_url);
            let pkg = s
                .get("pkg")
                .or_else(|| s.get("pkgName"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .map(ToString::to_string)
                .or_else(|| ext_match.map(|(p, _)| p.clone()))
                .or_else(|| raw_icon.and_then(extract_suwayomi_pkg_from_icon_url));
            let repo = s
                .get("repo")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .map(ToString::to_string)
                .or_else(|| ext_match.and_then(|(_, r)| r.clone()));
            let raw_lang = s.get("lang").and_then(|v| v.as_str()).unwrap_or("en");
            let lang = if raw_lang == "localsourcelang" { "all" } else { raw_lang };
            Some(json!({
                "id": format!("suwayomi-{raw_id}"),
                "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                "lang": lang,
                "base_url": s.get("baseUrl").or_else(|| s.get("base_url")).and_then(|v| v.as_str()).unwrap_or(""),
                "icon_url": icon_url,
                "pkg": pkg,
                "repo": repo,
                "isNSFW": s.get("isNsfw").or_else(|| s.get("isNSFW")).and_then(|v| v.as_bool()).unwrap_or(false),
                "provider": "suwayomi",
                "kind": "manga",
                "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
            }))
        })
        .collect()
}

pub(super) fn read_cached_suwayomi_extensions(suw_dir: &Path) -> Vec<Value> {
    let Some(Value::Array(arr)) = read_json_file(&suw_dir.join("cached-extensions.json")) else {
        return vec![];
    };
    arr.into_iter()
        .map(|mut ext| {
            if let Some(obj) = ext.as_object_mut() {
                let drop_icon = obj
                    .get("icon_url")
                    .and_then(|v| v.as_str())
                    .is_some_and(|u| u.starts_with('/') || is_loopback_http_url(u));
                if drop_icon {
                    obj.insert("icon_url".to_string(), Value::Null);
                }
            }
            ext
        })
        .collect()
}

pub(super) fn read_cached_anime_extensions(anime_dir: &Path) -> Vec<Value> {
    match read_json_file(&anime_dir.join("cached-extensions.json")) {
        Some(Value::Array(arr)) => arr,
        _ => vec![],
    }
}

pub(super) fn strip_java_stack_trace(raw: &str) -> &str {
    // Java stack traces begin with whitespace (`\n`, `\r`, `\t`, or space) followed by `at `
    // and a qualified frame (`pkg.Class.method(`). Cut before the first such frame.
    let bytes = raw.as_bytes();
    for (idx, _) in raw.match_indices("at ") {
        if idx == 0 || !bytes[idx - 1].is_ascii_whitespace() {
            continue;
        }
        let rest = &raw[idx + 3..];
        let token = rest.split_whitespace().next().unwrap_or("");
        if token.contains('.') && token.contains('(') {
            return raw[..idx].trim_end();
        }
    }
    raw
}

pub(super) fn strip_exception_class_prefix(line: &str) -> &str {
    // Strip leading package-qualified exception class names like `java.lang.Exception: `.
    let trimmed = line.trim();
    if let Some((prefix, rest)) = trimmed.split_once(':') {
        let cls = prefix.trim();
        let looks_like_fqcn = cls.contains('.')
            && !cls.contains(' ')
            && cls
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'$' | b'_'))
            && (cls.ends_with("Exception") || cls.ends_with("Error"));
        if looks_like_fqcn {
            return rest.trim();
        }
    }
    trimmed
}

pub(super) fn extract_suwayomi_graphql_error(data: &Value) -> Option<String> {
    let errors = data.get("errors")?.as_array()?;
    let raw = errors
        .iter()
        .filter_map(|e| e.get("message").and_then(|v| v.as_str()))
        .find(|m| !m.trim().is_empty())?;
    let lower = raw.to_ascii_lowercase();
    if lower.contains("cef is disabled") {
        return Some(
            "This source needs Suwayomi's WebView (KCEF) to pass a site check. Turn on Cloudflare bypass in Settings â€º Extensions â€º Extension engine and restart the engine."
                .to_string(),
        );
    }
    if lower.contains("cloudflare bypass currently disabled") {
        return Some(
            "This site wants a Cloudflare check. Turn on Cloudflare bypass in Settings â€º Extensions â€º Extension engine and try again."
                .to_string(),
        );
    }
    // Strip Java stack traces, GraphQL wrapper prefixes, and repeated exception lines.
    let head = strip_java_stack_trace(raw).trim();
    let stripped = if let Some(rest) = head.strip_prefix("Exception while fetching data") {
        rest.split_once(':')
            .map(|(_, tail)| tail.trim())
            .unwrap_or(head)
    } else {
        head
    };
    let mut seen_lines = Vec::<&str>::new();
    for raw_line in stripped.lines() {
        let line = strip_exception_class_prefix(raw_line);
        if !line.is_empty() && !seen_lines.contains(&line) {
            seen_lines.push(line);
        }
    }
    let clean: String = seen_lines.join(" ").chars().take(300).collect();
    if clean.is_empty() {
        Some("Suwayomi request failed".to_string())
    } else {
        Some(format!("Suwayomi: {clean}"))
    }
}

pub(super) fn read_suwayomi_conf_port(data_dir: &Path) -> Option<u16> {
    let conf = std::fs::read_to_string(data_dir.join("data").join("server.conf")).ok()?;
    // HOCON (Typesafe Config) evaluates keys top-to-bottom, so the managed block appended at
    // the bottom of `server.conf` overrides the earlier `server.port` template line.
    let mut last_port: Option<u16> = None;
    for raw_line in conf.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if let Some((k, v)) = line.split_once('=') {
            if k.trim() == "server.port" {
                if let Ok(port) = v.trim().trim_matches('"').parse::<u16>() {
                    if port > 0 {
                        last_port = Some(port);
                    }
                }
            }
        }
    }
    last_port
}

pub(super) fn read_suwayomi_conf_auth(data_dir: &Path) -> Option<(String, String)> {
    let conf = std::fs::read_to_string(data_dir.join("data").join("server.conf")).ok()?;
    let mut mode = String::new();
    let mut user = String::new();
    let mut pass = String::new();
    for raw_line in conf.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').to_string();
            match key {
                "server.authMode" => mode = val,
                "server.authUsername" => user = val,
                "server.authPassword" => pass = val,
                _ => {}
            }
        }
    }
    if mode.eq_ignore_ascii_case("BASIC_AUTH") && !user.is_empty() && !pass.is_empty() {
        Some((user, pass))
    } else {
        None
    }
}

pub(super) fn random_hex_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(super) fn file_sha256_hex(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let digest = Sha256::digest(&bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    Some(out)
}

pub(super) fn adoptium_jre_url() -> Option<(&'static str, &'static str)> {
    let os = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "mac",
        "linux" => "linux",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "aarch64",
        _ => return None,
    };
    let ext = if os == "windows" { "zip" } else { "tar.gz" };
    let url = match (os, arch) {
        ("windows", "x64") => "https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse",
        ("windows", "aarch64") => "https://api.adoptium.net/v3/binary/latest/21/ga/windows/aarch64/jre/hotspot/normal/eclipse",
        ("linux", "x64") => "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse",
        ("linux", "aarch64") => "https://api.adoptium.net/v3/binary/latest/21/ga/linux/aarch64/jre/hotspot/normal/eclipse",
        ("mac", "x64") => "https://api.adoptium.net/v3/binary/latest/21/ga/mac/x64/jre/hotspot/normal/eclipse",
        ("mac", "aarch64") => "https://api.adoptium.net/v3/binary/latest/21/ga/mac/aarch64/jre/hotspot/normal/eclipse",
        _ => return None,
    };
    Some((url, ext))
}

pub(super) async fn stream_download_to_file(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    step: &str,
    proc_arc: &Arc<Mutex<ManagedProc>>,
    cancel: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let url = ssrf::validate_public_http_url(url).await?;
    if let Some(parent) = dest.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let part_path = dest.with_extension("part");
    let mut resp = client
        .get(url)
        .header("Accept", "application/octet-stream")
        .send()
        .await
        .map_err(|e| format!("Download {step}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Download {step} failed with HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length();
    {
        let mut g = proc_arc.lock().await;
        g.download_step = Some(step.to_string());
        g.download_received = 0;
        g.download_total = total;
    }

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("Create temp file: {e}"))?;
    let mut received: u64 = 0;
    let mut last_update = Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Read {step}: {e}"))?
    {
        if cancel.load(Ordering::Relaxed) {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("Download cancelled".to_string());
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Write {step}: {e}"))?;
        received += chunk.len() as u64;
        if last_update.elapsed() >= Duration::from_millis(150) {
            proc_arc.lock().await.download_received = received;
            last_update = Instant::now();
        }
    }
    file.flush()
        .await
        .map_err(|e| format!("Flush {step}: {e}"))?;
    drop(file);

    proc_arc.lock().await.download_received = received;
    if dest.exists() {
        let _ = tokio::fs::remove_file(dest).await;
    }
    tokio::fs::rename(&part_path, dest)
        .await
        .map_err(|e| format!("Save {step}: {e}"))?;
    Ok(received)
}

pub(super) fn unpack_zip_archive(zip_path: &Path, target_dir: &Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| format!("Open runtime zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Read runtime zip: {e}"))?;
    std::fs::create_dir_all(target_dir).map_err(|e| format!("Create runtime dir: {e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("Zip entry: {e}"))?;
        let Some(rel) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let out_path = target_dir.join(rel);
        if entry.is_dir() {
            let _ = std::fs::create_dir_all(&out_path);
        } else {
            if let Some(p) = out_path.parent() {
                let _ = std::fs::create_dir_all(p);
            }
            let mut out = std::fs::File::create(&out_path)
                .map_err(|e| format!("Extract {}: {e}", out_path.display()))?;
            std::io::copy(&mut entry, &mut out)
                .map_err(|e| format!("Write {}: {e}", out_path.display()))?;
        }
    }
    Ok(())
}

pub(super) fn sanitize_version_segment(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
    {
        return Err(format!("Invalid release version tag: {raw}"));
    }
    Ok(trimmed.to_string())
}

pub(super) fn verify_file_sha256(path: &Path, expected_hex: &str, label: &str) -> Result<(), String> {
    let clean = expected_hex
        .trim()
        .strip_prefix("sha256:")
        .unwrap_or(expected_hex.trim());
    if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid SHA-256 digest metadata for {label}"));
    }
    let actual = file_sha256_hex(path)
        .ok_or_else(|| format!("Could not compute SHA-256 for downloaded {label}"))?;
    if !actual.eq_ignore_ascii_case(clean) {
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "SHA-256 checksum mismatch for {label} (expected {clean}, got {actual})"
        ));
    }
    Ok(())
}

pub(super) async fn resolve_github_asset_sha256(
    http: &reqwest::Client,
    assets: &[Value],
    asset: &Value,
) -> Option<String> {
    // GitHub's REST API exposes `digest: "sha256:<hex>"` directly on release assets.
    if let Some(d) = asset
        .get("digest")
        .and_then(|v| v.as_str())
        .and_then(|s| s.strip_prefix("sha256:"))
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Some(d.to_ascii_lowercase());
    }
    let asset_name = asset.get("name").and_then(|v| v.as_str())?;
    // Fall back to a sibling `.sha256` or `SHA256SUMS` / `checksums.txt` asset when present.
    let checksum_asset = assets.iter().find(|a| {
        a.get("name").and_then(|n| n.as_str()).is_some_and(|n| {
            let l = n.to_ascii_lowercase();
            n == format!("{asset_name}.sha256")
                || l == "sha256sums"
                || l == "sha256sums.txt"
                || l == "checksums.txt"
        })
    })?;
    let url = checksum_asset.get("browser_download_url").and_then(|v| v.as_str())?;
    let parsed = ssrf::validate_public_http_url(url).await.ok()?;
    let resp = http.get(parsed).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        match parts.next() {
            Some(file) if file.trim_start_matches('*') == asset_name => {
                return Some(hash.to_ascii_lowercase());
            }
            None if checksum_asset
                .get("name")
                .and_then(|n| n.as_str())
                .is_some_and(|n| n == format!("{asset_name}.sha256")) =>
            {
                return Some(hash.to_ascii_lowercase());
            }
            _ => {}
        }
    }
    None
}

pub(super) async fn resolve_adoptium_jre_metadata(
    http: &reqwest::Client,
) -> Result<(String, String, Option<String>), String> {
    let os = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "mac",
        "linux" => "linux",
        _ => return Err("No Java 21 runtime available for this platform".to_string()),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "aarch64",
        _ => return Err("No Java 21 runtime available for this platform".to_string()),
    };
    let ext = if os == "windows" { "zip" } else { "tar.gz" };
    let meta_url = format!(
        "https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture={arch}&image_type=jre&os={os}&vendor=eclipse"
    );
    if let Ok(resp) = http.get(&meta_url).send().await {
        if resp.status().is_success() {
            if let Ok(arr) = resp.json::<Vec<Value>>().await {
                if let Some(pkg) = arr.first().and_then(|v| v.pointer("/binary/package")) {
                    if let (Some(link), Some(checksum)) = (
                        pkg.get("link").and_then(|v| v.as_str()),
                        pkg.get("checksum").and_then(|v| v.as_str()),
                    ) {
                        return Ok((
                            link.to_string(),
                            ext.to_string(),
                            Some(checksum.to_string()),
                        ));
                    }
                }
            }
        }
    }
    let (fallback_url, fallback_ext) =
        adoptium_jre_url().ok_or("No Java 21 runtime available for this platform")?;
    Ok((fallback_url.to_string(), fallback_ext.to_string(), None))
}

pub(super) async fn ensure_bundled_jre(
    public_http: &reqwest::Client,
    download_http: &reqwest::Client,
    engine_dir: &Path,
    sibling_dir: &Path,
    proc_arc: &Arc<Mutex<ManagedProc>>,
    cancel: &Arc<AtomicBool>,
) -> Result<String, String> {
    if let Some(existing) = find_java_in_dir(engine_dir)
        .or_else(|| find_java_in_dir(sibling_dir))
        .or_else(find_java_system)
    {
        let ver = existing
            .ancestors()
            .nth(2)
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("system-java")
            .to_string();
        return Ok(ver);
    }

    let (jre_url, ext, expected_sha256) = resolve_adoptium_jre_metadata(public_http).await?;
    let runtime_ver = "temurin-21".to_string();
    let archive_path = engine_dir.join(format!("runtime.{ext}"));
    stream_download_to_file(download_http, &jre_url, &archive_path, "runtime", proc_arc, cancel).await?;
    if let Some(ref sha) = expected_sha256 {
        verify_file_sha256(&archive_path, sha, "Java 21 runtime")?;
    }

    {
        let mut g = proc_arc.lock().await;
        g.download_step = Some("unpack".to_string());
        g.download_received = 0;
        g.download_total = None;
    }

    let target_dir = engine_dir.join("runtime").join(&runtime_ver);
    let _ = tokio::fs::remove_dir_all(&target_dir).await;
    let arch_clone = archive_path.clone();
    let target_clone = target_dir.clone();
    if ext == "zip" {
        tokio::task::spawn_blocking(move || unpack_zip_archive(&arch_clone, &target_clone))
            .await
            .map_err(|e| format!("Unpack task error: {e}"))??;
    } else {
        let _ = tokio::fs::create_dir_all(&target_dir).await;
        let status = Command::new("tar")
            .args(["-xzf"])
            .arg(&archive_path)
            .arg("-C")
            .arg(&target_dir)
            .status()
            .await
            .map_err(|e| format!("Extract tar.gz failed: {e}"))?;
        if !status.success() {
            return Err("Failed to extract Java 21 runtime archive".to_string());
        }
    }
    let _ = tokio::fs::remove_file(&archive_path).await;
    Ok(runtime_ver)
}

