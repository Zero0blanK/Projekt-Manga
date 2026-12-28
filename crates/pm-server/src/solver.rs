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
use std::collections::VecDeque;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

mod connection_check;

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
    let mut clean = parsed.as_str().trim_end_matches('/').to_string();
    if clean.len() >= 3 && clean[clean.len() - 3..].eq_ignore_ascii_case("/v1") {
        clean.truncate(clean.len() - 3);
        clean = clean.trim_end_matches('/').to_string();
    }
    Ok(clean)
}

#[derive(Default)]
struct ManagedFlareSolverrProc {
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<WindowsJobObject>,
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
    checks: connection_check::ConnectionChecks,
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
            checks: connection_check::ConnectionChecks::default(),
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
            let lower = name.to_ascii_lowercase();
            if lower == "home" || lower.starts_with("home-") || lower == "staging" {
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

        let root = self.flaresolverr_root();
        let pid_path = self.flaresolverr_pid_path();
        tokio::task::spawn_blocking({
            let root = root.clone();
            let pid_path = pid_path.clone();
            move || {
                cleanup_pid_tree(&pid_path);
                cleanup_orphaned_flaresolverr_processes(&root);
            }
        })
        .await
        .ok();

        let home = prepare_flaresolverr_home(&root);
        let appdata = home.join("appdata").join("roaming");
        let local_appdata = home.join("appdata").join("local");
        let _ = std::fs::create_dir_all(&appdata);
        let _ = std::fs::create_dir_all(&local_appdata);

        let mut cmd = Command::new(&exe);
        if let Some(parent) = exe.parent() {
            cmd.current_dir(parent);
        }
        cmd.env("HOST", "127.0.0.1")
            .env("PORT", port.to_string())
            .env("LOG_LEVEL", "info")
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.env("APPDATA", &appdata)
                .env("LOCALAPPDATA", &local_appdata);
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.proc.lock().await.error = Some(format!("Failed to start FlareSolverr: {e}"));
                return None;
            }
        };
        #[cfg(windows)]
        let job = child.id().and_then(WindowsJobObject::attach_pid);
        if let Some(pid) = child.id() {
            let _ = std::fs::write(&pid_path, pid.to_string());
        }

        let output_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::with_capacity(32)));
        if let Some(stdout) = child.stdout.take() {
            spawn_output_collector(stdout, Arc::clone(&output_tail));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_output_collector(stderr, Arc::clone(&output_tail));
        }

        let url = format!("http://127.0.0.1:{port}");
        {
            let mut g = self.proc.lock().await;
            g.child = Some(child);
            #[cfg(windows)]
            {
                g.job = job;
            }
            g.live_url = Some(url.clone());
            g.error = None;
        }

        let deadline = Instant::now() + Duration::from_secs(45);
        while Instant::now() < deadline {
            let exited = {
                let mut g = self.proc.lock().await;
                if let Some(ref mut ch) = g.child {
                    match ch.try_wait() {
                        Ok(Some(exit)) => {
                            g.child = None;
                            #[cfg(windows)]
                            {
                                g.job = None;
                            }
                            g.live_url = None;
                            Some(exit)
                        }
                        _ => None,
                    }
                } else {
                    return None;
                }
            };
            if let Some(exit) = exited {
                // Give piped stdout/stderr collectors a moment to flush the final traceback lines.
                tokio::time::sleep(Duration::from_millis(120)).await;
                let detail = summarize_startup_error(&output_tail).await;
                let msg = match detail {
                    Some(line) => format!("FlareSolverr exited during startup ({exit}): {line}"),
                    None => format!("FlareSolverr exited during startup ({exit})."),
                };
                self.proc.lock().await.error = Some(msg);
                let root_cleanup = root.clone();
                let pid_cleanup = pid_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    cleanup_pid_tree(&pid_cleanup);
                    cleanup_orphaned_flaresolverr_processes(&root_cleanup);
                })
                .await;
                return None;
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

        let detail = summarize_startup_error(&output_tail).await;
        self.stop_managed_flaresolverr_locked().await;
        self.proc.lock().await.error = Some(match detail {
            Some(line) => format!("FlareSolverr didn't become ready in time: {line}"),
            None => "FlareSolverr didn't become ready in time.".to_string(),
        });
        None
    }

    async fn stop_managed_flaresolverr_locked(&self) {
        let pid_path = self.flaresolverr_pid_path();
        let root = self.flaresolverr_root();
        let live_pid = {
            let g = self.proc.lock().await;
            if let Some(ref flag) = g.cancel {
                flag.store(true, Ordering::Relaxed);
            }
            g.child.as_ref().and_then(|c| c.id())
        };
        // Kill the process tree BEFORE `child.kill()` so `taskkill /T` still sees the parent PID
        // and terminates child `chromedriver` / `chrome` processes together.
        let _ = tokio::task::spawn_blocking({
            let pid_path = pid_path.clone();
            move || {
                if let Some(pid) = live_pid {
                    kill_process_tree(pid);
                }
                cleanup_pid_tree(&pid_path);
            }
        })
        .await;
        {
            let mut g = self.proc.lock().await;
            #[cfg(windows)]
            {
                // Dropping the Windows Job Object guarantees any remaining tree members exit.
                g.job = None;
            }
            if let Some(ref mut child) = g.child {
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
            g.child = None;
            g.live_url = None;
        }
        let _ = tokio::task::spawn_blocking(move || {
            cleanup_orphaned_flaresolverr_processes(&root);
        })
        .await;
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

                mgr.stop_managed_flaresolverr().await;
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
                "flaresolverr" => match self.ensure_managed_flaresolverr_running().await {
                    Some(url) => url,
                    None => {
                        let detail = self.proc.lock().await.error.clone();
                        return Err(detail.unwrap_or_else(|| {
                            "Built-in FlareSolverr is not running. Install it or switch to External URL."
                                .to_string()
                        }));
                    }
                },
                _ => return Err("Select FlareSolverr or Byparr before testing.".to_string()),
            }
        };

        self.checks.run(&self.http, expected_provider, target_url).await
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

