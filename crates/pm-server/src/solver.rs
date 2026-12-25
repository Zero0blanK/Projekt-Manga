//! Unified Cloudflare solver manager (FlareSolverr & Byparr) for ProMa-Engines.
//!
//! Handles:
//! - Persistent user preferences (`off` | `flaresolverr` | `byparr`, managed vs external FlareSolverr,
//!   separate saved URLs so toggling never loses configuration, timeout, and response fallback)
//! - URL normalization (strips trailing `/` and `/v1`, rejects non-HTTP(S) and embedded credentials)
//! - Managed FlareSolverr download (SHA-256 verified), ephemeral loopback port allocation (avoids
//!   `:8191` collisions with external Byparr/Docker), isolated `HOME`/`USERPROFILE`, and Windows
//!   process-tree cleanup so Chromium/chromedriver processes never leak
//! - Live connection tester (`GET /health` with `GET /` fallback) that detects Byparr vs FlareSolverr

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

pub const DEFAULT_SOLVER_URL: &str = "http://127.0.0.1:8191";
pub const DEFAULT_SOLVER_TIMEOUT_SECS: u64 = 120;

const FLARESOLVERR_VERSION: &str = "v3.5.2";
const FLARESOLVERR_REPO: &str = "FlareSolverr/FlareSolverr";
const BYPARR_REPO: &str = "ThePhaseless/Byparr";

#[derive(Debug, Clone)]
pub struct FlareSolverrRelease {
    pub version: &'static str,
    pub asset: &'static str,
    pub sha256: &'static str,
    pub size: u64,
    pub is_zip: bool,
}

pub fn platform_flaresolverr_release() -> Option<FlareSolverrRelease> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some(FlareSolverrRelease {
            version: FLARESOLVERR_VERSION,
            asset: "flaresolverr_windows_x64.zip",
            sha256: "309abd7c821546325ae6c509b40d969c5e39034be2314d21b3f5e0517feda7a7",
            size: 378_135_875,
            is_zip: true,
        })
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(FlareSolverrRelease {
            version: FLARESOLVERR_VERSION,
            asset: "flaresolverr_linux_x64.tar.gz",
            sha256: "84f6df48849b2e1742692841805c4f284118fe4e2798b49d3a78159e89a46a91",
            size: 262_840_948,
            is_zip: false,
        })
    } else {
        None
    }
}

fn default_provider() -> String {
    "off".to_string()
}

fn default_flaresolverr_mode() -> String {
    if platform_flaresolverr_release().is_some() {
        "managed".to_string()
    } else {
        "external".to_string()
    }
}

fn default_solver_url() -> String {
    DEFAULT_SOLVER_URL.to_string()
}

fn default_timeout_secs() -> u64 {
    DEFAULT_SOLVER_TIMEOUT_SECS
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProMaSolverConfig {
    /// `"off"` | `"flaresolverr"` | `"byparr"`
    #[serde(default = "default_provider")]
    pub provider: String,
    /// `"managed"` | `"external"` (when provider == `"flaresolverr"`)
    #[serde(default = "default_flaresolverr_mode")]
    pub flare_solverr_mode: String,
    #[serde(default = "default_solver_url")]
    pub flare_solverr_url: String,
    #[serde(default = "default_solver_url")]
    pub byparr_url: String,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default = "default_true")]
    pub as_response_fallback: bool,
}

impl Default for ProMaSolverConfig {
    fn default() -> Self {
        Self {
            provider: default_provider(),
            flare_solverr_mode: default_flaresolverr_mode(),
            flare_solverr_url: default_solver_url(),
            byparr_url: default_solver_url(),
            timeout_secs: default_timeout_secs(),
            as_response_fallback: true,
        }
    }
}

