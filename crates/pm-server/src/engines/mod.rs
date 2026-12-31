//! Native Rust managed Suwayomi (Mihon) & Anime Engine (Aniyomi) JVM lifecycle + GraphQL/HTTP clients.
//!
//! Uses Java 21 Generational ZGC + uncommit flags
//! (-Xms32m -Xmx256m -XX:+UseZGC -XX:+ZGenerational -XX:+ZUncommit -XX:ZUncommitDelay=30 -XX:MaxMetaspaceSize=128m),
//! lazy-boot standby (0 MB RAM when idle), 10-minute idle auto-sleep, and unlimited-duration streaming
//! downloads with cancellation support.

mod catalog;
mod proma;
mod runtime;
mod sources_anime;
mod sources_manga;
mod suwayomi;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use catalog::compare_extension_versions;
pub(crate) use catalog::{
    extension_has_update, find_proma_engine_jar_asset, find_proma_libs_jar_asset,
    read_disk_proma_extensions, resolve_extension_lifecycle_status,
};
#[cfg(test)]
pub(crate) use runtime::parse_java_major_version;

use catalog::*;
use runtime::*;
use crate::{crypto, db, downloads, engine_filters, extensions, ssrf};
use base64::Engine as _;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{watch, Mutex};

const SUWAYOMI_PORT: u16 = 4567;
const IDLE_SLEEP_SECS: u64 = 600;
const FILTERS_CACHE_TTL_SECS: u64 = 600;
const DEFAULT_SUWAYOMI_MEMORY_MB: u32 = 512;
const MIN_SUWAYOMI_MEMORY_MB: u32 = 256;
const MAX_SUWAYOMI_MEMORY_MB: u32 = 8192;
const SUWAYOMI_RELEASES_API: &str =
    "https://api.github.com/repos/Suwayomi/Suwayomi-Server/releases/latest";
const ANIME_ENGINE_REPO: &str = "Zero0blanK/ProMa-Engines";
const ANIME_RELEASES_API: &str =
    "https://api.github.com/repos/Zero0blanK/ProMa-Engines/releases/latest";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuwayomiSettings {
    pub mode: String, // "off" | "engine" | "external"
    pub url: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default = "default_true")]
    pub start_with_server: bool,
    #[serde(default = "default_true")]
    pub auto_update: bool,
    #[serde(default = "default_false")]
    pub cloudflare_bypass: bool,
    #[serde(default = "default_suwayomi_memory_mb")]
    pub memory_mb: u32,
}

fn default_false() -> bool {
    false
}
fn default_true() -> bool {
    true
}
fn default_suwayomi_memory_mb() -> u32 {
    DEFAULT_SUWAYOMI_MEMORY_MB
}

impl Default for SuwayomiSettings {
    fn default() -> Self {
        Self {
            mode: "off".to_string(),
            url: format!("http://127.0.0.1:{SUWAYOMI_PORT}"),
            username: None,
            password: None,
            start_with_server: true,
            auto_update: true,
            cloudflare_bypass: false,
            memory_mb: DEFAULT_SUWAYOMI_MEMORY_MB,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnimeEngineConfig {
    #[serde(default = "default_true")]
    pub start_with_server: bool,
    #[serde(default = "default_true")]
    pub auto_update: bool,
}

impl Default for AnimeEngineConfig {
    fn default() -> Self {
        Self {
            start_with_server: true,
            auto_update: true,
        }
    }
}

#[derive(Clone, Copy)]
enum ManagedEngine {
    Suwayomi,
    Anime,
}

type StartResult = Option<Result<(), String>>;
type Startup = Arc<watch::Sender<StartResult>>;

enum StartAdmission {
    Running,
    Wait(watch::Receiver<StartResult>),
    Launch(Startup),
}

struct ManagedProc {
    child: Option<Child>,
    process_gate: Arc<Mutex<()>>,
    startup: Option<Startup>,
    log_owner: Option<Startup>,
    stops_in_progress: usize,
    active_ops: Arc<AtomicUsize>,
    last_used: Arc<std::sync::Mutex<Instant>>,
    state: String, // "not-installed" | "downloading" | "stopped" | "starting" | "running" | "error"
    error: Option<String>,
    last_lines: VecDeque<String>,
    download_step: Option<String>,
    download_received: u64,
    download_total: Option<u64>,
    cancel_download: Option<Arc<AtomicBool>>,
    available_update: Option<Value>,
    live_url: Option<String>,
    live_token: Option<String>,
}

/// RAII guard held across active engine requests (install, update, uninstall, browse) so the
/// idle reaper never puts an engine to sleep mid-operation.
struct EngineActivityGuard {
    active_ops: Arc<AtomicUsize>,
    last_used: Arc<std::sync::Mutex<Instant>>,
}

impl EngineActivityGuard {
    fn acquire(active_ops: Arc<AtomicUsize>, last_used: Arc<std::sync::Mutex<Instant>>) -> Self {
        active_ops.fetch_add(1, Ordering::AcqRel);
        *last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        Self {
            active_ops,
            last_used,
        }
    }
}

impl Drop for EngineActivityGuard {
    fn drop(&mut self) {
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        self.active_ops.fetch_sub(1, Ordering::AcqRel);
    }
}

impl ManagedProc {
    fn new(installed: bool) -> Self {
        Self {
            child: None,
            process_gate: Arc::new(Mutex::new(())),
            startup: None,
            log_owner: None,
            stops_in_progress: 0,
            active_ops: Arc::new(AtomicUsize::new(0)),
            last_used: Arc::new(std::sync::Mutex::new(Instant::now())),
            state: if installed { "stopped" } else { "not-installed" }.to_string(),
            error: None,
            last_lines: VecDeque::with_capacity(60),
            download_step: None,
            download_received: 0,
            download_total: None,
            cancel_download: None,
            available_update: None,
            live_url: None,
            live_token: None,
        }
    }

    fn touch_used(&self) {
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    fn idle_elapsed(&self) -> Duration {
        self.last_used
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed()
    }

    fn has_active_ops(&self) -> bool {
        self.active_ops.load(Ordering::Acquire) > 0
    }

    fn push_line(&mut self, line: String) {
        if self.last_lines.len() >= 60 {
            self.last_lines.pop_front();
        }
        self.last_lines.push_back(line);
    }

    fn refresh_child(&mut self, installed: bool) -> bool {
        if self.startup.is_some() {
            return false;
        }
        if self.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_)))) {
            self.child = None;
            self.live_url = None;
            self.live_token = None;
            self.log_owner = None;
            self.state = inactive_engine_state(installed).to_string();
            return true;
        }
        if self.state == "not-installed" && installed {
            self.state = "stopped".to_string();
        }
        false
    }