fn kill_process_tree(pid: u32) {
    if pid == 0 || pid == std::process::id() {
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
    kill_process_tree(pid);
    let _ = std::fs::remove_file(pid_path);
}

fn normalize_path_for_prefix(p: &Path) -> String {
    let canonical = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let mut s = canonical.to_string_lossy().into_owned();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped.to_string();
    }
    #[cfg(windows)]
    {
        s = s.replace('/', "\\").to_ascii_lowercase();
    }
    s.trim_end_matches(['\\', '/']).to_string()
}

fn is_flaresolverr_managed_exe_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "flaresolverr"
            | "flaresolverr.exe"
            | "chromedriver"
            | "chromedriver.exe"
            | "undetected_chromedriver"
            | "undetected_chromedriver.exe"
            | "chrome"
            | "chrome.exe"
            | "chromium"
            | "chromium.exe"
    )
}

/// Terminates any orphaned FlareSolverr / chromedriver / Chromium processes whose executable
/// path resides inside our managed `flaresolverr` root directory, releasing file locks on
/// `undetected_chromedriver/chromedriver.exe` without touching any user browser.
pub(crate) fn cleanup_orphaned_flaresolverr_processes(root: &Path) {
    if !root.exists() {
        return;
    }
    let root_prefix = normalize_path_for_prefix(root);
    if root_prefix.is_empty() {
        return;
    }
    #[cfg(windows)]
    {
        cleanup_orphaned_windows(&root_prefix);
    }
    #[cfg(target_os = "linux")]
    {
        cleanup_orphaned_linux(&root_prefix);
    }
}