/// Validates and normalizes a FlareSolverr / Byparr base URL.
/// Strips trailing slashes and `/v1` (since Suwayomi appends `/v1` internally).
pub fn normalize_solver_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Solver URL cannot be empty.".to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "Enter a valid http:// or https:// solver URL (e.g. http://127.0.0.1:8191).".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Solver URL must use http:// or https://.".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("Solver URL must include a host.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Solver URL must not include embedded credentials.".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Solver URL must not include a query or fragment.".to_string());
    }
    let mut clean = trimmed.trim_end_matches('/').to_string();
    if clean.len() >= 3 && clean[clean.len() - 3..].eq_ignore_ascii_case("/v1") {
        clean.truncate(clean.len() - 3);
        clean = clean.trim_end_matches('/').to_string();
    }
    Ok(clean)
}

#[derive(Default)]
struct ManagedFlareSolverrProc {
    child: Option<Child>,
    live_url: Option<String>,
    downloading: bool,
    download_received: u64,
    download_total: Option<u64>,
    cancel: Option<Arc<AtomicBool>>,
    error: Option<String>,
}

#[derive(Clone)]
pub struct ProMaSolverManager {
    data_dir: PathBuf,
    anime_dir: PathBuf,
    http: reqwest::Client,
    download_http: reqwest::Client,
    proc: Arc<Mutex<ManagedFlareSolverrProc>>,
    lifecycle_lock: Arc<Mutex<()>>,
}

impl ProMaSolverManager {
    pub fn new(
        data_dir: PathBuf,
        anime_dir: PathBuf,
        http: reqwest::Client,
        download_http: reqwest::Client,
    ) -> Self {
        Self {
            data_dir,
            anime_dir,
            http,
            download_http,
            proc: Arc::new(Mutex::new(ManagedFlareSolverrProc::default())),
            lifecycle_lock: Arc::new(Mutex::new(())),
        }
    }

    fn config_path(&self) -> PathBuf {
        self.data_dir.join("proma-solver.json")
    }

    fn flaresolverr_root(&self) -> PathBuf {
        self.anime_dir.join("flaresolverr")
    }

    fn flaresolverr_pid_path(&self) -> PathBuf {
        self.flaresolverr_root().join("flaresolverr.pid")
    }

    pub fn load_config(&self) -> ProMaSolverConfig {
        let mut cfg: ProMaSolverConfig = std::fs::read_to_string(self.config_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if !matches!(cfg.provider.as_str(), "off" | "flaresolverr" | "byparr") {
            cfg.provider = "off".to_string();
        }
        if !matches!(cfg.flare_solverr_mode.as_str(), "managed" | "external") {
            cfg.flare_solverr_mode = default_flaresolverr_mode();
        }
        if platform_flaresolverr_release().is_none() && cfg.flare_solverr_mode == "managed" {
            cfg.flare_solverr_mode = "external".to_string();
        }
        cfg.timeout_secs = cfg.timeout_secs.clamp(15, 300);
        cfg
    }

    pub fn save_config(&self, cfg: &ProMaSolverConfig) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        if let Ok(raw) = serde_json::to_string_pretty(cfg) {
            let _ = std::fs::write(self.config_path(), raw);
        }
    }

