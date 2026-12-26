//! Native Rust GitHub Releases auto-updater + changelog.json parser matching `apps/web/src/lib/desktop-update.ts`.

use crate::prefs::{save_prefs, DesktopPrefs};
use futures_util::StreamExt;
use pm_server::crypto;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use url::Url;

const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/Zero0blanK/Projekt-Manga/releases/latest";
const CHANGELOG_URL_TEMPLATE: &str =
    "https://raw.githubusercontent.com/Zero0blanK/Projekt-Manga/v{version}/apps/web/src/data/changelog.json";
const UPDATE_SIGNING_PUBLIC_KEY: Option<&str> = option_env!("PATCH_SIGNING_PUBLIC_KEY");
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 512 * 1024;

#[derive(Clone)]
struct InnerState {
    status: String,
    current_version: String,
    available_version: Option<String>,
    download_percent: Option<f64>,
    error: Option<String>,
    release_notes: Option<String>,
    changelog: Option<Value>,
    changelog_pending: bool,
    dismissed_version: Option<String>,
    download_url: Option<String>,
    download_asset_name: Option<String>,
    checksums_url: Option<String>,
    checksums_sig_url: Option<String>,
    download_bytes: Option<u64>,
    downloaded_file: Option<PathBuf>,
    downloaded_sha256: Option<String>,
    install_on_quit: bool,
}

#[derive(Clone)]
pub struct DesktopUpdater {
    data_dir: PathBuf,
    prefs: Arc<StdMutex<DesktopPrefs>>,
    http: reqwest::Client,
    dl_http: reqwest::Client,
    inner: Arc<Mutex<InnerState>>,
}

fn is_allowed_release_url(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    matches!(
        url.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some(
            "github.com"
                | "api.github.com"
                | "objects.githubusercontent.com"
                | "release-assets.githubusercontent.com"
                | "raw.githubusercontent.com"
        )
    )
}