#[cfg(windows)]
fn cleanup_orphaned_windows(root_prefix: &str) {
    use std::ffi::c_void;

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const SYNCHRONIZE: u32 = 0x0010_0000;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
        fn Process32FirstW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            h_process: Handle,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn TerminateProcess(h_process: Handle, u_exit_code: u32) -> i32;
        fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    let prefix_with_sep = format!("{root_prefix}\\");
    let self_pid = std::process::id();

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return;
        }
        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
        let mut matched_pids = Vec::new();

        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let pid = entry.th32_process_id;
                if pid != 0 && pid != self_pid {
                    let nul = entry
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.sz_exe_file.len());
                    let exe_name = String::from_utf16_lossy(&entry.sz_exe_file[..nul]);
                    if is_flaresolverr_managed_exe_name(&exe_name) {
                        let proc_h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                        if !proc_h.is_null() {
                            let mut buf = [0u16; 1024];
                            let mut size = buf.len() as u32;
                            if QueryFullProcessImageNameW(proc_h, 0, buf.as_mut_ptr(), &mut size) != 0
                                && size > 0
                            {
                                let full = String::from_utf16_lossy(&buf[..size as usize]);
                                let norm = full
                                    .strip_prefix(r"\\?\")
                                    .unwrap_or(&full)
                                    .replace('/', "\\")
                                    .to_ascii_lowercase();
                                if norm.starts_with(&prefix_with_sep) {
                                    matched_pids.push(pid);
                                }
                            }
                            CloseHandle(proc_h);
                        }
                    }
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);

        let mut wait_handles = Vec::new();
        for pid in matched_pids {
            let h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, 0, pid);
            if !h.is_null() {
                let _ = TerminateProcess(h, 1);
                wait_handles.push(h);
            }
        }
        for h in wait_handles {
            let _ = WaitForSingleObject(h, 2_000);
            CloseHandle(h);
        }
    }
}