    pub fn find_installed_flaresolverr(&self) -> Option<(PathBuf, String)> {
        let root = self.flaresolverr_root();
        let exe_name = if cfg!(windows) {
            "flaresolverr.exe"
        } else {
            "flaresolverr"
        };
        let rd = std::fs::read_dir(&root).ok()?;
        let mut versions: Vec<(String, PathBuf)> = Vec::new();
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.eq_ignore_ascii_case("home") || name.eq_ignore_ascii_case("staging") {
                continue;
            }
            if let Some(exe) = find_exe_recursive(&path, 3, exe_name) {
                versions.push((name.to_string(), exe));
            }
        }
        versions.sort_by(|a, b| parse_semver_tuple(&a.0).cmp(&parse_semver_tuple(&b.0)).then_with(|| a.0.cmp(&b.0)));
        versions.pop().map(|(ver, exe)| (exe, ver))
    }

    /// Returns the effective solver payload `(provider, Option<url>, timeout_secs, as_response_fallback)`
    /// to pass to ProMa-Engines. Starts managed FlareSolverr if configured and installed.
    pub async fn ensure_active_solver(&self) -> (String, Option<String>, u64, bool) {
        let cfg = self.load_config();
        match cfg.provider.as_str() {
            "byparr" => {
                self.stop_managed_flaresolverr().await;
                let url = normalize_solver_url(&cfg.byparr_url).ok();
                (
                    "byparr".to_string(),
                    url,
                    cfg.timeout_secs,
                    cfg.as_response_fallback,
                )
            }
            "flaresolverr" if cfg.flare_solverr_mode == "external" => {
                self.stop_managed_flaresolverr().await;
                let url = normalize_solver_url(&cfg.flare_solverr_url).ok();
                (
                    "flaresolverr".to_string(),
                    url,
                    cfg.timeout_secs,
                    cfg.as_response_fallback,
                )
            }
            "flaresolverr" => {
                let live = self.ensure_managed_flaresolverr_running().await;
                (
                    "flaresolverr".to_string(),
                    live,
                    cfg.timeout_secs,
                    cfg.as_response_fallback,
                )
            }
            _ => {
                self.stop_managed_flaresolverr().await;
                ("off".to_string(), None, cfg.timeout_secs, cfg.as_response_fallback)
            }
        }
    }

    /// Returns an extended HTTP timeout when a Cloudflare solver is active so requests don't
    /// time out prematurely before FlareSolverr / Byparr finishes.
    pub fn request_timeout(&self, base_secs: u64) -> Duration {
        let cfg = self.load_config();
        if cfg.provider != "off" {
            Duration::from_secs(base_secs.max(cfg.timeout_secs.saturating_add(25)))
        } else {
            Duration::from_secs(base_secs)
        }
    }

    pub async fn status_json(&self) -> Value {
        let cfg = self.load_config();
        let release = platform_flaresolverr_release();
        let installed = self.find_installed_flaresolverr().map(|(_, v)| v);
        let mut g = self.proc.lock().await;
        if let Some(ref mut child) = g.child {
            if matches!(child.try_wait(), Ok(Some(_))) {
                g.child = None;
                g.live_url = None;
            }
        }
        let running = g.child.is_some();
        json!({
            "provider": cfg.provider,
            "flareSolverrMode": cfg.flare_solverr_mode,
            "flareSolverrUrl": cfg.flare_solverr_url,
            "byparrUrl": cfg.byparr_url,
            "timeoutSecs": cfg.timeout_secs,
            "asResponseFallback": cfg.as_response_fallback,
            "managedFlareSolverr": {
                "supported": release.is_some(),
                "installed": installed,
                "running": running,
                "downloading": g.downloading,
                "downloadReceived": g.download_received,
                "downloadTotal": g.download_total,
                "downloadBytes": release.as_ref().map(|r| r.size),
                "error": g.error,
                "license": {
                    "name": "FlareSolverr",
                    "license": "MIT",
                    "url": format!("https://github.com/{FLARESOLVERR_REPO}/blob/master/LICENSE"),
                },
            },
            "byparr": {
                "defaultUrl": DEFAULT_SOLVER_URL,
                "license": {
                    "name": "Byparr",
                    "license": "MIT",
                    "url": format!("https://github.com/{BYPARR_REPO}/blob/main/LICENSE"),
                },
            },
        })
    }

    /// Updates persisted solver settings, validates URLs, and stops managed FlareSolverr if no
    /// longer selected.
    pub async fn update_settings(&self, patch: &Value) -> Result<ProMaSolverConfig, String> {
        let mut cfg = self.load_config();
        if let Some(p) = patch.get("provider").and_then(|v| v.as_str()) {
            let p = p.trim().to_ascii_lowercase();
            if !matches!(p.as_str(), "off" | "flaresolverr" | "byparr") {
                return Err("Solver provider must be 'off', 'flaresolverr', or 'byparr'.".to_string());
            }
            cfg.provider = p;
        }
        if let Some(m) = patch
            .get("flare_solverr_mode")
            .or_else(|| patch.get("flareSolverrMode"))
            .and_then(|v| v.as_str())
        {
            let m = m.trim().to_ascii_lowercase();
            if !matches!(m.as_str(), "managed" | "external") {
                return Err("FlareSolverr mode must be 'managed' or 'external'.".to_string());
            }
            if m == "managed" && platform_flaresolverr_release().is_none() {
                return Err(
                    "Built-in FlareSolverr is only published for Windows and Linux x64. Use External URL instead."
                        .to_string(),
                );
            }
            cfg.flare_solverr_mode = m;
        }
        if let Some(u) = patch
            .get("flare_solverr_url")
            .or_else(|| patch.get("flareSolverrUrl"))
            .and_then(|v| v.as_str())
        {
            cfg.flare_solverr_url = normalize_solver_url(u)?;
        }
        if let Some(u) = patch
            .get("byparr_url")
            .or_else(|| patch.get("byparrUrl"))
            .and_then(|v| v.as_str())
        {
            cfg.byparr_url = normalize_solver_url(u)?;
        }
        if let Some(t) = patch
            .get("timeout_secs")
            .or_else(|| patch.get("timeoutSecs"))
            .and_then(|v| v.as_u64())
        {
            cfg.timeout_secs = t.clamp(15, 300);
        }
        if let Some(fb) = patch
            .get("as_response_fallback")
            .or_else(|| patch.get("asResponseFallback"))
            .and_then(|v| v.as_bool())
        {
            cfg.as_response_fallback = fb;
        }

        // Validate active external URL when enabled.
        if cfg.provider == "byparr" {
            cfg.byparr_url = normalize_solver_url(&cfg.byparr_url)?;
        } else if cfg.provider == "flaresolverr" && cfg.flare_solverr_mode == "external" {
            cfg.flare_solverr_url = normalize_solver_url(&cfg.flare_solverr_url)?;
        }

        self.save_config(&cfg);
        if cfg.provider != "flaresolverr" || cfg.flare_solverr_mode != "managed" {
            self.stop_managed_flaresolverr().await;
        }
        Ok(cfg)
    }

    pub async fn ensure_managed_flaresolverr_running(&self) -> Option<String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        {
            let mut g = self.proc.lock().await;
            if let Some(ref mut ch) = g.child {
                if matches!(ch.try_wait(), Ok(None)) {
                    if let Some(ref u) = g.live_url {
                        return Some(u.clone());
                    }
                } else {
                    g.child = None;
                    g.live_url = None;
                }
            }
        }

        let Some((exe, _ver)) = self.find_installed_flaresolverr() else {
            return None;
        };
        let port = match find_free_loopback_port() {
            Some(p) => p,
            None => {
                self.proc.lock().await.error =
                    Some("Could not allocate a local loopback port for FlareSolverr.".to_string());
                return None;
            }
        };

        cleanup_pid_tree(&self.flaresolverr_pid_path());
        let home = self.flaresolverr_root().join("home");
        let _ = std::fs::create_dir_all(&home);

        let mut cmd = Command::new(&exe);
        if let Some(parent) = exe.parent() {
            cmd.current_dir(parent);
        }
        cmd.env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("LOG_LEVEL", "info")
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.proc.lock().await.error = Some(format!("Failed to start FlareSolverr: {e}"));
                return None;
            }
        };
        if let Some(pid) = child.id() {
            let _ = std::fs::write(self.flaresolverr_pid_path(), pid.to_string());
        }
        let url = format!("http://127.0.0.1:{port}");
        {
            let mut g = self.proc.lock().await;
            g.child = Some(child);
            g.live_url = Some(url.clone());
            g.error = None;
        }

        let deadline = Instant::now() + Duration::from_secs(45);
        while Instant::now() < deadline {
            {
                let mut g = self.proc.lock().await;
                if let Some(ref mut ch) = g.child {
                    if let Ok(Some(exit)) = ch.try_wait() {
                        g.child = None;
                        g.live_url = None;
                        g.error = Some(format!("FlareSolverr exited during startup ({exit})."));
                        return None;
                    }
                } else {
                    return None;
                }
            }
            if let Ok(resp) = self
                .http
                .get(format!("{url}/health"))
                .timeout(Duration::from_secs(3))
                .send()
                .await
            {
                if resp.status().is_success() {
                    return Some(url);
                }
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }

        self.stop_managed_flaresolverr_locked().await;
        self.proc.lock().await.error = Some("FlareSolverr didn't become ready in time.".to_string());
        None
    }

    async fn stop_managed_flaresolverr_locked(&self) {
        let pid_path = self.flaresolverr_pid_path();
        {
            let mut g = self.proc.lock().await;
            if let Some(ref flag) = g.cancel {
                flag.store(true, Ordering::Relaxed);
            }
            if let Some(ref mut child) = g.child {
                let _ = child.kill().await;
            }
            g.child = None;
            g.live_url = None;
        }
        cleanup_pid_tree(&pid_path);
    }

    pub async fn stop_managed_flaresolverr(&self) {
        let _lifecycle = self.lifecycle_lock.lock().await;
        self.stop_managed_flaresolverr_locked().await;
    }

    pub async fn install_managed_flaresolverr<F, Fut>(&self, on_installed: F) -> Result<(), String>
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send,
    {
        let rel = platform_flaresolverr_release().ok_or_else(|| {
            "Built-in FlareSolverr is only available for Windows and Linux x64. Switch FlareSolverr mode to External URL or use Byparr."
                .to_string()
        })?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut g = self.proc.lock().await;
            if g.downloading {
                return Ok(());
            }
            g.downloading = true;
            g.download_received = 0;
            g.download_total = Some(rel.size);
            g.cancel = Some(Arc::clone(&cancel));
            g.error = None;
        }

        let dl_http = self.download_http.clone();
        let proc_arc = Arc::clone(&self.proc);
        let root = self.flaresolverr_root();
        let mgr = self.clone();

        tokio::spawn(async move {
            let res: Result<(), String> = async {
                let staging = root.join("staging");
                let _ = tokio::fs::create_dir_all(&staging).await;
                let archive_path = staging.join(rel.asset);
                let url = format!(
                    "https://github.com/{FLARESOLVERR_REPO}/releases/download/{}/{}",
                    rel.version, rel.asset
                );

                let mut resp = dl_http
                    .get(&url)
                    .header("Accept", "application/octet-stream")
                    .send()
                    .await
                    .map_err(|e| format!("Download FlareSolverr: {e}"))?;
                if !resp.status().is_success() {
                    return Err(format!(
                        "FlareSolverr download failed with HTTP {}",
                        resp.status().as_u16()
                    ));
                }
                if let Some(len) = resp.content_length() {
                    proc_arc.lock().await.download_total = Some(len);
                }

                let mut file = tokio::fs::File::create(&archive_path)
                    .await
                    .map_err(|e| format!("Create FlareSolverr temp archive: {e}"))?;
                let mut hasher = Sha256::new();
                let mut received: u64 = 0;
                let mut last_tick = Instant::now();

                while let Some(chunk) = resp
                    .chunk()
                    .await
                    .map_err(|e| format!("Read FlareSolverr download: {e}"))?
                {
                    if cancel.load(Ordering::Relaxed) {
                        drop(file);
                        let _ = tokio::fs::remove_file(&archive_path).await;
                        return Err("Download cancelled".to_string());
                    }
                    hasher.update(&chunk);
                    received = received.saturating_add(chunk.len() as u64);
                    if received > rel.size.saturating_add(16 * 1024 * 1024) {
                        drop(file);
                        let _ = tokio::fs::remove_file(&archive_path).await;
                        return Err("FlareSolverr download exceeded expected size limit".to_string());
                    }
                    file.write_all(&chunk)
                        .await
                        .map_err(|e| format!("Write FlareSolverr archive: {e}"))?;
                    if last_tick.elapsed() >= Duration::from_millis(150) {
                        proc_arc.lock().await.download_received = received;
                        last_tick = Instant::now();
                    }
                }
                file.flush()
                    .await
                    .map_err(|e| format!("Flush FlareSolverr archive: {e}"))?;
                drop(file);
                proc_arc.lock().await.download_received = received;

                let actual_sha = hex_lower(&hasher.finalize());
                if actual_sha != rel.sha256 {
                    let _ = tokio::fs::remove_file(&archive_path).await;
                    return Err("FlareSolverr SHA-256 verification failed.".to_string());
                }

                let target_dir = root.join(rel.version);
                let _ = tokio::fs::remove_dir_all(&target_dir).await;
                if rel.is_zip {
                    let arch = archive_path.clone();
                    let tgt = target_dir.clone();
                    tokio::task::spawn_blocking(move || unpack_zip(&arch, &tgt))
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
                        .map_err(|e| format!("Extract FlareSolverr tar.gz: {e}"))?;
                    if !status.success() {
                        return Err("Failed to extract FlareSolverr archive.".to_string());
                    }
                }
                let _ = tokio::fs::remove_dir_all(&staging).await;

                // Activate FlareSolverr (managed) in persisted config.
                let mut cfg = mgr.load_config();
                cfg.provider = "flaresolverr".to_string();
                cfg.flare_solverr_mode = "managed".to_string();
                mgr.save_config(&cfg);
                Ok(())
            }
            .await;

            let ok = {
                let mut g = proc_arc.lock().await;
                g.downloading = false;
                g.cancel = None;
                match res {
                    Ok(()) => {
                        g.error = None;
                        true
                    }
                    Err(msg) => {
                        if !cancel.load(Ordering::Relaxed) {
                            g.error = Some(msg);
                        }
                        false
                    }
                }
            };
            if ok {
                on_installed().await;
            }
        });
        Ok(())
    }

    pub async fn uninstall_managed_flaresolverr(&self) {
        self.stop_managed_flaresolverr().await;
        let _ = std::fs::remove_dir_all(self.flaresolverr_root());
        let mut cfg = self.load_config();
        if cfg.provider == "flaresolverr" && cfg.flare_solverr_mode == "managed" {
            cfg.provider = "off".to_string();
            self.save_config(&cfg);
        }
        self.proc.lock().await.error = None;
    }

    /// Tests connectivity to either an explicitly passed solver URL or the active configured solver.
    /// Probes `/health` first and falls back to `/` to support both Byparr and FlareSolverr.
    pub async fn test_connection(
        &self,
        override_provider: Option<&str>,
        override_url: Option<&str>,
    ) -> Result<Value, String> {
        let cfg = self.load_config();
        let expected_provider = override_provider
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_else(|| cfg.provider.clone());

        let target_url = if let Some(u) = override_url.filter(|s| !s.trim().is_empty()) {
            normalize_solver_url(u)?
        } else {
            match expected_provider.as_str() {
                "byparr" => normalize_solver_url(&cfg.byparr_url)?,
                "flaresolverr" if cfg.flare_solverr_mode == "external" => {
                    normalize_solver_url(&cfg.flare_solverr_url)?
                }
                "flaresolverr" => self
                    .ensure_managed_flaresolverr_running()
                    .await
                    .ok_or_else(|| {
                        "Built-in FlareSolverr is not running. Install it or switch to External URL."
                            .to_string()
                    })?,
                _ => return Err("Select FlareSolverr or Byparr before testing.".to_string()),
            }
        };

        let start = Instant::now();
        let mut last_err = String::new();
        let mut response_json: Option<Value> = None;
        let mut response_text = String::new();

        for path in ["/health", "/"] {
            let probe_url = format!("{target_url}{path}");
            match self
                .http
                .get(&probe_url)
                .timeout(Duration::from_secs(8))
                .send()
                .await
            {
                Ok(mut resp) if resp.status().is_success() => {
                    let mut buf = Vec::new();
                    while let Ok(Some(chunk)) = resp.chunk().await {
                        let take = (64 * 1024usize).saturating_sub(buf.len());
                        if take == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..chunk.len().min(take)]);
                    }
                    response_text = String::from_utf8_lossy(&buf).into_owned();
                    response_json = serde_json::from_str::<Value>(&response_text).ok();
                    last_err.clear();
                    break;
                }
                Ok(resp) => {
                    last_err = format!("Solver at {probe_url} answered HTTP {}", resp.status().as_u16());
                }
                Err(e) => {
                    last_err = format!("Could not reach {target_url}: {e}");
                }
            }
        }

        if !last_err.is_empty() {
            let mut hint = last_err;
            if target_url.contains("localhost") {
                hint.push_str(" (Tip: try http://127.0.0.1:8191 instead of localhost on Windows.)");
            } else if expected_provider == "byparr" {
                hint.push_str(" Make sure Byparr is running (e.g. Docker container on port 8191).");
            }
            return Err(hint);
        }

        let latency_ms = start.elapsed().as_millis() as u64;
        let msg = response_json
            .as_ref()
            .and_then(|v| {
                v.get("msg")
                    .or_else(|| v.get("message"))
                    .or_else(|| v.get("status"))
                    .and_then(|s| s.as_str())
            })
            .unwrap_or("")
            .to_string();
        let version = response_json
            .as_ref()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()))
            .map(ToString::to_string);

        let combined = format!("{msg} {response_text}").to_ascii_lowercase();
        let detected = if combined.contains("byparr") {
            "byparr"
        } else if combined.contains("flaresolverr") {
            "flaresolverr"
        } else {
            "unknown"
        };

        let warning = if detected != "unknown"
            && matches!(expected_provider.as_str(), "byparr" | "flaresolverr")
            && detected != expected_provider
        {
            Some(format!(
                "Detected {detected} at this URL (compatible with the FlareSolverr /v1 API)."
            ))
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "url": target_url,
            "detectedProvider": detected,
            "version": version,
            "message": if msg.is_empty() { "Solver is reachable".to_string() } else { msg },
            "latencyMs": latency_ms,
            "warning": warning,
        }))
    }
}