fn sanitize_installer_filename(asset_name: &str) -> Result<String, String> {
    let trimmed = asset_name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err("Invalid release installer filename".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_sha256_for_asset(manifest_text: &str, asset_name: &str) -> Option<String> {
    for line in manifest_text.lines() {
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        let Some(file) = parts.next() else { continue };
        let clean_file = file.trim_start_matches('*');
        if hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
            && (clean_file == asset_name
                || clean_file.rsplit('/').next() == Some(asset_name))
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn hex_sha256(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn describe_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("timed out")
        || lower.contains("reset")
    {
        return "Could not reach GitHub to check for updates.".to_string();
    }
    if lower.contains("429") || lower.contains("rate limit") {
        return "GitHub rate-limited the update check. Try again later.".to_string();
    }
    if lower.contains("404") {
        return "No published releases to update to yet.".to_string();
    }
    raw.lines().next().unwrap_or("Update failed").chars().take(200).collect()
}

fn strip_html_notes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        if ch == '<' {
            in_tag = true;
            continue;
        }
        if ch == '>' {
            in_tag = false;
            continue;
        }
        if !in_tag {
            out.push(ch);
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .trim()
        .chars()
        .take(4000)
        .collect()
}

fn parse_semver(v: &str) -> (u64, u64, u64) {
    let clean = v.trim().trim_start_matches('v');
    let main = clean.split('-').next().unwrap_or(clean);
    let mut parts = main.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn is_newer(candidate: &str, current: &str) -> bool {
    let clean_cand = candidate.trim().trim_start_matches('v');
    let clean_cur = current.trim().trim_start_matches('v');
    // Stable builds never auto-upgrade to pre-release tags (e.g. v2.0.1-rc.1).
    if clean_cand.contains('-') && !clean_cur.contains('-') {
        return false;
    }
    parse_semver(candidate) > parse_semver(current)
}

fn pick_platform_asset(assets: &[Value]) -> Option<(String, String, Option<u64>)> {
    let want_exts: &[&str] = if cfg!(target_os = "windows") {
        &["-setup.exe", ".msi", ".exe"]
    } else if cfg!(target_os = "macos") {
        &[".dmg", ".app.tar.gz"]
    } else {
        &[".appimage", ".deb"]
    };

    for ext in want_exts {
        if let Some(asset) = assets.iter().find(|a| {
            a.get("name")
                .and_then(|n| n.as_str())
                .is_some_and(|n| n.to_ascii_lowercase().ends_with(ext))
        }) {
            if let (Some(name), Some(url)) = (
                asset.get("name").and_then(|v| v.as_str()),
                asset.get("browser_download_url").and_then(|v| v.as_str()),
            ) {
                if Url::parse(url).is_ok_and(|u| is_allowed_release_url(&u)) {
                    let size = asset.get("size").and_then(|v| v.as_u64());
                    return Some((name.to_string(), url.to_string(), size));
                }
            }
        }
    }
    None
}

fn find_asset_url(assets: &[Value], exact_name: &str) -> Option<String> {
    assets.iter().find_map(|a| {
        let name = a.get("name").and_then(|v| v.as_str())?;
        if !name.eq_ignore_ascii_case(exact_name) {
            return None;
        }
        let url = a.get("browser_download_url").and_then(|v| v.as_str())?;
        Url::parse(url).ok().filter(is_allowed_release_url)?;
        Some(url.to_string())
    })
}

impl DesktopUpdater {
    pub fn new(data_dir: PathBuf, prefs: Arc<StdMutex<DesktopPrefs>>) -> Self {
        let strict_redirect = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 5 {
                return attempt.error("Too many update redirects");
            }
            if !is_allowed_release_url(attempt.url()) {
                return attempt.error("Blocked untrusted update redirect");
            }
            attempt.follow()
        });
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .redirect(strict_redirect)
            .user_agent("ProjektManga-Updater/2.0")
            .build()
            .expect("build updater http client");
        let dl_redirect = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 5 {
                return attempt.error("Too many update redirects");
            }
            if !is_allowed_release_url(attempt.url()) {
                return attempt.error("Blocked untrusted update redirect");
            }
            attempt.follow()
        });
        // Dedicated unlimited-duration streaming download client (30s connect, 90s idle read).
        let dl_http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(30))
            .read_timeout(std::time::Duration::from_secs(90))
            .redirect(dl_redirect)
            .user_agent("ProjektManga-Updater/2.0")
            .build()
            .expect("build updater download client");

        Self {
            data_dir,
            prefs,
            http,
            dl_http,
            inner: Arc::new(Mutex::new(InnerState {
                status: "idle".to_string(),
                current_version: env!("CARGO_PKG_VERSION").to_string(),
                available_version: None,
                download_percent: None,
                error: None,
                release_notes: None,
                changelog: None,
                changelog_pending: false,
                dismissed_version: None,
                download_url: None,
                download_asset_name: None,
                checksums_url: None,
                checksums_sig_url: None,
                download_bytes: None,
                downloaded_file: None,
                downloaded_sha256: None,
                install_on_quit: false,
            })),
        }
    }

    pub async fn state_json(&self) -> Value {
        let s = self.inner.lock().await;
        let skipped = self
            .prefs
            .lock()
            .ok()
            .and_then(|p| p.skipped_update_version.clone());
        let prompt = s.available_version.as_deref().is_some_and(|v| {
            s.dismissed_version.as_deref() != Some(v) && skipped.as_deref() != Some(v)
        });
        json!({
            "supported": true,
            "status": s.status,
            "currentVersion": s.current_version,
            "availableVersion": s.available_version,
            "downloadPercent": s.download_percent,
            "error": s.error,
            "releaseNotes": s.release_notes,
            "changelog": s.changelog,
            "changelogPending": s.changelog_pending,
            "prompt": prompt,
            "updateMode": "full",
            "downloadBytes": s.download_bytes,
        })
    }

    pub async fn check(&self) -> Value {
        {
            let mut s = self.inner.lock().await;
            s.status = "checking".to_string();
            s.error = None;
        }
        let resp = match self
            .http
            .get(RELEASES_LATEST_URL)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                let mut s = self.inner.lock().await;
                s.status = "error".to_string();
                s.error = Some(describe_error(&format!("HTTP {}", r.status().as_u16())));
                drop(s);
                return self.state_json().await;
            }
            Err(e) => {
                let mut s = self.inner.lock().await;
                s.status = "error".to_string();
                s.error = Some(describe_error(&e.to_string()));
                drop(s);
                return self.state_json().await;
            }
        };

        let Ok(rel) = resp.json::<Value>().await else {
            let mut s = self.inner.lock().await;
            s.status = "error".to_string();
            s.error = Some("Invalid GitHub release payload".to_string());
            drop(s);
            return self.state_json().await;
        };

        let tag = rel
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim_start_matches('v')
            .to_string();
        let notes = rel
            .get("body")
            .and_then(|v| v.as_str())
            .map(strip_html_notes)
            .filter(|b| !b.is_empty());
        let assets = rel
            .get("assets")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let asset = pick_platform_asset(&assets);
        let checksums_url = find_asset_url(&assets, "SHA256SUMS.txt");
        let checksums_sig_url = find_asset_url(&assets, "SHA256SUMS.txt.sig");

        let current = env!("CARGO_PKG_VERSION");
        if tag.is_empty() || !is_newer(&tag, current) {
            let mut s = self.inner.lock().await;
            s.status = "up-to-date".to_string();
            s.available_version = None;
            s.download_url = None;
            s.download_asset_name = None;
            s.checksums_url = None;
            s.checksums_sig_url = None;
            drop(s);
            return self.state_json().await;
        }

        let changelog = self.fetch_changelog(&tag).await;
        {
            let mut s = self.inner.lock().await;
            s.status = "available".to_string();
            s.available_version = Some(tag);
            s.release_notes = notes;
            s.changelog = changelog;
            s.changelog_pending = false;
            s.checksums_url = checksums_url;
            s.checksums_sig_url = checksums_sig_url;
            if let Some((name, url, bytes)) = asset {
                s.download_asset_name = Some(name);
                s.download_url = Some(url);
                s.download_bytes = bytes;
            }
        }
        self.state_json().await
    }

    async fn fetch_small_text(&self, url: &str) -> Result<Vec<u8>, String> {
        let parsed = Url::parse(url).map_err(|_| "Invalid release manifest URL".to_string())?;
        if !is_allowed_release_url(&parsed) {
            return Err("Untrusted release manifest URL".to_string());
        }
        let mut resp = self
            .http
            .get(parsed)
            .send()
            .await
            .map_err(|e| format!("Fetch release verification file failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Release verification file answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Read release verification file failed: {e}"))?
        {
            if chunk.len() > MAX_MANIFEST_BYTES.saturating_sub(buf.len()) {
                return Err("Release verification file too large".to_string());
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    async fn fetch_changelog(&self, version: &str) -> Option<Value> {
        let url = CHANGELOG_URL_TEMPLATE.replace("{version}", version);
        let resp = self.http.get(&url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: Value = resp.json().await.ok()?;
        let releases = body.get("releases")?.as_array()?;
        releases
            .iter()
            .find(|r| r.get("version").and_then(|v| v.as_str()) == Some(version))
            .cloned()
    }

    pub async fn download(&self) -> Value {
        let (url, asset_name, checksums_url, checksums_sig_url) = {
            let mut s = self.inner.lock().await;
            if s.status == "downloading" {
                drop(s);
                return self.state_json().await;
            }
            let Some(u) = s.download_url.clone() else {
                s.status = "error".to_string();
                s.error = Some("No downloadable installer found for this platform.".to_string());
                drop(s);
                return self.state_json().await;
            };
            let Some(name) = s.download_asset_name.clone() else {
                s.status = "error".to_string();
                s.error = Some("Missing release installer asset name.".to_string());
                drop(s);
                return self.state_json().await;
            };
            s.status = "downloading".to_string();
            s.download_percent = Some(0.0);
            s.error = None;
            (u, name, s.checksums_url.clone(), s.checksums_sig_url.clone())
        };

        let set_error = |msg: String| async {
            let mut s = self.inner.lock().await;
            // Match Electron updater.ts: keep status "available" when a release is known
            // so UpdatePrompt resets its updating spinner and re-opens to show the error.
            s.status = if s.available_version.is_some() {
                "available".to_string()
            } else {
                "error".to_string()
            };
            s.download_percent = None;
            s.error = Some(msg);
            drop(s);
            self.state_json().await
        };

        // Fail closed: require an embedded Ed25519 release signing key and a signed SHA256SUMS.txt.
        let Some(pubkey_pem) = UPDATE_SIGNING_PUBLIC_KEY.filter(|k| !k.trim().is_empty()) else {
            return set_error(
                "Automatic updates are disabled in unsigned builds. Download the release manually from GitHub."
                    .to_string(),
            )
            .await;
        };
        let (Some(sums_url), Some(sig_url)) = (checksums_url, checksums_sig_url) else {
            return set_error(
                "Release is missing SHA256SUMS.txt or its Ed25519 signature; refusing unsigned update."
                    .to_string(),
            )
            .await;
        };
        let sums_bytes = match self.fetch_small_text(&sums_url).await {
            Ok(b) => b,
            Err(e) => return set_error(e).await,
        };
        let sig_bytes = match self.fetch_small_text(&sig_url).await {
            Ok(b) => b,
            Err(e) => return set_error(e).await,
        };
        let sig_text = String::from_utf8_lossy(&sig_bytes);
        if let Err(e) = crypto::verify_ed25519_spki_pem(pubkey_pem, &sums_bytes, &sig_text) {
            return set_error(format!("Update signature verification failed: {e}")).await;
        }
        let sums_text = String::from_utf8_lossy(&sums_bytes);
        let Some(expected_sha256) = parse_sha256_for_asset(&sums_text, &asset_name) else {
            return set_error(format!(
                "Signed SHA256SUMS.txt does not list {asset_name}; refusing unverified installer."
            ))
            .await;
        };
        let fname = match sanitize_installer_filename(&asset_name) {
            Ok(n) => n,
            Err(e) => return set_error(e).await,
        };
        let parsed_url = match Url::parse(&url) {
            Ok(u) if is_allowed_release_url(&u) => u,
            _ => return set_error("Release download URL is not a trusted GitHub HTTPS URL.".to_string()).await,
        };

        let resp = match self.dl_http.get(parsed_url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => return set_error(describe_error(&format!("HTTP {}", r.status().as_u16()))).await,
            Err(e) => return set_error(describe_error(&e.to_string())).await,
        };

        let total_len = resp.content_length();
        if total_len.is_some_and(|n| n > MAX_INSTALLER_BYTES) {
            return set_error("Installer exceeds maximum permitted size.".to_string()).await;
        }
        let updates_dir = self.data_dir.join("updates");
        let _ = std::fs::create_dir_all(&updates_dir);
        let target = updates_dir.join(&fname);
        let partial = updates_dir.join(format!("{fname}.{}.part", pm_server::db::new_id()));
        let mut file = match tokio::fs::File::create(&partial).await {
            Ok(f) => f,
            Err(e) => return set_error(format!("Create installer file failed: {e}")).await,
        };

        let mut downloaded: u64 = 0;
        let mut hasher = Sha256::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    let _ = tokio::fs::remove_file(&partial).await;
                    return set_error(describe_error(&e.to_string())).await;
                }
            };
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_INSTALLER_BYTES {
                drop(file);
                let _ = tokio::fs::remove_file(&partial).await;
                return set_error("Installer exceeded maximum permitted size.".to_string()).await;
            }
            hasher.update(&chunk);
            if let Err(e) = file.write_all(&chunk).await {
                let _ = tokio::fs::remove_file(&partial).await;
                return set_error(format!("Write installer failed: {e}")).await;
            }
            if let Some(tot) = total_len.filter(|&t| t > 0) {
                let pct = ((downloaded as f64 / tot as f64) * 100.0).min(99.0).round();
                let mut s = self.inner.lock().await;
                s.download_percent = Some(pct);
            }
        }
        let _ = file.flush().await;
        drop(file);

        let actual_sha256 = hex_sha256(&hasher.finalize());
        if !crypto::constant_time_eq(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
            let _ = tokio::fs::remove_file(&partial).await;
            return set_error("Downloaded installer SHA-256 checksum did not match signed manifest.".to_string()).await;
        }

        if let Err(e) = tokio::fs::rename(&partial, &target).await {
            let _ = tokio::fs::remove_file(&partial).await;
            return set_error(format!("Finalize installer failed: {e}")).await;
        }

        {
            let mut s = self.inner.lock().await;
            s.status = "downloaded".to_string();
            s.download_percent = Some(100.0);
            s.downloaded_file = Some(target);
            s.downloaded_sha256 = Some(actual_sha256);
        }
        self.state_json().await
    }

    pub async fn arm_install_on_quit(&self) {
        let mut s = self.inner.lock().await;
        if s.downloaded_file.is_some() {
            s.install_on_quit = true;
        }
    }

    pub fn maybe_install_on_quit_blocking(&self, rt: &tokio::runtime::Runtime) {
        let should = rt.block_on(async {
            let mut s = self.inner.lock().await;
            if s.install_on_quit && s.downloaded_file.is_some() {
                s.install_on_quit = false;
                true
            } else {
                false
            }
        });
        if should {
            let _ = rt.block_on(self.install_now());
        }
    }

    pub async fn maybe_install_on_quit(&self) {
        let should = {
            let mut s = self.inner.lock().await;
            if s.install_on_quit && s.downloaded_file.is_some() {
                s.install_on_quit = false;
                true
            } else {
                false
            }
        };
        if should {
            let _ = self.install_now().await;
        }
    }

    pub async fn install_now(&self) -> Result<(), String> {
        let (path, expected_sha256) = {
            let mut s = self.inner.lock().await;
            s.install_on_quit = false;
            let p = s
                .downloaded_file
                .clone()
                .ok_or("No downloaded update ready to install.")?;
            let h = s
                .downloaded_sha256
                .clone()
                .ok_or("Missing verified checksum for downloaded update.")?;
            (p, h)
        };
        // Re-verify SHA-256 immediately before execution to prevent TOCTOU tampering.
        let path_for_hash = path.clone();
        let actual_sha256 = tokio::task::spawn_blocking(move || -> Result<String, String> {
            use std::io::Read;
            let mut f = std::fs::File::open(&path_for_hash)
                .map_err(|e| format!("Open installer for verification failed: {e}"))?;
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = f
                    .read(&mut buf)
                    .map_err(|e| format!("Read installer for verification failed: {e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            Ok(hex_sha256(&hasher.finalize()))
        })
        .await
        .map_err(|e| format!("Verify task failed: {e}"))??;
        if !crypto::constant_time_eq(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
            let _ = tokio::fs::remove_file(&path).await;
            return Err("Downloaded installer failed integrity verification before launch.".to_string());
        }
        #[cfg(target_os = "windows")]
        {
            let is_msi = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("msi"));
            if is_msi {
                std::process::Command::new("msiexec.exe")
                    .arg("/i")
                    .arg(&path)
                    .spawn()
                    .map_err(|e| format!("Launch MSI installer failed: {e}"))?;
            } else {
                std::process::Command::new(&path)
                    .spawn()
                    .map_err(|e| format!("Launch installer failed: {e}"))?;
            }
        }
        #[cfg(target_os = "macos")]
        {
            let mut child = std::process::Command::new("open")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Launch macOS installer failed: {e}"))?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let is_appimage = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("appimage"));
            if is_appimage {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&path) {
                    let mut perms = meta.permissions();
                    perms.set_mode(perms.mode() | 0o755);
                    let _ = std::fs::set_permissions(&path, perms);
                }
            }
            let mut child = std::process::Command::new("xdg-open")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Launch Linux installer failed: {e}"))?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Ok(())
    }

    pub async fn dismiss(&self, choice: &str) -> Value {
        let avail = {
            let mut s = self.inner.lock().await;
            s.dismissed_version = s.available_version.clone();
            s.available_version.clone()
        };
        if choice == "skip" {
            if let Some(v) = avail {
                if let Ok(mut prefs) = self.prefs.lock() {
                    prefs.skipped_update_version = Some(v);
                    save_prefs(&self.data_dir, &prefs);
                }
            }
        }
        self.state_json().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_url_allowlist_blocks_http_creds_and_untrusted_hosts() {
        for good in [
            "https://github.com/Zero0blanK/Projekt-Manga/releases/download/v2.0.0/setup.exe",
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            "https://release-assets.githubusercontent.com/a/b",
            "https://api.github.com/repos/Zero0blanK/Projekt-Manga/releases/latest",
        ] {
            assert!(
                is_allowed_release_url(&Url::parse(good).unwrap()),
                "should allow {good}"
            );
        }

        for bad in [
            "http://github.com/Zero0blanK/Projekt-Manga/releases/download/v2.0.0/setup.exe",
            "https://user:pass@github.com/file.exe",
            "https://evil-github.com/file.exe",
            "https://github.com.evil.test/file.exe",
            "file:///C:/Windows/System32/calc.exe",
        ] {
            assert!(
                !is_allowed_release_url(&Url::parse(bad).unwrap()),
                "should block {bad}"
            );
        }
    }

    #[test]
    fn sanitize_installer_filename_and_parse_sha256_manifest() {
        assert_eq!(
            sanitize_installer_filename("Projekt-Manga_2.0.0_x64-setup.exe").unwrap(),
            "Projekt-Manga_2.0.0_x64-setup.exe"
        );
        for bad in ["", "../setup.exe", "a/b.exe", r"a\b.exe", "setup.exe:ads", &"a".repeat(161)] {
            assert!(sanitize_installer_filename(bad).is_err(), "should reject {bad:?}");
        }

        let hash_a = "a".repeat(64);
        let hash_b = "B".repeat(64);
        let manifest = format!(
            "{hash_a} *Projekt-Manga_2.0.0_x64-setup.exe\n\
             {hash_b}  dist/Projekt-Manga_2.0.0_amd64.AppImage\n\
             notahash *bad.exe\n"
        );
        assert_eq!(
            parse_sha256_for_asset(&manifest, "Projekt-Manga_2.0.0_x64-setup.exe").as_deref(),
            Some(hash_a.as_str())
        );
        assert_eq!(
            parse_sha256_for_asset(&manifest, "Projekt-Manga_2.0.0_amd64.AppImage").as_deref(),
            Some("b".repeat(64).as_str())
        );
        assert!(parse_sha256_for_asset(&manifest, "bad.exe").is_none());
        assert!(parse_sha256_for_asset(&manifest, "missing.exe").is_none());
    }
}