#[cfg(target_os = "linux")]
fn cleanup_orphaned_linux(root_prefix: &str) {
    let prefix_with_sep = format!("{root_prefix}/");
    let self_pid = std::process::id();
    let Ok(rd) = std::fs::read_dir("/proc") else {
        return;
    };
    for entry in rd.flatten() {
        let Some(pid_str) = entry.file_name().to_str().map(ToString::to_string) else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid == 0 || pid == self_pid {
            continue;
        }
        let Ok(exe) = std::fs::read_link(entry.path().join("exe")) else {
            continue;
        };
        let exe_str = exe.to_string_lossy();
        let trimmed = exe_str.strip_suffix(" (deleted)").unwrap_or(&exe_str);
        let file_name = Path::new(trimmed)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");
        if trimmed.starts_with(&prefix_with_sep) && is_flaresolverr_managed_exe_name(file_name) {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
}

#[cfg(windows)]
struct WindowsJobObject {
    handle: *mut std::ffi::c_void,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobObject {}
#[cfg(windows)]
unsafe impl Sync for WindowsJobObject {}

#[cfg(windows)]
impl WindowsJobObject {
    /// Creates a Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and
    /// assigns `pid` to it so `flaresolverr.exe`, `chromedriver.exe`, and `chrome.exe` are
    /// terminated atomically by the kernel whenever the job handle closes (or `pm-server` exits).
    fn attach_pid(pid: u32) -> Option<Self> {
        use std::ffi::c_void;

        type Handle = *mut c_void;
        const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
        const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
        const PROCESS_SET_QUOTA: u32 = 0x0100;
        const PROCESS_TERMINATE: u32 = 0x0001;

        #[repr(C)]
        #[derive(Default)]
        struct IoCounters {
            read_operation_count: u64,
            write_operation_count: u64,
            other_operation_count: u64,
            read_transfer_count: u64,
            write_transfer_count: u64,
            other_transfer_count: u64,
        }

        #[repr(C)]
        #[derive(Default)]
        struct JobObjectBasicLimitInformation {
            per_process_user_time_limit: i64,
            per_job_user_time_limit: i64,
            limit_flags: u32,
            minimum_working_set_size: usize,
            maximum_working_set_size: usize,
            active_process_limit: u32,
            affinity: usize,
            priority_class: u32,
            scheduling_class: u32,
        }

        #[repr(C)]
        #[derive(Default)]
        struct JobObjectExtendedLimitInformation {
            basic_limit_information: JobObjectBasicLimitInformation,
            io_info: IoCounters,
            process_memory_limit: usize,
            job_memory_limit: usize,
            peak_process_memory_used: usize,
            peak_job_memory_used: usize,
        }

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
            fn SetInformationJobObject(
                h_job: Handle,
                job_object_information_class: u32,
                lp_job_object_information: *const c_void,
                cb_job_object_information_length: u32,
            ) -> i32;
            fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
            fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
            fn CloseHandle(h_object: Handle) -> i32;
        }

        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            let proc_h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc_h.is_null() {
                CloseHandle(job);
                return None;
            }
            let assigned = AssignProcessToJobObject(job, proc_h);
            CloseHandle(proc_h);
            if assigned == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobObject {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
        }
        if !self.handle.is_null() {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

fn clear_readonly_recursive(path: &Path) {
    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    if path.is_dir() {
        if let Ok(rd) = std::fs::read_dir(path) {
            for entry in rd.flatten() {
                clear_readonly_recursive(&entry.path());
            }
        }
    }
}

/// Prepares an isolated `HOME`/`USERPROFILE` directory for FlareSolverr, removing any stale
/// `undetected_chromedriver` binary so `shutil.copy` never hits `PermissionError`. If the
/// default `home` is still locked by an external process (e.g. AV scanner), falls back to a
/// fresh `home-<id>` directory and prunes older unlocked fallback directories.
pub(crate) fn prepare_flaresolverr_home(root: &Path) -> PathBuf {
    // Best-effort cleanup of older fallback home-* folders from previous runs.
    if let Ok(rd) = std::fs::read_dir(root) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.to_ascii_lowercase().starts_with("home-"))
            {
                clear_readonly_recursive(&p);
                let _ = std::fs::remove_dir_all(&p);
            }
        }
    }

    let default_home = root.join("home");
    let uc_dirs = [
        default_home
            .join("appdata")
            .join("roaming")
            .join("undetected_chromedriver"),
        default_home
            .join(".local")
            .join("share")
            .join("undetected_chromedriver"),
    ];
    let mut locked = false;
    for uc in &uc_dirs {
        if uc.exists() {
            clear_readonly_recursive(uc);
            if std::fs::remove_dir_all(uc).is_err() {
                locked = true;
            }
        }
    }

    let chosen = if locked {
        root.join(format!("home-{}", crate::db::new_id()))
    } else {
        default_home
    };
    let _ = std::fs::create_dir_all(&chosen);
    chosen
}

fn spawn_output_collector<R>(reader: R, tail: Arc<Mutex<VecDeque<String>>>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let clipped = if trimmed.len() > 260 {
                let mut end = 260;
                while !trimmed.is_char_boundary(end) {
                    end -= 1;
                }
                format!("{}...", &trimmed[..end])
            } else {
                trimmed.to_string()
            };
            let mut g = tail.lock().await;
            while g.len() >= 30 {
                g.pop_front();
            }
            g.push_back(clipped);
        }
    });
}

async fn summarize_startup_error(tail: &Arc<Mutex<VecDeque<String>>>) -> Option<String> {
    let lines = tail.lock().await;
    if lines.is_empty() {
        return None;
    }
    // Prefer the most informative exception / error line over the PyInstaller wrapper footer.
    for line in lines.iter().rev() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("failed to execute script") {
            continue;
        }
        if lower.contains("permissionerror")
            || lower.contains("exception:")
            || lower.contains("error:")
            || lower.contains(" error ")
            || lower.contains("fatal")
        {
            return Some(line.clone());
        }
    }
    lines
        .iter()
        .rev()
        .find(|l| !l.to_ascii_lowercase().contains("failed to execute script"))
        .or_else(|| lines.back())
        .cloned()
}