fn find_free_loopback_port() -> Option<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").ok()?;
    Some(listener.local_addr().ok()?.port())
}

fn find_exe_recursive(dir: &Path, depth: usize, target: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.is_file()
            && p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case(target))
        {
            return Some(p);
        }
        if p.is_dir() && depth > 0 {
            subdirs.push(p);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_exe_recursive(&sub, depth - 1, target) {
            return Some(found);
        }
    }
    None
}

fn unpack_zip(zip_path: &Path, target_dir: &Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| format!("Open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Read zip: {e}"))?;
    std::fs::create_dir_all(target_dir).map_err(|e| format!("Create dir: {e}"))?;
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

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn parse_semver_tuple(raw: &str) -> (u64, u64, u64) {
    let clean = raw.trim().trim_start_matches('v').split('-').next().unwrap_or("");
    let mut parts = clean.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn pid_matches_flaresolverr(pid: u32) -> bool {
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
        String::from_utf8_lossy(&out.stdout)
            .to_ascii_lowercase()
            .contains("flaresolverr")
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string(format!("/proc/{pid}/cmdline"))
            .map(|c| c.to_ascii_lowercase().contains("flaresolverr"))
            .unwrap_or(false)
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .output()
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .to_ascii_lowercase()
                    .contains("flaresolverr")
            })
            .unwrap_or(false)
    }
}

fn cleanup_pid_tree(pid_path: &Path) {
    let Ok(raw) = std::fs::read_to_string(pid_path) else {
        return;
    };
    let Ok(pid) = raw.trim().parse::<u32>() else {
        let _ = std::fs::remove_file(pid_path);
        return;
    };
    if pid == 0 || pid == std::process::id() || !pid_matches_flaresolverr(pid) {
        let _ = std::fs::remove_file(pid_path);
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // `/T` terminates Chromium / chromedriver child processes along with FlareSolverr.
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/T", "/F", "/PID", &pid.to_string()])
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