    fn reserve_start(&mut self) -> Startup {
        let (sender, _) = watch::channel(None);
        let startup = Arc::new(sender);
        self.startup = Some(startup.clone());
        self.log_owner = Some(startup.clone());
        self.last_lines.clear();
        self.state = "starting".to_string();
        self.error = None;
        startup
    }

    fn admit_start(&mut self) -> Result<StartAdmission, String> {
        if self.stops_in_progress > 0 {
            return Err("The engine is stopping. Try again when it has stopped.".to_string());
        }
        if self.cancel_download.is_some() {
            return Err("The engine installation is still in progress.".to_string());
        }
        if let Some(startup) = &self.startup {
            return Ok(StartAdmission::Wait(startup.subscribe()));
        }
        if self.state == "running" {
            self.touch_used();
            return Ok(StartAdmission::Running);
        }
        Ok(StartAdmission::Launch(self.reserve_start()))
    }

    fn is_current_start(&self, startup: &Startup) -> bool {
        self.startup.as_ref().is_some_and(|current| Arc::ptr_eq(current, startup))
    }

    fn reserve_install(&mut self, step: &str) -> Result<Option<Arc<AtomicBool>>, String> {
        if self.cancel_download.is_some() {
            return Ok(None);
        }
        if self.stops_in_progress > 0 || self.startup.is_some() {
            return Err("Wait for the engine to finish starting or stopping before installing.".to_string());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        self.state = "downloading".to_string();
        self.download_step = Some(step.to_string());
        self.download_received = 0;
        self.download_total = None;
        self.cancel_download = Some(cancel.clone());
        self.error = None;
        Ok(Some(cancel))
    }

    fn finish_install(&mut self, result: Result<(), String>, installed: bool) -> Option<Startup> {
        let canceled = self.cancel_download.take().is_some_and(|flag| flag.load(Ordering::Relaxed));
        self.download_step = None;
        if canceled || self.stops_in_progress > 0 {
            self.state = inactive_engine_state(installed).to_string();
            self.error = None;
            return None;
        }
        match result {
            Ok(()) => Some(self.reserve_start()),
            Err(error) => {
                self.state = "error".to_string();
                self.error = Some(error);
                None
            }
        }
    }

    fn cancel_start(&mut self) {
        if let Some(startup) = self.startup.take() {
            startup.send_replace(Some(Err("Engine startup was stopped.".to_string())));
        }
    }
}

fn inactive_engine_state(installed: bool) -> &'static str {
    if installed { "stopped" } else { "not-installed" }
}

async fn wait_start(mut receiver: watch::Receiver<StartResult>) -> Result<(), String> {
    loop {
        if let Some(result) = receiver.borrow_and_update().clone() {
            return result;
        }
        receiver.changed().await.map_err(|_| "Engine startup task ended.".to_string())?;
    }
}

fn check_starting_child(state: &mut ManagedProc) -> Result<(), String> {
    let child = state.child.as_mut().ok_or("The engine process is no longer attached.")?;
    match child.try_wait() {
        Ok(None) => Ok(()),
        Ok(Some(exit)) => Err(format!("Engine exited during startup ({exit})")),
        Err(error) => Err(format!("Could not check the engine process: {error}")),
    }
}

async fn watch_starting_child(proc: &Mutex<ManagedProc>, startup: &Startup) -> String {
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    loop {
        tick.tick().await;
        let mut state = proc.lock().await;
        if !state.is_current_start(startup) {
            return "Engine startup was stopped.".to_string();
        }
        if let Err(error) = check_starting_child(&mut state) {
            return match state.last_lines.back() {
                Some(line) => format!("{error}: {line}"),
                None => error,
            };
        }
    }
}

type PortSender = Arc<Mutex<Option<tokio::sync::oneshot::Sender<u16>>>>;

fn drain_engine_lines(
    stream: impl AsyncRead + Unpin + Send + 'static,
    proc: Arc<Mutex<ManagedProc>>,
    startup: Startup,
    ready: Option<PortSender>,
) {
    // Drain each pipe independently to avoid blocking the child when either pipe fills.
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let port = ready.as_ref().and_then(|_| parse_listening_port(&line));
            let mut state = proc.lock().await;
            if !state.log_owner.as_ref().is_some_and(|owner| Arc::ptr_eq(owner, &startup)) {
                return;
            }
            state.push_line(line);
            drop(state);
            if let (Some(port), Some(ready)) = (port, &ready) {
                if let Some(sender) = ready.lock().await.take() {
                    let _ = sender.send(port);
                }
            }
        }
    });
}

async fn stop_engine_child(child: Option<Child>) {
    if let Some(mut child) = child {
        let _ = child.kill().await;
    }
}

#[derive(Clone)]
pub struct EngineManager {
    data_dir: PathBuf,
    http: reqwest::Client,
    public_http: reqwest::Client,
    download_http: reqwest::Client,
    suwayomi: Arc<Mutex<ManagedProc>>,
    anime: Arc<Mutex<ManagedProc>>,
    filter_cache: Arc<std::sync::Mutex<HashMap<String, (Instant, Vec<engine_filters::RawFilter>)>>>,
    pub solver: crate::solver::ProMaSolverManager,
    pub clearance: crate::clearance::ClearanceServer,
}

impl EngineManager {
    pub fn new(data_dir: PathBuf, public_http: reqwest::Client) -> Self {
        let http = ssrf::direct_http_builder()
            .timeout(Duration::from_secs(25))
            .user_agent("ProjektManga/2.0")
            .build()
            .expect("build configured-engine HTTP client");
        let suw_dir = data_dir.join("suwayomi-engine");
        let ani_dir = data_dir.join("anime-engine");
        let suw_installed = find_suwayomi_jar(&suw_dir).is_some();
        let ani_installed =
            find_proma_engines_bin(&ani_dir).is_some() || find_anime_jars(&ani_dir).is_some();

        // Dedicated download client with NO total timeout (only connect + per-chunk read timeout)
        // so 50â€“150 MB JAR/JRE downloads never fail mid-stream.
        let download_http = ssrf::public_download_builder()
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(90))
            .user_agent("ProjektManga/2.0")
            .build()
            .expect("build engine download client");

        let solver = crate::solver::ProMaSolverManager::new(
            data_dir.clone(),
            ani_dir.clone(),
            http.clone(),
            download_http.clone(),
        );
        let clearance = crate::clearance::ClearanceServer::new(http.clone());
        {
            let solver_for_clearance = solver.clone();
            clearance.set_upstream_solver(Arc::new(move || {
                let solver = solver_for_clearance.clone();
                Box::pin(async move {
                    let (provider, url, timeout_secs, _) = solver.ensure_active_solver().await;
                    if provider == "off" {
                        None
                    } else {
                        url.map(|u| (u, timeout_secs))
                    }
                })
            }));
        }

        let mgr = Self {
            data_dir,
            http,
            public_http,
            download_http,
            suwayomi: Arc::new(Mutex::new(ManagedProc::new(suw_installed))),
            anime: Arc::new(Mutex::new(ManagedProc::new(ani_installed))),
            filter_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            solver,
            clearance,
        };

        // Idle reaper: puts unused JVM engines (and managed FlareSolverr) to sleep after IDLE_SLEEP_SECS (10 min).
        let idle_manager = mgr.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            loop {
                tick.tick().await;
                for engine in [ManagedEngine::Suwayomi, ManagedEngine::Anime] {
                    idle_manager.stop_managed_engine(engine, true).await;
                }
            }
        });

        mgr
    }

    pub fn suwayomi_dir(&self) -> PathBuf {
        self.data_dir.join("suwayomi-engine")
    }

    /// Connects the local `ClearanceServer` bridge to `SandboxPool`'s persisted WebView2 browser
    /// sessions so Suwayomi and ProMa-Engines automatically receive captured `cf_clearance` cookies.
    pub fn attach_browser_sessions(&self, sandbox: crate::sandbox_pool::SandboxPool) {
        self.clearance.set_lookup(Arc::new(move |url| {
            let sandbox = sandbox.clone();
            Box::pin(async move {
                sandbox
                    .clearance_for_url(&url)
                    .await
                    .map(|(cookies, user_agent)| crate::clearance::SiteClearance {
                        cookies,
                        user_agent,
                    })
            })
        }));
    }

    /// Returns true if an engine recently requested Cloudflare clearance for `source_id`'s site.
    pub async fn engine_asked_for_clearance_for_source(&self, source_id: &str) -> bool {
        let sources = if source_id.starts_with("suwayomi-") {
            self.list_suwayomi_sources().await
        } else if source_id.starts_with("aniyomi-") {
            self.list_anime_sources().await
        } else {
            return false;
        };
        let Some(base_url) = sources
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(source_id))
            .and_then(|s| s.get("base_url").and_then(|v| v.as_str()))
            .filter(|u| !u.is_empty())
        else {
            return false;
        };
        self.clearance.engine_asked_for_clearance(base_url)
    }

    pub fn anime_dir(&self) -> PathBuf {
        self.data_dir.join("anime-engine")
    }

    fn resolve_java(&self, primary_dir: &Path, fallback_dir: &Path) -> Option<PathBuf> {
        find_java_in_dir(primary_dir)
            .or_else(|| find_java_in_dir(fallback_dir))
            .or_else(find_java_system)
    }

    pub fn load_suwayomi_settings(&self) -> SuwayomiSettings {
        // Canonical Node-compatible file: `<data_dir>/suwayomi.json` (encrypted password).
        if let Ok(raw) = std::fs::read_to_string(self.data_dir.join("suwayomi.json")) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let mode = val
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .map(|m| if m == "engine" { "built-in" } else { m })
                    .unwrap_or("external")
                    .to_string();
                let url = val
                    .get("url")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("http://127.0.0.1:{SUWAYOMI_PORT}"));
                let username = val
                    .get("username")
                    .and_then(|v| v.as_str())
                    .filter(|u| !u.is_empty())
                    .map(ToString::to_string);
                let password = val
                    .get("password_encrypted")
                    .and_then(|v| v.as_str())
                    .and_then(|enc| crypto::decrypt_secret(&self.data_dir, enc).ok())
                    .or_else(|| {
                        val.get("password")
                            .and_then(|v| v.as_str())
                            .filter(|p| !p.is_empty())
                            .map(ToString::to_string)
                    });
                let eng_rec = read_json_file(&self.suwayomi_dir().join("engine.json"));
                let start_with_server = eng_rec
                    .as_ref()
                    .and_then(|r| r.get("startWithServer").and_then(|v| v.as_bool()))
                    .or_else(|| val.get("start_with_server").and_then(|v| v.as_bool()))
                    .unwrap_or(true);
                let auto_update = eng_rec
                    .as_ref()
                    .and_then(|r| r.get("autoUpdate").and_then(|v| v.as_bool()))
                    .or_else(|| val.get("auto_update").and_then(|v| v.as_bool()))
                    .unwrap_or(true);
                let cloudflare_bypass = val
                    .get("cloudflare_bypass")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let memory_mb = eng_rec
                    .as_ref()
                    .and_then(|r| r.get("memoryMb").and_then(|v| v.as_u64()))
                    .or_else(|| val.get("memory_mb").and_then(|v| v.as_u64()))
                    .map(|m| (m as u32).clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB))
                    .unwrap_or(DEFAULT_SUWAYOMI_MEMORY_MB);
                return SuwayomiSettings {
                    mode,
                    url,
                    username,
                    password,
                    start_with_server,
                    auto_update,
                    cloudflare_bypass,
                    memory_mb,
                };
            }
        }
        // Fallback: legacy Rust `suwayomi-settings.json`.
        let mut s: SuwayomiSettings = std::fs::read_to_string(self.data_dir.join("suwayomi-settings.json"))
            .ok()
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default();
        if s.mode == "engine" {
            s.mode = "built-in".to_string();
        }
        s
    }

    pub fn save_suwayomi_settings(&self, s: &SuwayomiSettings) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        let normalized_mode = if s.mode == "engine" {
            "built-in"
        } else {
            s.mode.as_str()
        };
        let password_encrypted = s
            .password
            .as_deref()
            .filter(|p| !p.is_empty())
            .and_then(|p| crypto::encrypt_secret(&self.data_dir, p).ok());
        let url_val: Value = if s.url.trim().is_empty() {
            Value::Null
        } else {
            json!(s.url.trim().trim_end_matches('/'))
        };
        let stored = json!({
            "mode": normalized_mode,
            "enabled": normalized_mode != "off",
            "url": url_val,
            "username": s.username,
            "password_encrypted": password_encrypted,
            "start_with_server": s.start_with_server,
            "auto_update": s.auto_update,
            "cloudflare_bypass": s.cloudflare_bypass,
            "memory_mb": s.memory_mb.clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB),
        });
        if let Ok(raw) = serde_json::to_string_pretty(&stored) {
            let target = self.data_dir.join("suwayomi.json");
            let tmp = self.data_dir.join(format!("suwayomi.{}.tmp", db::new_id()));
            if std::fs::write(&tmp, raw).is_ok() {
                let _ = std::fs::rename(&tmp, &target);
            }
        }
        let eng_path = self.suwayomi_dir().join("engine.json");
        if let Some(mut rec) = read_json_file(&eng_path) {
            if let Some(obj) = rec.as_object_mut() {
                obj.insert("startWithServer".to_string(), json!(s.start_with_server));
                obj.insert("autoUpdate".to_string(), json!(s.auto_update));
                obj.insert(
                    "memoryMb".to_string(),
                    json!(s.memory_mb.clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB)),
                );
            }
            if let Ok(raw) = serde_json::to_string_pretty(&rec) {
                let _ = std::fs::write(&eng_path, raw);
            }
        }
        if normalized_mode == "off" {
            let _ = std::fs::remove_file(self.suwayomi_dir().join("cached-sources.json"));
            let _ = std::fs::remove_file(self.suwayomi_dir().join("cached-extensions.json"));
        }
        self.clear_filter_cache();
    }

    pub fn clear_filter_cache(&self) {
        if let Ok(mut cache) = self.filter_cache.lock() {
            cache.clear();
        }
    }

    fn cached_raw_filters(&self, key: &str) -> Option<Vec<engine_filters::RawFilter>> {
        let mut cache = self.filter_cache.lock().ok()?;
        let (at, list) = cache.get(key)?;
        if at.elapsed() < Duration::from_secs(FILTERS_CACHE_TTL_SECS) {
            return Some(list.clone());
        }
        cache.remove(key);
        None
    }

    fn store_raw_filters(&self, key: String, filters: Vec<engine_filters::RawFilter>) {
        if let Ok(mut cache) = self.filter_cache.lock() {
            if cache.len() >= 256 {
                cache.clear();
            }
            cache.insert(key, (Instant::now(), filters));
        }
    }

    pub fn load_anime_config(&self) -> AnimeEngineConfig {
        if let Some(rec) = read_json_file(&self.anime_dir().join("anime-engine.json")) {
            return AnimeEngineConfig {
                start_with_server: rec
                    .get("startWithServer")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
                auto_update: rec
                    .get("autoUpdate")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
            };
        }
        std::fs::read_to_string(self.data_dir.join("anime-engine-config.json"))
            .ok()
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default()
    }

    pub fn save_anime_config(&self, c: &AnimeEngineConfig) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        if let Ok(raw) = serde_json::to_string_pretty(c) {
            let _ = std::fs::write(self.data_dir.join("anime-engine-config.json"), raw);
        }
        let rec_path = self.anime_dir().join("anime-engine.json");
        if let Some(mut rec) = read_json_file(&rec_path) {
            if let Some(obj) = rec.as_object_mut() {
                obj.insert("startWithServer".to_string(), json!(c.start_with_server));
                obj.insert("autoUpdate".to_string(), json!(c.auto_update));
            }
            if let Ok(raw) = serde_json::to_string_pretty(&rec) {
                let _ = std::fs::write(&rec_path, raw);
            }
        }
    }

    pub fn public_suwayomi_settings(&self) -> Value {
        let s = self.load_suwayomi_settings();
        let has_pw_encrypted = std::fs::read_to_string(self.data_dir.join("suwayomi.json"))
            .ok()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|v| v.get("password_encrypted").and_then(|p| p.as_str()).map(|x| !x.is_empty()))
            .unwrap_or(false);
        let has_pw = s.password.as_deref().is_some_and(|p| !p.is_empty()) || has_pw_encrypted;
        let pw_readable = !has_pw_encrypted || s.password.is_some();
        json!({
            "mode": s.mode,
            "enabled": s.mode != "off",
            "url": s.url,
            "username": s.username,
            "has_password": has_pw,
            "password_readable": pw_readable,
        })
    }

    /// Returns only the configured Suwayomi base URL (without credentials).
    pub fn active_suwayomi_base_url(&self) -> Option<String> {
        let s = self.load_suwayomi_settings();
        match s.mode.as_str() {
            "external" if !s.url.trim().is_empty() => Some(s.url.trim_end_matches('/').to_string()),
            "built-in" | "engine" => {
                let dir = self.suwayomi_dir();
                let port = read_suwayomi_conf_port(&dir).unwrap_or(SUWAYOMI_PORT);
                Some(format!("http://127.0.0.1:{port}"))
            }
            _ => None,
        }
    }

    pub(super) fn apply_suwayomi_auth(
        &self,
        req: reqwest::RequestBuilder,
    ) -> reqwest::RequestBuilder {
        let s = self.load_suwayomi_settings();
        let creds = match s.mode.as_str() {
            "external" if !s.url.trim().is_empty() => s.username.zip(s.password),
            "built-in" | "engine" => read_suwayomi_conf_auth(&self.suwayomi_dir()),
            _ => None,
        };
        if let Some((user, pass)) = creds {
            req.basic_auth(user, Some(pass))
        } else {
            req
        }
    }

    pub fn active_suwayomi_endpoint(&self) -> Option<(String, Option<String>, Option<String>)> {
        let s = self.load_suwayomi_settings();
        match s.mode.as_str() {
            "external" if !s.url.trim().is_empty() => {
                Some((s.url.trim_end_matches('/').to_string(), s.username, s.password))
            }
            "built-in" | "engine" => {
                let dir = self.suwayomi_dir();
                let port = read_suwayomi_conf_port(&dir).unwrap_or(SUWAYOMI_PORT);
                let auth = read_suwayomi_conf_auth(&dir);
                let (u, p) = match auth {
                    Some((u, p)) => (Some(u), Some(p)),
                    None => (None, None),
                };
                Some((format!("http://127.0.0.1:{port}"), u, p))
            }
            _ => None,
        }
    }

    async fn probe_suwayomi_endpoint(&self, base: &str, auth: Option<&(String, String)>) -> bool {
        let url = format!("{base}/api/graphql");
        let mut req = self
            .http
            .post(&url)
            .timeout(Duration::from_millis(1500))
            .json(&json!({ "query": "{ aboutServer { name version } }" }));
        if let Some((user, pass)) = auth {
            req = req.basic_auth(user, Some(pass));
        }
        matches!(
            req.send().await,
            Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 401
        )
    }

    /// Returns a live Suwayomi endpoint, starting (or adopting) the built-in engine on demand.
    pub async fn ensure_suwayomi_endpoint(
        &self,
    ) -> Result<(String, Option<String>, Option<String>), String> {
        let s = self.load_suwayomi_settings();
        match s.mode.as_str() {
            "external" => self
                .active_suwayomi_endpoint()
                .ok_or_else(|| "Suwayomi is not configured".to_string()),
            "built-in" | "engine" => {
                let dir = self.suwayomi_dir();
                if find_suwayomi_jar(&dir).is_none() {
                    return Err("The built-in Suwayomi engine is not installed yet.".to_string());
                }
                if let Some((base, u, p)) = self.active_suwayomi_endpoint() {
                    let auth = match (&u, &p) {
                        (Some(user), Some(pass)) => Some((user.clone(), pass.clone())),
                        _ => None,
                    };
                    if self.probe_suwayomi_endpoint(&base, auth.as_ref()).await {
                        let g = self.suwayomi.lock().await;
                        if g.state == "running" {
                            g.touch_used();
                        }
                        return Ok((base, u, p));
                    }
                }
                // If Suwayomi was adopted from a peer process (or its JVM wedged/exited) while
                // `state` still reads `"running"`, tear down the stale state before starting so
                // `start_managed_engine` actually relaunches instead of returning a dead port.
                // Guard on `startup.is_none()` so concurrent callers never cancel an active boot.
                let stale_running = {
                    let g = self.suwayomi.lock().await;
                    g.state == "running" && g.startup.is_none()
                };
                if stale_running {
                    self.stop_managed_engine(ManagedEngine::Suwayomi, false).await;
                }
                self.start_managed_engine(ManagedEngine::Suwayomi).await?;
                self.active_suwayomi_endpoint()
                    .ok_or_else(|| "Suwayomi engine is not running".to_string())
            }
            _ => Err(
                "Suwayomi is disabled. Configure a server URL or enable the built-in engine first."
                    .to_string(),
            ),
        }
    }

    /// Suwayomi's configured media endpoint is intentionally allowed on private hosts.
    /// Ordinary source URLs must use the public connector.
    /// Also rewrites stale built-in loopback ports (e.g. saved from an earlier launch on a
    /// different ephemeral port) onto the currently active built-in Suwayomi endpoint.
    pub(crate) fn suwayomi_image_request(&self, url: &url::Url) -> Option<reqwest::RequestBuilder> {
        let base_str = self.active_suwayomi_base_url()?;
        let base = url::Url::parse(&base_str).ok()?;
        if !matches!(base.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        let base_prefix = format!("{}/api/v1/", base.path().trim_end_matches('/'));
        let target = if url.origin() == base.origin() && url.path().starts_with(&base_prefix) {
            url.clone()
        } else if matches!(url.scheme(), "http")
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
            && matches!(base.host_str(), Some("127.0.0.1" | "localhost"))
            && url.path().starts_with("/api/v1/manga/")
        {
            let mut rewritten = base.clone();
            rewritten.set_path(url.path());
            rewritten.set_query(url.query());
            rewritten
        } else {
            return None;
        };
        Some(self.apply_suwayomi_auth(self.http.get(target)))
    }

    pub async fn suwayomi_engine_status(&self) -> Value {
        let dir = self.suwayomi_dir();
        let jar_info = find_suwayomi_jar(&dir);
        let s = self.load_suwayomi_settings();
        let adopted_running = {
            let mut g = self.suwayomi.lock().await;
            g.refresh_child(jar_info.is_some());
            g.state == "running" && g.child.is_none() && g.startup.is_none()
        };
        if adopted_running {
            let alive = match self.active_suwayomi_endpoint() {
                Some((base, u, p)) => {
                    let auth = match (u, p) {
                        (Some(user), Some(pass)) => Some((user, pass)),
                        _ => None,
                    };
                    self.probe_suwayomi_endpoint(&base, auth.as_ref()).await
                }
                None => false,
            };
            if !alive {
                let mut g = self.suwayomi.lock().await;
                if g.state == "running" && g.child.is_none() && g.startup.is_none() {
                    g.live_url = None;
                    g.live_token = None;
                    g.state = inactive_engine_state(jar_info.is_some()).to_string();
                }
            }
        }
        let g = self.suwayomi.lock().await;
        let disk_bytes = downloads::dir_size_bytes(&dir);
        let download = g.download_step.as_ref().map(|step| {
            json!({
                "step": step,
                "received": g.download_received,
                "total": g.download_total,
            })
        });
        json!({
            "state": g.state,
            "supported": true,
            "installed": jar_info.as_ref().map(|(_, ver, rt)| json!({
                "server": ver,
                "runtime": rt.clone().unwrap_or_else(|| "java-21".to_string()),
                "version": ver,
            })),
            "download": download,
            "update": g.available_update,
            "error": g.error,
            "lastLines": g.last_lines.iter().cloned().collect::<Vec<_>>(),
            "diskBytes": disk_bytes,
            "memoryMb": s.memory_mb.clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB),
            "startWithServer": s.start_with_server,
            "autoUpdate": s.auto_update,
            "licenses": [
                { "name": "Suwayomi-Server", "license": "MPL-2.0", "url": "https://github.com/Suwayomi/Suwayomi-Server" }
            ],
            "cloudflareBypass": {
                "supported": false,
                "installed": Value::Null,
                "enabled": s.cloudflare_bypass,
                "autoUpdate": Value::Null,
                "running": false,
                "error": Value::Null,
                "downloadBytes": Value::Null,
                "license": {
                    "name": "FlareSolverr",
                    "license": "MIT",
                    "url": "https://github.com/FlareSolverr/FlareSolverr"
                }
            }
        })
    }

    /// Starts installed managed engines in the background at server boot unless lazy-boot is opted into.
    pub fn boot_installed_engines(&self) {
        if std::env::var("PROJEKT_MANGA_ENGINE_LAZY_BOOT").ok().as_deref() == Some("1") {
            return;
        }
        let external_anime = env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some();
        if !external_anime
            && self.managed_installed(ManagedEngine::Anime)
            && self.load_anime_config().start_with_server
        {
            let mgr = self.clone();
            tokio::spawn(async move {
                let _ = mgr.start_anime_engine().await;
            });
        }
        let suw_settings = self.load_suwayomi_settings();
        if matches!(suw_settings.mode.as_str(), "built-in" | "engine")
            && self.managed_installed(ManagedEngine::Suwayomi)
            && suw_settings.start_with_server
        {
            let mgr = self.clone();
            tokio::spawn(async move {
                let _ = mgr.start_suwayomi().await;
            });
        }
    }

    /// Non-blocking wake when the user opens Discover/Extensions while an installed engine is stopped.
    pub fn wake_if_installed(&self, for_anime: bool) {
        if for_anime {
            if env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some()
                || !self.managed_installed(ManagedEngine::Anime)
            {
                return;
            }
            let mgr = self.clone();
            tokio::spawn(async move {
                let should_start = {
                    let g = mgr.anime.lock().await;
                    g.state == "stopped" && g.startup.is_none() && g.cancel_download.is_none()
                };
                if should_start {
                    let _ = mgr.start_anime_engine().await;
                }
            });
            return;
        }
        let suw_settings = self.load_suwayomi_settings();
        if !matches!(suw_settings.mode.as_str(), "built-in" | "engine")
            || !self.managed_installed(ManagedEngine::Suwayomi)
        {
            return;
        }
        let mgr = self.clone();
        tokio::spawn(async move {
            let should_start = {
                let g = mgr.suwayomi.lock().await;
                g.state == "stopped" && g.startup.is_none() && g.cancel_download.is_none()
            };
            if should_start {
                let _ = mgr.start_suwayomi().await;
            }
        });
    }

    fn managed_proc(&self, engine: ManagedEngine) -> &Arc<Mutex<ManagedProc>> {
        match engine {
            ManagedEngine::Suwayomi => &self.suwayomi,
            ManagedEngine::Anime => &self.anime,
        }
    }

    fn managed_installed(&self, engine: ManagedEngine) -> bool {
        match engine {
            ManagedEngine::Suwayomi => find_suwayomi_jar(&self.suwayomi_dir()).is_some(),
            ManagedEngine::Anime => {
                let dir = self.anime_dir();
                find_proma_engines_bin(&dir).is_some() || find_anime_jars(&dir).is_some()
            }
        }
    }

    async fn begin_activity(&self, engine: ManagedEngine) -> EngineActivityGuard {
        let proc = self.managed_proc(engine).lock().await;
        EngineActivityGuard::acquire(Arc::clone(&proc.active_ops), Arc::clone(&proc.last_used))
    }

    async fn start_managed_engine(&self, engine: ManagedEngine) -> Result<(), String> {
        let installed = self.managed_installed(engine);
        let admission = loop {
            let wait_stop_gate = {
                let mut proc = self.managed_proc(engine).lock().await;
                if proc.refresh_child(installed) && matches!(engine, ManagedEngine::Anime) {
                    let _ = std::fs::remove_file(self.anime_dir().join("anime-engine.pid"));
                }
                if proc.stops_in_progress > 0 {
                    Some(proc.process_gate.clone())
                } else {
                    break proc.admit_start()?;
                }
            };
            // An idle sleep or manual stop is finishing; wait for it to release the process gate
            // so on-demand wakes (installs, browsing) never fail transiently with "stopping".
            if let Some(gate) = wait_stop_gate {
                let _guard = gate.lock().await;
            }
            tokio::task::yield_now().await;
        };
        match admission {
            StartAdmission::Running => Ok(()),
            StartAdmission::Wait(receiver) => wait_start(receiver).await,
            StartAdmission::Launch(startup) => {
                let receiver = startup.subscribe();
                self.launch_managed_engine(engine, startup);
                wait_start(receiver).await
            }
        }
    }

    fn launch_managed_engine(&self, engine: ManagedEngine, startup: Startup) {
        let manager = self.clone();
        tokio::spawn(async move {
            let proc = manager.managed_proc(engine);
            let gate = proc.lock().await.process_gate.clone();
            let result = match engine {
                ManagedEngine::Suwayomi => manager.run_suwayomi_start(&startup, &gate).await,
                ManagedEngine::Anime => manager.run_anime_start(&startup, &gate).await,
            };

            let _process_guard = gate.lock().await;
            let mut state = proc.lock().await;
            if !state.is_current_start(&startup) {
                return;
            }
            let result = result.and_then(|endpoint| {
                if state.child.is_some() {
                    check_starting_child(&mut state)?;
                }
                Ok(endpoint)
            });
            match result {
                Ok((url, token)) => {
                    state.live_url = Some(url);
                    state.live_token = token;
                    state.state = "running".to_string();
                    state.touch_used();
                    state.startup = None;
                    startup.send_replace(Some(Ok(())));
                }
                Err(error) => {
                    let child = state.child.take();
                    drop(state);
                    stop_engine_child(child).await;
                    if matches!(engine, ManagedEngine::Anime) {
                        let _ = std::fs::remove_file(manager.anime_dir().join("anime-engine.pid"));
                    }
                    let mut state = proc.lock().await;
                    if state.is_current_start(&startup) {
                        state.state = "error".to_string();
                        state.error = Some(error.clone());
                        state.log_owner = None;
                        state.startup = None;
                        startup.send_replace(Some(Err(error)));
                    }
                }
            }
        });
    }

    async fn stop_managed_engine(&self, engine: ManagedEngine, only_if_idle: bool) {
        let proc = self.managed_proc(engine);
        let gate = {
            let mut state = proc.lock().await;
            if only_if_idle {
                let is_running = state.state == "running" && state.startup.is_none();
                if !is_running
                    || state.has_active_ops()
                    || state.idle_elapsed() < Duration::from_secs(IDLE_SLEEP_SECS)
                {
                    return;
                }
            }
            if let Some(ref flag) = state.cancel_download {
                flag.store(true, Ordering::Relaxed);
            }
            state.stops_in_progress += 1;
            if !only_if_idle {
                state.cancel_start();
            }
            state.process_gate.clone()
        };

        let _process_guard = gate.lock().await;
        if only_if_idle {
            let mut state = proc.lock().await;
            let still_idle = state.state == "running"
                && state.startup.is_none()
                && !state.has_active_ops()
                && state.idle_elapsed() >= Duration::from_secs(IDLE_SLEEP_SECS);
            if !still_idle {
                state.stops_in_progress = state.stops_in_progress.saturating_sub(1);
                return;
            }
        }
        let child = {
            let mut state = proc.lock().await;
            state.cancel_start();
            state.log_owner = None;
            state.live_url = None;
            state.live_token = None;
            state.download_step = None;
            state.child.take()
        };
        let had_child = child.is_some();
        stop_engine_child(child).await;
        if matches!(engine, ManagedEngine::Suwayomi) && had_child {
            let _ = std::fs::remove_file(self.suwayomi_dir().join("engine.pid"));
        }
        if matches!(engine, ManagedEngine::Anime) {
            let _ = std::fs::remove_file(self.anime_dir().join("anime-engine.pid"));
            self.solver.stop_managed_flaresolverr().await;
        }
        let installed = self.managed_installed(engine);
        self.clear_filter_cache();
        let mut state = proc.lock().await;
        state.stops_in_progress = state.stops_in_progress.saturating_sub(1);
        if state.startup.is_none() && state.cancel_download.is_none() {
            state.state = inactive_engine_state(installed).to_string();
        }
    }

    pub async fn shutdown_all(&self) {
        let _ = self.stop_suwayomi().await;
        let _ = self.stop_anime_engine().await;
        self.solver.stop_managed_flaresolverr().await;
        self.clearance.stop().await;
    }
}

fn urlencoding_seg(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn env_var_pair(primary: &str, legacy: &str) -> Option<String> {
    std::env::var(primary)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var(legacy)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
}

fn parse_listening_port(line: &str) -> Option<u16> {
    for marker in ["PROMA_ENGINES_LISTENING port=", "ANIME_ENGINE_LISTENING port="] {
        if let Some(pos) = line.find(marker) {
            let rest = &line[pos + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(port) = digits.parse::<u16>() {
                return Some(port);
            }
        }
    }
    None
}

